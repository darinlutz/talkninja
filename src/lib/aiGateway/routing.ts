// Where one AI request goes (docs/ai-gateway.md): the local server, the cloud, or (Local Only with no local server
// able to take it) nowhere. Pure, with the clock passed in, so `node --test` covers every case. Adapted from
// RacingCoach's src/lib/localAi/routing.ts (same heartbeat judgement and circuit breaker), with TalkNinja's three
// routing modes, model capability and language checks, and the local queue. src/lib/aiGateway/state.ts keeps the
// live state it reads.

import { localModelProblem, type Capability, type LocalModelInfo, type RoutingMode } from './config';

// What the Mac's agent reports every heartbeat (local-ai/gateway.ts). Times are the Mac's and only shown;
// availability is judged by when the website received it.
export type Heartbeat = {
  serverId: string;
  serverName: string;
  gatewayUrl: string | null;
  sentAt: number;
  startedAt: number;
  agentVersion: string;
  ollamaVersion: string | null;
  runtime: 'ok' | 'down';
  installedModels: string[];
  loadedModels: string[];
  activeRequests: number;
  queueDepth: number;
  maxConcurrency: number;
  maxQueue: number;
  sharedActive: number | null; // requests the other app (RacingCoach) is running on the same Ollama, when known
  sharedMaxConcurrency: number | null;
  avgLatencyMs: number | null;
  lastSuccessAt: number | null;
  completed: number;
  failed: number;
  cpuLoad: number | null; // 1-minute load average divided by cores
  gpuUtilization: number | null; // percent, when macOS reports it
  freeMemoryBytes: number | null;
  totalMemoryBytes: number | null;
  accepting: boolean;
  developmentMode: boolean;
};

export type CircuitState = { status: 'closed' | 'open' | 'halfOpen'; failures: number; openedAt: number | null; trialInFlight: boolean };

export type ServerSnapshot = {
  id: string;
  enabled: boolean;
  heartbeat: Heartbeat | null;
  receivedAt: number | null;
  inFlight: number; // this web server's requests on it now (running or queued on the Mac)
  circuit: CircuitState;
};

export const ROUTE_REASONS = [
  'local', // sent to a local server
  'forcedCloud', // the Admin page's Test Cloud Inference
  'cloudOnlyMode',
  'localDisabled', // local inference switched off on the Admin page
  'noLocalModel', // no preferred local model set
  'modelDisabled', // the local model isn't on the allowlist
  'modelIncompatible', // it lacks a capability or language the request needs
  'noServer', // no local server registered and enabled
  'localOffline', // no heartbeat within the offline threshold, or Ollama is down
  'localNotAccepting', // the Mac says it isn't taking requests (development switch, shutting down)
  'localBusy', // the Mac's queue is full (it answered local_busy, or its heartbeat says so)
  'localQueueFull', // every local slot and queue place is taken by this web server's requests
  'circuitOpen', // too many recent local failures
  'modelUnavailable', // no server has the model installed
  'contextTooLarge',
  'localFailed',
  'localTimeout',
  'localInvalidOutput', // answered, but not in the shape needed, and it couldn't be repaired safely
  'cloudFailed', // the primary cloud model failed; the cloud fallback model took over
  'settingsUnavailable', // the settings couldn't be read: cloud, to be safe
] as const;
export type RouteReason = (typeof ROUTE_REASONS)[number];

// Reasons where the request would have run locally: the cloud call is a fallback
export const FALLBACK_REASONS: ReadonlySet<RouteReason> = new Set<RouteReason>([
  'localOffline',
  'localNotAccepting',
  'localBusy',
  'localQueueFull',
  'circuitOpen',
  'modelUnavailable',
  'modelIncompatible',
  'contextTooLarge',
  'localFailed',
  'localTimeout',
  'localInvalidOutput',
  'cloudFailed',
]);

