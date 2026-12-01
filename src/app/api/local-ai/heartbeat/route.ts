import { NextResponse } from 'next/server';
import { z } from 'zod';
import { SERVER_ID_PATTERN } from '@/lib/aiGateway/config';
import { localAiSecrets, validGatewayUrl } from '@/lib/aiGateway/connection';
import { verifyRequest } from '@/lib/aiGateway/signing';
import { heartbeatNonces, heartbeatTooSoon, recordHeartbeat } from '@/lib/aiGateway/state';
import { loadGatewayConfig, persistHeartbeat, registerFromHeartbeat } from '@/lib/aiGateway/store';

// A local AI server's heartbeat (docs/ai-gateway.md), sent every 10 s by local-ai/gateway.ts on the Mac. No sign-in:
// the request must be signed with TalkNinja's LOCAL_AI_SHARED_SECRET (src/lib/aiGateway/signing.ts: a timestamp
// within 60 s of this server's clock and a nonce not seen before, so it can't be replayed; RacingCoach's signatures
// can't pass). A first signed heartbeat registers the server; one an Admin disabled is refused. Availability is judged
// by when it arrived here, never the Mac's clock. At most one per server a second, 16 KB each. The answer carries the
// Admin page's limits, which the Mac applies without a restart (never above its own).

const MAX_BODY = 16 * 1024;

const models = z.array(z.string().min(1).max(100)).max(100);
const count = z.number().int().min(0).max(100_000);
const heartbeatSchema = z.object({
  serverId: z.string().regex(SERVER_ID_PATTERN),
  serverName: z.string().min(1).max(60),
  gatewayUrl: z.string().max(200).nullable(),
  sentAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative(),
  agentVersion: z.string().max(40),
  ollamaVersion: z.string().max(40).nullable(),
  runtime: z.enum(['ok', 'down']),
  installedModels: models,
  loadedModels: models,
  activeRequests: count,
  queueDepth: count,
  maxConcurrency: z.number().int().min(0).max(64),
  maxQueue: z.number().int().min(0).max(1000),
  sharedActive: count.nullable(),
  sharedMaxConcurrency: z.number().int().min(0).max(64).nullable(),
  avgLatencyMs: z.number().nonnegative().max(3_600_000).nullable(),
  lastSuccessAt: z.number().int().nonnegative().nullable(),
  completed: count,
  failed: count,
  cpuLoad: z.number().nonnegative().max(1000).nullable(),
  gpuUtilization: z.number().min(0).max(100).nullable(),
  freeMemoryBytes: z.number().nonnegative().nullable(),
  totalMemoryBytes: z.number().nonnegative().nullable(),
  accepting: z.boolean(),
  developmentMode: z.boolean(),
});

const lastLogged = new Map<string, number>();
function logRefusal(reason: string) {
  const now = Date.now();
  if (now - (lastLogged.get(reason) ?? 0) < 60_000) return;
  lastLogged.set(reason, now);
  console.warn(`Local AI heartbeat refused: ${reason}`);
}

async function readLimited(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function POST(request: Request) {
  const secrets = localAiSecrets();
  if (secrets.length === 0) {
    logRefusal('LOCAL_AI_SHARED_SECRET is not configured');
    return NextResponse.json({ error: 'Local AI is not configured' }, { status: 503 });
  }
  const body = await readLimited(request).catch(() => null);
  if (body === null) return NextResponse.json({ error: 'Too large' }, { status: 413 });

  const path = new URL(request.url).pathname;
  const verdict = verifyRequest(secrets, 'heartbeat', { method: 'POST', path, body }, request.headers, heartbeatNonces());
  if (!verdict.ok) {
    logRefusal(`signature ${verdict.reason}`);
    return NextResponse.json({ error: 'Unauthorized', reason: verdict.reason }, { status: 401 });
  }

  let heartbeat: z.infer<typeof heartbeatSchema>;
  try {
    heartbeat = heartbeatSchema.parse(JSON.parse(body));
  } catch {
    logRefusal('malformed body');
    return NextResponse.json({ error: 'Bad heartbeat' }, { status: 400 });
  }
  if (heartbeatTooSoon(heartbeat.serverId)) return NextResponse.json({ error: 'Too many heartbeats' }, { status: 429 });

  const gatewayUrl = heartbeat.gatewayUrl === null ? null : validGatewayUrl(heartbeat.gatewayUrl, process.env.NODE_ENV === 'production');
  if (heartbeat.gatewayUrl !== null && gatewayUrl === null) {
    logRefusal(`server ${heartbeat.serverId} sent a gateway URL that isn't allowed`);
    return NextResponse.json({ error: 'Gateway URL not allowed (https, a public host name, no path)' }, { status: 400 });
  }

  try {
    const server = await registerFromHeartbeat(heartbeat, gatewayUrl);
    if (!server.enabled) {
      logRefusal(`server ${heartbeat.serverId} is disabled`);
      return NextResponse.json({ error: 'Server disabled on the Admin page' }, { status: 403 });
    }
    recordHeartbeat(heartbeat);
    void persistHeartbeat(heartbeat);
    const { global, localModels } = await loadGatewayConfig();
    return NextResponse.json({
      ok: true,
      routingMode: global.routingMode,
      localEnabled: global.localEnabled,
      maxConcurrency: global.maxConcurrentLocal,
      maxQueue: global.maxLocalQueue,
      heartbeatIntervalMs: global.heartbeatIntervalMs,
      allowedModels: localModels.filter((m) => m.enabled).map((m) => m.id),
      serverTime: Date.now(),
    });
  } catch (error) {
    console.error('Local AI heartbeat error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
