// TalkNinja's local AI gateway and heartbeat agent, run on the Mac that serves local models (docs/ai-gateway.md).
// Ported from RacingCoach's local-ai/gateway.ts (same design: loopback only, signed requests, Cloudflare Tunnel in
// front, heartbeats out), and run beside it: both talk to the same Ollama and the same downloaded models.
//
//   node local-ai/gateway.ts                    run the gateway and send heartbeats (Ctrl+C stops both)
//   node local-ai/gateway.ts dev on|off|status  the development switch: on, the gateway refuses new requests and the
//                                               heartbeat says so, so the website uses the cloud (Auto mode)
//   node local-ai/gateway.ts heartbeat          send one heartbeat now and print the website's answer
//   node local-ai/gateway.ts secret             print a new random shared secret
//
// The gateway listens on 127.0.0.1 only (port 8788; RacingCoach's is 8787). Cloudflare Tunnel brings
// https://ai.talkninja.app to it, and Cloudflare Access lets only TalkNinja's service token through. It accepts
// exactly two requests, both signed with TalkNinja's LOCAL_AI_SHARED_SECRET (src/lib/aiGateway/signing.ts): GET
// /health and POST /v1/chat/completions for an allowed model (streaming or not). Ollama's own API (pulling, deleting
// models, its files) is never reachable from outside. Generations are limited by local-ai/capacity.ts: TalkNinja's
// share of the Mac, a short wait line, then 503 local_busy, so the website goes to the cloud instead of waiting.
//
// Settings: the environment, or local-ai/.env (git-ignored; see local-ai/.env.example). No npm packages: Node 22.18
// or later runs this TypeScript file directly.

import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, NonceCache, secretUsable, signRequest, verifyRequest } from '../src/lib/aiGateway/signing.ts';
import { localCapacity, SlotQueue } from './capacity.ts';

const AGENT_VERSION = '1.0.0';
const STARTED_AT = Date.now();

// ---- Settings ----

const here = dirname(fileURLToPath(import.meta.url));
function loadEnvFile(file: string, into: Record<string, string | undefined>, overwrite = false) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith('#')) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
    if (overwrite || into[match[1]] === undefined) into[match[1]] = value;
  }
}
loadEnvFile(process.env.LOCAL_AI_ENV_FILE ?? join(here, '.env'), process.env);

const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;
const int = (name: string, fallback: number, min = 0) => Math.max(min, Math.floor(Number(env(name, String(fallback)))) || fallback);
const config = {
  secret: process.env.LOCAL_AI_SHARED_SECRET ?? '',
  previousSecret: process.env.LOCAL_AI_SHARED_SECRET_PREVIOUS ?? '',
  serverId: env('LOCAL_AI_SERVER_ID', 'macbook-pro'),
  serverName: env('LOCAL_AI_SERVER_NAME', 'MacBook Pro'),
  publicUrl: env('LOCAL_AI_PUBLIC_URL', ''), // https://ai.talkninja.app (the tunnel's hostname), sent in heartbeats
  heartbeatUrl: env('LOCAL_AI_HEARTBEAT_URL', ''),
  host: env('LOCAL_AI_GATEWAY_HOST', '127.0.0.1'),
  port: int('LOCAL_AI_GATEWAY_PORT', 8788, 1),
  ollamaUrl: env('OLLAMA_URL', 'http://127.0.0.1:11434').replace(/\/+$/, ''),
  maxConcurrency: int('LOCAL_AI_MAX_CONCURRENCY', 2, 1),
  maxQueue: int('LOCAL_AI_MAX_QUEUE', 4),
  queueWaitMs: int('LOCAL_AI_QUEUE_WAIT_MS', 15_000),
  models: env('LOCAL_AI_MODELS', 'qwen3:8b,gpt-oss:20b')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean),
  maxBodyBytes: int('LOCAL_AI_MAX_BODY_BYTES', 4 * 1024 * 1024, 1024),
  requestTimeoutMs: int('LOCAL_AI_REQUEST_TIMEOUT_MS', 180_000, 1000),
  heartbeatIntervalMs: int('LOCAL_AI_HEARTBEAT_INTERVAL_MS', 10_000, 2000),
  devFlag: env('LOCAL_AI_DEV_FLAG', join(homedir(), '.talkninja-local-ai', 'development')),
  // Sharing Ollama with RacingCoach (local-ai/capacity.ts). LOCAL_AI_SHARED_MAX_CONCURRENCY = OLLAMA_NUM_PARALLEL.
  sharedMax: process.env.LOCAL_AI_SHARED_MAX_CONCURRENCY ? int('LOCAL_AI_SHARED_MAX_CONCURRENCY', 2, 1) : null,
  peerReserved: int('LOCAL_AI_PEER_RESERVED', 0),
  // Optional live view of RacingCoach's load: its gateway's signed /health on this Mac. The peer's secret is read
  // from its own .env file here, used only to sign that local request, and never sent anywhere else.
  peerHealthUrl: env('LOCAL_AI_PEER_HEALTH_URL', ''),
  peerEnvFile: env('LOCAL_AI_PEER_ENV_FILE', ''),
  peerScheme: env('LOCAL_AI_PEER_SCHEME', 'racingcoach-local-ai-v1'),
  peerHeaderPrefix: env('LOCAL_AI_PEER_HEADER_PREFIX', 'x-rc-'),
};

