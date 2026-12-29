// Live characters' sessions, spending and records against a real Postgres, with Runway's and LiveKit's APIs stood in
// for (docs/ai-avatars.md): npm run test:avatars:db
//
// Needs PRIVACY_TEST_DATABASE_URL pointing at a disposable Postgres on this computer (it refuses anything else, and it
// DROPS the talkninja schema there first); see scripts/privacy-db.test.mjs. Skipped without it.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const url = process.env.PRIVACY_TEST_DATABASE_URL;
const local = url && /@(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);
if (url && !local) throw new Error('PRIVACY_TEST_DATABASE_URL must point at a database on this computer');
const skip = !url ? 'PRIVACY_TEST_DATABASE_URL is not set' : false;

let q, users, store, rules, spend, reports, exporter, deletion, runway;
const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
let n = 0;
const learner = () => users.createUser({
  userName: `Private Name ${++n}`, emailAddress: `avatar-${n}-${Date.now()}@example.test`, password: 'correct horse battery', nativeLanguage: 'English', activeLearningLanguage: 'Vietnamese',
});
const session = async (id) => (await q('SELECT * FROM "AvatarSessions" WHERE id = $1', [id]))[0];
const report = (over = {}) => ({ live: true, initMs: 6500, replies: 1, interruptions: 0, responseMs: [2400], conversationId: 'conv_1', scenario: null, errorCode: null, ...over });
const GIRLS = { scenario: 'cuteGirls', language: 'Vietnamese' };
const FOOD = { scenario: 'orderingFood', language: 'Spanish' };

