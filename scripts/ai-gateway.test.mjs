// The AI Gateway (docs/ai-gateway.md): npm run test:ai-gateway. No database, no Mac and no paid API: the engine runs
// on fake providers and a fake recorder, and the Mac's gateway (local-ai/gateway.ts) runs for real on this computer
// against stand-ins for Ollama, RacingCoach's gateway and the website's heartbeat route.
//
// Numbered as in the requirements: 1 local online, 2 offline, 3 model missing, 4 overloaded, 5 local timeout,
// 6 Local Only, 7 Cloud Only, 8 recovery, 9 invalid structured output, 10 tokens and cost, 11 attempt logging,
// 12 budget, 13 feature overrides, 14 Admin authorization, 15 streaming interruption, 16 RacingCoach + TalkNinja on
// one Mac, 17 multilingual conversation and lesson generation through the features' LangChain chains.

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { ChatPromptTemplate, MessagesPlaceholder } from '@langchain/core/prompts';
import {
  DEFAULT_FEATURE_SETTINGS,
  DEFAULT_LOCAL_MODELS,
  defaultBudget,
  defaultGlobalSettings,
  effectiveFeatureConfig,
  localModelProblem,
  parseFeatureSettings,
  parseGlobalSettings,
  settingsProblem,
} from '../src/lib/aiGateway/config.ts';
import { avoidedCostOf, budgetAllows, budgetCheck, costOf, defaultPriceCatalog, localCostOf, projectMonth, reservationFor } from '../src/lib/aiGateway/costs.ts';
import { classifyError, extractJson, generate, stream } from '../src/lib/aiGateway/engine.ts';
import { AiGatewayError } from '../src/lib/aiGateway/errors.ts';
import { parseSse, validGatewayUrl } from '../src/lib/aiGateway/providers/local.ts';
import { closedCircuit, decideRoute, serverStatus } from '../src/lib/aiGateway/routing.ts';
import { canonical, NonceCache, signRequest, verifyRequest } from '../src/lib/aiGateway/signing.ts';
import { acquireLocalSlot, configureLimits, liveServer, recordHeartbeat, releaseLocalSlot, reportLocalResult, resetGatewayState } from '../src/lib/aiGateway/state.ts';
import { GatewayChatModel, gatewayStructuredModel } from '../src/lib/aiGateway/langchain.ts';
import { setGatewayDepsForTests } from '../src/lib/aiGateway/runtime.ts';
import { localCapacity, SlotQueue } from '../local-ai/capacity.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// ---- Fakes ----

function heartbeat(overrides = {}) {
  return {
    serverId: 'mac',
    serverName: 'Mac',
    gatewayUrl: 'https://ai.example.com',
    sentAt: Date.now(),
    startedAt: Date.now() - 60_000,
    agentVersion: '1.0.0',
    ollamaVersion: '0.12.0',
    runtime: 'ok',
    installedModels: ['qwen3:8b', 'gpt-oss:20b'],
    loadedModels: ['qwen3:8b'],
    activeRequests: 0,
    queueDepth: 0,
    maxConcurrency: 2,
    maxQueue: 4,
    sharedActive: null,
    sharedMaxConcurrency: null,
    avgLatencyMs: null,
    lastSuccessAt: null,
    completed: 0,
    failed: 0,
    cpuLoad: null,
    gpuUtilization: null,
    freeMemoryBytes: null,
    totalMemoryBytes: null,
    accepting: true,
    developmentMode: false,
    ...overrides,
  };
}

// A provider whose every call is decided by `behave(call, n)`: return a result, or throw
function fakeProvider(name, location, behave) {
  const calls = [];
  return {
    name,
    location,
    calls,
    async generate(call) {
      calls.push(call);
      return behave(call, calls.length);
    },
    async *stream(call) {
      calls.push(call);
      yield* behave(call, calls.length);
    },
  };
}

const ok = (text, model, usage = { input: 100, cachedInput: 0, output: 20 }) => ({ text, actualModel: model, usage });

function fakeRecorder(log) {
  return () => {
    const entry = { start: null, attempts: [], finish: null };
    log.push(entry);
    return {
      begin: (s) => (entry.start = s),
      attempt: (a) => entry.attempts.push(a),
      finish: (f) => {
        assert.equal(entry.finish, null, 'a request is finished once');
        entry.finish = f;
      },
      flush: async () => {},
    };
  };
}

// The engine's dependencies, all fake, with the real in-memory server state (state.ts)
function harness(options = {}) {
  resetGatewayState();
  const clock = { now: 1_000_000 };
  const global = { ...defaultGlobalSettings(), ...(options.global ?? {}) };
  const feature = { ...DEFAULT_FEATURE_SETTINGS.translate, routing: 'inherit', ...(options.feature ?? {}) };
  configureLimits({ maxConcurrent: global.maxConcurrentLocal, maxQueue: global.maxLocalQueue, circuitOpenMs: global.circuitOpenMs, circuitFailures: global.circuitFailures });
  const servers = options.servers ?? [{ id: 'mac', enabled: true }];
  const online = options.online ?? true;
  if (online) for (const s of servers) recordHeartbeat(heartbeat({ serverId: s.id, ...(options.heartbeat ?? {}) }), clock.now);
  const local = options.local ?? fakeProvider('Ollama', 'local', (call) => ok(options.localText ?? '{"translation":"Xin chÃ o"}', call.model));
  const cloud = options.cloud ?? fakeProvider('OpenAI', 'cloud', (call) => ok(options.cloudText ?? '{"translation":"Xin chÃ o (cloud)"}', call.model));
  const logs = [];
  const reserved = [];
  const deps = {
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    assertOn: async () => {},
    snapshot: async () => ({
      global,
      feature,
      localModels: options.localModels ?? DEFAULT_LOCAL_MODELS,
      servers: servers.map((s) => {
        const live = liveServer(s.id);
        return { id: s.id, enabled: s.enabled, heartbeat: live.heartbeat, receivedAt: live.receivedAt, inFlight: live.inFlight, circuit: live.circuit };
      }),
      prices: new Map(defaultPriceCatalog().map((p) => [p.model, p])),
      budget: options.budget ?? defaultBudget(),
      aiModelControl: 'gpt-4o',
    }),
    localProvider: () => local,
    cloudProvider: () => cloud,
    acquire: (id) => acquireLocalSlot(id, clock.now),
    release: (id) => releaseLocalSlot(id),
    reportLocal: (id, good, error) => reportLocalResult(id, good, clock.now, error),
    recorder: fakeRecorder(logs),
    reserveBudget: options.reserveBudget ?? (async (requestId, _recorder, _budget, amount) => (reserved.push({ requestId, amount }), { ok: true })),
    addUsage: () => {},
  };
  return { deps, local, cloud, logs, clock, reserved, global };
}

const Translation = z.object({ translation: z.string() });
const request = (overrides = {}) => ({
  feature: 'translate',
  messages: [new SystemMessage('Translate from English to Vietnamese.'), new HumanMessage('Hello')],
  output: { kind: 'json', schema: Translation, name: 'translate' },
  temperature: 0,
  context: { userId: 7, category: 'User', languages: ['English', 'Vietnamese'], source: 'app' },
  ...overrides,
});