// What the website's Admin page asked for in the last heartbeat answer; never above this Mac's own settings
const site = {
  maxConcurrency: null as number | null,
  maxQueue: null as number | null,
  heartbeatIntervalMs: null as number | null,
  allowedModels: null as string[] | null,
};

const developmentMode = () => existsSync(config.devFlag);
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

// ---- Commands ----

const command = process.argv[2];
if (command === 'secret') {
  console.log(randomBytes(32).toString('base64url'));
  process.exit(0);
}
if (command === 'dev') {
  const arg = process.argv[3];
  if (arg === 'on') {
    mkdirSync(dirname(config.devFlag), { recursive: true });
    writeFileSync(config.devFlag, `on since ${new Date().toISOString()}\n`);
  } else if (arg === 'off') {
    rmSync(config.devFlag, { force: true });
  }
  console.log(`Development switch: ${developmentMode() ? 'ON (refusing new requests)' : 'off (serving requests)'}`);
  process.exit(0);
}

if (!secretUsable(config.secret)) {
  console.error('LOCAL_AI_SHARED_SECRET must be set (at least 32 characters). Make one with: node local-ai/gateway.ts secret');
  process.exit(1);
}
if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(config.serverId)) {
  console.error('LOCAL_AI_SERVER_ID: lowercase letters, digits and dashes');
  process.exit(1);
}

const allowedModels = () => (site.allowedModels ? config.models.filter((m) => site.allowedModels!.includes(m)) : config.models);

// ---- Sharing with RacingCoach ----

let peer: { active: number; at: number } | null = null;
let peerSecret: string | null = null;
if (config.peerHealthUrl && config.peerEnvFile) {
  const peerEnv: Record<string, string | undefined> = {};
  loadEnvFile(config.peerEnvFile, peerEnv, true);
  peerSecret = secretUsable(peerEnv.LOCAL_AI_SHARED_SECRET) ? peerEnv.LOCAL_AI_SHARED_SECRET! : null;
  if (!peerSecret) log(`Peer probe off: no usable LOCAL_AI_SHARED_SECRET in ${config.peerEnvFile}`);
}

async function probePeer() {
  if (!peerSecret || !config.peerHealthUrl) return;
  try {
    const url = new URL(config.peerHealthUrl);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('the peer probe only calls this Mac');
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const signature = createHmac('sha256', peerSecret)
      .update(canonical('inference', { method: 'GET', path: url.pathname, body: '' }, timestamp, nonce, config.peerScheme))
      .digest('hex');
    const p = config.peerHeaderPrefix;
    const response = await fetch(url, {
      headers: { [`${p}timestamp`]: timestamp, [`${p}nonce`]: nonce, [`${p}signature`]: signature },
      signal: AbortSignal.timeout(1_500),
    });
    const body = (await response.json()) as { activeRequests?: number };
    if (response.ok && typeof body.activeRequests === 'number') peer = { active: body.activeRequests, at: Date.now() };
  } catch {
    // Unknown: capacity falls back to the fixed reservation
  }
}

