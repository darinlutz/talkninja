// Live characters on the Friend tab (docs/ai-avatars.md): npm run test:avatars (no database, nothing sent to Runway,
// LiveKit or ElevenLabs). The session lifecycle against a database is scripts/avatars-db.test.mjs.
import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VisualPreference } from '../src/lib/avatars/visualPreference.ts';
import { AgentVoice } from '../src/lib/avatars/agentVoice.ts';
import { AvatarSession } from '../src/lib/avatars/avatarSession.ts';
import { AVATAR_CHARACTER_KEYS, AVATAR_CHARACTERS, characterForScenario, isAvatarCharacter } from '../src/lib/avatars/characters.ts';
import { avatarAccess, avatarAllowance, avatarCostUsd, avatarSettingsProblems, DEFAULT_AVATAR_SETTINGS as DEFAULTS, parseAvatarSettings, secondsFor } from '../src/lib/avatars/rules.ts';
import { SpeechGate } from '../src/lib/avatars/speechGate.ts';
import { avatarNotice, canReconnect, conversationState, linkState } from '../src/lib/avatars/view.ts';
import { FRIEND_SCENARIO_PARTNERS, FRIEND_SCENARIOS } from '../src/lib/friendScenarios.ts';
import { DEFAULT_ALERT_USD, DEFAULT_CEILING_USD, spendLimits, spendReached } from '../src/lib/spendRules.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`);
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('video availability when starting a conversation', () => {
  const offer = (available) => Response.json({ enabled: true, characters: { young_lady: available, older_man: false } });
  test('a new start recovers from an unavailable tab and checks the destination scene', async () => {
    const preference = new VisualPreference();
    await preference.refresh(() => {}, async () => offer(false));
    assert.equal(preference.available('cuteGirls'), false);
    await preference.refresh(() => {}, async () => offer(true));
    assert.equal(preference.available('cuteGirls'), true);
    assert.equal(preference.available('orderingFood'), false);
  });
  test('late tab results cannot overwrite Start Talking or the learner’s switch', async () => {
    const preference = new VisualPreference();
    let finish;
    const shown = [];
    const show = (value) => shown.push(value.enabled);
    const pending = preference.refresh(show, () => new Promise((resolve) => { finish = resolve; }));
    await preference.refresh(show, async () => offer(true));
    finish(offer(false));
    await pending;
    assert.deepEqual(shown, [true]);
    assert.equal(preference.available('cuteGirls'), true);
    preference.choose(false);
    assert.equal(preference.available('cuteGirls'), false);
    await preference.refresh(show, async () => offer(true));
    assert.deepEqual(shown, [true, false]);
    assert.equal(preference.available('cuteGirls'), false);
  });
  test('a failed first lookup stays voice only and leaving the tab cancels pending results', async () => {
    const preference = new VisualPreference();
    const shown = [];
    const show = (value) => shown.push(value);
    await preference.refresh(show, async () => Response.error());
    assert.equal(preference.available('cuteGirls'), false);
    const pending = preference.refresh(show, async () => offer(true));
    preference.invalidate();
    await pending;
    assert.deepEqual(shown, []);
    assert.equal(preference.available('cuteGirls'), false);
  });
});

describe('which character plays', () => {
  test('talking to women is the Young Lady; every other kind of chat is the Older Man', () => {
    for (const s of FRIEND_SCENARIOS) assert.equal(characterForScenario(s), s === 'cuteGirls' ? 'young_lady' : 'older_man', s);
  });
  test('an unknown or new kind of chat is the Older Man', () => {
    for (const s of ['hotel', '', null, undefined, 3, {}, 'Talking to cute girls', 'young_lady']) assert.equal(characterForScenario(s), 'older_man');
  });
  test('each has its own voice gender, environment variable and portrait', () => {
    assert.equal(AVATAR_CHARACTERS.young_lady.gender, 'female');
    assert.equal(AVATAR_CHARACTERS.older_man.gender, 'male');
    assert.equal(AVATAR_CHARACTERS.young_lady.env, 'RUNWAY_YOUNG_LADY_CHARACTER_ID');
    assert.equal(AVATAR_CHARACTERS.older_man.env, 'RUNWAY_OLDER_MAN_CHARACTER_ID');
    for (const c of AVATAR_CHARACTER_KEYS) assert.ok(fs.existsSync(path.join(ROOT, 'public', AVATAR_CHARACTERS[c].portrait)));
    assert.equal(isAvatarCharacter('toString'), false);
    for (const s of FRIEND_SCENARIOS) assert.ok(FRIEND_SCENARIO_PARTNERS[s]);
  });
});