// ---- 1-9, 11: routing and fallback ----

describe('routing and fallback', () => {
  beforeEach(() => resetGatewayState());

  test('1. local server online: the local model answers, and the cloud is never called', async () => {
    const h = harness();
    const result = await generate(request(), h.deps);
    assert.equal(result.location, 'local');
    assert.equal(result.model, 'qwen3:8b');
    assert.deepEqual(result.parsed, { translation: 'Xin chÃ o' });
    assert.equal(h.cloud.calls.length, 0);
    assert.equal(result.fallback, false);
    assert.equal(h.logs[0].finish.location, 'local');
    assert.ok(result.avoidedUsd > 0, 'a local answer avoided a cloud cost');
    assert.equal(result.costUsd, 0);
  });

  test('2. local server offline (stale heartbeat): the cloud answers as a fallback', async () => {
    const h = harness();
    h.clock.now += 31_000; // past the 30 s offline threshold
    const result = await generate(request(), h.deps);
    assert.equal(result.location, 'cloud');
    assert.equal(h.local.calls.length, 0);
    assert.equal(result.fallback, true);
    assert.equal(result.fallbackReason, 'localOffline');
    const h2 = harness({ online: false });
    assert.equal((await generate(request(), h2.deps)).fallbackReason, 'localOffline');
  });

  test('3. local model not installed: the compatible cloud model is used', async () => {
    const h = harness({ heartbeat: { installedModels: ['llama3:8b'] } });
    const result = await generate(request(), h.deps);
    assert.equal(result.location, 'cloud');
    assert.equal(result.model, 'gpt-4o');
    assert.equal(result.fallbackReason, 'modelUnavailable');
  });

  test('3b. a local model without the language or capability is never sent the request', async () => {
    const h = harness({ global: { preferredLocalModel: 'gpt-oss:20b' } });
    const result = await generate(request(), h.deps); // Vietnamese: GPT-OSS isn't trusted with it
    assert.equal(result.fallbackReason, 'modelIncompatible');
    assert.equal(h.local.calls.length, 0);
    assert.equal(localModelProblem(DEFAULT_LOCAL_MODELS[0], ['structuredOutput'], ['Irish']), 'modelIncompatible');
    assert.equal(localModelProblem(DEFAULT_LOCAL_MODELS[0], ['structuredOutput'], ['Spanish']), null);
    assert.equal(localModelProblem({ ...DEFAULT_LOCAL_MODELS[0], enabled: false }, [], []), 'modelDisabled');
  });

  test('4. local server overloaded: its full queue, or its local_busy answer, sends the request to the cloud', async () => {
    const full = harness({ heartbeat: { queueDepth: 4, maxQueue: 4 } });
    assert.equal((await generate(request(), full.deps)).fallbackReason, 'localBusy');

    const busy = fakeProvider('Ollama', 'local', () => {
      throw Object.assign(new Error('All local slots and queue places are in use'), { status: 503, type: 'local_busy' });
    });
    const h = harness({ local: busy });
    const result = await generate(request(), h.deps);
    assert.equal(result.fallbackReason, 'localBusy');
    assert.equal(liveServer('mac').circuit.failures, 0, 'busy is not a failure for the circuit breaker');

    // This web server's own requests fill every slot and queue place
    const h3 = harness({ global: { maxConcurrentLocal: 1, maxLocalQueue: 0 } });
    assert.equal(acquireLocalSlot('mac', h3.clock.now), null);
    assert.equal((await generate(request(), h3.deps)).fallbackReason, 'localQueueFull');
  });

  test('5. local timeout: the cloud answers within the request', async () => {
    const slow = fakeProvider('Ollama', 'local', (call) =>
      new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(call.signal.reason)))
    );
    const h = harness({ local: slow, global: { localTimeoutMs: 5_000 } });
    // A real timer: shorten it for the test by aborting through the fake clock's scale
    h.deps.snapshot = ((orig) => async (...a) => ({ ...(await orig(...a)), global: { ...h.global, localTimeoutMs: 5_000 } }))(h.deps.snapshot);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 20), ...rest);
    try {
      const result = await generate(request(), h.deps);
      assert.equal(result.location, 'cloud');
      assert.equal(result.fallbackReason, 'localTimeout');
      assert.equal(h.logs[0].attempts[0].status, 'timedOut');
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test('6. Local Only: no cloud request is ever made, and the learner gets a graceful error', async () => {
    const h = harness({ global: { routingMode: 'localOnly' }, online: false });
    await assert.rejects(generate(request(), h.deps), (e) => e instanceof AiGatewayError && e.code === 'localUnavailable' && !/ollama|openai|local/i.test(e.userMessage));
    assert.equal(h.cloud.calls.length, 0);

    const failing = fakeProvider('Ollama', 'local', () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    });
    const h2 = harness({ global: { routingMode: 'localOnly' }, local: failing });
    await assert.rejects(generate(request(), h2.deps), /localUnavailable/);
    assert.equal(h2.cloud.calls.length, 0);
    assert.equal(h2.logs[0].finish.status, 'failed');
  });

  test('7. Cloud Only: the local server is bypassed even when healthy', async () => {
    const h = harness({ global: { routingMode: 'cloudOnly' } });
    const result = await generate(request(), h.deps);
    assert.equal(result.location, 'cloud');
    assert.equal(h.local.calls.length, 0);
    assert.equal(result.fallback, false);
    assert.equal(h.logs[0].attempts[0].routeReason, 'cloudOnlyMode');
  });

  test('8. recovery: the circuit opens after repeated failures, tests the server after the wait, and local resumes', async () => {
    let healthy = false;
    const local = fakeProvider('Ollama', 'local', (call) => {
      if (!healthy) throw Object.assign(new Error('fetch failed'), {});
      return ok('{"translation":"local again"}', call.model);
    });
    const h = harness({ local, global: { circuitFailures: 3, circuitOpenMs: 60_000, localRetries: 0 } });
    for (let i = 0; i < 3; i++) assert.equal((await generate(request(), h.deps)).location, 'cloud');
    assert.equal(liveServer('mac').circuit.status, 'open');
    // While open, local isn't tried at all
    const before = local.calls.length;
    assert.equal((await generate(request(), h.deps)).fallbackReason, 'circuitOpen');
    assert.equal(local.calls.length, before);
    // The Mac comes back; after the open period one trial request goes local and closes the circuit
    healthy = true;
    h.clock.now += 60_000;
    recordHeartbeat(heartbeat(), h.clock.now);
    const trial = await generate(request(), h.deps);
    assert.equal(trial.location, 'local');
    assert.equal(liveServer('mac').circuit.status, 'closed');
    assert.equal((await generate(request(), h.deps)).location, 'local');
  });

  test('8b. a stopped Mac goes offline after its last heartbeat, and is used again on its next one', async () => {
    const h = harness();
    recordHeartbeat(heartbeat({ accepting: false }), h.clock.now); // Ctrl+C sends a last "not accepting"
    assert.equal((await generate(request(), h.deps)).fallbackReason, 'localNotAccepting');
    recordHeartbeat(heartbeat(), h.clock.now);
    assert.equal((await generate(request(), h.deps)).location, 'local');
  });

  test('9. invalid structured output: safe repairs are accepted, anything else falls back to the cloud', async () => {
    const fenced = harness({ localText: '<think>hmm</think>\n```json\n{"translation":"Xin chÃ o"}\n```' });
    const repaired = await generate(request(), fenced.deps);
    assert.equal(repaired.location, 'local');
    assert.deepEqual(repaired.parsed, { translation: 'Xin chÃ o' });

    const wrongShape = harness({ localText: '{"words":["Xin","chÃ o"]}' });
    const result = await generate(request(), wrongShape.deps);
    assert.equal(result.location, 'cloud');
    assert.equal(result.fallbackReason, 'localInvalidOutput');
    assert.equal(wrongShape.logs[0].attempts[0].errorCategory, 'invalidOutput');
    assert.equal(liveServer('mac').circuit.failures, 1, 'an unusable answer counts against the circuit');

    const prose = harness({ localText: 'Sure! The translation is Xin chÃ o.', global: { repairStructuredOutput: true } });
    assert.equal((await generate(request(), prose.deps)).fallbackReason, 'localInvalidOutput');
    assert.throws(() => extractJson('```json\n{"a":1}\n```', false));
    assert.deepEqual(extractJson('```json\n{"a":1}\n```', true), { a: 1 });
  });

  test('11. every provider attempt is logged under one request ID: a failed local attempt, then the cloud', async () => {
    const local = fakeProvider('Ollama', 'local', () => {
      throw Object.assign(new Error('Internal'), { status: 500 });
    });
    let cloudCalls = 0;
    const cloud = fakeProvider('OpenAI', 'cloud', (call) => {
      cloudCalls++;
      if (cloudCalls === 1) throw Object.assign(new Error('Overloaded'), { status: 503 });
      return ok('{"translation":"ok"}', call.model);
    });
    const h = harness({ local, cloud, global: { cloudRetries: 1, retryBackoffMs: 200 } });
    const result = await generate(request(), h.deps);
    const [entry] = h.logs;
    assert.equal(entry.attempts.length, 3);
    assert.deepEqual(entry.attempts.map((a) => [a.attempt, a.location, a.status]), [
      [1, 'local', 'failed'],
      [2, 'cloud', 'failed'],
      [3, 'cloud', 'completed'],
    ]);
    assert.equal(entry.attempts[1].routeReason, 'localFailed');
    assert.ok(entry.attempts.every((a, i) => i === 0 || a.isFallback));
    assert.equal(entry.finish.attempts, 3);
    assert.equal(entry.finish.fallback, true);
    assert.equal(result.requestId, entry.start.requestId);
    assert.equal(new Set(h.reserved.map((r) => r.requestId)).size, 0, 'no budget: nothing reserved');
  });

  test('retries stop at their limit and use exponential backoff; 4xx errors are not retried', async () => {
    const cloud = fakeProvider('OpenAI', 'cloud', () => {
      throw Object.assign(new Error('Service unavailable'), { status: 503 });
    });
    const h = harness({ cloud, global: { routingMode: 'cloudOnly', cloudRetries: 2, retryBackoffMs: 500 } });
    const start = h.clock.now;
    await assert.rejects(generate(request(), h.deps), (e) => e.code === 'allFailed');
    assert.equal(cloud.calls.length, 3);
    assert.equal(h.clock.now - start, 500 + 1000, 'waits 500 ms, then 1,000 ms');

    const bad = fakeProvider('OpenAI', 'cloud', () => {
      throw Object.assign(new Error('Bad request'), { status: 400 });
    });
    const h2 = harness({ cloud: bad, global: { routingMode: 'cloudOnly', cloudRetries: 3 } });
    await assert.rejects(generate(request(), h2.deps));
    assert.equal(bad.calls.length, 1);
  });

  test('a caller that gives up gets no fallback and no retry', async () => {
    const controller = new AbortController();
    const local = fakeProvider('Ollama', 'local', () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const h = harness({ local });
    await assert.rejects(generate(request({ signal: controller.signal }), h.deps), (e) => e.code === 'canceled');
    assert.equal(h.cloud.calls.length, 0);
    assert.equal(h.logs[0].finish.status, 'canceled');
    assert.equal(liveServer('mac').circuit.failures, 0);
  });

  test('the cloud fallback model takes over when the primary cloud model fails', async () => {
    const calls = [];
    const providers = {
      'gpt-4o': fakeProvider('OpenAI', 'cloud', () => {
        throw Object.assign(new Error('down'), { status: 500 });
      }),
      'gpt-6-luna': fakeProvider('OpenAI', 'cloud', (call) => ok('{"translation":"mini"}', call.model)),
    };
    const h = harness({ global: { routingMode: 'cloudOnly', cloudRetries: 0, cloudFallbackModel: 'gpt-6-luna' } });
    h.deps.cloudProvider = (model) => (calls.push(model), providers[model]);
    const result = await generate(request(), h.deps);
    assert.equal(result.model, 'gpt-6-luna');
    assert.equal(result.fallbackReason, 'cloudFailed');
  });
});

