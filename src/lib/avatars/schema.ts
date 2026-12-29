import { transaction } from '../db';
import { ensureUserSchema } from '../users';

// Live characters' tables (docs/ai-avatars.md). Created on first use with additive statements under an advisory lock,
// like the AI Gateway's (src/lib/aiGateway/schema.ts), so a problem here can't stop sign-in.
//
// Personal data: "AvatarSessions" has one row per character session at Runway: whose, which character and kind of
// chat, the language, when it was live by the server's clock, how it ended, its estimated cost and the latencies the
// browser measured. Never audio, video or words. Deleted with the account, exported, and kept RETENTION_AVATAR_SESSIONS_DAYS.
// "SpendEvents" has no user: the day the spending alert or ceiling was reached (once each a day).

let ready: Promise<void> | null = null;

export function ensureAvatarSchema(): Promise<void> {
  if (!ready) {
    ready = ensureUserSchema()
      .then(() => transaction(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('talkninja_avatar_schema'))");
        await client.query(`CREATE TABLE IF NOT EXISTS "AvatarSessions" (
          id UUID PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES "Users"(id) ON DELETE CASCADE,
          character_key TEXT NOT NULL,
          character_id TEXT NOT NULL,
          scenario TEXT NOT NULL,
          language TEXT NOT NULL,
          tier TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'runway',
          provider_session_id TEXT,
          conversation_id TEXT,
          agent_id TEXT,
          status TEXT NOT NULL DEFAULT 'starting' CHECK (status IN ('starting', 'live', 'ended', 'failed')),
          max_seconds INTEGER NOT NULL,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          live_at TIMESTAMPTZ,
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          ended_at TIMESTAMPTZ,
          end_reason TEXT,
          voice_fallback BOOLEAN NOT NULL DEFAULT false,
          error_code TEXT,
          error_message TEXT,
          init_ms INTEGER,
          response_ms INTEGER[] NOT NULL DEFAULT '{}',
          replies INTEGER NOT NULL DEFAULT 0,
          interruptions INTEGER NOT NULL DEFAULT 0,
          estimated_credits REAL,
          estimated_cost_usd REAL,
          provider_cost_usd REAL,
          provider_cleared_at TIMESTAMPTZ
        )`);
        await client.query(`CREATE INDEX IF NOT EXISTS avatar_sessions_user ON "AvatarSessions" (user_id, started_at)`);
        await client.query(`CREATE INDEX IF NOT EXISTS avatar_sessions_started ON "AvatarSessions" (started_at)`);
        await client.query(`CREATE INDEX IF NOT EXISTS avatar_sessions_open ON "AvatarSessions" (last_seen_at) WHERE ended_at IS NULL`);
        await client.query(`CREATE INDEX IF NOT EXISTS avatar_sessions_uncleared ON "AvatarSessions" (ended_at)
          WHERE ended_at IS NOT NULL AND provider_session_id IS NOT NULL AND provider_cleared_at IS NULL`);
        await client.query(`CREATE TABLE IF NOT EXISTS "SpendEvents" (
          day DATE NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('alert', 'ceiling')),
          spent_usd REAL NOT NULL,
          limit_usd REAL NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (day, kind)
        )`);
        // The learner's own Enable Visual Conversations switch; NULL follows the site's default
        await client.query(`ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS visual_conversations BOOLEAN`);
      }))
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}
