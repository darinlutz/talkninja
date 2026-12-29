// The Friend tab's voice conversation, server side: an ElevenLabs agent (speech recognition, chat model and voice in
// one low-latency WebRTC conversation with an open microphone that can be interrupted, like RacingCoach's Live Radio).
//
// The browser talks straight to ElevenLabs with a single-use token from here, so the API key and voice IDs never reach
// it and the audio never passes through our server. Nobody has to set the agents up: each language and speaker's agent
// is created in the ElevenLabs account the first time it's needed, remembered in "SiteSettings"
// (friend_agent:<language code>:<gender>), and updated when its settings (src/lib/friendVoiceConfig.ts) or its voice
// (Voice Management) change. ELEVENLABS_API_KEY needs ElevenAgents write and Voices read access.
import { createHash } from 'node:crypto';
import { assertAiServicesOn } from './aiKillSwitch';
import { query, transaction } from './db';
import { ElevenLabsError, elevenLabsApiKey } from './elevenLabs';
import { friendAgentConfig } from './friendVoiceConfig';
import type { Language } from './languages';
import { elevenLabsLanguageCode, isValidVoiceId, SLOW_SPEED, type VoiceGender } from './voiceConfig';
import { resolveVoice } from './voiceSettings';

const API = 'https://api.elevenlabs.io';
const TIMEOUT_MS = 10_000;

async function call(path: string, init: { method?: string; body?: unknown } = {}): Promise<Record<string, unknown>> {
  await assertAiServicesOn();
  const key = elevenLabsApiKey();
  if (!key) throw new ElevenLabsError('ELEVENLABS_API_KEY is not set', null, true);
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'xi-api-key': key, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new ElevenLabsError(`ElevenLabs agents request failed: ${error instanceof Error ? error.message : String(error)}`, null, false);
  }
  if (!response.ok) {
    // The body says why (e.g. a key without ElevenAgents access); it never contains the key
    const detail = (await response.text().catch(() => '')).slice(0, 400);
    throw new ElevenLabsError(`ElevenLabs agents answered ${response.status}: ${detail}`, response.status, [400, 401, 403, 422].includes(response.status));
  }
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

const isGone = (error: unknown): boolean => error instanceof ElevenLabsError && error.status === 404;

// For languages without a voice of their own: one of ElevenLabs' default voices, the same one each time (by name)
const defaultVoices = new Map<VoiceGender, string>();
async function defaultVoice(gender: VoiceGender): Promise<string> {
  const known = defaultVoices.get(gender);
  if (known) return known;
  const { voices } = await call(`/v2/voices?voice_type=default&gender=${gender}&sort=name&sort_direction=asc&page_size=100`);
  const usable = ((Array.isArray(voices) ? voices : []) as { voice_id?: unknown; labels?: { gender?: string; use_case?: string } }[]).filter(
    (v) => isValidVoiceId(v.voice_id) && v.labels?.gender === gender
  );
  const voiceId = (usable.find((v) => v.labels?.use_case?.includes('conversation')) ?? usable[0])?.voice_id;
  if (!isValidVoiceId(voiceId)) throw new ElevenLabsError(`ElevenLabs has no default ${gender} voice`, null, true);
  defaultVoices.set(gender, voiceId);
  return voiceId;
}

type SavedAgent = { id: string; version: string };
// This server's copy, so a conversation usually starts without a database read
const agents = new Map<string, SavedAgent>();

function parseAgent(value: string | undefined): SavedAgent | null {
  try {
    const saved = JSON.parse(value ?? 'null') as Partial<SavedAgent> | null;
    return typeof saved?.id === 'string' && typeof saved.version === 'string' ? { id: saved.id, version: saved.version } : null;
  } catch {
    return null;
  }
}

async function friendAgent(language: Language, gender: VoiceGender): Promise<{ key: string; id: string }> {
  // The site speaks slowly unless a learner asks for normal speed
  const voice = await resolveVoice(language, gender, true);
  const voiceId = voice.provider === 'elevenlabs' ? voice.voiceId : await defaultVoice(gender);
  const config = friendAgentConfig({ language, gender, voiceId, speed: SLOW_SPEED });
  const version = createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
  const key = `friend_agent:${elevenLabsLanguageCode(language)}:${gender}`;

  const known = agents.get(key);
  if (known?.version === version) return { key, id: known.id };

  // One at a time per agent, so two learners starting together don't create it twice
  const id = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const { rows } = await client.query<{ value: string }>('SELECT value FROM "SiteSettings" WHERE key = $1', [key]);
    const saved = parseAgent(rows[0]?.value);
    if (saved?.version === version) return saved.id;
    let agentId: string | null = null;
    if (saved) {
      try {
        await call(`/v1/convai/agents/${encodeURIComponent(saved.id)}`, { method: 'PATCH', body: config });
        agentId = saved.id;
      } catch (error) {
        // Deleted in the ElevenLabs dashboard: a new one is made
        if (!isGone(error)) throw error;
      }
    }
    if (!agentId) {
      const created = await call('/v1/convai/agents/create', { method: 'POST', body: config });
      if (typeof created.agent_id !== 'string') throw new ElevenLabsError('ElevenLabs created no agent', null, false);
      agentId = created.agent_id;
      console.log(`ElevenLabs agent ${agentId} created: ${config.name}`);
    }
    await client.query(
      `INSERT INTO "SiteSettings" (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify({ id: agentId, version })]
    );
    return agentId;
  });
  agents.set(key, { id, version });
  return { key, id };
}

async function conversationToken(agentId: string): Promise<string> {
  // participant_name is a fixed word: nothing about the learner is sent
  const body = await call(`/v1/convai/conversation/token?agent_id=${encodeURIComponent(agentId)}&participant_name=learner`);
  if (typeof body.token !== 'string' || !body.token) {
    throw new ElevenLabsError('ElevenLabs conversation token response had no token', null, false);
  }
  return body.token;
}

// A single-use token for one conversation
export async function createFriendConversation(language: Language, gender: VoiceGender): Promise<string> {
  const agent = await friendAgent(language, gender);
  try {
    return await conversationToken(agent.id);
  } catch (error) {
    if (!isGone(error)) throw error;
    // The agent was deleted in the ElevenLabs dashboard: forget it and make a new one
    agents.delete(agent.key);
    await query('DELETE FROM "SiteSettings" WHERE key = $1', [agent.key]);
    return conversationToken((await friendAgent(language, gender)).id);
  }
}

// The voice conversations a learner has started in the last 30 days (failed and refused ones don't count)
export async function friendVoiceSessionsUsed(userId: number): Promise<number> {
  const [row] = await query<{ used: number }>(
    `SELECT count(*)::int AS used FROM "AiUsage"
     WHERE user_id = $1 AND feature = 'friendVoice' AND NOT blocked AND NOT failed AND created_at > now() - interval '30 days'`,
    [userId]
  );
  return row?.used ?? 0;
}