describe('settings, price and limits', () => {
  test('anything missing or invalid takes its default, and a slip is reported', () => {
    assert.deepEqual(parseAvatarSettings(null), DEFAULTS);
    assert.deepEqual(parseAvatarSettings({ maxConcurrent: 'lots', eligibility: 'everyone', ceilingDailyUsd: -1 }), DEFAULTS);
    assert.equal(parseAvatarSettings({ characters: { young_lady: false } }).characters.young_lady, false);
    assert.deepEqual(avatarSettingsProblems(DEFAULTS), []);
    assert.deepEqual(avatarSettingsProblems({ ...DEFAULTS, maxConcurrent: 0, alertDailyUsd: 50, ceilingDailyUsd: 40 }), ['maxConcurrent', 'alertDailyUsd']);
  });
  test('Runway’s price: 2 credits and 2 more every 6 seconds, a cent each', () => {
    assert.ok(Math.abs(avatarCostUsd(0, DEFAULTS.price) - 0.02) < 1e-9);
    assert.ok(Math.abs(avatarCostUsd(60, DEFAULTS.price) - 0.22) < 1e-9);
    assert.equal(secondsFor(0.22, DEFAULTS.price), 60);
    assert.equal(secondsFor(0.01, DEFAULTS.price), 0);
  });
  test('who may have a character', () => {
    assert.equal(avatarAccess({ role: 'User' }, 'older_man', DEFAULTS, true), null);
    assert.equal(avatarAccess({ role: 'User' }, 'older_man', DEFAULTS, false), 'notConfigured');
    assert.equal(avatarAccess({ role: 'User' }, 'older_man', { ...DEFAULTS, eligibility: 'admins' }, true), 'notIncluded');
    assert.equal(avatarAccess({ role: 'Admin' }, 'young_lady', { ...DEFAULTS, characters: { young_lady: false, older_man: true } }, true), 'off');
  });
  test('the ceiling counts other paid AI, shortens the last session, and then refuses', () => {
    const now = { open: 0, dayUsd: 0, monthUsd: 0, otherDayUsd: 0 };
    assert.deepEqual(avatarAllowance(DEFAULTS, 40, now), { seconds: 600 });
    assert.deepEqual(avatarAllowance(DEFAULTS, 40, { ...now, otherDayUsd: 39.5 }), { seconds: 144 });
    assert.deepEqual(avatarAllowance(DEFAULTS, 40, { ...now, otherDayUsd: 30, dayUsd: 10 }), { refusal: 'budget' });
    assert.deepEqual(avatarAllowance(DEFAULTS, 0, now), { refusal: 'budget' });
    assert.deepEqual(avatarAllowance({ ...DEFAULTS, monthlyLimitUsd: 5 }, 40, { ...now, monthUsd: 5 }), { refusal: 'budget' });
    assert.deepEqual(avatarAllowance(DEFAULTS, 40, { ...now, open: 3 }), { refusal: 'busy' });
  });
  test('daily amounts: Admin’s, else the environment’s, else defaults; nonsense is reported', () => {
    assert.deepEqual(spendLimits({}), { alertUsd: DEFAULT_ALERT_USD, ceilingUsd: DEFAULT_CEILING_USD, problems: [] });
    assert.deepEqual(spendLimits({ SPEND_ALERT_DAILY_USD: '25', SPEND_CEILING_DAILY_USD: '40' }), { alertUsd: 25, ceilingUsd: 40, problems: [] });
    assert.equal(spendLimits({ SPEND_CEILING_DAILY_USD: '40' }, { alertDailyUsd: null, ceilingDailyUsd: 60 }).ceilingUsd, 60);
    for (const bad of ['-5', 'abc', 'Infinity']) assert.equal(spendLimits({ SPEND_CEILING_DAILY_USD: bad }).problems.length, 1, bad);
    const swapped = spendLimits({ SPEND_ALERT_DAILY_USD: '50', SPEND_CEILING_DAILY_USD: '40' });
    assert.deepEqual([swapped.alertUsd, swapped.ceilingUsd, swapped.problems.length], [40, 40, 1]);
    assert.deepEqual(spendReached(24.9, { alertUsd: 25, ceilingUsd: 40 }), []);
    assert.deepEqual(spendReached(25, { alertUsd: 25, ceilingUsd: 40 }), ['alert']);
    assert.deepEqual(spendReached(40, { alertUsd: 25, ceilingUsd: 40 }), ['alert', 'ceiling']);
  });
});