// ---- 10: tokens and costs ----

describe('10. tokens and costs', () => {
  const prices = new Map(defaultPriceCatalog().map((p) => [p.model, p]));

  test('cloud cost: uncached input, cached input and output at their own rates', () => {
    const gpt4o = prices.get('gpt-4o'); // 2.50 / 1.25 / 10.00 per million
    assert.equal(costOf({ input: 1_000_000, cachedInput: 0, output: 0 }, gpt4o), 2.5);
    assert.equal(costOf({ input: 1_000, cachedInput: 400, output: 500 }, gpt4o), (600 * 2.5 + 400 * 1.25 + 500 * 10) / 1e6);
    assert.equal(costOf({ input: 0, cachedInput: 0, output: 0 }, gpt4o), 0);
  });

  test('local calls cost nothing at the provider; savings are the cloud price of the same tokens (an estimate)', () => {
    assert.equal(localCostOf({ input: 1000, cachedInput: 0, output: 1000 }, 0), 0);
    assert.equal(localCostOf({ input: 1000, cachedInput: 0, output: 1000 }, 0.5), 0.001);
    assert.equal(avoidedCostOf({ input: 1000, cachedInput: 900, output: 100 }, prices.get('gpt-4o')), (1000 * 2.5 + 100 * 10) / 1e6, 'no cache discount assumed');
  });

  test('a request is charged once: failed attempts without usage cost nothing, billable ones count, and savings only on success', async () => {
    const local = fakeProvider('Ollama', 'local', (call) => ok('not json', call.model, { input: 500, cachedInput: 0, output: 50 }));
    const cloud = fakeProvider('OpenAI', 'cloud', (call) => ok('{"translation":"x"}', call.model, { input: 1000, cachedInput: 0, output: 100 }));
    resetGatewayState();
    const h = harness({ local, cloud });
    const result = await generate(request(), h.deps);
    const expected = costOf({ input: 1000, cachedInput: 0, output: 100 }, prices.get('gpt-4o'));
    assert.equal(result.costUsd, expected);
    assert.equal(result.avoidedUsd, 0, 'the local answer was thrown away, so nothing was avoided');
    assert.equal(h.logs[0].finish.costUsd, expected);
    assert.deepEqual(h.logs[0].attempts.map((a) => a.price?.model ?? null), ['gpt-4o', 'gpt-4o'], 'each attempt keeps its price snapshot');
  });

  test('missing usage is estimated and labelled so', async () => {
    resetGatewayState();
    const cloud = fakeProvider('OpenAI', 'cloud', (call) => ({ text: '{"translation":"x"}', actualModel: call.model, usage: null }));
    const h = harness({ cloud, global: { routingMode: 'cloudOnly' } });
    const result = await generate(request(), h.deps);
    assert.equal(result.usageEstimated, true);
    assert.ok(result.usage.input > 0);
    assert.equal(h.logs[0].finish.usageEstimated, true);
  });

  test('reservations, budget checks and projections', () => {
    assert.equal(reservationFor(prices.get('gpt-4o'), 1000, 500), (1000 * 2.5 + 500 * 10) / 1e6);
    assert.equal(reservationFor(null, 1000, 500), 0);
    const check = budgetCheck('day', 10, 7.6, [50, 75, 90, 100]);
    assert.deepEqual(check.crossed, [50, 75]);
    assert.equal(check.exceeded, false);
    assert.equal(budgetCheck('month', null, 5, [50]), null);
    assert.equal(budgetAllows(10, 9.99, 0.02), false);
    assert.equal(budgetAllows(10, 9.0, 0.5), true);
    assert.equal(budgetAllows(0, 0, 0.0001), false, 'a zero budget allows no cloud request');
    assert.equal(projectMonth(10, new Date(Date.UTC(2026, 10, 16))), 20, 'half of November gone: double it');
  });
});

