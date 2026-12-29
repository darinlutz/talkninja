import { randomUUID } from 'node:crypto';
import { query, transaction } from '../db';
import type { FriendScenario } from '../friendScenarios';
import type { Language } from '../languages';
import { currentSpendLimits, otherSpendTodayUsd } from '../spendMonitor';
import type { User } from '../users';
import { elevenLabsLanguageCode } from '../voiceConfig';
import { AVATAR_CHARACTERS, characterForScenario, type AvatarCharacter } from './characters';
import { avatarConfigured, characterId, deleteConversation, endCharacter, providerError, startCharacter, type AvatarConnection } from './provider';
import {
  avatarAccess,
  avatarAllowance,
  avatarCostUsd,
  avatarCredits,
  parseAvatarSettings,
  STALE_SECONDS,
  type AvatarRefusal,
  type AvatarSettings,
} from './rules';
import { ensureAvatarSchema } from './schema';

// Live characters' storage and session lifecycle (docs/ai-avatars.md), ported from RacingCoach: settings,
// "AvatarSessions", the learner's own switch, and the sweep that ends sessions whose browser went away. Every read and
// write of a session takes the account's ID with the session's.

const SETTINGS_KEY = 'ai_avatars';
const CACHE_MS = 30_000;
// One lock for starting sessions, so two starts at once can't both take the last place or the last of the budget
const START_LOCK = 'talkninja.avatar_sessions';
const MAX_LATENCY_SAMPLES = 200;

const shared = globalThis as unknown as { avatarStore?: { settings: { at: number; value: AvatarSettings } | null; sweeping: boolean; timer: boolean } };
const s = (shared.avatarStore ??= { settings: null, sweeping: false, timer: false });

export async function getAvatarSettings(): Promise<AvatarSettings> {
  if (s.settings && Date.now() - s.settings.at < CACHE_MS) return s.settings.value;
  await ensureAvatarSchema();
  const [row] = await query<{ value: string }>('SELECT value FROM "SiteSettings" WHERE key = $1', [SETTINGS_KEY]);
  let raw: unknown = null;
  try {
    raw = row ? JSON.parse(row.value) : null;
  } catch {
    // A broken value means the defaults
  }
  s.settings = { at: Date.now(), value: parseAvatarSettings(raw) };
  return s.settings.value;
}

export async function setAvatarSettings(raw: unknown, userId: number): Promise<AvatarSettings> {
  const value = parseAvatarSettings(raw);
  await ensureAvatarSchema();
  await query(
    `INSERT INTO "SiteSettings" (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [SETTINGS_KEY, JSON.stringify(value), userId]
  );
  s.settings = { at: Date.now(), value };
  return value;
}

export async function accessTo(user: User, character: AvatarCharacter) {
  return avatarAccess(user, character, await getAvatarSettings(), avatarConfigured(character));
}

// What the page needs to show the panel: the learner's switch, and the characters they're offered (live video; every
// character still has its portrait)
export type AvatarOffer = { enabled: boolean; characters: Record<AvatarCharacter, boolean> };

export async function avatarOffer(user: User): Promise<AvatarOffer> {
  const settings = await getAvatarSettings();
  const [row] = await query<{ visual_conversations: boolean | null }>('SELECT visual_conversations FROM "Users" WHERE id = $1', [user.id]);
  const characters = Object.fromEntries(
    (Object.keys(AVATAR_CHARACTERS) as AvatarCharacter[]).map((c) => [c, avatarAccess(user, c, settings, avatarConfigured(c)) === null])
  ) as Record<AvatarCharacter, boolean>;
  return { enabled: row?.visual_conversations ?? settings.defaultOn, characters };
}

export async function setAvatarPreference(userId: number, enabled: boolean): Promise<void> {
  await ensureAvatarSchema();
  await query('UPDATE "Users" SET visual_conversations = $2 WHERE id = $1', [userId, enabled]);
}

type OpenRow = { id: string; user_id: number; provider_session_id: string | null };

// Ended rows' estimated cost, plus the most each open one can still cost
async function committed(run: <T>(sql: string, params?: unknown[]) => Promise<T[]>, settings: AvatarSettings, otherDayUsd: number) {
  const rows = await run<{ open: boolean; today: boolean; cost: number | null; max_seconds: number }>(
    `SELECT ended_at IS NULL AS open, started_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS today,
            estimated_cost_usd AS cost, max_seconds
     FROM "AvatarSessions" WHERE started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' OR ended_at IS NULL`
  );
  const usd = (r: (typeof rows)[number]) => (r.open ? avatarCostUsd(r.max_seconds, settings.price) : (r.cost ?? 0));
  return {
    otherDayUsd,
    open: rows.filter((r) => r.open).length,
    dayUsd: rows.filter((r) => r.today || r.open).reduce((sum, r) => sum + usd(r), 0),
    monthUsd: rows.reduce((sum, r) => sum + usd(r), 0),
  };
}

