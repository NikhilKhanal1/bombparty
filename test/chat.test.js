// Batch 84: tests for the chat work. Room chat (history replay, refusal acks)
// runs against the memory backend, so it always runs. The messages inbox, seen
// state, typing hints and block-aware room chat need Postgres and only run when
// TEST_DATABASE_URL is set (never point it at the live database):
//   TEST_DATABASE_URL=postgres://user:pw@localhost/bombparty_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the chat tests that need accounts';
const ROOT = path.join(__dirname, '..');
const SECRET = 'chat-test-secret';
const MEM_PORT = 5500 + Math.floor(Math.random() * 400);
const PG_PORT = MEM_PORT + 400;
const MEM = `http://localhost:${MEM_PORT}`, PG = `http://localhost:${PG_PORT}`;
const servers = [], clients = [];
let db;
const ids = {};
const RUN = crypto.randomBytes(4).toString('hex');

const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
async function call(uid, u, body) {
  const r = await fetch(PG + u, {
    method: body ? 'POST' : 'GET',
    headers: { ...(uid != null ? { cookie: cookie(uid) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function client(url, uid) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: uid != null ? { cookie: cookie(uid) } : {} });
  clients.push(c);
  return c;
}
function once(c, event, pred = () => true, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const never = (c, event, ms = 500) => new Promise((resolve, reject) => {
  const h = () => { clearTimeout(t); reject(new Error(`unexpected ${event}`)); };
  const t = setTimeout(() => { c.off(event, h); resolve(); }, ms);
  c.once(event, h);
});
const connected = c => (c.connected ? Promise.resolve() : once(c, 'connect'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dm = (c, toUserId, text) => new Promise(res => c.emit('dm_send', { toUserId, text }, res));
const say = (c, text) => new Promise(res => c.emit('chat_message', { text }, res));
async function makeRoom(c, name) {
  const joined = once(c, 'room_joined');
  c.emit('create_room', { name, isPublic: false, deviceId: 'dev-' + name + RUN, mode: 'classic' });
  return (await joined).code;
}
async function joinRoom(c, code, name) {
  const hist = once(c, 'chat_history');
  c.emit('join_room', { code, name, deviceId: 'dev-' + name + RUN });
  return (await hist).messages;
}
function boot(port, extra, ready) {
  const env = { ...process.env, PORT: String(port), SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', ...extra };
  if (!extra.DATABASE_URL) delete env.DATABASE_URL;
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(server);
  server.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => { server.log += d; if (server.log.includes(ready)) { clearTimeout(t); resolve(); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
}
async function wipe() {
  const all = Object.values(ids);
  if (!all.length) return;
  await db.query(`DELETE FROM friends WHERE a = ANY($1) OR b = ANY($1)`, [all]);
  await db.query(`DELETE FROM blocks WHERE user_id = ANY($1) OR blocked_id = ANY($1)`, [all]);
  await db.query(`DELETE FROM direct_messages WHERE from_id = ANY($1) OR to_id = ANY($1)`, [all]);
  await db.query(`UPDATE accounts SET appear_offline = false, locked = false WHERE id = ANY($1)`, [all]);
}
const befriend = async (a, b) => {
  assert.equal((await call(a, '/me/friends/request', { userId: b })).body.result, 'sent');
  assert.equal((await call(b, '/me/friends/respond', { userId: a, accept: true })).body.ok, true);
};

before(async () => {
  await boot(MEM_PORT, {}, 'Server running');
  if (skip) return;
  await boot(PG_PORT, { DATABASE_URL: DB }, 'persistence: postgres');
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
  for (const name of ['ana', 'ben', 'cy', 'dee']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'C' + name]);
    ids[name] = Number(r.rows[0].id);
  }
});
after(async () => {
  for (const c of clients) c.close();
  if (db) {
    await wipe().catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  for (const s of servers) s.kill();
});

test('room chat: late joiners get the recent messages; refusals are acknowledged', async () => {
  const A = client(MEM), B = client(MEM), C = client(MEM), L = client(MEM);
  await Promise.all([A, B, C, L].map(connected));
  assert.deepEqual(await say(L, 'nobody home'), { ok: false, reason: 'no_room' });
  const code = await makeRoom(A, 'Ana');
  assert.deepEqual(await joinRoom(B, code, 'Ben'), [], 'a fresh room has no history');
  assert.equal((await say(A, '   ')).reason, 'invalid');
  assert.equal((await say(A, 42)).reason, 'invalid');
  const live = once(B, 'chat_message');
  assert.deepEqual(await say(A, '  hello room  '), { ok: true });
  const m = await live;
  assert.equal(m.text, 'hello room');
  assert.equal(m.name, 'Ana');
  assert.equal(m.playerId, A.id);
  assert.equal(m.uid, null, 'a guest line carries no account');
  assert.ok(m.id >= 1 && typeof m.at === 'number');
  assert.equal((await say(B, 'x'.repeat(400))).ok, true);
  const hist = await joinRoom(C, code, 'Cy');
  assert.deepEqual(hist.map(x => x.text), ['hello room', 'x'.repeat(300)], 'replayed in order, capped at 300 characters');
  assert.deepEqual(hist.map(x => x.id), [1, 2]);
  // Six messages per five seconds per socket; the seventh is refused with a reason, not dropped silently.
  const fresh = client(MEM); await connected(fresh);
  await joinRoom(fresh, code, 'Dee');
  for (let i = 0; i < 6; i++) assert.equal((await say(fresh, 'm' + i)).ok, true);
  const refused = await say(fresh, 'one too many');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'rate');
  assert.ok(refused.retryMs > 0 && refused.retryMs <= 5000);
  // Only the last 50 are kept.
  for (let round = 0; round < 9; round++) {
    const s = client(MEM); await connected(s);
    await joinRoom(s, code, 'Bot' + round);
    for (let i = 0; i < 6; i++) await say(s, `r${round}-${i}`);
    s.close();
  }
  const late = client(MEM); await connected(late);
  const tail = await joinRoom(late, code, 'Late');
  assert.equal(tail.length, 50);
  assert.equal(tail[tail.length - 1].text, 'r8-5');
  // A room that died takes its chat with it: the same code cannot be rejoined.
  const other = client(MEM); await connected(other);
  const code2 = await makeRoom(other, 'Solo');
  await say(other, 'talking to myself');
  other.close();
  await sleep(300);
  const err = once(late, 'join_error');
  late.emit('join_room', { code: code2, name: 'Late', deviceId: 'dev-late' + RUN });
  await err;
});

test('inbox: one row per friend, newest first, with preview and unread count', { skip }, async () => {
  await wipe();
  const { ana, ben, cy, dee } = ids;
  assert.equal((await call(null, '/me/dm/conversations')).status, 401);
  assert.deepEqual((await call(ana, '/me/dm/conversations')).body.conversations, []);
  await befriend(ana, ben); await befriend(ana, cy); await befriend(dee, ben);
  const A = client(PG, ana), B = client(PG, ben), C = client(PG, cy), D = client(PG, dee);
  await Promise.all([A, B, C, D].map(connected));
  assert.equal((await dm(B, ana, 'first from ben')).ok, true);
  assert.equal((await dm(B, ana, 'b'.repeat(200))).ok, true);
  assert.equal((await dm(D, ben, 'private between dee and ben')).ok, true);
  let list = (await call(ana, '/me/dm/conversations')).body.conversations;
  assert.deepEqual(list.map(c => c.id), [ben, cy], 'the friend with messages comes first');
  assert.equal(list[0].unread, 2);
  assert.equal(list[0].online, true);
  assert.equal(list[0].last.mine, false);
  assert.equal(list[0].last.text, 'b'.repeat(80), 'the preview is cut to 80 characters');
  assert.equal(list[1].last, null);
  assert.equal(list[1].unread, 0);
  assert.ok(!('appearOffline' in list[0]), 'the appear offline flag is never sent');
  assert.ok(!JSON.stringify(list).includes('dee and ben'), 'other people\'s conversations never appear');
  assert.equal((await dm(A, cy, 'hi cy')).ok, true);
  list = (await call(ana, '/me/dm/conversations')).body.conversations;
  assert.deepEqual(list.map(c => c.id), [cy, ben], 'newest conversation first');
  assert.equal(list[0].last.mine, true);
  assert.equal(list[0].unread, 0, 'my own messages are not unread');
  // Appearing offline hides the dot; blocking removes the conversation.
  await call(cy, '/me/appear-offline', { on: true });
  list = (await call(ana, '/me/dm/conversations')).body.conversations;
  assert.equal(list.find(c => c.id === cy).online, false);
  await call(ana, '/me/blocks', { userId: ben, on: true });
  list = (await call(ana, '/me/dm/conversations')).body.conversations;
  assert.deepEqual(list.map(c => c.id), [cy]);
  assert.deepEqual((await call(ben, '/me/dm/conversations')).body.conversations.map(c => c.id), [dee], 'and it is gone for the blocked side too');
});

test('seen: the sender is told once the friend reads, never while they appear offline', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await befriend(ana, ben);
  const A = client(PG, ana), B = client(PG, ben), C = client(PG, cy);
  await Promise.all([A, B, C].map(connected));
  const m1 = (await dm(A, ben, 'one')).message;
  let mine = (await call(ana, '/me/dm/thread?id=' + ben)).body.messages;
  assert.ok(!mine[0].seen, 'not seen yet');
  const seen = once(A, 'dm_seen');
  const quiet = never(C, 'dm_seen');
  const theirs = (await call(ben, '/me/dm/thread?id=' + ana)).body.messages;
  assert.deepEqual(await seen, { userId: ben, upTo: m1.id });
  await quiet;
  assert.ok(!('seen' in theirs[0]), 'the reader is not told anything about someone else\'s message');
  mine = (await call(ana, '/me/dm/thread?id=' + ben)).body.messages;
  assert.equal(mine[0].seen, true);
  // The live "read" call (a message arriving in an open panel) tells the sender too.
  const m2 = (await dm(A, ben, 'two')).message;
  const seen2 = once(A, 'dm_seen');
  assert.equal((await call(ben, '/me/dm/read', { userId: ana })).body.ok, true);
  assert.equal((await seen2).upTo, m2.id);
  const none = never(A, 'dm_seen');
  await call(ben, '/me/dm/read', { userId: ana }); // nothing new to mark: no event
  await none;
  // Appearing offline: reading clears my own count but the sender learns nothing, now or later.
  await call(ben, '/me/appear-offline', { on: true });
  const m3 = (await dm(A, ben, 'three')).message;
  const silent = never(A, 'dm_seen');
  await call(ben, '/me/dm/thread?id=' + ana);
  await silent;
  assert.equal((await call(ben, '/me/dm/unread')).body.unread.length, 0);
  await call(ben, '/me/appear-offline', { on: false });
  mine = (await call(ana, '/me/dm/thread?id=' + ben)).body.messages;
  assert.ok(!mine.find(m => m.id === m3.id).seen, 'a message read while appearing offline never shows as seen');
  assert.equal(mine.find(m => m.id === m2.id).seen, true);
  // A stranger marking a thread read tells nobody.
  const stranger = never(A, 'dm_seen');
  await call(cy, '/me/dm/read', { userId: ana });
  await stranger;
});

test('typing: friends only, rate limited, silent when appearing offline', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await befriend(ana, ben);
  const A = client(PG, ana), B = client(PG, ben), C = client(PG, cy), G = client(PG, null);
  await Promise.all([A, B, C, G].map(connected));
  const got = once(B, 'dm_typing');
  const notC = never(C, 'dm_typing');
  A.emit('dm_typing', { toUserId: ben });
  assert.deepEqual(await got, { fromId: ana });
  await notC;
  // A second hint inside two seconds is dropped.
  const dropped = never(B, 'dm_typing', 600);
  A.emit('dm_typing', { toUserId: ben });
  await dropped;
  // Strangers, guests and bad ids reach nobody.
  const quietA = never(A, 'dm_typing', 700), quietB = never(B, 'dm_typing', 700);
  C.emit('dm_typing', { toUserId: ana });
  G.emit('dm_typing', { toUserId: ana });
  B.emit('dm_typing', { toUserId: 'nope' });
  B.emit('dm_typing');
  await Promise.all([quietA, quietB]);
  // Appear offline: my typing is never shown.
  await call(ben, '/me/appear-offline', { on: true });
  const hidden = never(A, 'dm_typing', 700);
  B.emit('dm_typing', { toUserId: ana });
  await hidden;
  await call(ben, '/me/appear-offline', { on: false });
  await sleep(2100);
  const back = once(A, 'dm_typing');
  B.emit('dm_typing', { toUserId: ana });
  assert.deepEqual(await back, { fromId: ben });
  // Blocked: nothing.
  await call(ana, '/me/blocks', { userId: ben, on: true });
  await sleep(2100);
  const blocked = never(A, 'dm_typing', 700);
  B.emit('dm_typing', { toUserId: ana });
  await blocked;
});

test('room chat: a blocked player never reaches the blocker, live or in the replay', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await call(ana, '/me/blocks', { userId: ben, on: true });
  const A = client(PG, ana), B = client(PG, ben), C = client(PG, cy);
  await Promise.all([A, B, C].map(connected));
  await sleep(300); // each socket loads its block list on connect
  const code = await makeRoom(C, 'Cy');
  await joinRoom(A, code, 'Ana'); await joinRoom(B, code, 'Ben');
  const cSees = once(C, 'chat_message'), bSees = once(B, 'chat_message');
  const aNot = never(A, 'chat_message');
  assert.equal((await say(B, 'from ben')).ok, true, 'the blocked player is not told');
  assert.equal((await cSees).uid, ben);
  assert.equal((await bSees).text, 'from ben');
  await aNot;
  const aGets = once(A, 'chat_message');
  await say(C, 'from cy');
  assert.equal((await aGets).text, 'from cy');
  // The replay after a reconnect is filtered the same way.
  const A2 = client(PG, ana); await connected(A2); await sleep(300);
  assert.deepEqual((await joinRoom(A2, code, 'Ana2')).map(m => m.text), ['from cy']);
  // Blocking mid-room takes effect at once; unblocking restores it.
  const C2 = client(PG, cy); await connected(C2); await sleep(200);
  await call(cy, '/me/blocks', { userId: ben, on: true });
  await sleep(300);
  const cNot = never(C, 'chat_message');
  await say(B, 'still here');
  await cNot;
  await call(cy, '/me/blocks', { userId: ben, on: false });
  await sleep(300);
  const cAgain = once(C, 'chat_message');
  await say(B, 'hello again');
  assert.equal((await cAgain).text, 'hello again');
});