// ---- 12: budget ----

describe('12. cloud budget enforcement', () => {
  test('a blocking budget refuses the cloud attempt (no paid call) with a graceful message', async () => {
    resetGatewayState();
    const h = harness({
      online: false,
      budget: { dailyUsd: 1, monthlyUsd: null, thresholds: [50, 100], action: 'block' },
      reserveBudget: async () => ({ ok: false, period: 'day' }),
    });
    await assert.rejects(generate(request(), h.deps), (e) => e.code === 'budgetExceeded' && /later/.test(e.userMessage));
    assert.equal(h.cloud.calls.length, 0);
    assert.equal(h.logs[0].finish.status, 'refused');
  });

  test('with the budget used up, requests the local server can take still run there', async () => {
    resetGatewayState();
    const h = harness({ budget: { dailyUsd: 1, monthlyUsd: null, thresholds: [100], action: 'block' }, reserveBudget: async () => ({ ok: false, period: 'day' }) });
    assert.equal((await generate(request(), h.deps)).location, 'local');
  });

  test('a blocking budget reserves each cloud request before calling; a warning budget reserves nothing', async () => {
    resetGatewayState();
    const blocking = harness({ online: false, budget: { dailyUsd: 5, monthlyUsd: 50, thresholds: [100], action: 'block' } });
    await generate(request(), blocking.deps);
    assert.equal(blocking.reserved.length, 1);
    assert.ok(blocking.reserved[0].amount > 0);
    const warning = harness({ online: false, budget: { dailyUsd: 5, monthlyUsd: null, thresholds: [100], action: 'warn' } });
    await generate(request(), warning.deps);
    assert.equal(warning.reserved.length, 0);
  });

  test('the reservation is taken under one site-wide lock and counts requests still running', () => {
    const logging = read('src/lib/aiGateway/logging.ts');
    assert.match(logging, /pg_advisory_xact_lock\(hashtext\('talkninja_ai_budget'\)\)/);
    assert.match(logging, /reserved_cost_usd\) FILTER \(WHERE status = 'running'/);
    assert.match(logging, /reserved_cost_usd = 0/, 'released when the request finishes');
  });
});

// ---- 13: feature overrides ----

describe('13. feature-level routing overrides', () => {
  test('a feature can override the global mode, models, temperature, output cap and timeout', () => {
    const global = { ...defaultGlobalSettings(), routingMode: 'auto', primaryCloudModel: null };
    const inherit = effectiveFeatureConfig('translate', global, DEFAULT_FEATURE_SETTINGS.translate, 'gpt-4o', 0);
    assert.equal(inherit.mode, 'auto');
    assert.equal(inherit.cloudModel, 'gpt-4o', 'AI Model Control decides when nothing overrides it');
    assert.equal(inherit.temperature, 0, 'the codeâ€™s temperature');
    const own = parseFeatureSettings('translate', { routing: 'cloudOnly', cloudModel: 'gpt-4.1-mini', localModel: 'gpt-oss:20b', temperature: 0.3, maxOutputTokens: 800, timeoutMs: 20_000 });
    const overridden = effectiveFeatureConfig('translate', global, own, 'gpt-4o', 0);
    assert.equal(overridden.mode, 'cloudOnly');
    assert.equal(overridden.cloudModel, 'gpt-4.1-mini');
    assert.equal(overridden.localModelId, 'gpt-oss:20b');
    assert.equal(overridden.temperature, 0.3);
    assert.equal(overridden.maxOutputTokens, 800);
    assert.equal(overridden.cloudTimeoutMs, 20_000);
    assert.equal(effectiveFeatureConfig('translate', { ...global, primaryCloudModel: 'gpt-5.4-mini' }, DEFAULT_FEATURE_SETTINGS.translate, 'gpt-4o', 0).cloudModel, 'gpt-5.4-mini');
  });

  test('assessment features stay on the cloud by default while the rest inherit Auto', async () => {
    assert.equal(DEFAULT_FEATURE_SETTINGS.grammarCheck.routing, 'cloudOnly');
    assert.equal(DEFAULT_FEATURE_SETTINGS.readingTest.routing, 'cloudOnly');
    assert.equal(DEFAULT_FEATURE_SETTINGS.friendChat.routing, 'inherit');
    resetGatewayState();
    const h = harness({ feature: { ...DEFAULT_FEATURE_SETTINGS.grammarCheck } });
    assert.equal((await generate(request(), h.deps)).location, 'cloud');
  });

  test('saved settings are parsed defensively: bad values keep their defaults', () => {
    const parsed = parseGlobalSettings({ routingMode: 'everywhere', maxConcurrentLocal: 999, localTimeoutMs: 'x', primaryCloudModel: 'evil-model', preferredLocalModel: '../../etc' });
    assert.equal(parsed.routingMode, 'auto');
    assert.equal(parsed.maxConcurrentLocal, 16);
    assert.equal(parsed.localTimeoutMs, 60_000);
    assert.equal(parsed.primaryCloudModel, null, 'only allowlisted cloud models');
    assert.equal(parsed.preferredLocalModel, 'qwen3:8b');
    assert.match(settingsProblem({ ...defaultGlobalSettings(), heartbeatIntervalMs: 20_000, offlineThresholdMs: 30_000 }), /twice/);
  });
});