test('what the panel says', () => {
  assert.equal(linkState('live', null), 'ready');
  assert.equal(linkState('over', 'budget'), 'budget');
  assert.equal(linkState('failed', null), 'error');
  assert.equal(conversationState('listening', true), 'muted');
  assert.equal(conversationState('speaking', true), 'speaking', 'the character can still be speaking while the learner is muted');
  assert.match(avatarNotice('refused', 'budget'), /tomorrow/);
  assert.equal(avatarNotice('live', null), null);
  assert.equal(canReconnect('failed', null), true);
  assert.equal(canReconnect('over', 'budget'), false);
});

const chunk = (n = 1) => new Int16Array(800).fill(n);
const LOUD = 0.2;
const feed = (gate, levels) => levels.flatMap((l) => gate.push(chunk(), l).event).filter((e) => e !== 'quiet' && e !== 'more');
const quiet = (n) => Array(n).fill(0);

describe('finding speech in the agent’s audio', () => {
  test('a pause between sentences stays one piece; a long quiet ends it', () => {
    const gate = new SpeechGate();
    assert.deepEqual(feed(gate, [...quiet(5), LOUD, LOUD, ...quiet(10), LOUD]), ['start']);
    assert.deepEqual(feed(gate, [...quiet(14), LOUD]), ['end', 'start']);
  });
  test('the moment before the first loud chunk is kept', () => {
    const gate = new SpeechGate();
    gate.push(chunk(1), 0);
    gate.push(chunk(2), 0);
    gate.push(chunk(3), 0);
    assert.deepEqual(gate.push(chunk(4), LOUD).chunks.map((c) => c[0]), [2, 3, 4]);
  });
  test('after an interruption its tail is dropped, and the next reply is heard', () => {
    const gate = new SpeechGate();
    feed(gate, [LOUD]);
    gate.drop(false);
    assert.deepEqual(feed(gate, [LOUD, LOUD, ...quiet(3), LOUD]), ['start']);
    gate.drop(true);
    assert.deepEqual(feed(gate, [LOUD, ...quiet(8), LOUD, ...quiet(14), LOUD]), ['start'], 'the Interrupt button drops the whole reply');
  });
});

// A stand-in for the session, room and media elements
function fakeRoom() {
  const handlers = {};
  const rpc = {};
  const sent = [];
  const room = {
    handlers, rpc, sent, calls: [], disconnected: false, canPlaybackAudio: true,
    connect: async () => undefined,
    disconnect: async () => { room.disconnected = true; },
    on: (event, handler) => { handlers[event] = handler; },
    registerRpcMethod: (method, handler) => { rpc[method] = handler; },
    localParticipant: {
      streamBytes: async (options) => {
        const stream = { options, bytes: 0, closed: false };
        sent.push(stream);
        return { write: async (b) => { stream.bytes += b.length; }, close: async () => { stream.closed = true; } };
      },
      performRpc: async ({ method }) => { room.calls.push(method); return 'ok'; },
    },
  };
  return room;
}
const element = () => {
  const listeners = {};
  return { volume: 1, muted: false, srcObject: {}, addEventListener: (e, f) => { listeners[e] = f; }, emit: (e) => listeners[e]?.() };
};
async function liveSession({ answer, status = 200 } = {}) {
  const room = fakeRoom();
  const media = { video: element(), audio: element() };
  const posts = [];
  const beacons = [];
  const links = [];
  const session = new AvatarSession(media, () => links.push(session.link), {
    createRoom: async () => room,
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      if (url === '/api/avatars/session') {
        return Response.json(answer ?? { id: 's1', connection: { url: 'wss://x', token: 't', avatarIdentity: 'runway' }, maxSeconds: 600, idleSeconds: 90 }, { status });
      }
      return Response.json({ stop: null });
    },
    beacon: (url, body) => { beacons.push({ url, body: JSON.parse(body) }); return true; },
    now: () => Date.now(),
  });
  await session.start({ scenario: 'souvenirs', language: 'Vietnamese' });
  if (status === 200) {
    room.handlers.trackSubscribed({ kind: 'audio', attach: () => undefined });
    room.handlers.trackSubscribed({ kind: 'video', attach: () => undefined });
  }
  return { session, room, media, posts, beacons, links, show: () => media.video.emit('loadeddata') };
}

