import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { availableAiModels } from '../aiModelSettings';
import { withAiUsage } from '../aiTokenUsage';
import { isCloudModel } from './config';
import { localAiSecret, validGatewayUrl } from './connection';
import { gatewayHealth } from './providers/local';
import { serverStatus, serverCapacity, type Heartbeat, type ServerStatus } from './routing';
import { runGateway, serverSnapshots } from './runtime';
import { liveServer, noteServerError, resetCircuit } from './state';
import { listAiServers, loadGatewayConfig, audit } from './store';
import type { AttemptRecord } from './types';

// The Admin page's AI Management diagnostics (docs/ai-gateway.md): the local servers' live status, the connection
// and inference tests, and the circuit breaker reset. Only ever called from /api/admin/ai-gateway/* (Admins). Says
// whether secrets are set, never what they are.

export type ServerView = {
  id: string;
  name: string;
  gatewayUrl: string | null;
  gatewayUrlValid: boolean;
  enabled: boolean;
  registeredVia: string;
  status: ServerStatus;
  lastHeartbeatAt: string | null; // when this web server received it
  heartbeat: Heartbeat | null;
  inFlight: number;
  capacity: { slots: number; queue: number; total: number };
  availableSlots: number;
  circuit: { status: string; failures: number; openedAt: string | null; reopensAt: string | null };
  lastError: { at: string; message: string } | null;
};

export type GatewayStatus = {
  servers: ServerView[];
  configuration: { secretSet: boolean; previousSecretSet: boolean; cloudflareAccessSet: boolean; allowedHosts: string | null };
  cloudProviders: { openAi: boolean; anthropic: boolean };
  serverTime: string;
};

export async function readGatewayStatus(): Promise<GatewayStatus> {
  const [config, servers] = await Promise.all([loadGatewayConfig(), listAiServers(true)]);
  const { global } = config;
  const now = Date.now();
  const snapshots = serverSnapshots(servers);
  return {
    servers: servers.map((server, i) => {
      const snap = snapshots[i];
      const live = liveServer(server.id);
      const capacity = serverCapacity(snap, global.maxConcurrentLocal, global.maxLocalQueue);
      return {
        id: server.id,
        name: server.name,
        gatewayUrl: server.gatewayUrl,
        gatewayUrlValid: Boolean(validGatewayUrl(server.gatewayUrl, process.env.NODE_ENV === 'production')),
        enabled: server.enabled,
        registeredVia: server.registeredVia,
        status: serverStatus(snap, now, global.offlineThresholdMs, global.maxConcurrentLocal, global.maxLocalQueue),
        lastHeartbeatAt: live.receivedAt ? new Date(live.receivedAt).toISOString() : server.lastHeartbeatAt,
        heartbeat: live.heartbeat ?? server.lastHeartbeat,
        inFlight: live.inFlight,
        capacity,
        availableSlots: Math.max(0, capacity.slots - Math.max(live.inFlight, live.heartbeat?.activeRequests ?? 0)),
        circuit: {
          status: live.circuit.status,
          failures: live.circuit.failures,
          openedAt: live.circuit.openedAt ? new Date(live.circuit.openedAt).toISOString() : null,
          reopensAt: live.circuit.openedAt && live.circuit.status === 'open' ? new Date(live.circuit.openedAt + global.circuitOpenMs).toISOString() : null,
        },
        lastError: live.lastError ? { at: new Date(live.lastError.at).toISOString(), message: live.lastError.message } : null,
      };
    }),
    configuration: {
      secretSet: Boolean(localAiSecret()),
      previousSecretSet: Boolean(process.env.LOCAL_AI_SHARED_SECRET_PREVIOUS),
      cloudflareAccessSet: Boolean(process.env.LOCAL_AI_CF_ACCESS_CLIENT_ID && process.env.LOCAL_AI_CF_ACCESS_CLIENT_SECRET),
      allowedHosts: process.env.LOCAL_AI_ALLOWED_HOSTS?.trim() || null,
    },
    cloudProviders: { openAi: Boolean(process.env.OPENAI_API_KEY), anthropic: Boolean(process.env.ANTHROPIC_API_KEY) },
    serverTime: new Date(now).toISOString(),
  };
}

export type ConnectionTest = {
  ok: boolean;
  status: number;
  latencyMs: number;
  message: string;
  ollamaVersion: string | null;
  installedModels: string[];
  allowedModels: string[];
  loadedModels: string[];
};

