// The Friend tab's voice conversation: npm run test:friend-voice (no database, nothing sent to ElevenLabs)
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRIEND_SCENARIO_LABELS, FRIEND_SCENARIO_ROLES, FRIEND_SCENARIOS, FRIEND_VOICE_RESUME, FRIEND_VOICE_START, isFriendScenario } from '../src/lib/friendScenarios.ts';
import {
  FRIEND_VOICE_MAX_SECONDS,
  FRIEND_VOICE_SESSIONS_PER_MONTH,
  friendAgentConfig,
  friendVoiceModel,
  friendVoiceMonthlySessions,
  friendVoiceSupports,
} from '../src/lib/friendVoiceConfig.ts';
import { LANGUAGES } from '../src/lib/languages.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const config = (language = 'Vietnamese') => friendAgentConfig({ language, gender: 'female', voiceId: 'V'.repeat(20), speed: 0.75 });

describe('kinds of chat', () => {
  test('the three the owner asked for, in order', () => {
    assert.deepEqual(FRIEND_SCENARIOS.map((s) => FRIEND_SCENARIO_LABELS[s]), ['Ordering food', 'Purchasing souvenirs', 'Talking to cute girls']);
    assert.ok(isFriendScenario('souvenirs'));
    for (const bad of ['other', '', null, 3, 'toString']) assert.equal(isFriendScenario(bad), false);
  });

  test('the flirting scene is between adults and never sexual', () => {
    assert.match(FRIEND_SCENARIO_ROLES.cuteGirls, /late twenties/);
    assert.match(FRIEND_SCENARIO_ROLES.cuteGirls, /never sexual/);
    assert.match(FRIEND_SCENARIO_ROLES.cuteGirls, /under 18, stop flirting/);
  });
});

describe('agent settings', () => {
  test('the learner can interrupt, and replies start fast', () => {
    const { turn, conversation, tts } = config().conversation_config;
    assert.ok(conversation.client_events.includes('interruption'));
    assert.ok(conversation.client_events.includes('agent_response_correction'));
    assert.equal(turn.speculative_turn, true);
    assert.equal(tts.model_id, 'eleven_flash_v2_5');
    assert.equal(tts.voice_id, 'V'.repeat(20));
    assert.equal(tts.speed, 0.75);
  });

  test('a conversation costs a bounded amount, and an unattended microphone hangs up', () => {
    const { turn, conversation } = config().conversation_config;
    assert.equal(conversation.max_duration_seconds, FRIEND_VOICE_MAX_SECONDS);
    assert.ok(FRIEND_VOICE_MAX_SECONDS <= 900);
    assert.ok(turn.silence_end_call_timeout > 0 && turn.silence_end_call_timeout <= 120);
    assert.equal(friendVoiceMonthlySessions({}), FRIEND_VOICE_SESSIONS_PER_MONTH);
    assert.equal(friendVoiceMonthlySessions({ VOICE_CHAT_SESSIONS_PER_MONTH: '0' }), 0);
    assert.equal(friendVoiceMonthlySessions({ VOICE_CHAT_SESSIONS_PER_MONTH: 'lots' }), FRIEND_VOICE_SESSIONS_PER_MONTH);
  });

  test('private, token only, and only AI companies the Privacy Policy names', () => {
    const c = config();
    assert.equal(c.platform_settings.auth.enable_auth, true);
    assert.equal(c.platform_settings.privacy.record_voice, false);
    assert.equal(c.platform_settings.privacy.retention_days, 0);
    const { llm, backup_llm_config } = c.conversation_config.agent.prompt;
    for (const model of [llm, ...backup_llm_config.order, c.platform_settings.analysis_llm]) {
      assert.match(model, /^(gpt|claude)-/, model);
      // Shut down by OpenAI by 2027-01-14; ElevenLabs refuses to create an agent with one
      assert.doesNotMatch(model, /^gpt-(3|4|5(-|$))/, model);
    }
    // The browser may not replace the prompt, voice or model
    assert.equal('overrides' in c.platform_settings, false);
  });

  test('the prompt has every scene and only variables the route sends', () => {
    const { prompt } = config().conversation_config.agent.prompt;
    for (const role of Object.values(FRIEND_SCENARIO_ROLES)) assert.ok(prompt.includes(role));
    assert.ok(prompt.includes(FRIEND_VOICE_START));
    assert.ok(prompt.includes(FRIEND_VOICE_RESUME));
    const used = [...new Set([...prompt.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].sort();
    assert.deepEqual(used, ['difficulty', 'scenario', 'vocabulary']);
    assert.deepEqual(Object.keys(config().conversation_config.agent.dynamic_variables.dynamic_variable_placeholders).sort(), used);
    assert.match(read('src/app/api/friend/voice/route.ts'), /variables: \{ scenario, difficulty: .*, vocabulary: /);
  });

  test('every language but Latin, each with a model that speaks it', () => {
    for (const language of LANGUAGES) assert.equal(friendVoiceSupports(language), language !== 'Latin', language);
    assert.equal(friendVoiceModel('Spanish'), 'eleven_flash_v2_5');
    for (const language of ['Irish', 'Persian', 'Punjabi', 'Swahili', 'Thai']) assert.equal(friendVoiceModel(language), 'eleven_v4_turbo', language);
  });
});

describe('source guards', () => {
  test('learners are held to the monthly number, Admins are not, before anything is paid for', () => {
    const route = read('src/app/api/friend/voice/route.ts');
    assert.match(route, /if \(!isAdmin\(access\.user\.role\)\) \{\s*const allowed = friendVoiceMonthlySessions/);
    assert.ok(route.indexOf('friendVoiceSessionsUsed(access') < route.indexOf('createFriendConversation(language'));
  });

  test('the page asks for the microphone before a conversation is counted, and hangs up when it closes', () => {
    const chat = read('src/components/FriendVoiceChat.tsx');
    assert.ok(chat.indexOf('await openMicrophone()') < chat.indexOf("fetch('/api/friend/voice'"));
    assert.match(chat, /addEventListener\('pagehide'/);
    // Pause ends the call rather than muting it, and Resume keeps the chat
    assert.match(chat, /finish\(null, false, 'paused'\)/);
    assert.match(chat, /if \(!keepChat\) callbacks\.current\.onStart\(\)/);
    assert.match(chat, /const keepChat = resuming \|\| next\.scenario !== undefined;/);
    assert.match(chat, /sendContextualUpdate\(conversationSoFar\(/);
    assert.doesNotMatch(chat, /localStorage|sessionStorage|voiceId|agentId/);
  });
});