// ---- 14: Admin authorization and security guards ----

describe('14. Admin authorization and security (source guards)', () => {
  const routes = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name === 'route.ts') routes.push(rel);
    }
  };
  walk('src/app/api/admin/ai-gateway');

  test('the AI Management routes exist', () => {
    assert.ok(routes.length >= 6, routes.join(', '));
  });

  for (const route of routes) {
    test(`${route}: every method checks the Admin role first and other methods are a 404`, () => {
      const text = read(route);
      const handlers = [...text.matchAll(/export async function (GET|POST|PUT|DELETE|PATCH)\(/g)].map((m) => m[1]);
      assert.ok(handlers.length > 0);
      assert.equal((text.match(/await checkAdminAccess\(\)/g) ?? []).length, handlers.length, 'one checkAdminAccess per handler');
      for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].filter((m) => !handlers.includes(m))) {
        assert.match(text, new RegExp(`export \\{[^}]*adminNotFound as ${method}`), `${method} answers 404`);
      }
      for (const fn of text.split(/export async function /).slice(1)) {
        const body = fn.slice(fn.indexOf('{'));
        assert.ok(body.indexOf('checkAdminAccess()') < (body.search(/await (?!checkAdminAccess)/) === -1 ? Infinity : body.search(/await (?!checkAdminAccess)/)), 'checked before anything else');
      }
    });
  }

  test('the admin page shows AI Management only to Admins (404 for everyone else)', () => {
    const page = read('src/app/admin/page.tsx');
    assert.ok(page.indexOf("if (!user || !isAdmin(user.role)) notFound();") < page.indexOf('<AiManagement'));
  });

  test('no secret or credential reaches the browser', () => {
    for (const file of fs.readdirSync(path.join(ROOT, 'src/components/aiManagement'))) {
      const text = read(`src/components/aiManagement/${file}`);
      assert.doesNotMatch(text, /process\.env/, `${file} reads no server environment`);
    }
    // The status the browser gets says whether each secret is set, never its value
    const status = read('src/lib/aiGateway/admin.ts');
    const literal = status.indexOf('configuration: {\n') >= 0 ? status.indexOf('configuration: {\n') : status.indexOf('configuration: {\r\n');
    const config = status.slice(literal, status.indexOf('cloudProviders: {', literal));
    assert.match(config, /secretSet: Boolean\(/);
    assert.match(config, /cloudflareAccessSet: Boolean\(/);
    assert.doesNotMatch(config, /:\s*process\.env\.(LOCAL_AI_SHARED_SECRET|LOCAL_AI_CF_ACCESS_CLIENT_SECRET)\b/);
  });

  test('normal users cannot choose local inference or skip limits: features take no routing input from requests', () => {
    for (const file of ['src/app/api/translate/route.ts', 'src/app/api/friend/route.ts', 'src/app/api/language/reading-test/route.ts']) {
      const text = read(file);
      assert.doesNotMatch(text, /force|routingMode|localModel/, file);
      assert.match(text, /aiRateLimit\(request, '/, `${file} still goes through aiRateLimit`);
    }
  });

  test('heartbeats need TalkNinjaâ€™s signature; RacingCoachâ€™s signature scheme is refused', () => {
    const secret = 's'.repeat(40);
    const nonces = new NonceCache();
    const parts = { method: 'POST', path: '/api/local-ai/heartbeat', body: '{}' };
    const signed = signRequest(secret, 'heartbeat', parts);
    assert.deepEqual(verifyRequest([secret], 'heartbeat', parts, new Headers(signed), nonces), { ok: true });
    assert.equal(verifyRequest([secret], 'heartbeat', parts, new Headers(signed), nonces).reason, 'replayed');
    assert.equal(verifyRequest([secret], 'inference', parts, new Headers(signRequest(secret, 'heartbeat', parts)), new NonceCache()).reason, 'badSignature');
    // The same secret signed the RacingCoach way
    const ts = String(Date.now());
    const nonce = 'ab'.repeat(16);
    const rc = createHmac('sha256', secret).update(canonical('heartbeat', parts, ts, nonce, 'racingcoach-local-ai-v1')).digest('hex');
    assert.equal(verifyRequest([secret], 'heartbeat', parts, new Headers({ 'x-tn-timestamp': ts, 'x-tn-nonce': nonce, 'x-tn-signature': rc }), new NonceCache()).reason, 'badSignature');
    // Rotation: the previous secret is still accepted
    const old = 'o'.repeat(40);
    assert.deepEqual(verifyRequest([secret, old], 'heartbeat', parts, new Headers(signRequest(old, 'heartbeat', parts)), new NonceCache()), { ok: true });
    const route = read('src/app/api/local-ai/heartbeat/route.ts');
    assert.ok(route.indexOf('verifyRequest(') < route.indexOf('registerFromHeartbeat('), 'registers only after the signature');
    assert.match(route, /MAX_BODY = 16 \* 1024/);
    assert.match(route, /heartbeatTooSoon/);
  });

  test('gateway URLs: https to a public host name in production (no SSRF to internal addresses)', () => {
    assert.equal(validGatewayUrl('https://ai.talkninja.app', true, ''), 'https://ai.talkninja.app');
    for (const bad of ['http://ai.talkninja.app', 'https://10.0.0.5', 'https://169.254.169.254', 'https://localhost', 'https://[::1]', 'https://ai.talkninja.app/path', 'https://user:pw@ai.talkninja.app', 'https://metadata.internal', 'file:///etc/passwd']) {
      assert.equal(validGatewayUrl(bad, true, ''), null, bad);
    }
    assert.equal(validGatewayUrl('http://127.0.0.1:8788', false, ''), 'http://127.0.0.1:8788', 'while developing');
    assert.equal(validGatewayUrl('https://other.example.com', true, 'ai.talkninja.app'), null, 'LOCAL_AI_ALLOWED_HOSTS');
    assert.match(read('src/lib/aiGateway/providers/local.ts'), /redirect: 'error'/);
  });

  test('request logs never store prompts, answers or keys', () => {
    const schema = read('src/lib/aiGateway/schema.ts');
    assert.doesNotMatch(schema, /\b(prompt|content|messages|answer|api_key|ip_address)\b\s+(TEXT|JSONB)/i);
  });
});

// ---- 15: streaming ----

describe('15. streaming', () => {
  async function collect(gen) {
    const chunks = [];
    let next;
    while (!(next = await gen.next()).done) chunks.push(next.value.text);
    return { chunks, result: next.value };
  }

  test('a stream that fails before its first token falls back to the cloud transparently', async () => {
    resetGatewayState();
    const local = fakeProvider('Ollama', 'local', async function* () {
      throw Object.assign(new Error('fetch failed'), {});
    });
    const cloud = fakeProvider('OpenAI', 'cloud', async function* (call) {
      yield { text: 'Xin ' };
      yield { text: 'chÃ o!', usage: { input: 50, cachedInput: 0, output: 5 }, actualModel: call.model };
    });
    const h = harness({ local, cloud });
    const { chunks, result } = await collect(stream(request({ output: { kind: 'text' } }), h.deps));
    assert.deepEqual(chunks, ['Xin ', 'chÃ o!']);
    assert.equal(result.location, 'cloud');
    assert.equal(result.fallbackReason, 'localFailed');
    assert.ok(h.logs[0].attempts[1].ttftMs !== null);
  });

  test('a stream interrupted after partial delivery ends with an error, without a second provider or duplicated text', async () => {
    resetGatewayState();
    const local = fakeProvider('Ollama', 'local', async function* () {
      yield { text: 'Xin ' };
      throw Object.assign(new Error('The local stream ended early'), { status: 502 });
    });
    const h = harness({ local });
    const gen = stream(request({ output: { kind: 'text' } }), h.deps);
    const seen = [];
    await assert.rejects(
      (async () => {
        let n;
        while (!(n = await gen.next()).done) seen.push(n.value.text);
      })(),
      (e) => e instanceof AiGatewayError && e.code === 'streamInterrupted' && e.partialText === 'Xin '
    );
    assert.deepEqual(seen, ['Xin ']);
    assert.equal(h.cloud.calls.length, 0);
    assert.equal(h.logs[0].finish.status, 'interrupted');
    assert.equal(h.logs[0].attempts[0].status, 'interrupted');
  });

  test('SSE parsing drops a leading <think> block and notices a cut stream', async () => {
    const body = (text) => new Response(text).body;
    const events = [
      'data: {"choices":[{"delta":{"content":"<think>plan"}}]}',
      'data: {"choices":[{"delta":{"content":" more</think>Hello"}}]}',
      'data: {"choices":[{"delta":{"content":" there"}}],"model":"qwen3:8b"}',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}',
      'data: [DONE]',
      '',
    ].join('\n');
    const out = [];
    for await (const c of parseSse(body(events))) out.push(c);
    assert.equal(out.map((c) => c.text).join(''), 'Hello there');
    assert.deepEqual(out.at(-1).usage, { input: 12, cachedInput: 0, output: 3 });
    await assert.rejects(async () => {
      for await (const _ of parseSse(body('data: {"choices":[{"delta":{"content":"Hi"}}]}\n'))) void _;
    }, /ended early/);
  });
});

// ---- 16: RacingCoach and TalkNinja on one Mac ----

describe('16. sharing the Mac with RacingCoach', () => {
  test('capacity: TalkNinja takes what RacingCoach leaves, never more than its own limit or the shared ceiling', () => {
    assert.equal(localCapacity({ ownMax: 2, sharedMax: null, peerActive: null, peerReserved: 0 }), 2, 'not sharing');
    assert.equal(localCapacity({ ownMax: 2, sharedMax: 2, peerActive: 0, peerReserved: 1 }), 2, 'RacingCoach idle');
    assert.equal(localCapacity({ ownMax: 2, sharedMax: 2, peerActive: 1, peerReserved: 1 }), 1);
    assert.equal(localCapacity({ ownMax: 2, sharedMax: 2, peerActive: 2, peerReserved: 1 }), 0, 'RacingCoach using everything');
    assert.equal(localCapacity({ ownMax: 2, sharedMax: 2, peerActive: null, peerReserved: 1 }), 1, 'unknown: the fixed split');
    assert.equal(localCapacity({ ownMax: 1, sharedMax: 4, peerActive: 0, peerReserved: 0 }), 1);
  });

  test('the slot queue: bounded, first come first served, and gives up at its deadline', async () => {
    let cap = 1;
    const q = new SlotQueue(() => cap, () => 1);
    assert.equal(await q.acquire(1000), true);
    const waiting = q.acquire(1000);
    assert.equal(await q.acquire(1000), false, 'queue full');
    q.release();
    assert.equal(await waiting, true);
    assert.equal(await q.acquire(10), false, 'waited past its deadline');
    cap = 2;
    q.pump();
    assert.equal(await q.acquire(10), true);
  });

  describe('the Mac gateway end to end (local-ai/gateway.ts with stand-ins for Ollama and RacingCoach)', () => {
    const SECRET = 'talkninja-test-secret-'.padEnd(48, 'x');
    const RC_SECRET = 'racingcoach-test-secret-'.padEnd(48, 'y');
    let gateway;
    let gatewayPort;
    let peerActive = 1;
    let ollamaDelay = 300;
    let running = 0;
    let maxRunning = 0;
    let peerSignatureOk = false;
    const heartbeats = [];
    const servers = [];
    const dir = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.tn-gateway-test-'));

    const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => (servers.push(server), resolve(server.address().port))));
    const bodyOf = (req) => new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => resolve(b));
    });
    const json = (res, status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    const signedFetch = (pathName, init = {}) => {
      const body = init.body ?? '';
      const headers = signRequest(SECRET, 'inference', { method: init.method ?? 'GET', path: pathName, body });
      return fetch(`http://127.0.0.1:${gatewayPort}${pathName}`, { ...init, headers: { 'content-type': 'application/json', ...headers, ...(init.headers ?? {}) } });
    };
    const chat = (model = 'qwen3:8b', stream = false) =>
      signedFetch('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'Hi' }] }) });

    before(async () => {
      const ollamaPort = await listen(
        createServer(async (req, res) => {
          const body = await bodyOf(req);
          if (req.url === '/api/tags') return json(res, 200, { models: [{ model: 'qwen3:8b' }, { model: 'llama3:70b' }] });
          if (req.url === '/api/ps') return json(res, 200, { models: [{ model: 'qwen3:8b' }] });
          if (req.url === '/api/version') return json(res, 200, { version: '0.12.3' });
          if (req.url === '/v1/chat/completions') {
            const request = JSON.parse(body);
            running++;
            maxRunning = Math.max(maxRunning, running);
            await new Promise((r) => setTimeout(r, ollamaDelay));
            running--;
            if (request.stream) {
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.write('data: {"choices":[{"delta":{"content":"Xin "}}]}\n\n');
              res.write('data: {"choices":[{"delta":{"content":"chÃ o"}}],"model":"qwen3:8b"}\n\n');
              return res.end('data: [DONE]\n\n');
            }
            return json(res, 200, { model: request.model, choices: [{ message: { role: 'assistant', content: '<think>x</think>Xin chÃ o' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
          }
          json(res, 404, { error: 'not found' });
        })
      );
      // RacingCoach's gateway /health, checking it was signed the RacingCoach way
      const peerPort = await listen(
        createServer((req, res) => {
          const ts = req.headers['x-rc-timestamp'];
          const nonce = req.headers['x-rc-nonce'];
          const expected = createHmac('sha256', RC_SECRET).update(canonical('inference', { method: 'GET', path: '/health', body: '' }, ts, nonce, 'racingcoach-local-ai-v1')).digest('hex');
          peerSignatureOk = expected === req.headers['x-rc-signature'];
          if (!peerSignatureOk) return json(res, 401, { error: 'unauthorized' });
          json(res, 200, { ok: true, activeRequests: peerActive });
        })
      );
      const heartbeatPort = await listen(
        createServer(async (req, res) => {
          const body = await bodyOf(req);
          const verdict = verifyRequest([SECRET], 'heartbeat', { method: 'POST', path: '/api/local-ai/heartbeat', body }, req.headers, new NonceCache());
          heartbeats.push({ ok: verdict.ok, body: JSON.parse(body) });
          json(res, verdict.ok ? 200 : 401, { ok: true, maxConcurrency: 2, maxQueue: 1, heartbeatIntervalMs: 60_000, allowedModels: ['qwen3:8b'] });
        })
      );
      const peerEnv = path.join(dir, 'rc.env');
      fs.writeFileSync(peerEnv, `LOCAL_AI_SHARED_SECRET=${RC_SECRET}\n`);
      const probe = createServer();
      gatewayPort = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
      await new Promise((resolve) => probe.close(resolve));
      gateway = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'local-ai/gateway.ts')], {
        env: {
          PATH: process.env.PATH,
          LOCAL_AI_ENV_FILE: path.join(dir, 'missing.env'),
          LOCAL_AI_SHARED_SECRET: SECRET,
          LOCAL_AI_SERVER_ID: 'test-mac',
          LOCAL_AI_PUBLIC_URL: 'https://ai.example.com',
          LOCAL_AI_HEARTBEAT_URL: `http://127.0.0.1:${heartbeatPort}/api/local-ai/heartbeat`,
          LOCAL_AI_GATEWAY_PORT: String(gatewayPort),
          OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`,
          LOCAL_AI_MODELS: 'qwen3:8b,gpt-oss:20b',
          LOCAL_AI_MAX_CONCURRENCY: '2',
          LOCAL_AI_MAX_QUEUE: '1',
          LOCAL_AI_QUEUE_WAIT_MS: '100',
          LOCAL_AI_SHARED_MAX_CONCURRENCY: '2',
          LOCAL_AI_PEER_RESERVED: '2',
          LOCAL_AI_PEER_HEALTH_URL: `http://127.0.0.1:${peerPort}/health`,
          LOCAL_AI_PEER_ENV_FILE: peerEnv,
          LOCAL_AI_DEV_FLAG: path.join(dir, 'dev-flag'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      gateway.stdout.on('data', (d) => (output += d));
      gateway.stderr.on('data', (d) => (output += d));
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const health = await (await signedFetch('/health')).json();
          if (health.sharedActive === 1 && heartbeats.length > 0) return;
        } catch {
          // not up yet
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`gateway did not start: ${output}`);
    });

    after(() => {
      gateway?.kill('SIGKILL');
      for (const s of servers) s.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('heartbeats are signed with TalkNinjaâ€™s secret and report models, capacity and RacingCoachâ€™s load', () => {
      const hb = heartbeats.at(-1);
      assert.equal(hb.ok, true);
      assert.equal(hb.body.serverId, 'test-mac');
      assert.equal(hb.body.gatewayUrl, 'https://ai.example.com');
      assert.equal(hb.body.ollamaVersion, '0.12.3');
      assert.deepEqual(hb.body.installedModels, ['qwen3:8b', 'llama3:70b']);
      assert.equal(hb.body.sharedMaxConcurrency, 2);
      assert.ok(peerSignatureOk, 'RacingCoachâ€™s gateway was probed with its own signature');
    });

    test('with RacingCoach running 1 of 2 shared slots, TalkNinja runs at most 1 at once; the rest wait briefly, then are refused as busy', async () => {
      maxRunning = 0;
      peerActive = 1;
      const responses = await Promise.all([chat(), chat(), chat()]);
      const statuses = responses.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 503, 503]);
      const busy = await Promise.all(responses.filter((r) => r.status === 503).map((r) => r.json()));
      assert.ok(busy.every((b) => b.error.type === 'local_busy'));
      assert.equal(maxRunning, 1, 'TalkNinja + RacingCoach never exceed the shared ceiling of 2');
    });

    test('when RacingCoach goes idle, TalkNinja uses both slots', async () => {
      peerActive = 0;
      await new Promise((r) => setTimeout(r, 2_300)); // the next peer probe
      maxRunning = 0;
      const responses = await Promise.all([chat(), chat()]);
      assert.deepEqual(responses.map((r) => r.status), [200, 200]);
      assert.equal(maxRunning, 2);
      const answer = await responses[0].json();
      assert.equal(answer.choices[0].message.content, 'Xin chÃ o', 'thinking removed');
    });

    test('streams pass through as server-sent events', async () => {
      const response = await chat('qwen3:8b', true);
      assert.equal(response.headers.get('content-type'), 'text/event-stream');
      const text = [];
      for await (const c of parseSse(response.body)) text.push(c.text);
      assert.equal(text.join(''), 'Xin chÃ o');
    });

    test('refuses unsigned, replayed and cross-app requests, unknown models and Ollamaâ€™s own API', async () => {
      assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}/health`)).status, 401);
      const body = '';
      const headers = signRequest(SECRET, 'inference', { method: 'GET', path: '/health', body });
      assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}/health`, { headers })).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}/health`, { headers })).status, 401, 'replay');
      // RacingCoach's secret, TalkNinja's scheme: refused
      assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}/health`, { headers: signRequest(RC_SECRET, 'inference', { method: 'GET', path: '/health', body: '' }) })).status, 401);
      assert.equal((await chat('gpt-oss:20b')).status, 400, 'not allowed by the website (allowedModels)');
      assert.equal((await chat('llama3:70b')).status, 400, 'not on this Macâ€™s list');
      assert.equal((await signedFetch('/api/pull', { method: 'POST', body: '{"model":"x"}' })).status, 404);
      assert.equal((await signedFetch('/api/tags')).status, 404);
    });
  });
});

