// The AI Gateway's core (docs/ai-gateway.md): runs one logical AI request through the routing decision, the local
// attempt, and the cloud fallback, and reports every attempt. Everything it touches comes in through EngineDeps, so
// `node --test` drives it with fake providers and a fake clock; src/lib/aiGateway/runtime.ts gives it the real ones.
//
// The rules, ported from RacingCoach's RoutedChatModel and extended:
// - Fallback happens before any output reaches the caller. A non-streaming attempt must finish with a usable answer
//   (JSON that matches the schema when one was asked for, repaired only by removing wrapping such as code fences or
//   <think> blocks, never by guessing); otherwise the next attempt gets the same messages. A streaming attempt can
//   fall back until its first token; after that an interruption ends the request (AiGatewayError
//   streamInterrupted, with what was delivered), so nothing is ever sent twice.
// - When the caller gives up (its signal aborts), nothing falls back or retries.
// - Retries are limited (localRetries, cloudRetries), only for errors that can pass (connection, 5xx, 429), with
//   exponential backoff, and always inside the request's total time limit.
// - Local Only never makes a cloud call. A blocking budget refuses a cloud attempt that doesn't fit.
// - Every attempt is recorded once, with the logical request's ID; costs use the price in force, kept on the record.

import { randomUUID } from 'node:crypto';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { AiFeature } from '../aiModelList';
import { effectiveFeatureConfig, estimateTokens, type BudgetSettings, type EffectiveFeatureConfig, type LocalModelInfo } from './config';
import { avoidedCostOf, costOf, localCostOf, reservationFor, type ModelPrice, type TokenUsage } from './costs';
import { AiGatewayError } from './errors';
import { decideRoute, FALLBACK_REASONS, type RoutePlan, type RouteReason } from './routing';
import type {
  AiProvider,
  AttemptRecord,
  AttemptStatus,
  GatewayRequest,
  GatewayResult,
  GatewaySnapshot,
  OutputSpec,
  ProviderCall,
  ProviderResult,
  Recorder,
  RequestFinish,
  StreamChunk,
} from './types';

export type BudgetReservation = { ok: true } | { ok: false; period: 'day' | 'month' };

export type EngineDeps = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  // Throws while the Admin page's Emergency AI Stop is on
  assertOn: () => Promise<void>;
  snapshot: (feature: AiFeature, category: string) => Promise<GatewaySnapshot>;
  localProvider: (serverId: string) => AiProvider;
  cloudProvider: (model: string) => AiProvider;
  acquire: (serverId: string) => RouteReason | null;
  release: (serverId: string) => void;
  reportLocal: (serverId: string, ok: boolean, error?: string) => void;
  recorder: () => Recorder;
  // Holds `amount` against the cloud budget for this request, or says which budget it would break
  reserveBudget: (requestId: string, recorder: Recorder, budget: BudgetSettings, amount: number) => Promise<BudgetReservation>;
  // After a request that spent cloud money (budget warnings)
  afterCloudSpend?: () => void;
  // Adds the answer's tokens to the route's "AiUsage" row (the learner's own usage and the rate limit report)
  addUsage?: (usage: TokenUsage, model: string) => void;
  // Messages text, for estimating tokens when a provider reports none
  messagesText?: (messages: BaseMessage[]) => string;
};

export function messagesText(messages: BaseMessage[]): string {
  return messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n');
}

// ---- Errors ----

export type ErrorClass = { status: AttemptStatus; category: string; retryable: boolean; busy: boolean };

