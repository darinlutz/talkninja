// The live state of the local AI servers on this web server (docs/ai-gateway.md): each one's latest heartbeat (when it
// arrived, by this server's clock), the requests this web server has on it now, and its circuit breaker. In memory,
// as in RacingCoach (src/lib/localAi/state.ts there): a heartbeat every 10 s would be 8,640 writes a day per Mac for
// nothing, so "AIServers" gets one at most once a minute, for display after a restart. After a deploy a server counts
// as offline until its next heartbeat. With several web server instances each would hold its own (see the docs).
// Kept on globalThis so Next.js's development reloads don't start it over.

import { circuitAfter, circuitAllows, closedCircuit, serverCapacity, type CircuitState, type Heartbeat, type RouteReason } from './routing';
import { NonceCache } from './signing';

type LiveServer = {
  heartbeat: Heartbeat | null;
  receivedAt: number | null;
  inFlight: number;
  circuit: CircuitState;
  lastError: { at: number; message: string } | null;
  lastHeartbeatAt: number; // for the heartbeat route's own rate limit
};

type State = {
  servers: Map<string, LiveServer>;
  nonces: NonceCache;
  limits: { maxConcurrent: number; maxQueue: number; circuitOpenMs: number; circuitFailures: number };
};

const KEY = Symbol.for('talkninja.aiGateway.state');
const globalState = globalThis as unknown as { [KEY]?: State };

function state(): State {
  globalState[KEY] ??= {
    servers: new Map(),
    nonces: new NonceCache(),
    limits: { maxConcurrent: 2, maxQueue: 4, circuitOpenMs: 60_000, circuitFailures: 3 },
  };
  return globalState[KEY];
}

function server(id: string): LiveServer {
  const servers = state().servers;
  let entry = servers.get(id);
  if (!entry) {
    entry = { heartbeat: null, receivedAt: null, inFlight: 0, circuit: closedCircuit(), lastError: null, lastHeartbeatAt: 0 };
    servers.set(id, entry);
  }
  return entry;
}

export const heartbeatNonces = () => state().nonces;
export const healthNonces = heartbeatNonces;

export function recordHeartbeat(heartbeat: Heartbeat, receivedAt: number = Date.now()) {
  const entry = server(heartbeat.serverId);
  entry.heartbeat = heartbeat;
  entry.receivedAt = receivedAt;
}

// A heartbeat route can't be flooded: at most one per server a second
export function heartbeatTooSoon(id: string, now: number = Date.now()): boolean {
  const entry = server(id);
  if (now - entry.lastHeartbeatAt < 1_000) return true;
  entry.lastHeartbeatAt = now;
  return false;
}

export function liveServer(id: string): Readonly<LiveServer> {
  return server(id);
}

export function configureLimits(limits: State['limits']) {
  state().limits = limits;
}

// Takes a place on the server (a slot, or a place in its queue) and, for a half-open circuit, its one trial.
// Synchronous, so two requests can't both take the last place.
export function acquireLocalSlot(id: string, now: number = Date.now()): RouteReason | null {
  const s = state();
  const entry = server(id);
  const capacity = serverCapacity(
    { id, enabled: true, heartbeat: entry.heartbeat, receivedAt: entry.receivedAt, inFlight: entry.inFlight, circuit: entry.circuit },
    s.limits.maxConcurrent,
    s.limits.maxQueue
  );
  if (entry.inFlight >= capacity.total) return 'localQueueFull';
  const circuit = circuitAllows(entry.circuit, now, s.limits.circuitOpenMs);
  if (!circuit.allowed) return 'circuitOpen';
  entry.circuit = circuit.next;
  entry.inFlight += 1;
  return null;
}

export function releaseLocalSlot(id: string) {
  const entry = server(id);
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  // A trial that ended without a verdict (canceled, busy) frees the trial for the next request
  if (entry.circuit.status === 'halfOpen') entry.circuit = { ...entry.circuit, trialInFlight: false };
}

export function reportLocalResult(id: string, ok: boolean, now: number = Date.now(), error?: string) {
  const entry = server(id);
  const before = entry.circuit.status;
  entry.circuit = circuitAfter(entry.circuit, ok, now, state().limits.circuitFailures);
  if (!ok && error) entry.lastError = { at: now, message: error.slice(0, 300) };
  if (before !== entry.circuit.status) {
    console.warn(`Local AI server ${id}: circuit ${before} -> ${entry.circuit.status} (${entry.circuit.failures} failures)`);
  }
}

export function noteServerError(id: string, message: string, now: number = Date.now()) {
  server(id).lastError = { at: now, message: message.slice(0, 300) };
}

export function resetCircuit(id?: string) {
  for (const [serverId, entry] of state().servers) {
    if (!id || serverId === id) entry.circuit = closedCircuit();
  }
}

export function forgetServer(id: string) {
  state().servers.delete(id);
}

// For the tests
export function resetGatewayState() {
  delete globalState[KEY];
}