export type StartedAvatar = { id: string; character: AvatarCharacter; connection: AvatarConnection; maxSeconds: number; idleSeconds: number };

// The character comes from the kind of chat, here, never from the request
export async function startAvatar(user: User, chat: { scenario: FriendScenario; language: Language }): Promise<StartedAvatar | { refusal: AvatarRefusal }> {
  const character = characterForScenario(chat.scenario);
  await ensureAvatarSchema();
  const refusal = await accessTo(user, character);
  if (refusal) return { refusal };
  const settings = await getAvatarSettings();
  const avatarId = characterId(character)!;
  await sweepAvatarSessions();
  const [limits, otherDayUsd] = await Promise.all([currentSpendLimits(), otherSpendTodayUsd()]);
  const id = randomUUID();
  // One session per learner: another tab's is ended before this one starts. Checked again under the lock, as that tab may
  // be starting at this very moment
  const takePlace = () => transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [START_LOCK]);
    const mine = await client.query<{ id: string }>('SELECT id FROM "AvatarSessions" WHERE user_id = $1 AND ended_at IS NULL', [user.id]);
    if (mine.rows.length) return { mine: mine.rows.map((row) => row.id) };
    const allowance = avatarAllowance(settings, limits.ceilingUsd, await committed(async <T,>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[], settings, otherDayUsd));
    if ('refusal' in allowance) return allowance;
    await client.query(
      `INSERT INTO "AvatarSessions" (id, user_id, character_key, character_id, scenario, language, tier, max_seconds) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, user.id, character, avatarId, chat.scenario, chat.language, user.role === 'Admin' ? 'Admin' : 'Subscriber', allowance.seconds]
    );
    return allowance;
  });
  let place = await takePlace();
  for (let tries = 0; 'mine' in place && tries < 5; tries++) {
    for (const other of place.mine) await endAvatar(user.id, other, 'superseded');
    place = await takePlace();
  }
  if ('mine' in place) return { refusal: 'busy' };
  if ('refusal' in place) return place;

  try {
    const started = await startCharacter({ sessionId: id, characterId: avatarId, maxSeconds: place.seconds });
    const kept = await query<{ ended_at: Date | null }>(
      'UPDATE "AvatarSessions" SET provider_session_id = $2 WHERE id = $1 RETURNING ended_at',
      [id, started.providerSessionId]
    );
    // Ended while it was starting (the learner hung up, another tab took over, or the account was deleted)
    if (!kept[0] || kept[0].ended_at) {
      const credits = avatarCredits(0, settings.price);
      await query('UPDATE "AvatarSessions" SET estimated_credits = $2, estimated_cost_usd = $3 WHERE id = $1', [id, credits, credits * settings.price.usdPerCredit]);
      await release(id, started.providerSessionId);
    }
    return { id, character, connection: started.connection, maxSeconds: place.seconds, idleSeconds: settings.idleSeconds };
  } catch (error) {
    const failure = providerError(error);
    await query(
      `UPDATE "AvatarSessions" SET status = 'failed', ended_at = now(), end_reason = 'startFailed', voice_fallback = true, error_code = $2,
              error_message = $3, estimated_credits = 0, estimated_cost_usd = 0 WHERE id = $1`,
      [id, failure.code, failure.message]
    );
    throw failure;
  }
}

export type AvatarSessionReport = {
  live: boolean;
  initMs: number | null;
  replies: number;
  interruptions: number;
  responseMs: number[];
  conversationId: string | null;
  // Another kind of chat with the same character keeps its session
  scenario: FriendScenario | null;
  errorCode: string | null;
};

// A heartbeat from the browser holding the session: its character, or null when it isn't this account's or is over
export async function reportAvatar(userId: number, id: string, report: AvatarSessionReport): Promise<AvatarCharacter | null> {
  const rows = await query<{ character_key: AvatarCharacter }>(
    `UPDATE "AvatarSessions" SET last_seen_at = now(),
       status = CASE WHEN $3 THEN 'live' ELSE status END,
       live_at = CASE WHEN $3 THEN COALESCE(live_at, now()) ELSE live_at END,
       init_ms = COALESCE(init_ms, $4),
       replies = GREATEST(replies, $5), interruptions = GREATEST(interruptions, $6),
       response_ms = (response_ms || $7::int[])[1:${MAX_LATENCY_SAMPLES}],
       conversation_id = COALESCE($8, conversation_id),
       error_code = COALESCE($9, error_code),
       scenario = CASE WHEN character_key = $11 THEN $10 ELSE scenario END
     WHERE id = $2 AND user_id = $1 AND ended_at IS NULL AND started_at > now() - make_interval(secs => max_seconds + 60)
     RETURNING character_key`,
    [userId, id, report.live, report.initMs, report.replies, report.interruptions, report.responseMs, report.conversationId, report.errorCode,
      report.scenario, report.scenario && characterForScenario(report.scenario)]
  );
  return rows[0]?.character_key ?? null;
}

// The conversation went on by voice after these
const VOICE_FALLBACK_REASONS = new Set(['connection', 'startTimeout', 'startFailed', 'unsupported', 'budget', 'idle', 'timeUp', 'disabled', 'stopped']);

// Ends a session: the row first, so it counts once whoever ends it, then Runway. userId null is the sweep's
export async function endAvatar(userId: number | null, id: string, reason: string): Promise<boolean> {
  const settings = await getAvatarSettings();
  // Counted from when the video was live, which is when Runway's meter was seen to run; from the start when the browser
  // never said, so an unknown is never under-counted
  const [row] = await query<{ provider_session_id: string | null; seconds: number; character_key: AvatarCharacter; language: Language }>(
    `UPDATE "AvatarSessions" SET ended_at = now(), end_reason = $3, voice_fallback = $4,
            status = CASE WHEN live_at IS NULL AND error_code IS NOT NULL THEN 'failed' ELSE 'ended' END
     WHERE id = $2 AND ($1::int IS NULL OR user_id = $1) AND ended_at IS NULL
     RETURNING provider_session_id, character_key, language, LEAST(max_seconds, EXTRACT(EPOCH FROM now() - COALESCE(live_at, started_at)))::float8 AS seconds`,
    [userId, id, reason, VOICE_FALLBACK_REASONS.has(reason)]
  );
  if (!row) return false;
  const credits = row.provider_session_id ? avatarCredits(row.seconds, settings.price) : 0;
  // The agent it spoke for (src/lib/friendAgent.ts keeps their IDs)
  const agentKey = `friend_agent:${elevenLabsLanguageCode(row.language)}:${AVATAR_CHARACTERS[row.character_key].gender}`;
  await query(
    `UPDATE "AvatarSessions" SET estimated_credits = $2, estimated_cost_usd = $3,
       agent_id = (SELECT value::jsonb->>'id' FROM "SiteSettings" WHERE key = $4) WHERE id = $1`,
    [id, credits, credits * settings.price.usdPerCredit, agentKey]
  );
  if (row.provider_session_id) await release(id, row.provider_session_id);
  return true;
}

// Tells Runway; what fails stays uncleared, and the sweep tries again
async function release(id: string, providerSessionId: string): Promise<void> {
  try {
    await endCharacter(id, providerSessionId);
    await deleteConversation(providerSessionId);
    await query('UPDATE "AvatarSessions" SET provider_cleared_at = now() WHERE id = $1', [id]);
  } catch (error) {
    console.warn(`Avatar session ${id} not cleared at Runway yet: ${providerError(error).message}`);
  }
}

// Ends sessions whose browser went quiet or whose time is up, and clears any Runway wasn't told about
export async function sweepAvatarSessions(): Promise<void> {
  if (s.sweeping) return;
  s.sweeping = true;
  try {
    await ensureAvatarSchema();
    const stale = await query<OpenRow & { over: boolean }>(
      `SELECT id, user_id, provider_session_id, started_at < now() - make_interval(secs => max_seconds + 60) AS over
       FROM "AvatarSessions"
       WHERE ended_at IS NULL AND (last_seen_at < now() - make_interval(secs => $1) OR started_at < now() - make_interval(secs => max_seconds + 60))`,
      [STALE_SECONDS]
    );
    for (const row of stale) await endAvatar(null, row.id, row.over ? 'timeUp' : 'abandoned');
    const uncleared = await query<OpenRow>(
      `SELECT id, user_id, provider_session_id FROM "AvatarSessions"
       WHERE ended_at < now() - interval '30 seconds' AND ended_at > now() - interval '7 days'
         AND provider_session_id IS NOT NULL AND provider_cleared_at IS NULL LIMIT 20`
    );
    for (const row of uncleared) await release(row.id, row.provider_session_id!);
  } finally {
    s.sweeping = false;
  }
}

// Before an account's rows are erased: ends its running session and clears any Runway still holds. Never throws, so a
// provider that's down doesn't stop an erasure
export async function clearAvatarSessions(userId: number): Promise<void> {
  try {
    await ensureAvatarSchema();
    const rows = await query<{ id: string; provider_session_id: string | null; ended: boolean }>(
      `SELECT id, provider_session_id, ended_at IS NOT NULL AS ended FROM "AvatarSessions"
       WHERE user_id = $1 AND (ended_at IS NULL OR (provider_session_id IS NOT NULL AND provider_cleared_at IS NULL))`,
      [userId]
    );
    for (const row of rows) {
      if (!row.ended) await endAvatar(userId, row.id, 'accountErased');
      else if (row.provider_session_id) await release(row.id, row.provider_session_id);
    }
  } catch (error) {
    console.error('Avatar sessions not cleared before an erasure:', error instanceof Error ? error.message : error);
  }
}

// Every 20 s on the live server (src/instrumentation.ts), and before each start
export function startAvatarSweep(): void {
  if (s.timer) return;
  s.timer = true;
  setInterval(() => {
    sweepAvatarSessions().catch((error) => console.error('Avatar session sweep failed:', error instanceof Error ? error.message : error));
  }, 20_000).unref();
}

// Today's (UTC) estimated avatar spend, for the spend monitor: open sessions at what they've run so far
export async function avatarSpendTodayUsd(): Promise<number> {
  await ensureAvatarSchema();
  const { price } = await getAvatarSettings();
  const rows = await query<{ cost: number | null; seconds: number }>(
    `SELECT estimated_cost_usd AS cost, LEAST(max_seconds, EXTRACT(EPOCH FROM now() - COALESCE(live_at, started_at)))::float8 AS seconds
     FROM "AvatarSessions" WHERE started_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
  );
  return rows.reduce((sum, r) => sum + (r.cost ?? avatarCostUsd(r.seconds, price)), 0);
}