export function classifyError(error: unknown, timedOut: boolean, callerAborted: boolean): ErrorClass {
  if (callerAborted) return { status: 'canceled', category: 'callerAborted', retryable: false, busy: false };
  if (timedOut) return { status: 'timedOut', category: 'timeout', retryable: false, busy: false };
  const e = error as { name?: string; message?: string; status?: number; code?: string; type?: string; error?: { type?: string; error?: { type?: string } } };
  const name = String(e?.name ?? '');
  const message = String(e?.message ?? '');
  const type = e?.type ?? e?.error?.type ?? e?.error?.error?.type;
  if (name === 'InvalidOutputError') return { status: 'failed', category: 'invalidOutput', retryable: false, busy: false };
  if (name === 'SimulatedFailure') return { status: 'failed', category: 'simulated', retryable: false, busy: false };
  if (/TimeoutError/.test(name) || /timed? ?out/i.test(message)) return { status: 'timedOut', category: 'timeout', retryable: false, busy: false };
  if (name === 'AbortError' || /aborted/i.test(message)) return { status: 'canceled', category: 'aborted', retryable: false, busy: false };
  if (type === 'local_busy') return { status: 'failed', category: 'busy', retryable: false, busy: true };
  if (type === 'local_development') return { status: 'failed', category: 'notAccepting', retryable: false, busy: true };
  if (/credit_balance_exhausted|insufficient_quota/.test(`${message} ${e?.code ?? ''} ${type ?? ''}`)) {
    return { status: 'failed', category: 'quota', retryable: false, busy: false };
  }
  const status = typeof e?.status === 'number' ? e.status : null;
  if (status === 429) return { status: 'failed', category: 'rateLimited', retryable: true, busy: true };
  if (status !== null && status >= 500) return { status: 'failed', category: `http${status}`, retryable: true, busy: false };
  if (status !== null && status >= 400) return { status: 'failed', category: `http${status}`, retryable: false, busy: false };
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|Connection error|network/i.test(message)) {
    return { status: 'failed', category: 'connection', retryable: true, busy: false };
  }
  return { status: 'failed', category: name && name !== 'Error' ? name.slice(0, 60) : 'error', retryable: false, busy: false };
}

class InvalidOutputError extends Error {
  constructor(readonly problem: string) {
    super(`Invalid output: ${problem}`);
    this.name = 'InvalidOutputError';
  }
}

// ---- Structured output ----

// The JSON in a model's answer, with only safe repairs: a leading <think>…</think> block, Markdown code fences, and
// text around a single top-level object removed. Never fills in or changes values.
export function extractJson(text: string, repair: boolean): unknown {
  try {
    return JSON.parse(text);
  } catch {
    if (!repair) throw new InvalidOutputError('notJson');
  }
  let candidate = text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(candidate);
  if (fenced) candidate = fenced[1];
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new InvalidOutputError('notJson');
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new InvalidOutputError('notJson');
  }
}

export function parseStructured(output: OutputSpec, result: ProviderResult, repair: boolean): unknown {
  if (output.kind !== 'json') return undefined;
  const value = result.parsed !== undefined && result.parsed !== null ? result.parsed : extractJson(result.text, repair);
  const checked = output.schema.safeParse(value);
  if (!checked.success) throw new InvalidOutputError('schemaMismatch');
  return checked.data;
}

// ---- Planning ----

type Plan = {
  config: EffectiveFeatureConfig;
  route: RoutePlan;
  localModel: LocalModelInfo | null;
  cloudModels: string[]; // in order: primary, then the fallback model
  snapshot: GatewaySnapshot;
};

async function plan(request: GatewayRequest, deps: EngineDeps, estimated: number): Promise<Plan> {
  const snapshot = await deps.snapshot(request.feature, request.context.category);
  const config = effectiveFeatureConfig(request.feature, snapshot.global, snapshot.feature, snapshot.aiModelControl, request.temperature);
  const localId = request.force?.localModel ?? config.localModelId;
  const localModel = localId ? (snapshot.localModels.find((m) => m.id === localId) ?? null) : null;
  const capabilities = [...new Set([...config.capabilities, ...(request.capabilities ?? [])])];
  const route = decideRoute({
    mode: config.mode,
    localEnabled: config.localEnabled,
    model: localModel,
    capabilities,
    languages: request.context.languages,
    servers: snapshot.servers,
    now: deps.now(),
    offlineThresholdMs: snapshot.global.offlineThresholdMs,
    circuitOpenMs: snapshot.global.circuitOpenMs,
    maxConcurrent: snapshot.global.maxConcurrentLocal,
    maxQueue: snapshot.global.maxLocalQueue,
    estimatedTokens: estimated,
    contextShare: snapshot.global.contextShare,
    force: request.force?.route,
    serverId: request.force?.serverId ?? null,
  });
  const primary = request.force?.cloudModel ?? config.cloudModel;
  const cloudModels = request.force?.cloudModel ? [primary] : [primary, ...(config.cloudFallbackModel ? [config.cloudFallbackModel] : [])];
  return { config, route, localModel, cloudModels, snapshot };
}

// ---- Running ----

type Attempt = {
  provider: AiProvider;
  location: 'local' | 'cloud';
  serverId: string | null;
  model: string;
  routeReason: RouteReason;
  isFallback: boolean;
  timeoutMs: number;
  extras?: Record<string, unknown>;
};