describe('live character sessions', { skip }, () => {
  before(async () => {
    Object.assign(process.env, {
      DATABASE_URL: url, RUNWAY_API_KEY: 'key_test', RUNWAY_YOUNG_LADY_CHARACTER_ID: randomUUID(), RUNWAY_OLDER_MAN_CHARACTER_ID: randomUUID(),
      LIVEKIT_URL: 'wss://avatars.invalid', LIVEKIT_API_KEY: 'lk', LIVEKIT_API_SECRET: 'secret-secret-secret-secret-secret',
      SPEND_ALERT_DAILY_USD: '25', SPEND_CEILING_DAILY_USD: '40',
    });
    // Never email anyone from a test
    delete process.env.RESEND_API_KEY;
    globalThis.fetch = async (input, init) => {
      const target = new URL(input.url ?? input);
      const method = (init?.method ?? input.method ?? 'GET').toUpperCase();
      runway.calls.push(`${method} ${target.host} ${target.pathname}`);
      if (target.host === 'avatars.invalid') return Response.json({});
      assert.equal(target.host, 'api.dev.runwayml.com', 'nothing else is called');
      if (runway.down) return Response.json({ error: 'Down for key_test' }, { status: 400 });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      runway.created = JSON.parse(init.body);
      return Response.json({ id: randomUUID() });
    };
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query('DROP SCHEMA IF EXISTS talkninja CASCADE');
    await admin.end();
    q = (await import('../src/lib/db.ts')).query;
    users = await import('../src/lib/users.ts');
    store = await import('../src/lib/avatars/store.ts');
    rules = await import('../src/lib/avatars/rules.ts');
    spend = await import('../src/lib/spendMonitor.ts');
    reports = await import('../src/lib/avatars/reports.ts');
    exporter = await import('../src/lib/personalDataExport.ts');
    deletion = await import('../src/lib/deletionLedger.ts');
    await (await import('../src/lib/avatars/schema.ts')).ensureAvatarSchema();
    await (await import('../src/lib/aiGateway/schema.ts')).ensureAiGatewaySchema();
  });
  beforeEach(async () => {
    runway = { calls: [], down: false, created: null };
    await q('DELETE FROM "AvatarSessions"');
    await q('DELETE FROM "SpendEvents"');
    await q('DELETE FROM "AIRequestLogs"');
    await store.setAvatarSettings(rules.DEFAULT_AVATAR_SETTINGS, null);
  });
  after(() => globalThis.pgPool?.end());

  test('the kind of chat picks the Runway character', async () => {
    const user = await learner();
    assert.equal((await store.startAvatar(user, GIRLS)).character, 'young_lady');
    assert.equal(runway.created.avatar.avatarId, process.env.RUNWAY_YOUNG_LADY_CHARACTER_ID);
    assert.equal((await store.startAvatar(user, FOOD)).character, 'older_man');
    assert.equal(runway.created.avatar.avatarId, process.env.RUNWAY_OLDER_MAN_CHARACTER_ID);
    const open = await q('SELECT character_key FROM "AvatarSessions" WHERE ended_at IS NULL');
    assert.deepEqual(open.map((r) => r.character_key), ['older_man'], 'the first was ended before the second started');
  });

  test('started, reported, ended once, costed and cleared at Runway', async () => {
    const user = await learner();
    const started = await store.startAvatar(user, GIRLS);
    assert.equal(started.maxSeconds, 600);
    assert.equal(await store.reportAvatar(user.id, started.id, report()), 'young_lady');
    await q(`UPDATE "AvatarSessions" SET live_at = now() - interval '26 seconds' WHERE id = $1`, [started.id]);
    const ends = await Promise.all([1, 2].map(() => store.endAvatar(user.id, started.id, 'conversationEnded')));
    assert.deepEqual(ends.sort(), [false, true]);
    const row = await session(started.id);
    assert.deepEqual(
      [row.status, row.estimated_credits, row.language, row.scenario, row.init_ms, row.response_ms, row.conversation_id, row.voice_fallback],
      ['ended', 10, 'Vietnamese', 'cuteGirls', 6500, [2400], 'conv_1', false]
    );
    assert.ok(row.provider_cleared_at);
    assert.equal(runway.calls.filter((c) => c.includes(`DELETE api.dev.runwayml.com /v1/avatar_conversations/${row.provider_session_id}`)).length, 1);
    assert.equal(await store.reportAvatar(user.id, started.id, report()), null, 'over');
  });

  test('the browser gets one room, briefly, without publishing; Runway gets nothing about the learner', async () => {
    const started = await store.startAvatar(await learner(), GIRLS);
    const token = claims(started.connection.token);
    assert.equal(token.video.room, `avatar-${started.id}`);
    assert.equal(token.video.canPublish, false);
    assert.ok(token.exp - Date.now() / 1000 <= 301);
    assert.doesNotMatch(JSON.stringify([runway.created, claims(runway.created.integration.token)]), /Private Name|example\.test|key_test|secret-secret|Vietnamese/);
    assert.doesNotMatch(JSON.stringify(started), new RegExp(`key_test|secret-secret|${process.env.RUNWAY_YOUNG_LADY_CHARACTER_ID}`));
  });

  test('one account can’t touch another’s session', async () => {
    const [mine, theirs] = [await learner(), await learner()];
    const started = await store.startAvatar(mine, FOOD);
    assert.equal(await store.reportAvatar(theirs.id, started.id, report()), null);
    assert.equal(await store.endAvatar(theirs.id, started.id, 'user'), false);
  });

  test('switched off: Runway is never called', async () => {
    const user = await learner();
    await store.setAvatarSettings({ ...rules.DEFAULT_AVATAR_SETTINGS, characters: { young_lady: false, older_man: true } }, null);
    assert.deepEqual(await store.startAvatar(user, GIRLS), { refusal: 'off' });
    assert.deepEqual(runway.calls, []);
    assert.ok('id' in (await store.startAvatar(user, FOOD)), 'the other character still works');
  });

  test('starting together can’t pass the ceiling or the number of sessions', async () => {
    // $37.50 of other AI: 2.50 left, one full session is 2.02, and the 0.48 after it buys 2 min 18 s
    await q(`INSERT INTO "AIRequestLogs" (request_id, feature, source, routing_mode, status, cost_usd) VALUES (gen_random_uuid(), 'friend', 'app', 'auto', 'completed', 37.5)`);
    await store.setAvatarSettings({ ...rules.DEFAULT_AVATAR_SETTINGS, maxConcurrent: 10 }, null);
    const people = await Promise.all([1, 2, 3, 4, 5].map(learner));
    const results = await Promise.all(people.map((p) => store.startAvatar(p, FOOD)));
    assert.deepEqual(results.filter((r) => 'id' in r).map((r) => r.maxSeconds).sort((a, b) => a - b), [138, 600]);
    assert.equal(results.filter((r) => r.refusal === 'budget').length, 3);
    await q('DELETE FROM "AIRequestLogs"');
    await q('DELETE FROM "AvatarSessions"');
    await store.setAvatarSettings({ ...rules.DEFAULT_AVATAR_SETTINGS, maxConcurrent: 1 }, null);
    const busy = await Promise.all(people.map((p) => store.startAvatar(p, FOOD)));
    assert.equal(busy.filter((r) => 'id' in r).length, 1);
    assert.equal(busy.filter((r) => r.refusal === 'busy').length, 4);
  });

  test('one learner starting in several tabs at once ends up with one session', async () => {
    const user = await learner();
    await Promise.all([1, 2, 3].map(() => store.startAvatar(user, FOOD)));
    const rows = await q('SELECT * FROM "AvatarSessions" WHERE user_id = $1', [user.id]);
    assert.equal(rows.filter((r) => !r.ended_at).length, 1);
    assert.ok(rows.filter((r) => r.ended_at).every((r) => r.provider_cleared_at || !r.provider_session_id));
  });

  test('the alert and the ceiling are each recorded once a day, and tomorrow starts fresh', async () => {
    const add = (usd) => q(`INSERT INTO "AIRequestLogs" (request_id, feature, source, routing_mode, status, cost_usd) VALUES (gen_random_uuid(), 'friend', 'app', 'auto', 'completed', $1)`, [usd]);
    const kinds = async () => (await q('SELECT kind FROM "SpendEvents" ORDER BY kind')).map((r) => r.kind);
    await add(24);
    await spend.checkSpend();
    assert.deepEqual(await kinds(), []);
    await add(2);
    await Promise.all([1, 2, 3].map(() => spend.checkSpend()));
    assert.deepEqual(await kinds(), ['alert']);
    const user = await learner();
    assert.ok('id' in (await store.startAvatar(user, FOOD)), 'an alert stops nothing');
    await add(15);
    await spend.checkSpend();
    await spend.checkSpend();
    assert.deepEqual(await kinds(), ['alert', 'ceiling']);
    assert.deepEqual(await store.startAvatar(await learner(), FOOD), { refusal: 'budget' });
    await q(`UPDATE "AIRequestLogs" SET created_at = created_at - interval '1 day'`);
    assert.ok('id' in (await store.startAvatar(await learner(), FOOD)), 'back by itself the next day');
  });

  test('a browser that went away is ended by the sweep; Runway being down is retried', async () => {
    const started = await store.startAvatar(await learner(), FOOD);
    await q(`UPDATE "AvatarSessions" SET last_seen_at = now() - interval '2 minutes' WHERE id = $1`, [started.id]);
    runway.down = true;
    await store.sweepAvatarSessions();
    assert.deepEqual([(await session(started.id)).end_reason, (await session(started.id)).provider_cleared_at], ['abandoned', null]);
    runway.down = false;
    await q(`UPDATE "AvatarSessions" SET ended_at = now() - interval '1 minute' WHERE id = $1`, [started.id]);
    await store.sweepAvatarSessions();
    assert.ok((await session(started.id)).provider_cleared_at);
  });

  test('a start Runway refuses costs nothing, holds no place and leaks no key', async () => {
    const user = await learner();
    runway.down = true;
    await assert.rejects(store.startAvatar(user, FOOD));
    const [row] = await q('SELECT * FROM "AvatarSessions"');
    assert.deepEqual([row.status, row.estimated_cost_usd, row.voice_fallback], ['failed', 0, true]);
    assert.doesNotMatch(row.error_message, /key_test/);
  });

  test('the switch is saved, exported, and everything goes with the account', async () => {
    const user = await learner();
    assert.equal((await store.avatarOffer(user)).enabled, true);
    await store.setAvatarPreference(user.id, false);
    assert.equal((await store.avatarOffer(user)).enabled, false);
    const started = await store.startAvatar(user, GIRLS);
    await store.reportAvatar(user.id, started.id, report());
    const data = JSON.stringify(await exporter.buildPersonalDataExport({ query: (sql, params) => globalThis.pgPool.query(sql, params) }, user.id));
    assert.match(data, /cuteGirls/);
    assert.match(data, /"visualConversations":false/);
    await store.clearAvatarSessions(user.id);
    assert.ok(runway.calls.some((c) => c.startsWith('DELETE') && c.includes('realtime_sessions')));
    await (await import('../src/lib/db.ts')).transaction((client) => deletion.deleteAccountRows(client, user.id));
    assert.equal(await session(started.id), undefined);
  });

  test('the Admin page’s report', async () => {
    const user = await learner();
    const started = await store.startAvatar(user, GIRLS);
    await store.reportAvatar(user.id, started.id, report());
    await store.endAvatar(user.id, started.id, 'connection');
    const today = new Date().toISOString().slice(0, 10);
    const r = await reports.readAvatarReport({ from: today, to: today });
    assert.deepEqual([r.today.sessions, r.today.fallbacks, r.active, r.avgInitMs, r.avgResponseMs], [1, 1, 0, 6500, 2400]);
    assert.deepEqual(Object.values(r.breakdowns).map((b) => b.length), [1, 1, 1, 1, 1]);
    assert.equal(r.breakdowns.character[0].label, 'young_lady');
    assert.equal(r.recent[0].endReason, 'connection');
  });
});