const peerActive = () => (peer && Date.now() - peer.at < 6_000 ? peer.active : null);
const ownMax = () => Math.min(config.maxConcurrency, site.maxConcurrency ?? config.maxConcurrency);
const capacity = () => localCapacity({ ownMax: ownMax(), sharedMax: config.sharedMax, peerActive: peerActive(), peerReserved: config.peerReserved });
const maxQueue = () => Math.min(config.maxQueue, site.maxQueue ?? config.maxQueue);
const slots = new SlotQueue(capacity, maxQueue);

// ---- Ollama ----

async function ollamaJson(path: string, timeoutMs = 2_000): Promise<unknown> {
  const response = await fetch(`${config.ollamaUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Ollama ${path}: HTTP ${response.status}`);
  return response.json();
}

async function ollamaState() {
  try {
    const [tags, ps, version] = await Promise.all([
      ollamaJson('/api/tags'),
      ollamaJson('/api/ps').catch(() => ({ models: [] })),
      ollamaJson('/api/version').catch(() => ({})),
    ]);
    const names = (value: unknown) =>
      ((value as { models?: { name?: string; model?: string }[] })?.models ?? []).map((m) => m.model ?? m.name ?? '').filter(Boolean);
    return {
      runtime: 'ok' as const,
      installed: names(tags),
      loaded: names(ps),
      version: typeof (version as { version?: unknown }).version === 'string' ? String((version as { version: string }).version).slice(0, 40) : null,
    };
  } catch {
    return { runtime: 'down' as const, installed: [] as string[], loaded: [] as string[], version: null };
  }
}

// ---- Statistics for the heartbeat ----

const stats = { completed: 0, failed: 0, lastSuccessAt: null as number | null, latencies: [] as number[] };
function noteResult(ok: boolean, latencyMs: number) {
  if (ok) {
    stats.completed += 1;
    stats.lastSuccessAt = Date.now();
    stats.latencies.push(latencyMs);
    if (stats.latencies.length > 50) stats.latencies.shift();
  } else stats.failed += 1;
}
const avgLatency = () => (stats.latencies.length ? Math.round(stats.latencies.reduce((a, b) => a + b, 0) / stats.latencies.length) : null);

// ---- Gateway ----

const nonces = new NonceCache();
let shuttingDown = false;

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}
const refuse = (res: ServerResponse, status: number, type: string, message: string) => send(res, status, { error: { type, message } });

function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Models can put their thinking in <think> tags before the answer; the website wants only the answer
function withoutThinking(body: unknown): unknown {
  const choices = (body as { choices?: { message?: { content?: unknown } }[] })?.choices;
  for (const choice of choices ?? []) {
    if (choice.message && typeof choice.message.content === 'string') {
      choice.message.content = choice.message.content.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '');
    }
  }
  return body;
}