// An abort signal for one attempt: the caller's, and the attempt's own time limit
function attemptSignal(caller: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('The AI request timed out', 'TimeoutError'));
  }, Math.max(1, timeoutMs));
  const onAbort = () => controller.abort(caller?.reason);
  if (caller?.aborted) controller.abort(caller.reason);
  else caller?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    done: () => {
      clearTimeout(timer);
      caller?.removeEventListener('abort', onAbort);
    },
  };
}

class Run {
  readonly requestId = randomUUID();
  readonly attempts: AttemptRecord[] = [];
  readonly recorder: Recorder;
  readonly started: number;
  readonly deadline: number;
  costUsd = 0;
  localCostUsd = 0;
  avoidedUsd = 0;

  constructor(
    readonly request: GatewayRequest,
    readonly deps: EngineDeps,
    readonly p: Plan,
    readonly inputText: string,
    readonly streaming: boolean
  ) {
    this.recorder = deps.recorder();
    this.started = deps.now();
    this.deadline = this.started + p.config.totalTimeoutMs;
    const route = p.route;
    this.recorder.begin({
      requestId: this.requestId,
      startedAt: new Date(this.started),
      feature: request.feature,
      userId: request.context.userId,
      languages: request.context.languages,
      source: request.context.source,
      routingMode: p.config.mode,
      requestedModel: route.target === 'local' ? route.model.id : p.cloudModels[0],
      streaming,
      decision: {
        mode: p.config.mode,
        forced: request.force?.route ?? null,
        target: route.target,
        reason: route.target === 'local' ? 'local' : route.reason,
        serverId: route.target === 'local' ? route.serverId : null,
        localModel: p.localModel?.id ?? null,
        cloudModels: p.cloudModels,
        estimatedInputTokens: estimateTokens(inputText),
        languages: request.context.languages,
        capabilities: p.config.capabilities,
      },
    });
  }

  remaining() {
    return this.deadline - this.deps.now();
  }

  price(model: string): ModelPrice | null {
    return this.p.snapshot.prices.get(model) ?? null;
  }

  // The usage to bill: the provider's own count, else an estimate (flagged)
  usageOf(result: { usage: TokenUsage | null }, outputText: string): { usage: TokenUsage; estimated: boolean } {
    if (result.usage) return { usage: result.usage, estimated: false };
    return { usage: { input: estimateTokens(this.inputText), cachedInput: 0, output: estimateTokens(outputText) }, estimated: true };
  }

  record(a: Attempt, status: AttemptStatus, extra: Partial<AttemptRecord> & { startedAt: Date; latencyMs: number }) {
    const usage = extra.usage ?? null;
    const price = a.location === 'cloud' ? this.price(a.model) : this.price(this.p.cloudModels[0]);
    let costUsd = 0;
    let localCostUsd = 0;
    let avoidedUsd = 0;
    if (usage && a.location === 'cloud') costUsd = price ? costOf(usage, price) : 0;
    if (usage && a.location === 'local') {
      localCostUsd = localCostOf(usage, this.p.snapshot.global.localCostPerMillionTokens);
      // Only an answer that was used avoided a cloud call
      if (status === 'completed') avoidedUsd = avoidedCostOf(usage, price);
    }
    this.costUsd += costUsd;
    this.localCostUsd += localCostUsd;
    this.avoidedUsd += avoidedUsd;
    const record: AttemptRecord = {
      attempt: this.attempts.length + 1,
      provider: a.provider.name,
      location: a.location,
      serverId: a.serverId,
      requestedModel: a.model,
      actualModel: extra.actualModel ?? null,
      status,
      routeReason: a.routeReason,
      isFallback: a.isFallback,
      errorCategory: extra.errorCategory ?? null,
      errorMessage: extra.errorMessage ?? null,
      usage,
      usageEstimated: extra.usageEstimated ?? false,
      latencyMs: extra.latencyMs,
      ttftMs: extra.ttftMs ?? null,
      costUsd,
      localCostUsd,
      avoidedUsd,
      price,
      startedAt: extra.startedAt,
    };
    this.attempts.push(record);
    this.recorder.attempt(record);
    return record;
  }