// A signed GET /health through the tunnel: proves the URL, Cloudflare Access, the secret, the gateway and Ollama
export async function testLocalConnection(serverId: string): Promise<ConnectionTest> {
  const server = (await listAiServers(true)).find((s) => s.id === serverId);
  const empty = { ollamaVersion: null, installedModels: [], allowedModels: [], loadedModels: [] };
  if (!server) return { ok: false, status: 0, latencyMs: 0, message: 'Unknown server', ...empty };
  if (!server.gatewayUrl) return { ok: false, status: 0, latencyMs: 0, message: 'This server has no gateway URL yet', ...empty };
  try {
    const result = await gatewayHealth(server.gatewayUrl);
    const body = (result.body ?? {}) as Record<string, unknown>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string') : []);
    const ok = result.status === 200 && body.ok === true;
    const message =
      result.status === 200
        ? ok
          ? 'Connected: the gateway and Ollama answered.'
          : 'The gateway answered, but Ollama is not running on the Mac.'
        : result.status === 401
          ? 'The gateway refused the signature: LOCAL_AI_SHARED_SECRET differs between Render and the Mac (or the Mac’s clock is off).'
          : result.status === 403
            ? 'Cloudflare Access refused the request: check LOCAL_AI_CF_ACCESS_CLIENT_ID / _SECRET and the Access policy.'
            : result.status === 502 || result.status === 530
              ? 'The tunnel is up but the gateway isn’t answering on the Mac (is the local AI service running?).'
              : `Unexpected answer: HTTP ${result.status}`;
    if (!ok) noteServerError(serverId, message);
    return {
      ok,
      status: result.status,
      latencyMs: result.latencyMs,
      message,
      ollamaVersion: typeof body.ollamaVersion === 'string' ? body.ollamaVersion : null,
      installedModels: list(body.installedModels),
      allowedModels: list(body.allowedModels),
      loadedModels: list(body.loadedModels),
    };
  } catch (error) {
    const message = `Couldn’t reach the gateway: ${(error as Error).message}`.slice(0, 300);
    noteServerError(serverId, message);
    return { ok: false, status: 0, latencyMs: 0, message, ...empty };
  }
}

export type InferenceTest = {
  ok: boolean;
  message: string;
  text: string;
  requestId: string | null;
  location: string | null;
  provider: string | null;
  model: string | null;
  latencyMs: number;
  costUsd: number;
  avoidedUsd: number;
  usage: { input: number; output: number } | null;
  usageEstimated: boolean;
  attempts: Pick<AttemptRecord, 'attempt' | 'location' | 'provider' | 'requestedModel' | 'status' | 'routeReason' | 'errorCategory' | 'latencyMs' | 'costUsd'>[];
};

// A short request through the real gateway, forced local or cloud, logged as an Admin test. A cloud test is a paid
// call (the page says so) and counts against the cloud budget.
export async function testInference(options: { target: 'local' | 'cloud'; serverId?: string | null; model?: string | null; prompt: string; userId: number }): Promise<InferenceTest> {
  if (options.target === 'cloud' && options.model && !(isCloudModel(options.model) && (availableAiModels() as string[]).includes(options.model))) {
    return { ok: false, message: 'That cloud model isn’t offered (its provider has no API key).', text: '', requestId: null, location: null, provider: null, model: null, latencyMs: 0, costUsd: 0, avoidedUsd: 0, usage: null, usageEstimated: false, attempts: [] };
  }
  const started = Date.now();
  try {
    const result = await withAiUsage(null, 'Admin', () =>
      runGateway({
        feature: 'translate',
        messages: [new SystemMessage('You are a test of TalkNinja’s AI service. Answer in one short sentence.'), new HumanMessage(options.prompt)],
        output: { kind: 'text' },
        temperature: 0,
        context: { userId: options.userId, category: 'Admin', languages: [], source: 'adminTest' },
        force: {
          route: options.target,
          serverId: options.serverId ?? null,
          localModel: options.target === 'local' ? (options.model ?? null) : null,
          cloudModel: options.target === 'cloud' ? (options.model ?? null) : null,
        },
      }), options.userId);
    return {
      ok: true,
      message: result.location === 'local' ? 'Answered by the local server.' : 'Answered by the cloud.',
      text: result.text.slice(0, 2000),
      requestId: result.requestId,
      location: result.location,
      provider: result.provider,
      model: result.model,
      latencyMs: result.latencyMs,
      costUsd: result.costUsd,
      avoidedUsd: result.avoidedUsd,
      usage: result.usage ? { input: result.usage.input, output: result.usage.output } : null,
      usageEstimated: result.usageEstimated,
      attempts: result.attempts.map(({ attempt, location, provider, requestedModel, status, routeReason, errorCategory, latencyMs, costUsd }) => ({
        attempt, location, provider, requestedModel, status, routeReason, errorCategory, latencyMs, costUsd,
      })),
    };
  } catch (error) {
    const e = error as { userMessage?: string; detail?: string; requestId?: string; message?: string };
    return {
      ok: false,
      message: e.detail ? `Failed: ${e.detail}` : (e.message ?? 'Failed'),
      text: '',
      requestId: e.requestId ?? null,
      location: null,
      provider: null,
      model: null,
      latencyMs: Date.now() - started,
      costUsd: 0,
      avoidedUsd: 0,
      usage: null,
      usageEstimated: false,
      attempts: [],
    };
  }
}

export async function resetCircuitBreaker(serverId: string | null, userId: number) {
  resetCircuit(serverId ?? undefined);
  await audit(userId, 'circuit.reset', serverId ?? 'all', null, null);
}