// ---- 17: features through the gateway ----

describe('17. multilingual conversations and lesson generation through the featuresâ€™ chains', () => {
  after(() => setGatewayDepsForTests(null));

  test('an AI Friend conversation keeps its system prompt, history order and language, locally and on fallback', async () => {
    resetGatewayState();
    const seen = [];
    const local = fakeProvider('Ollama', 'local', (call) => (seen.push(['local', call.messages.map((m) => [m.getType(), m.content])]), ok('ChÃ o báº¡n! HÃ´m nay báº¡n tháº¿ nÃ o?', call.model)));
    const h = harness({ local, feature: { ...DEFAULT_FEATURE_SETTINGS.friendChat } });
    setGatewayDepsForTests(h.deps);
    const prompt = ChatPromptTemplate.fromMessages([
      ['system', 'You are a friendly {language} conversation partner. Vocabulary: {vocabulary}'],
      new MessagesPlaceholder('history'),
    ]);
    const chain = prompt.pipe(new GatewayChatModel('friendChat', 0.7, { languages: ['Vietnamese'] }));
    const history = [new HumanMessage('Xin chÃ o'), new AIMessage('ChÃ o báº¡n!'), new HumanMessage('Báº¡n khá»e khÃ´ng?')];
    const reply = await chain.invoke({ language: 'Vietnamese', vocabulary: 'khá»e = well', history });
    assert.equal(reply.text, 'ChÃ o báº¡n! HÃ´m nay báº¡n tháº¿ nÃ o?');
    assert.deepEqual(seen[0][1], [
      ['system', 'You are a friendly Vietnamese conversation partner. Vocabulary: khá»e = well'],
      ['human', 'Xin chÃ o'],
      ['ai', 'ChÃ o báº¡n!'],
      ['human', 'Báº¡n khá»e khÃ´ng?'],
    ]);
    assert.deepEqual(h.logs[0].start.languages, ['Vietnamese']);

    // A language the local model isn't trusted with goes to the cloud with the same messages
    const h2 = harness({ feature: { ...DEFAULT_FEATURE_SETTINGS.friendChat } });
    setGatewayDepsForTests(h2.deps);
    const irishChain = prompt.pipe(new GatewayChatModel('friendChat', 0.7, { languages: ['Irish'] }));
    await irishChain.invoke({ language: 'Irish', vocabulary: '', history: [new HumanMessage('Dia duit')] });
    assert.equal(h2.local.calls.length, 0);
    assert.equal(h2.cloud.calls.length, 1);
    assert.equal(h2.cloud.calls[0].messages[1].content, 'Dia duit');
  });

  test('lesson generation (a Reading Test) returns the schemaâ€™s shape from the local model, and from the cloud when the local answer is unusable', async () => {
    const ReadingTest = z.object({
      questions: z.array(z.object({ sentence: z.string(), translation: z.string(), wordsUsed: z.array(z.string()) })).min(1),
    });
    const lesson = { questions: [{ sentence: 'TÃ´i thÃ­ch cÃ  phÃª.', translation: 'I like coffee.', wordsUsed: ['thÃ­ch', 'cÃ  phÃª'] }] };
    const prompt = ChatPromptTemplate.fromMessages([
      ['system', 'Write a {level} reading test in {learnLanguage} for a {userLanguage} speaker.'],
      ['user', 'Words: {words}'],
    ]);

    resetGatewayState();
    const h = harness({ localText: JSON.stringify(lesson), feature: { ...DEFAULT_FEATURE_SETTINGS.testSentence } });
    setGatewayDepsForTests(h.deps);
    const chain = prompt.pipe(gatewayStructuredModel('testSentence', ReadingTest, 1, { languages: ['Vietnamese', 'English'] }));
    const result = await chain.invoke({ level: 'White Belt', learnLanguage: 'Vietnamese', userLanguage: 'English', words: 'thÃ­ch, cÃ  phÃª' });
    assert.deepEqual(result, lesson);
    assert.equal(h.logs[0].finish.location, 'local');
    assert.equal(h.local.calls[0].output.kind, 'json');
    assert.equal(h.local.calls[0].messages[0].content, 'Write a White Belt reading test in Vietnamese for a English speaker.');

    resetGatewayState();
    const cloud = fakeProvider('OpenAI', 'cloud', (call) => ({ text: '', parsed: lesson, actualModel: call.model, usage: { input: 300, cachedInput: 0, output: 80 } }));
    const h2 = harness({ localText: '{"questions":[]}', cloud, feature: { ...DEFAULT_FEATURE_SETTINGS.testSentence } });
    setGatewayDepsForTests(h2.deps);
    const fallback = await chain.invoke({ level: 'White Belt', learnLanguage: 'Vietnamese', userLanguage: 'English', words: 'thÃ­ch' });
    assert.deepEqual(fallback, lesson);
    assert.equal(h2.logs[0].finish.fallbackReason, 'localInvalidOutput');
  });

  test('every LLM feature goes through chatModel/structuredModel and names its languages', () => {
    for (const [file, feature] of [
      ['src/lib/friend.ts', 'friendChat'],
      ['src/lib/grammarCheck.ts', 'grammarCheck'],
      ['src/lib/translate.ts', 'translate'],
      ['src/lib/uiTranslate.ts', 'uiTranslate'],
      ['src/lib/wordAlignment.ts', 'wordAlignment'],
      ['src/lib/readingTest.ts', 'readingTest'],
      ['src/lib/readingTest.ts', 'testSentence'],
      ['src/lib/language.ts', 'practiceSentence'],
      ['src/lib/wordPickerAgent.ts', 'levelWordTranslation'],
      ['src/lib/wordPickerAgent.ts', 'wordRelevance'],
    ]) {
      assert.match(read(file), new RegExp(`(chatModel|structuredModel)\\('${feature}',[^\\n]*\\{ languages: \\[`), `${file} ${feature}`);
    }
    const models = read('src/lib/aiModels.ts');
    assert.match(models, /new GatewayChatModel\(/);
    assert.match(models, /gatewayStructuredModel</);
  });
});

describe('monitor status', () => {
  test('online, busy, degraded and offline', () => {
    const now = 1_000_000;
    const server = (hb, extra = {}) => ({ id: 'm', enabled: true, heartbeat: hb ? heartbeat(hb) : null, receivedAt: now, inFlight: 0, circuit: closedCircuit(), ...extra });
    assert.equal(serverStatus(server({}), now, 30_000, 2, 4), 'online');
    assert.equal(serverStatus(server({ activeRequests: 2 }), now, 30_000, 2, 4), 'busy');
    assert.equal(serverStatus(server({}, { circuit: { status: 'open', failures: 3, openedAt: now, trialInFlight: false } }), now, 30_000, 2, 4), 'degraded');
    assert.equal(serverStatus(server({ developmentMode: true }), now, 30_000, 2, 4), 'degraded');
    assert.equal(serverStatus(server({}), now + 31_000, 30_000, 2, 4), 'offline');
    assert.equal(serverStatus(server(null), now, 30_000, 2, 4), 'offline');
  });

  test('error classes drive retries and the circuit', () => {
    assert.equal(classifyError(Object.assign(new Error('x'), { status: 429 }), false, false).retryable, true);
    assert.equal(classifyError(Object.assign(new Error('x'), { status: 404 }), false, false).retryable, false);
    assert.equal(classifyError(new Error('fetch failed'), false, false).category, 'connection');
    assert.equal(classifyError(new Error('x'), true, false).status, 'timedOut');
    assert.equal(classifyError(new Error('x'), false, true).category, 'callerAborted');
    assert.equal(classifyError(Object.assign(new Error('x'), { type: 'local_busy', status: 503 }), false, false).busy, true);
  });

  test('a route decision needs no I/O', () => {
    const plan = decideRoute({
      mode: 'auto',
      localEnabled: true,
      model: DEFAULT_LOCAL_MODELS[0],
      capabilities: ['structuredOutput'],
      languages: ['Spanish'],
      servers: [{ id: 'a', enabled: true, heartbeat: heartbeat({ serverId: 'a' }), receivedAt: 0, inFlight: 0, circuit: closedCircuit() }],
      now: 1000,
      offlineThresholdMs: 30_000,
      circuitOpenMs: 60_000,
      maxConcurrent: 2,
      maxQueue: 4,
      estimatedTokens: 30_000,
      contextShare: 0.75,
    });
    assert.deepEqual(plan, { target: 'cloud', reason: 'contextTooLarge' });
  });
});
