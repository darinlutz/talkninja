import type { DateRange } from '../aiGateway/reports';
import { query } from '../db';
import type { AvatarCharacter } from './characters';
import { ensureAvatarSchema } from './schema';

// The numbers on AI Management's Live Characters section (docs/ai-avatars.md), from "AvatarSessions". Days are UTC.
// Costs are estimates (Runway reports none per session): a running session at what it has run so far isn't in them.

const SECONDS = `CASE WHEN live_at IS NULL THEN 0 ELSE LEAST(max_seconds, EXTRACT(EPOCH FROM COALESCE(ended_at, now()) - live_at)) END`;
const DAY = `started_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
const MONTH = `started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

export type AvatarTotals = { sessions: number; seconds: number; usd: number; failed: number; fallbacks: number };
const TOTALS = `count(*)::int AS sessions, COALESCE(sum(${SECONDS}), 0)::float8 AS seconds,
  COALESCE(sum(estimated_cost_usd), 0)::float8 AS usd, count(*) FILTER (WHERE status = 'failed')::int AS failed,
  count(*) FILTER (WHERE voice_fallback)::int AS fallbacks`;

export const AVATAR_BREAKDOWNS = { character: 'character_key', user: `u.user_name || ' (#' || a.user_id || ')'`, language: 'a.language', scenario: 'a.scenario', tier: 'a.tier' } as const;
export type AvatarBreakdown = keyof typeof AVATAR_BREAKDOWNS;

export type AvatarReport = {
  range: DateRange;
  active: number;
  today: AvatarTotals;
  month: AvatarTotals;
  avgInitMs: number | null;
  avgResponseMs: number | null;
  characters: Partial<Record<AvatarCharacter, AvatarTotals & { lastUsed: string }>>;
  breakdowns: Record<AvatarBreakdown, ({ label: string } & AvatarTotals)[]>;
  recent: {
    id: string; user: string; character: string; scenario: string; language: string; startedAt: string; seconds: number; status: string;
    endReason: string | null; fallback: boolean; initMs: number | null; responseMs: number | null; usd: number | null;
  }[];
  errors: { at: string; character: string; code: string; message: string | null }[];
  spendEvents: { day: string; kind: 'alert' | 'ceiling'; spentUsd: number; limitUsd: number; at: string }[];
};

export async function readAvatarReport(range: DateRange): Promise<AvatarReport> {
  await ensureAvatarSchema();
  const inRange = `a.started_at >= $1::date::timestamp AT TIME ZONE 'UTC' AND a.started_at < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'`;
  const dates = [range.from, range.to];
  const totals = (where: string) => query<AvatarTotals>(`SELECT ${TOTALS} FROM "AvatarSessions" WHERE ${where}`).then((r) => r[0]);
  const keys = Object.keys(AVATAR_BREAKDOWNS) as AvatarBreakdown[];
  const [today, month, [now], characters, recent, errors, spendEvents, ...groups] = await Promise.all([
    totals(DAY),
    totals(MONTH),
    query<{ active: number; init: number | null; response: number | null }>(
      `SELECT (SELECT count(*) FROM "AvatarSessions" WHERE ended_at IS NULL)::int AS active,
              (SELECT avg(a.init_ms)::float8 FROM "AvatarSessions" a WHERE ${inRange}) AS init,
              (SELECT avg(ms)::float8 FROM "AvatarSessions" a, unnest(a.response_ms) ms WHERE ${inRange}) AS response`,
      dates
    ),
    query<AvatarTotals & { character_key: AvatarCharacter; last: Date }>(
      `SELECT character_key, max(started_at) AS last, ${TOTALS} FROM "AvatarSessions" GROUP BY character_key`
    ),
    query(
      `SELECT a.id, u.user_name, a.character_key, a.scenario, a.language, a.started_at, (${SECONDS})::float8 AS seconds, a.status, a.end_reason,
              a.voice_fallback, a.init_ms, (SELECT avg(ms)::float8 FROM unnest(a.response_ms) ms) AS response, a.estimated_cost_usd AS usd
       FROM "AvatarSessions" a JOIN "Users" u ON u.id = a.user_id ORDER BY a.started_at DESC LIMIT 25`
    ),
    query<{ started_at: Date; character_key: string; error_code: string; error_message: string | null }>(
      `SELECT started_at, character_key, error_code, error_message FROM "AvatarSessions" WHERE error_code IS NOT NULL ORDER BY started_at DESC LIMIT 15`
    ),
    query<{ day: string; kind: 'alert' | 'ceiling'; spent_usd: number; limit_usd: number; created_at: Date }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, kind, spent_usd, limit_usd, created_at FROM "SpendEvents" ORDER BY created_at DESC LIMIT 20`
    ),
    ...keys.map((key) =>
      query<{ label: string } & AvatarTotals>(
        `SELECT ${AVATAR_BREAKDOWNS[key]} AS label, ${TOTALS} FROM "AvatarSessions" a JOIN "Users" u ON u.id = a.user_id
         WHERE ${inRange} GROUP BY 1 ORDER BY usd DESC, sessions DESC LIMIT 25`,
        dates
      )
    ),
  ]);
  return {
    range,
    active: now.active,
    today,
    month,
    avgInitMs: now.init,
    avgResponseMs: now.response,
    characters: Object.fromEntries(characters.map(({ character_key, last, ...t }) => [character_key, { ...t, lastUsed: last.toISOString() }])),
    breakdowns: Object.fromEntries(keys.map((key, i) => [key, groups[i]])) as AvatarReport['breakdowns'],
    recent: recent.map((r) => ({
      id: r.id, user: r.user_name, character: r.character_key, scenario: r.scenario, language: r.language, startedAt: r.started_at.toISOString(),
      seconds: r.seconds, status: r.status, endReason: r.end_reason, fallback: r.voice_fallback, initMs: r.init_ms, responseMs: r.response, usd: r.usd,
    })),
    errors: errors.map((e) => ({ at: e.started_at.toISOString(), character: e.character_key, code: e.error_code, message: e.error_message })),
    spendEvents: spendEvents.map((e) => ({ day: e.day, kind: e.kind, spentUsd: e.spent_usd, limitUsd: e.limit_usd, at: e.created_at.toISOString() })),
  };
}