  finish(status: RequestFinish['status'], last: AttemptRecord | null, fallbackReason: RouteReason | null, errorCategory: string | null, ttftMs: number | null) {
    const ok = status === 'completed';
    const fallback = ok && last ? last.isFallback : this.attempts.some((a) => a.isFallback) || fallbackReason !== null;
    this.recorder.finish({
      status,
      location: last?.location ?? null,
      provider: last?.provider ?? null,
      actualModel: last ? (last.actualModel ?? last.requestedModel) : null,
      usage: ok ? (last?.usage ?? null) : null,
      usageEstimated: ok ? (last?.usageEstimated ?? false) : false,
      costUsd: this.costUsd,
      localCostUsd: this.localCostUsd,
      avoidedUsd: this.avoidedUsd,
      attempts: this.attempts.length,
      fallback,
      fallbackReason: fallback ? fallbackReason : null,
      errorCategory,
      latencyMs: Math.round(this.deps.now() - this.started),
      ttftMs,
    });
    if (this.costUsd > 0) this.deps.afterCloudSpend?.();
  }

  call(a: Attempt, signal: AbortSignal, timeoutMs: number): ProviderCall {
    const c = this.p.config;
    return {
      requestId: this.requestId,
      model: a.model,
      messages: this.request.messages,
      output: this.request.output,
      temperature: c.temperature,
      maxOutputTokens: c.maxOutputTokens,
      timeoutMs,
      signal,
      requestExtras: a.extras,
    };
  }
}

// The attempts to make, in order: the local one (if planned), then each cloud model (unless Local Only)
function attemptsFor(run: Run, deps: EngineDeps): { local: Attempt | null; cloud: (reason: RouteReason) => Attempt[] } {
  const { route, config } = run.p;
  const local: Attempt | null =
    route.target === 'local'
      ? {
          provider: deps.localProvider(route.serverId),
          location: 'local',
          serverId: route.serverId,
          model: route.model.id,
          routeReason: 'local',
          isFallback: false,
          timeoutMs: config.localTimeoutMs,
          extras: route.model.requestExtras,
        }
      : null;
  const cloud = (reason: RouteReason): Attempt[] =>
    run.p.cloudModels.map((model, index) => ({
      provider: deps.cloudProvider(model),
      location: 'cloud' as const,
      serverId: null,
      model,
      routeReason: index === 0 ? reason : 'cloudFailed',
      isFallback: index > 0 || FALLBACK_REASONS.has(reason),
      timeoutMs: config.cloudTimeoutMs,
    }));
  return { local, cloud };
}

function cloudAllowed(run: Run): boolean {
  const route = run.p.route;
  if (route.target === 'none') return false;
  if (route.target === 'local') return route.cloudAllowed;
  return true;
}