export const ROUTE_REASON_LABELS: Record<RouteReason, string> = {
  local: 'Local',
  forcedCloud: 'Cloud test',
  cloudOnlyMode: 'Cloud Only mode',
  localDisabled: 'Local inference off',
  noLocalModel: 'No local model chosen',
  modelDisabled: 'Local model not allowed',
  modelIncompatible: 'Local model lacks a capability or language',
  noServer: 'No local server',
  localOffline: 'Local server offline',
  localNotAccepting: 'Local server not accepting',
  localBusy: 'Local server busy',
  localQueueFull: 'Local queue full',
  circuitOpen: 'Circuit breaker open',
  modelUnavailable: 'Model not installed',
  contextTooLarge: 'Too large for the local model',
  localFailed: 'Local attempt failed',
  localTimeout: 'Local attempt timed out',
  localInvalidOutput: 'Local output invalid',
  cloudFailed: 'Primary cloud model failed',
  settingsUnavailable: 'Settings unreadable',
};

export type Availability = { available: true } | { available: false; reason: 'localOffline' | 'localNotAccepting' | 'disabled' };

export function serverAvailability(server: ServerSnapshot, now: number, offlineThresholdMs: number): Availability {
  if (!server.enabled) return { available: false, reason: 'disabled' };
  if (!server.heartbeat || server.receivedAt === null || now - server.receivedAt > offlineThresholdMs) {
    return { available: false, reason: 'localOffline' };
  }
  if (server.heartbeat.runtime !== 'ok') return { available: false, reason: 'localOffline' };
  if (!server.heartbeat.accepting || server.heartbeat.developmentMode) return { available: false, reason: 'localNotAccepting' };
  return { available: true };
}

// A server's generation slots and queue places for this web server: the lower of the Admin page's settings and what
// the Mac says it allows (which already leaves room for RacingCoach's requests on the shared Ollama)
export function serverCapacity(server: ServerSnapshot, maxConcurrent: number, maxQueue: number) {
  const slots = Math.max(0, Math.min(maxConcurrent, server.heartbeat?.maxConcurrency ?? maxConcurrent));
  const queue = Math.max(0, Math.min(maxQueue, server.heartbeat?.maxQueue ?? maxQueue));
  return { slots, queue, total: slots + queue };
}

// ---- Circuit breaker: closed (normal), open (local skipped), halfOpen (one trial request at a time) ----

export const closedCircuit = (): CircuitState => ({ status: 'closed', failures: 0, openedAt: null, trialInFlight: false });

export function circuitAllows(state: CircuitState, now: number, openMs: number): { allowed: boolean; next: CircuitState } {
  if (state.status === 'closed') return { allowed: true, next: state };
  if (state.status === 'open') {
    if (state.openedAt !== null && now - state.openedAt >= openMs) {
      return { allowed: true, next: { ...state, status: 'halfOpen', trialInFlight: true } };
    }
    return { allowed: false, next: state };
  }
  if (state.trialInFlight) return { allowed: false, next: state };
  return { allowed: true, next: { ...state, trialInFlight: true } };
}

export function circuitAfter(state: CircuitState, ok: boolean, now: number, failureThreshold: number): CircuitState {
  if (ok) return closedCircuit();
  const failures = state.failures + 1;
  if (state.status === 'halfOpen' || failures >= failureThreshold) {
    return { status: 'open', failures, openedAt: now, trialInFlight: false };
  }
  return { ...state, failures, trialInFlight: false };
}

// ---- The decision ----

export type RoutePlan =
  | { target: 'local'; serverId: string; model: LocalModelInfo; cloudAllowed: boolean }
  | { target: 'cloud'; reason: RouteReason }
  // Local Only, and local can't take it: never a paid call
  | { target: 'none'; reason: RouteReason };

export type RouteInput = {
  mode: RoutingMode;
  localEnabled: boolean;
  model: LocalModelInfo | null; // the feature's local model, from the catalog
  capabilities: readonly Capability[];
  languages: readonly string[];
  servers: ServerSnapshot[];
  now: number;
  offlineThresholdMs: number;
  circuitOpenMs: number;
  maxConcurrent: number;
  maxQueue: number;
  estimatedTokens: number;
  contextShare: number;
  force?: 'local' | 'cloud'; // the Admin page's tests
  serverId?: string | null; // only this server (tests)
};

