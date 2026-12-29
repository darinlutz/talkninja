import { NextResponse } from 'next/server';
import { aiServicesOn } from '@/lib/aiKillSwitch';
import { accessTo, endAvatar, reportAvatar, type AvatarSessionReport } from '@/lib/avatars/store';
import { isFriendScenario } from '@/lib/friendScenarios';
import { getCurrentUser } from '@/lib/session';
import { checkSpendSoon, readSpendToday } from '@/lib/spendMonitor';

// POST /api/avatars/session/[id] { report, end? }: the heartbeat of the browser holding a live character, or its end
// (also sent with sendBeacon as the page goes). Answers { stop }: null, or why the browser must end it. The server's
// clock decides how long it ran. Only needs a login, so a session can always be ended.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const END_REASONS = ['user', 'disabled', 'idle', 'timeUp', 'pageClosed', 'connection', 'startTimeout', 'conversationEnded', 'reconnect', 'switched', 'budget', 'stopped', 'unsupported'] as const;
const ERROR_CODES = ['connection', 'startTimeout', 'unsupported'] as const;

const count = (v: unknown, max: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : null);

function parseReport(raw: unknown): AvatarSessionReport {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    live: r.live === true,
    initMs: count(r.initMs, 120_000),
    replies: count(r.replies, 10_000) ?? 0,
    interruptions: count(r.interruptions, 10_000) ?? 0,
    responseMs: Array.isArray(r.responseMs) ? r.responseMs.filter((n) => count(n, 120_000) !== null).slice(0, 20) : [],
    conversationId: typeof r.conversationId === 'string' && /^[\w-]{1,80}$/.test(r.conversationId) ? r.conversationId : null,
    scenario: isFriendScenario(r.scenario) ? r.scenario : null,
    errorCode: ERROR_CODES.find((c) => c === r.errorCode) ?? null,
  };
}

const answer = (stop: 'over' | 'stopped' | 'budget' | null) => NextResponse.json({ stop }, { headers: { 'Cache-Control': 'private, no-store' } });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Please log in' }, { status: 401 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const text = await request.text().catch(() => '');
  let body: { report?: unknown; end?: unknown } | null = null;
  try {
    body = text.length <= 4096 ? JSON.parse(text) : null;
  } catch {
    // An end without a report still ends below; anything else is an empty heartbeat
  }
  try {
    const character = await reportAvatar(user.id, id, parseReport(body?.report));
    const end = END_REASONS.find((r) => r === body?.end);
    if (end) {
      await endAvatar(user.id, id, end);
      checkSpendSoon();
      return answer('over');
    }
    if (!character) return answer('over');
    if (!(await aiServicesOn()) || (await accessTo(user, character)) !== null) return answer('stopped');
    checkSpendSoon();
    const spend = await readSpendToday();
    return answer(spend.totalUsd >= spend.limits.ceilingUsd ? 'budget' : null);
  } catch (error) {
    console.error('Live character report error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Failed to record' }, { status: 500 });
  }
}