const authFailures = new Map<string, number>();
function logAuthFailure(reason: string) {
  const now = Date.now();
  if (now - (authFailures.get(reason) ?? 0) < 60_000) return;
  authFailures.set(reason, now);
  log(`Refused a request: signature ${reason}`);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://gateway');
  const route = `${req.method} ${url.pathname}`;
  if (route !== 'GET /health' && route !== 'POST /v1/chat/completions') return refuse(res, 404, 'not_found', 'Not found');

  const body = await readBody(req, config.maxBodyBytes);
  if (body === null) return refuse(res, 413, 'too_large', 'Request too large');
  const verdict = verifyRequest([config.secret, config.previousSecret], 'inference', { method: req.method ?? 'GET', path: url.pathname, body }, req.headers, nonces);
  if (!verdict.ok) {
    logAuthFailure(verdict.reason);
    return refuse(res, 401, 'unauthorized', 'Unauthorized');
  }

  if (route === 'GET /health') {
    const state = await ollamaState();
    return send(res, 200, {
      ok: state.runtime === 'ok',
      serverId: config.serverId,
      serverName: config.serverName,
      agentVersion: AGENT_VERSION,
      ollamaVersion: state.version,
      runtime: state.runtime,
      allowedModels: allowedModels(),
      installedModels: state.installed,
      loadedModels: state.loaded,
      activeRequests: slots.active,
      queueDepth: slots.queued,
      maxConcurrency: capacity(),
      maxQueue: maxQueue(),
      sharedActive: peerActive(),
      uptimeMs: Date.now() - STARTED_AT,
      developmentMode: developmentMode(),
    });
  }

  let request: Record<string, unknown>;
  try {
    request = JSON.parse(body);
  } catch {
    return refuse(res, 400, 'bad_request', 'Not JSON');
  }
  if (typeof request.model !== 'string' || !allowedModels().includes(request.model)) {
    return refuse(res, 400, 'model_not_allowed', 'Model not allowed');
  }
  if (shuttingDown || developmentMode()) return refuse(res, 503, 'local_development', 'Not accepting requests (development)');

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  const queued = Date.now();
  if (!(await slots.acquire(config.queueWaitMs, abort.signal))) {
    if (abort.signal.aborted) return;
    return refuse(res, 503, 'local_busy', 'All local slots and queue places are in use');
  }
  const started = Date.now();
  const timer = setTimeout(() => abort.abort(), config.requestTimeoutMs);
  const streaming = request.stream === true;
  let ok = false;
  try {
    const upstream = await fetch(`${config.ollamaUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: abort.signal,
    });
    if (streaming && upstream.ok && upstream.body) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
      ok = true;
    } else {
      const text = await upstream.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return refuse(res, 502, 'runtime_error', `Ollama answered HTTP ${upstream.status} without JSON`);
      }
      ok = upstream.ok;
      send(res, upstream.status, upstream.ok ? withoutThinking(parsed) : parsed);
    }
    log(`${request.model}${streaming ? ' (stream)' : ''}: ${ok ? 'ok' : 'failed'} in ${Date.now() - started} ms (waited ${started - queued} ms; ${slots.active} active, ${slots.queued} queued)`);
  } catch (error) {
    if (!res.headersSent) refuse(res, 502, 'runtime_error', abort.signal.aborted ? 'Canceled or timed out' : `Ollama: ${(error as Error).message}`);
    else res.destroy();
    log(`${request.model}: failed after ${Date.now() - started} ms: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    noteResult(ok, Date.now() - started);
    slots.release();
  }
}

// ---- Heartbeat ----

// Memory the models could still use. On macOS os.freemem() counts only truly free pages, so add the inactive and
// speculative pages the system hands back on demand (vm_stat)
function availableMemoryBytes(): number {
  if (process.platform !== 'darwin') return freemem();
  try {
    const text = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 1000 });
    const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 16384);
    const pages = (name: string) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
    return (pages('free') + pages('inactive') + pages('speculative')) * pageSize;
  } catch {
    return freemem();
  }
}

// Apple silicon's GPU busy percentage, which ioreg reports without administrator rights; null elsewhere
function gpuUtilization(): number | null {
  if (process.platform !== 'darwin') return null;
  try {
    const text = execFileSync('/usr/sbin/ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8', timeout: 1000 });
    const match = /"Device Utilization %"=(\d+)/.exec(text);
    return match ? Math.min(100, Number(match[1])) : null;
  } catch {
    return null;
  }
}

let lastHeartbeatState = '';