const shortMessage = (error: unknown) => String((error as Error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 200);

// One non-streaming attempt, with its retries. Returns the answer, or null when it failed and the next may try.
async function tryAttempt(run: Run, a: Attempt, retries: number): Promise<{ result: ProviderResult; parsed: unknown; record: AttemptRecord } | { failure: ErrorClass }> {
  const { deps, request } = run;
  let failure: ErrorClass = { status: 'failed', category: 'error', retryable: false, busy: false };
  for (let i = 0; i <= retries; i++) {
    const remaining = run.remaining();
    if (remaining <= 0) return { failure: { status: 'timedOut', category: 'requestTimeout', retryable: false, busy: false } };
    const timeoutMs = Math.min(a.timeoutMs, remaining);
    const startedAt = new Date(deps.now());
    const started = deps.now();
    const s = attemptSignal(request.signal, timeoutMs);
    try {
      if (a.location === 'local' && request.force?.simulateLocalFailure) {
        throw Object.assign(new Error('Simulated local failure (Admin test)'), { name: 'SimulatedFailure' });
      }
      const result = await a.provider.generate(run.call(a, s.signal, timeoutMs));
      const latencyMs = Math.round(deps.now() - started);
      const { usage, estimated } = run.usageOf(result, result.text);
      try {
        const parsed = parseStructured(request.output, result, run.p.snapshot.global.repairStructuredOutput);
        const record = run.record(a, 'completed', { startedAt, latencyMs, usage, usageEstimated: estimated, actualModel: result.actualModel });
        return { result, parsed, record };
      } catch (error) {
        // The provider answered (and a cloud provider billed for it), but not in a usable shape
        run.record(a, 'failed', {
          startedAt,
          latencyMs,
          usage,
          usageEstimated: estimated,
          actualModel: result.actualModel,
          errorCategory: 'invalidOutput',
          errorMessage: shortMessage(error),
        });
        return { failure: { status: 'failed', category: 'invalidOutput', retryable: false, busy: false } };
      }
    } catch (error) {
      const latencyMs = Math.round(deps.now() - started);
      failure = classifyError(error, s.timedOut(), Boolean(request.signal?.aborted));
      run.record(a, failure.status, { startedAt, latencyMs, errorCategory: failure.category, errorMessage: shortMessage(error) });
      if (failure.category === 'callerAborted') throw new AiGatewayError('canceled', run.requestId, null, '', error);
      if (!failure.retryable || i === retries) return { failure };
      await deps.sleep(Math.min(run.p.snapshot.global.retryBackoffMs * 2 ** i, Math.max(0, run.remaining())));
    } finally {
      s.done();
    }
  }
  return { failure };
}

const localReason = (failure: ErrorClass): RouteReason =>
  failure.busy
    ? 'localBusy'
    : failure.category === 'invalidOutput'
      ? 'localInvalidOutput'
      : failure.status === 'timedOut'
        ? 'localTimeout'
        : 'localFailed';

// Runs a local attempt with its slot held, and tells the circuit breaker how it went
async function tryLocal(run: Run, a: Attempt) {
  const { deps } = run;
  const refused = deps.acquire(a.serverId!);
  if (refused) return { refused };
  try {
    const outcome = await tryAttempt(run, a, run.p.snapshot.global.localRetries);
    if ('result' in outcome) deps.reportLocal(a.serverId!, true);
    // A busy server isn't failing, and a simulated failure isn't the server's
    else if (!outcome.failure.busy && outcome.failure.category !== 'simulated') {
      deps.reportLocal(a.serverId!, false, outcome.failure.category);
    }
    return { outcome };
  } finally {
    deps.release(a.serverId!);
  }
}

async function reserve(run: Run, a: Attempt): Promise<void> {
  const budget = run.p.snapshot.budget;
  if (budget.action !== 'block' || (budget.dailyUsd === null && budget.monthlyUsd === null)) return;
  const amount = reservationFor(run.price(a.model), estimateTokens(run.inputText), run.p.config.maxOutputTokens);
  const verdict = await run.deps.reserveBudget(run.requestId, run.recorder, budget, amount);
  if (!verdict.ok) throw new AiGatewayError('budgetExceeded', run.requestId, verdict.period);
}

export async function generate<T = unknown>(request: GatewayRequest, deps: EngineDeps): Promise<GatewayResult<T>> {
  await deps.assertOn();
  const inputText = (deps.messagesText ?? messagesText)(request.messages);
  const p = await plan(request, deps, estimateTokens(inputText));
  const run = new Run(request, deps, p, inputText, false);
  const { local, cloud } = attemptsFor(run, deps);
  let reason: RouteReason = p.route.target === 'local' ? 'local' : p.route.reason;

  const succeed = (outcome: { result: ProviderResult; parsed: unknown; record: AttemptRecord }) => {
    run.finish('completed', outcome.record, outcome.record.isFallback ? outcome.record.routeReason : null, null, null);
    if (deps.addUsage && outcome.record.usage) deps.addUsage(outcome.record.usage, outcome.record.actualModel ?? outcome.record.requestedModel);
    const r = outcome.result;
    const message =
      r.raw ??
      new AIMessage({
        content: r.text,
        response_metadata: { model_name: outcome.record.actualModel ?? outcome.record.requestedModel },
        usage_metadata: outcome.record.usage
          ? {
              input_tokens: outcome.record.usage.input,
              output_tokens: outcome.record.usage.output,
              total_tokens: outcome.record.usage.input + outcome.record.usage.output,
            }
          : undefined,
      });
    return {
      requestId: run.requestId,
      text: r.text,
      parsed: outcome.parsed as T | undefined,
      message,
      provider: outcome.record.provider,
      location: outcome.record.location,
      model: outcome.record.actualModel ?? outcome.record.requestedModel,
      usage: outcome.record.usage,
      usageEstimated: outcome.record.usageEstimated,
      costUsd: run.costUsd,
      avoidedUsd: run.avoidedUsd,
      latencyMs: Math.round(deps.now() - run.started),
      attempts: run.attempts,
      fallback: outcome.record.isFallback,
      fallbackReason: outcome.record.isFallback ? outcome.record.routeReason : null,
    } satisfies GatewayResult<T>;
  };

  try {
    if (local) {
      const tried = await tryLocal(run, local);
      if ('refused' in tried && tried.refused) reason = tried.refused;
      else if (tried.outcome && 'result' in tried.outcome) return succeed(tried.outcome);
      else if (tried.outcome) reason = localReason(tried.outcome.failure);
    }
    if (!cloudAllowed(run)) {
      run.finish('failed', run.attempts.at(-1) ?? null, null, reason, null);
      throw new AiGatewayError('localUnavailable', run.requestId, reason);
    }
    let lastFailure: ErrorClass | null = null;
    for (const a of cloud(reason)) {
      await reserve(run, a);
      const outcome = await tryAttempt(run, a, run.p.snapshot.global.cloudRetries);
      if ('result' in outcome) return succeed(outcome);
      lastFailure = outcome.failure;
      if (run.remaining() <= 0) break;
    }
    run.finish('failed', run.attempts.at(-1) ?? null, FALLBACK_REASONS.has(reason) ? reason : null, lastFailure?.category ?? 'error', null);
    throw new AiGatewayError('allFailed', run.requestId, lastFailure?.category ?? null);
  } catch (error) {
    if (error instanceof AiGatewayError) {
      if (error.code === 'budgetExceeded') run.finish('refused', run.attempts.at(-1) ?? null, null, 'budget', null);
      if (error.code === 'canceled') run.finish('canceled', run.attempts.at(-1) ?? null, null, 'callerAborted', null);
      throw error;
    }
    run.finish('failed', run.attempts.at(-1) ?? null, null, 'internal', null);
    throw error;
  }
}

// ---- Streaming ----

// Streams a text answer. Falls back (local to cloud, cloud to its fallback model, retries) only until the first
// token; once text has been yielded, a failure ends the stream with AiGatewayError('streamInterrupted').
export async function* stream(request: GatewayRequest, deps: EngineDeps): AsyncGenerator<StreamChunk, GatewayResult<string>, void> {
  if (request.output.kind !== 'text') throw new Error('Only text answers can be streamed');
  await deps.assertOn();
  const inputText = (deps.messagesText ?? messagesText)(request.messages);
  const p = await plan(request, deps, estimateTokens(inputText));
  const run = new Run(request, deps, p, inputText, true);
  const { local, cloud } = attemptsFor(run, deps);
  let reason: RouteReason = p.route.target === 'local' ? 'local' : p.route.reason;

  // One attempt: null when it failed before its first token (the next may try), else it streams to the end
  async function* one(a: Attempt): AsyncGenerator<StreamChunk, { record: AttemptRecord; text: string } | { failure: ErrorClass }, void> {
    const remaining = run.remaining();
    if (remaining <= 0) return { failure: { status: 'timedOut', category: 'requestTimeout', retryable: false, busy: false } };
    const timeoutMs = Math.min(a.timeoutMs, remaining);
    const startedAt = new Date(deps.now());
    const started = deps.now();
    const s = attemptSignal(request.signal, timeoutMs);
    let delivered = '';
    let ttftMs: number | null = null;
    let usage: TokenUsage | null = null;
    let actualModel: string | null = null;
    try {
      if (a.location === 'local' && request.force?.simulateLocalFailure) {
        throw Object.assign(new Error('Simulated local failure (Admin test)'), { name: 'SimulatedFailure' });
      }
      for await (const chunk of a.provider.stream(run.call(a, s.signal, timeoutMs))) {
        if (chunk.usage) usage = chunk.usage;
        if (chunk.actualModel) actualModel = chunk.actualModel;
        if (!chunk.text) continue;
        if (ttftMs === null) ttftMs = Math.round(deps.now() - started);
        delivered += chunk.text;
        yield { text: chunk.text };
      }
      if (!delivered.trim()) throw new InvalidOutputError('empty');
      const billed = run.usageOf({ usage }, delivered);
      const record = run.record(a, 'completed', {
        startedAt,
        latencyMs: Math.round(deps.now() - started),
        ttftMs,
        usage: billed.usage,
        usageEstimated: billed.estimated,
        actualModel,
      });
      return { record, text: delivered };
    } catch (error) {
      const failure = classifyError(error, s.timedOut(), Boolean(request.signal?.aborted));
      const latencyMs = Math.round(deps.now() - started);
      if (delivered) {
        // Part of the answer reached the caller: no fallback, so nothing is said twice. What was generated is billed.
        const billed = run.usageOf({ usage }, delivered);
        run.record(a, 'interrupted', {
          startedAt,
          latencyMs,
          ttftMs,
          usage: billed.usage,
          usageEstimated: true,
          actualModel,
          errorCategory: failure.category,
          errorMessage: shortMessage(error),
        });
        run.finish(failure.category === 'callerAborted' ? 'canceled' : 'interrupted', run.attempts.at(-1)!, null, failure.category, ttftMs);
        throw new AiGatewayError(failure.category === 'callerAborted' ? 'canceled' : 'streamInterrupted', run.requestId, failure.category, delivered, error);
      }
      run.record(a, failure.status, { startedAt, latencyMs, errorCategory: failure.category, errorMessage: shortMessage(error) });
      if (failure.category === 'callerAborted') {
        run.finish('canceled', run.attempts.at(-1)!, null, 'callerAborted', null);
        throw new AiGatewayError('canceled', run.requestId, null, '', error);
      }
      return { failure };
    } finally {
      s.done();
    }
  }

  const done = (outcome: { record: AttemptRecord; text: string }): GatewayResult<string> => {
    run.finish('completed', outcome.record, outcome.record.isFallback ? outcome.record.routeReason : null, null, outcome.record.ttftMs);
    if (deps.addUsage && outcome.record.usage) deps.addUsage(outcome.record.usage, outcome.record.actualModel ?? outcome.record.requestedModel);
    return {
      requestId: run.requestId,
      text: outcome.text,
      parsed: undefined,
      message: null,
      provider: outcome.record.provider,
      location: outcome.record.location,
      model: outcome.record.actualModel ?? outcome.record.requestedModel,
      usage: outcome.record.usage,
      usageEstimated: outcome.record.usageEstimated,
      costUsd: run.costUsd,
      avoidedUsd: run.avoidedUsd,
      latencyMs: Math.round(deps.now() - run.started),
      attempts: run.attempts,
      fallback: outcome.record.isFallback,
      fallbackReason: outcome.record.isFallback ? outcome.record.routeReason : null,
    };
  };

  try {
    if (local) {
      const refused = deps.acquire(local.serverId!);
      if (refused) reason = refused;
      else {
        let ok = false;
        let failure: ErrorClass | null = null;
        try {
          const outcome = yield* one(local);
          if ('record' in outcome) {
            ok = true;
            deps.reportLocal(local.serverId!, true);
            return done(outcome);
          }
          failure = outcome.failure;
        } catch (error) {
          if (!ok && !(error instanceof AiGatewayError && error.code === 'canceled')) deps.reportLocal(local.serverId!, false, 'interrupted');
          throw error;
        } finally {
          deps.release(local.serverId!);
        }
        if (failure && !failure.busy && failure.category !== 'simulated') deps.reportLocal(local.serverId!, false, failure.category);
        if (failure) reason = localReason(failure);
      }
    }
    if (!cloudAllowed(run)) {
      run.finish('failed', run.attempts.at(-1) ?? null, null, reason, null);
      throw new AiGatewayError('localUnavailable', run.requestId, reason);
    }
    let lastFailure: ErrorClass | null = null;
    for (const a of cloud(reason)) {
      await reserve(run, a);
      for (let i = 0; i <= run.p.snapshot.global.cloudRetries; i++) {
        const outcome = yield* one(a);
        if ('record' in outcome) return done(outcome);
        lastFailure = outcome.failure;
        if (!outcome.failure.retryable || run.remaining() <= 0) break;
        if (i < run.p.snapshot.global.cloudRetries) await deps.sleep(Math.min(run.p.snapshot.global.retryBackoffMs * 2 ** i, Math.max(0, run.remaining())));
      }
      if (run.remaining() <= 0) break;
    }
    run.finish('failed', run.attempts.at(-1) ?? null, FALLBACK_REASONS.has(reason) ? reason : null, lastFailure?.category ?? 'error', null);
    throw new AiGatewayError('allFailed', run.requestId, lastFailure?.category ?? null);
  } catch (error) {
    if (error instanceof AiGatewayError && error.code === 'budgetExceeded') run.finish('refused', run.attempts.at(-1) ?? null, null, 'budget', null);
    throw error;
  }
}