describe('a session in the browser', () => {
  test('live at the first frame, not before; the request names no character', async () => {
    const t = await liveSession();
    assert.equal(t.session.link, 'connecting');
    t.show();
    assert.equal(t.session.link, 'live');
    assert.deepEqual(t.posts[0].body, { scenario: 'souvenirs', language: 'Vietnamese' });
    t.session.stop('user');
    assert.ok(t.room.disconnected);
    assert.equal(t.posts.at(-1).body.end, 'user');
  });
  test('pressing twice starts one session', async () => {
    const t = await liveSession();
    await t.session.start({ scenario: 'souvenirs', language: 'Vietnamese' });
    assert.equal(t.posts.filter((p) => p.url === '/api/avatars/session').length, 1);
    t.session.stop('user');
  });
  test('a refusal says why; closing the page ends the session with a beacon', async () => {
    const refused = await liveSession({ status: 503, answer: { reason: 'budget' } });
    assert.deepEqual([refused.session.link, refused.session.refusal], ['refused', 'budget']);
    const t = await liveSession();
    t.show();
    t.session.stop('pageClosed');
    assert.equal(t.beacons[0].body.end, 'pageClosed');
  });
  test('hanging up while Runway starts still ends what it started', async () => {
    const room = fakeRoom();
    const posts = [];
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const session = new AvatarSession({ video: element(), audio: element() }, () => undefined, {
      createRoom: async () => room, beacon: () => true, now: () => 0,
      fetch: async (url, init) => {
        posts.push({ url, body: JSON.parse(init.body) });
        if (url === '/api/avatars/session') await held;
        return Response.json({ id: 's9', connection: {}, maxSeconds: 60, idleSeconds: 90 });
      },
    });
    const starting = session.start({ scenario: 'souvenirs', language: 'Thai' });
    session.stop('conversationEnded');
    release();
    await starting;
    assert.deepEqual([posts.at(-1).url, posts.at(-1).body.end], ['/api/avatars/session/s9', 'user']);
    assert.equal(session.link, 'off');
  });
  test('the learner’s volume and mute reach the character', async () => {
    const t = await liveSession();
    t.show();
    t.session.setVolume(0.4, true);
    assert.deepEqual([t.media.audio.volume, t.media.audio.muted], [0.4, true]);
    t.session.stop('user');
  });
});

async function conversation() {
  const t = await liveSession();
  t.show();
  const heard = { direct: null, speaking: [] };
  const voice = new AgentVoice(() => t.session, { setDirect: (on) => { heard.direct = on; }, onSpeaking: (on) => heard.speaking.push(on) });
  voice.refresh();
  const say = async (levels) => { for (const l of levels) voice.push(chunk(), l); await tick(); };
  return { ...t, voice, heard, say };
}

describe('one voice at a time', () => {
  test('with the character live, ElevenLabs is silent and the character says it all, in one stream with an end', async () => {
    const t = await conversation();
    assert.equal(t.heard.direct, false);
    await t.say([0, 0, LOUD, LOUD, LOUD]);
    await t.room.rpc['lk.playback_started']({ payload: '' });
    assert.deepEqual(t.heard.speaking, [true]);
    assert.equal(t.media.audio.muted, false);
    await t.say(quiet(14));
    assert.equal(t.room.sent.length, 1);
    assert.ok(t.room.sent[0].closed);
    assert.equal(t.room.sent[0].bytes, 1600 * (5 + 13));
    await t.room.rpc['lk.playback_finished']({ payload: '' });
    assert.deepEqual(t.heard.speaking, [true, false]);
    assert.equal(t.heard.direct, false);
    t.session.stop('user');
  });
  test('interrupting mutes the character at once, tells the worker, and the next reply is heard', async () => {
    const t = await conversation();
    await t.say([LOUD, LOUD]);
    await t.room.rpc['lk.playback_started']({ payload: '' });
    t.voice.interrupted();
    assert.equal(t.media.audio.muted, true);
    assert.deepEqual(t.room.calls, ['lk.clear_buffer']);
    await t.room.rpc['lk.playback_finished']({ payload: '' });
    await t.say([LOUD, ...quiet(3), LOUD, LOUD]);
    await t.room.rpc['lk.playback_started']({ payload: '' });
    assert.equal(t.media.audio.muted, false);
    assert.equal(t.heard.speaking.at(-1), true);
    t.session.stop('user');
  });
  test('a character lost mid-sentence: the rest is heard from ElevenLabs at once', async () => {
    const t = await conversation();
    await t.say([LOUD, LOUD]);
    await t.room.rpc['lk.playback_started']({ payload: '' });
    t.room.handlers.disconnected();
    t.voice.refresh();
    assert.equal(t.session.link, 'failed');
    assert.equal(t.heard.direct, true);
    assert.equal(t.heard.speaking.at(-1), true);
    await t.say(quiet(14));
    assert.equal(t.heard.speaking.at(-1), false);
  });
  test('speech the worker never starts goes back to ElevenLabs', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const t = await conversation();
      await t.say([LOUD]);
      mock.timers.tick(3_001);
      assert.equal(t.heard.direct, true);
      t.session.stop('user');
    } finally {
      mock.timers.reset();
    }
  });
  test('without a character everything is heard as before, and Interrupt silences only that reply', () => {
    const heard = { direct: null, speaking: [] };
    const voice = new AgentVoice(() => null, { setDirect: (on) => { heard.direct = on; }, onSpeaking: (on) => heard.speaking.push(on) });
    voice.refresh();
    voice.push(chunk(), LOUD);
    assert.deepEqual([heard.direct, heard.speaking.at(-1)], [true, true]);
    voice.silence();
    assert.equal(heard.direct, false);
    for (const l of [LOUD, ...quiet(14), LOUD]) voice.push(chunk(), l);
    assert.deepEqual([heard.direct, heard.speaking.at(-1)], [true, true]);
  });
});

