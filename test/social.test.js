// Batch 74: end-to-end tests for the social features (friends, messages,
// invites, appear offline, block list). These need Postgres, so they only run
// when TEST_DATABASE_URL is set, and are skipped otherwise:
//   TEST_DATABASE_URL=postgres://user:pw@localhost/bombparty_test npm test
// Never point this at the live database: the suite creates and deletes its own
// test accounts (provider 'test') and everything attached to them.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the social tests';
const ROOT = path.join(__dirname, '..');
const PORT = 4900 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
const SECRET = 'social-test-secret';
let server, db;
const clients = [];
const ids = {}; // name -> account id
const RUN = crypto.randomBytes(4).toString('hex');

const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
async function call(uid, u, body) {
  const r = await fetch(URL + u, {
    method: body ? 'POST' : 'GET',
    headers: { ...(uid != null ? { cookie: cookie(uid) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function client(uid) {
  const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: uid != null ? { cookie: cookie(uid) } : {} });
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
const send = (c, toUserId, text) => new Promise(res => c.emit('dm_send', { toUserId, text }, res));

async function wipe() {
  const all = Object.values(ids);
  if (!all.length) return;
  await db.query(`DELETE FROM friends WHERE a = ANY($1) OR b = ANY($1)`, [all]);
  await db.query(`DELETE FROM blocks WHERE user_id = ANY($1) OR blocked_id = ANY($1)`, [all]);
  await db.query(`DELETE FROM direct_messages WHERE from_id = ANY($1) OR to_id = ANY($1)`, [all]);
  await db.query(`DELETE FROM played_with WHERE user_id = ANY($1) OR other_id = ANY($1)`, [all]);
  await db.query(`UPDATE accounts SET appear_offline = false, locked = false WHERE id = ANY($1)`, [all]);
}

before(async () => {
  if (skip) return;
  const env = { ...process.env, PORT: String(PORT), DATABASE_URL: DB, SESSION_SECRET: SECRET,
    DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' };
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => { server.log += d; if (server.log.includes('persistence: postgres')) { clearTimeout(t); resolve(); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
  // Account 1 is the admin. On an empty database the first test account would
  // otherwise get id 1 and the "not an admin" checks would be wrong, so make
  // sure it exists first (removed again in after() only if this run made it).
  await db.query(`INSERT INTO accounts (id, provider, provider_id, display_name) VALUES (1, 'test', $1, 'Admin') ON CONFLICT (id) DO NOTHING`, [RUN + '-admin']);
  await db.query(`SELECT setval(pg_get_serial_sequence('accounts', 'id'), GREATEST((SELECT MAX(id) FROM accounts), 1))`);
  for (const name of ['ana', 'ben', 'cy', 'dee']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'T' + name]);
    ids[name] = Number(r.rows[0].id);
  }
});
after(async () => {
  for (const c of clients) c.close();
  if (db) {
    await wipe().catch(() => {});
    // Achievement rows have no foreign key; remove them with the test accounts so a reused id starts clean.
    for (const t of ['achievements_earned', 'achievement_progress']) await db.query(`DELETE FROM ${t} WHERE user_id IN (SELECT id FROM accounts WHERE provider = 'test' AND provider_id LIKE $1)`, [RUN + '-%']).catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  if (server) server.kill();
});

const befriend = async (a, b) => {
  assert.equal((await call(a, '/me/friends/request', { userId: b })).body.result, 'sent');
  assert.equal((await call(b, '/me/friends/respond', { userId: a, accept: true })).body.ok, true);
};

test('friends: request, accept, list, remove', { skip }, async () => {
  await wipe();
  const { ana, ben } = ids;
  assert.equal((await call(null, '/me/friends')).status, 401);
  assert.equal((await call(ana, '/me/friends/request', { userId: ana })).status, 400);
  assert.equal((await call(ana, '/me/friends/request', { userId: 999999999 })).body.result, 'unavailable');
  assert.equal((await call(ana, '/me/friends/request', { userId: ben })).body.result, 'sent');
  assert.equal((await call(ana, '/me/friends/request', { userId: ben })).body.result, 'pending');
  assert.equal((await call(ana, '/me/friends/status?id=' + ben)).body.status, 'outgoing');
  assert.equal((await call(ben, '/me/friends/status?id=' + ana)).body.status, 'incoming');
  const inc = (await call(ben, '/me/friends')).body;
  assert.deepEqual(inc.incoming.map(p => p.id), [ana]);
  assert.equal(inc.incoming[0].online, false, 'presence is never shown before acceptance');
  assert.equal((await call(ben, '/me/friends/respond', { userId: ana, accept: true })).body.ok, true);
  assert.deepEqual((await call(ana, '/me/friends')).body.friends.map(p => p.id), [ben]);
  assert.equal((await call(ana, '/me/friends/remove', { userId: ben })).body.ok, true);
  assert.equal((await call(ben, '/me/friends')).body.friends.length, 0);
});

test('friends: asking back accepts; a decline stays quiet for the requester', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await call(ana, '/me/friends/request', { userId: ben });
  assert.equal((await call(ben, '/me/friends/request', { userId: ana })).body.result, 'accepted');
  await call(cy, '/me/friends/request', { userId: ana });
  assert.equal((await call(ana, '/me/friends/respond', { userId: cy, accept: false })).body.ok, true);
  assert.equal((await call(cy, '/me/friends/status?id=' + ana)).body.status, 'outgoing', 'the requester cannot tell it was declined');
  assert.equal((await call(cy, '/me/friends/request', { userId: ana })).body.result, 'pending');
  assert.equal((await call(ana, '/me/friends')).body.incoming.length, 0, 'a declined request does not come back');
});

test('messages: friends only, delivered live, unread counts, history paging', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await befriend(ana, ben);
  const A = client(ana), B = client(ben), C = client(cy), G = client(null);
  await Promise.all([A, B, C, G].map(connected));
  assert.equal((await send(G, ben, 'hi')).reason, 'sign_in');
  assert.equal((await send(C, ben, 'hi')).reason, 'not_friends');
  assert.equal((await send(A, ben, '   ')).reason, 'invalid');
  const got = once(B, 'dm');
  const sent = await send(A, ben, '  hello ben  ');
  assert.equal(sent.ok, true);
  assert.equal(sent.message.text, 'hello ben');
  assert.equal((await got).text, 'hello ben');
  assert.deepEqual((await call(ben, '/me/dm/unread')).body.unread, [{ fromId: ana, count: 1 }]);
  // Paging back through history never marks anything read; opening the thread does.
  assert.equal((await call(ben, `/me/dm/thread?id=${ana}&before=${sent.message.id + 1}`)).body.messages.length, 1);
  assert.equal((await call(ben, '/me/dm/unread')).body.unread.length, 1);
  assert.equal((await call(ben, '/me/dm/thread?id=' + ana)).body.messages.length, 1);
  assert.equal((await call(ben, '/me/dm/unread')).body.unread.length, 0);
  assert.equal((await call(cy, '/me/dm/thread?id=' + ana)).status, 403);
  // 60 more by direct insert (the send limit is 10 per 10 s): newest 50 first, then the rest.
  await db.query(`INSERT INTO direct_messages (from_id, to_id, body, created_at, read_at)
    SELECT $1, $2, 'old' || g, now() - (100 - g) * interval '1 minute', now() FROM generate_series(1, 60) g`, [ana, ben]);
  const page1 = (await call(ben, '/me/dm/thread?id=' + ana)).body.messages;
  assert.equal(page1.length, 50);
  const page2 = (await call(ben, `/me/dm/thread?id=${ana}&before=${page1[0].id}`)).body.messages;
  assert.equal(page2.length, 11);
  assert.ok(page2.every(m => m.id < page1[0].id));
});

test('invites: only friends or people you played with, and only when reachable', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await befriend(ana, ben);
  const A = client(ana), B = client(ben), C = client(cy);
  await Promise.all([A, B, C].map(connected));
  const invite = async (c, to) => { const r = once(c, 'invite_result'); c.emit('invite', { toUserId: to }); return r; };
  assert.equal((await invite(A, ben)).reason, 'no_room', 'you must be in a room to invite');
  const joined = once(A, 'room_joined').catch(() => null); const created = once(A, 'room_created').catch(() => null);
  A.emit('create_room', { name: 'Ana', isPublic: false, mode: 'classic' });
  const made = await Promise.race([joined, created]);
  assert.ok(made, 'room was created');
  const card = once(B, 'room_invite');
  assert.equal((await invite(A, ben)).ok, true);
  assert.equal((await card).fromId, ana);
  assert.equal((await invite(A, ben)).reason, 'repeat');
  assert.equal((await invite(A, cy)).reason, 'unavailable', 'a stranger cannot be invited');
});

test('appear offline: friends see you offline and invites cannot reach you', { skip }, async () => {
  await wipe();
  const { ana, ben, dee } = ids;
  await befriend(ana, ben); await befriend(dee, ben);
  const B = client(ben), D = client(dee);
  await Promise.all([B, D].map(connected));
  await sleep(150);
  const seen = async () => (await call(ana, '/me/friends')).body.friends.find(p => p.id === ben);
  assert.equal((await seen()).online, true);
  assert.equal((await call(ben, '/me/appear-offline', { on: true })).body.appearOffline, true);
  const f = await seen();
  assert.equal(f.online, false);
  assert.equal('appearOffline' in f, false, 'the flag itself is never sent to friends');
  assert.equal((await call(ben, '/me/friends')).body.me.appearOffline, true);
  D.emit('create_room', { name: 'Dee', isPublic: false, mode: 'classic' });
  await sleep(300);
  const quiet = never(B, 'room_invite');
  const r = once(D, 'invite_result'); D.emit('invite', { toUserId: ben });
  assert.equal((await r).reason, 'unavailable');
  await quiet;
  await call(ben, '/me/appear-offline', { on: false });
  assert.equal((await seen()).online, true);
});

test('block list: ends the friendship and looks like an unavailable account', { skip }, async () => {
  await wipe();
  const { ana, ben, cy } = ids;
  await befriend(ana, ben);
  const A = client(ana), B = client(ben), C = client(cy);
  await Promise.all([A, B, C].map(connected));
  // Blocking a stranger tells them nothing at all.
  const silent = never(C, 'friends_changed');
  assert.equal((await call(ana, '/me/blocks', { userId: cy, on: true })).body.ok, true);
  await silent;
  assert.equal((await call(ana, '/me/blocks', { userId: ana, on: true })).status, 400);
  assert.equal((await call(ana, '/me/blocks', { userId: ben, on: true })).body.ok, true);
  assert.equal((await call(ana, '/me/friends')).body.friends.length, 0);
  assert.deepEqual((await call(ana, '/me/friends')).body.me.blocked.sort(), [ben, cy].sort());
  const theirs = (await call(ben, '/me/friends')).body;
  assert.equal(theirs.friends.length, 0);
  assert.deepEqual(theirs.me.blocked, [], 'being blocked is never revealed');
  assert.equal((await call(ben, '/me/friends/status?id=' + ana)).body.blocked, false);
  assert.equal((await call(ben, '/me/friends/request', { userId: ana })).body.result, 'unavailable');
  assert.equal((await call(ana, '/me/friends/request', { userId: ben })).body.result, 'unavailable');
  assert.equal((await send(B, ana, 'hello?')).reason, 'not_friends');
  assert.equal((await call(ana, '/me/blocks', { userId: ben, on: false })).body.ok, true);
  assert.equal((await call(ben, '/me/friends/request', { userId: ana })).body.result, 'sent', 'unblocking allows requests again');
  assert.equal((await call(ana, '/me/friends')).body.friends.length, 0, 'unblocking does not restore the friendship');
});

test('locked accounts cannot send requests or messages', { skip }, async () => {
  await wipe();
  const { ana, ben } = ids;
  await befriend(ana, ben);
  await db.query(`UPDATE accounts SET locked = true WHERE id = $1`, [ana]);
  const A = client(ana); await connected(A);
  assert.equal((await call(ana, '/me/friends/request', { userId: ids.cy })).status, 403);
  assert.equal((await send(A, ben, 'hi')).reason, 'not_allowed');
  assert.equal((await call(ben, '/me/friends')).body.friends.length, 0, 'a locked friend is hidden');
});

test('admin word decisions: approve adds a word to live play, undo restores, guards hold', { skip }, async () => {
  const admin = 1; // the admin account id
  const word = 'zq' + RUN.replace(/[^a-z]/g, 'x') + 'word';
  await db.query(`DELETE FROM word_overrides WHERE word = $1`, [word]);
  const suggest = (body) => fetch(URL + '/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  assert.deepEqual(await suggest({ kind: 'word_add', word, deviceId: RUN }), { ok: true });
  assert.equal((await suggest({ kind: 'word_add', word: 'zq', deviceId: RUN })).note, 'too_short');
  const row = (await call(admin, '/admin/api/feedback')).body.feedback.find(f => f.word === word);
  assert.ok(row, 'the suggestion is listed for the admin');
  assert.equal(row.valid_now, false);
  assert.equal((await call(ids.ana, '/admin/api/action', { action: 'word_decision', id: row.id, approve: true })).status, 403);
  assert.equal((await call(admin, '/admin/api/action', { action: 'word_decision', id: row.id, approve: 'false' })).status, 400);
  // Batch 96: approving a new word needs a tier.
  assert.equal((await call(admin, '/admin/api/action', { action: 'word_decision', id: row.id, approve: true })).status, 400);
  assert.equal((await call(admin, '/admin/api/action', { action: 'word_decision', id: row.id, approve: true, tier: 'UNCOMMON' })).body.ok, true);
  assert.equal((await call(admin, '/admin/api/action', { action: 'word_decision', id: row.id, approve: true, tier: 'UNCOMMON' })).status, 409, 'a second decision is refused');
  assert.equal((await suggest({ kind: 'word_add', word, deviceId: RUN })).note, 'already_valid', 'the word is live at once');
  assert.equal((await call(admin, '/admin/api/word', { word, change: 'clear' })).body.valid, false, 'undo removes it again');
  assert.equal((await call(admin, '/admin/api/word', { word: 'ab', change: 'add' })).status, 400);
  assert.equal((await call(ids.ana, '/admin/api/word', { word, change: 'add' })).status, 403);
  await db.query(`DELETE FROM word_overrides WHERE word = $1`, [word]);
  await db.query(`DELETE FROM feedback WHERE word = $1 OR device_id = $2`, [word, RUN]);
});