async function sendHeartbeat(accepting = !shuttingDown && !developmentMode()): Promise<{ status: number; body: string } | null> {
  if (!config.heartbeatUrl) return null;
  const state = await ollamaState();
  const allowed = allowedModels();
  const body = JSON.stringify({
    serverId: config.serverId,
    serverName: config.serverName,
    gatewayUrl: config.publicUrl || null,
    sentAt: Date.now(),
    startedAt: STARTED_AT,
    agentVersion: AGENT_VERSION,
    ollamaVersion: state.version,
    runtime: state.runtime,
    // Every model Ollama has, so the Admin page can offer new ones; only allowed ones are ever served
    installedModels: state.installed.slice(0, 100),
    loadedModels: state.loaded.filter((m) => allowed.includes(m)),
    activeRequests: slots.active,
    queueDepth: slots.queued,
    maxConcurrency: capacity(),
    maxQueue: maxQueue(),
    sharedActive: peerActive(),
    sharedMaxConcurrency: config.sharedMax,
    avgLatencyMs: avgLatency(),
    lastSuccessAt: stats.lastSuccessAt,
    completed: stats.completed,
    failed: stats.failed,
    cpuLoad: Math.round((loadavg()[0] / Math.max(1, cpus().length)) * 100) / 100,
    gpuUtilization: gpuUtilization(),
    freeMemoryBytes: availableMemoryBytes(),
    totalMemoryBytes: totalmem(),
    accepting: accepting && state.runtime === 'ok',
    developmentMode: developmentMode(),
  });
  const url = new URL(config.heartbeatUrl);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signRequest(config.secret, 'heartbeat', { method: 'POST', path: url.pathname, body }) },
    body,
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  if (response.ok) {
    try {
      const answer = JSON.parse(text) as { maxConcurrency?: number; maxQueue?: number; heartbeatIntervalMs?: number; allowedModels?: string[] };
      site.maxConcurrency = Number.isInteger(answer.maxConcurrency) ? answer.maxConcurrency! : site.maxConcurrency;
      site.maxQueue = Number.isInteger(answer.maxQueue) ? answer.maxQueue! : site.maxQueue;
      site.allowedModels = Array.isArray(answer.allowedModels) ? answer.allowedModels.filter((m) => typeof m === 'string') : site.allowedModels;
      if (Number.isInteger(answer.heartbeatIntervalMs) && answer.heartbeatIntervalMs !== site.heartbeatIntervalMs) {
        site.heartbeatIntervalMs = answer.heartbeatIntervalMs!;
        schedule();
      }
      slots.pump();
    } catch {
      // keep the last settings
    }
  }
  const summary = `HTTP ${response.status} ${text.slice(0, 160)} (Ollama ${state.runtime}${state.version ? ` ${state.version}` : ''}, serving ${allowed.filter((m) => state.installed.includes(m)).join(', ') || 'none'})`;
  if (summary.replace(/"serverTime":\d+/, '') !== lastHeartbeatState) {
    log(`Heartbeat: ${summary}`);
    lastHeartbeatState = summary.replace(/"serverTime":\d+/, '');
  }
  return { status: response.status, body: text };
}

if (command === 'heartbeat') {
  if (!config.heartbeatUrl) {
    console.error('LOCAL_AI_HEARTBEAT_URL is not set');
    process.exit(1);
  }
  const result = await sendHeartbeat().catch((error: Error) => ({ status: 0, body: error.message }));
  console.log(result);
  process.exit(result && result.status === 200 ? 0 : 1);
}

// ---- Run ----

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    log(`Gateway error: ${(error as Error).message}`);
    if (!res.headersSent) refuse(res, 500, 'internal', 'Internal error');
  });
});
server.requestTimeout = config.requestTimeoutMs + config.queueWaitMs + 10_000;
server.listen(config.port, config.host, () => {
  log(`TalkNinja local AI gateway ${AGENT_VERSION} on http://${config.host}:${config.port} as ${config.serverId} (${config.serverName})`);
  log(
    `Models: ${config.models.join(', ')}; ${config.maxConcurrency} at a time, ${config.maxQueue} waiting; ` +
      `sharing: ${config.sharedMax === null ? 'off' : `${config.sharedMax} total (RacingCoach ${peerSecret ? 'probed live' : `reserved ${config.peerReserved}`})`}; ` +
      `development switch ${developmentMode() ? 'ON' : 'off'}`
  );
  if (!config.heartbeatUrl) log('LOCAL_AI_HEARTBEAT_URL is not set: no heartbeats, so the website treats this server as offline');
});

const beat = () =>
  sendHeartbeat().catch((error: Error) => {
    const summary = `failed: ${error.message}`;
    if (summary !== lastHeartbeatState) {
      log(`Heartbeat ${summary}`);
      lastHeartbeatState = summary;
    }
  });

let interval: ReturnType<typeof setInterval> | null = null;
function schedule() {
  if (interval) clearInterval(interval);
  interval = setInterval(beat, Math.max(2_000, site.heartbeatIntervalMs ?? config.heartbeatIntervalMs));
}
void beat();
schedule();
const peerTimer = peerSecret
  ? setInterval(() => {
      void probePeer().then(() => slots.pump());
    }, 2_000)
  : null;
void probePeer();

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: telling the website this server is stopping, then finishing ${slots.active} request(s)`);
  if (interval) clearInterval(interval);
  if (peerTimer) clearInterval(peerTimer);
  slots.drain();
  // One last heartbeat saying not accepting, so the website stops routing here at once rather than after the threshold
  await sendHeartbeat(false).catch(() => {});
  server.close();
  const deadline = Date.now() + 15_000;
  while (slots.active > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