describe('source guards', () => {
  const start = read('src/app/api/avatars/session/route.ts');
  test('only one route starts a character: a login, the limits and the counter come first', () => {
    const routes = files('src/app/api').filter((f) => /\bstartAvatar\(|\bstartCharacter\(/.test(read(f)));
    assert.deepEqual(routes, ['src/app/api/avatars/session/route.ts']);
    const order = ['checkPracticeAccess()', 'isFriendScenario(scenario)', 'accessTo(', "aiRateLimit(request, 'liveCharacter'", 'limit.track(() => startAvatar('].map((s) => start.indexOf(s));
    assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), String(order));
    assert.match(read('src/lib/avatars/provider.ts'), /export async function startCharacter[\s\S]{0,200}await assertAiServicesOn\(\)/);
  });
  test('the browser can’t name a character, and never gets a key or a character ID', () => {
    assert.match(start, /const \{ scenario, language \} = /);
    const server = /avatars\/(provider|store|schema|reports)'|RUNWAY_|LIVEKIT_|NEXT_PUBLIC/;
    for (const f of [...files('src/components'), 'src/app/language/page.tsx', ...['agentAudio', 'agentVoice', 'avatarSession', 'speechGate', 'view'].map((n) => `src/lib/avatars/${n}.ts`)]) {
      // Type-only imports are gone from the build
      const text = read(f).replace(/^import type .*$/gm, '');
      assert.doesNotMatch(text, server, f);
    }
    assert.doesNotMatch(read('src/app/api/avatars/preference/route.ts'), /characterId/);
  });
  test('the voice always matches the character: the server picks both from the kind of chat', () => {
    const route = read('src/app/api/friend/voice/route.ts');
    assert.match(route, /const \{ gender \} = AVATAR_CHARACTERS\[characterForScenario\(scenario\)\];/);
    assert.doesNotMatch(read('src/components/FriendVoiceChat.tsx'), /body: JSON\.stringify\(\{[^}]*gender/);
  });
  test('visiting the page starts nothing: only Start Talking, Resume, a confirmed switch and Reconnect do', () => {
    const chat = read('src/components/FriendVoiceChat.tsx');
    assert.equal(chat.match(/startCharacter\(/g).length, 2);
    assert.ok(chat.indexOf('await openMicrophone()') < chat.indexOf('startCharacter({ scenario: scene'));
    assert.doesNotMatch(read('src/app/language/page.tsx'), /friendAvatar\.start\(/);
    assert.match(read('src/components/avatars/useAvatar.ts'), /pagehide/);
  });
  test('admin routes are for Admins only', () => {
    for (const f of files('src/app/api/admin/avatars')) assert.match(read(f), /const access = await checkAdminAccess\(\);\s*if \(access\.denied\) return access\.denied;/, f);
  });
  test('no dependency on RacingCoach', () => {
    for (const f of [...files('src/lib/avatars'), ...files('src/components/avatars')]) assert.doesNotMatch(read(f), /from ['"][^'"]*racingcoach/i, f);
  });
});