// The local server for a request, or why it doesn't go to one. Among servers that can take it, the one with the most
// free room, preferring one that has the model loaded already. Doesn't take the slot: the caller does, atomically
// (state.ts), and treats a slot it can't get as localQueueFull.
export function decideRoute(input: RouteInput): RoutePlan {
  if (input.force === 'cloud') return { target: 'cloud', reason: 'forcedCloud' };
  const mode: RoutingMode = input.force === 'local' ? 'localOnly' : input.mode;
  if (mode === 'cloudOnly') return { target: 'cloud', reason: 'cloudOnlyMode' };
  const notLocal = (reason: RouteReason): RoutePlan => (mode === 'localOnly' ? { target: 'none', reason } : { target: 'cloud', reason });

  if (!input.localEnabled && input.force !== 'local') return notLocal('localDisabled');
  const problem = localModelProblem(input.model, input.capabilities, input.languages);
  if (problem) return notLocal(problem);
  const model = input.model!;

  const enabled = input.servers.filter((server) => server.enabled && (!input.serverId || server.id === input.serverId));
  if (enabled.length === 0) return notLocal('noServer');
  if (input.estimatedTokens > model.contextTokens * input.contextShare) return notLocal('contextTooLarge');

  const available = enabled.filter((server) => serverAvailability(server, input.now, input.offlineThresholdMs).available);
  if (available.length === 0) {
    const notAccepting = enabled.some((server) => {
      const a = serverAvailability(server, input.now, input.offlineThresholdMs);
      return !a.available && a.reason === 'localNotAccepting';
    });
    return notLocal(notAccepting ? 'localNotAccepting' : 'localOffline');
  }
  const withModel = available.filter((server) => server.heartbeat?.installedModels.includes(model.id));
  if (withModel.length === 0) return notLocal('modelUnavailable');
  const closed = withModel.filter((server) => circuitAllows(server.circuit, input.now, input.circuitOpenMs).allowed);
  if (closed.length === 0) return notLocal('circuitOpen');
  // The Mac's own queue is full (its last heartbeat), whoever filled it
  const notFull = closed.filter((server) => !server.heartbeat || server.heartbeat.queueDepth < server.heartbeat.maxQueue || server.heartbeat.maxQueue === 0);
  if (notFull.length === 0) return notLocal('localBusy');
  const room = (server: ServerSnapshot) => serverCapacity(server, input.maxConcurrent, input.maxQueue).total - server.inFlight;
  const free = notFull.filter((server) => room(server) > 0);
  if (free.length === 0) return notLocal('localQueueFull');

  const loaded = (server: ServerSnapshot) => (server.heartbeat?.loadedModels.includes(model.id) ? 1 : 0);
  const best = [...free].sort((a, b) => loaded(b) - loaded(a) || room(b) - room(a) || a.id.localeCompare(b.id))[0];
  return { target: 'local', serverId: best.id, model, cloudAllowed: mode === 'auto' };
}

// How the Admin page's monitor describes a server
export type ServerStatus = 'online' | 'busy' | 'degraded' | 'offline' | 'disabled';

export function serverStatus(server: ServerSnapshot, now: number, offlineThresholdMs: number, maxConcurrent: number, maxQueue: number): ServerStatus {
  const availability = serverAvailability(server, now, offlineThresholdMs);
  if (!availability.available) return availability.reason === 'disabled' ? 'disabled' : availability.reason === 'localNotAccepting' ? 'degraded' : 'offline';
  if (server.circuit.status !== 'closed') return 'degraded';
  const capacity = serverCapacity(server, maxConcurrent, maxQueue);
  const hb = server.heartbeat!;
  if (server.inFlight >= capacity.slots || hb.activeRequests >= hb.maxConcurrency) return 'busy';
  return 'online';
}
