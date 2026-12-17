// Batch 85: the bug-hunt fixes that need Postgres (accounts, stored Daily runs,
// reports, feedback). Skipped without TEST_DATABASE_URL, like social.test.js.
// Never point this at the live database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the database tests';
const ROOT = path.join(__dirname, '..');
const PORT = 7800 + Math.floor(Math.random() * 400);
const URL = `http://localhost:${PORT}`;
const SECRET = 'bughunt-test-secret';
let server, db;
const ids = {};
const RUN = crypto.randomBytes(4).toString('hex');

const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
async function call(uid, u, body, method) {
  const r = await fetch(URL + u, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { ...(uid != null ? { cookie: cookie(uid) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function todayInt() {
  const d = new Date();
  return Number(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`);
}
const insertRun = (sessionId, deviceId, userId, name, score, words) => db.query(
  `INSERT INTO daily_runs (date_int, session_id, device_id, user_id, name, score, round_reached, words) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [todayInt(), sessionId, deviceId, userId, name, score, words.length + 1, JSON.stringify(words)]);

before(async () => {
  if (skip) return;
  const env = { ...process.env, PORT: String(PORT), DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' };
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => { server.log += d; if (server.log.includes('persistence: postgres')) { clearTimeout(t); resolve(); } }; // printed once the tables exist
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
  // Account 1 is the admin: make sure a test account never lands on that id.
  await db.query(`INSERT INTO accounts (id, provider, provider_id, display_name) VALUES (1, 'test', $1, 'Admin') ON CONFLICT (id) DO NOTHING`, [RUN + '-admin']);
  await db.query(`SELECT setval(pg_get_serial_sequence('accounts', 'id'), GREATEST((SELECT MAX(id) FROM accounts), 1))`);
  for (const name of ['ana', 'ben', 'lock']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'B' + name]);
    ids[name] = Number(r.rows[0].id);
  }
});
after(async () => {
  if (db) {
    const all = Object.values(ids);
    await db.query(`DELETE FROM daily_runs WHERE session_id LIKE $1 OR device_id LIKE $1 OR user_id = ANY($2)`, [RUN + '%', all]).catch(() => {});
    await db.query(`DELETE FROM reports WHERE target_user_id = ANY($1) OR reporter_key LIKE $2`, [all, '%' + RUN + '%']).catch(() => {});
    await db.query(`DELETE FROM feedback WHERE device_id LIKE $1`, [RUN + '%']).catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  if (server) server.kill();
});

test('daily board: one row per identity, their first finished run', { skip }, async () => {
  const dev = RUN + '-dev-two';
  const w = [{ word: 'banana', tier: 'COMMON', points: 20, prompt: 'an' }];
  await insertRun(RUN + '-first', dev, null, 'First', 20, w);
  await insertRun(RUN + '-second', dev, null, 'Second', 999999, w); // a later, better run of the same device (from before the rule)
  await insertRun(RUN + '-acct1', RUN + '-dev-x', ids.ana, 'AnaOne', 30, w);
  await insertRun(RUN + '-acct2', RUN + '-dev-y', ids.ana, 'AnaTwo', 999998, w); // same account on another device
  const board = (await call(null, '/daily/leaderboard?id=' + RUN + '-second')).body;
  const mine = board.entries.filter(e => String(e.id).startsWith(RUN));
  assert.ok(!mine.some(e => e.id === RUN + '-second' || e.id === RUN + '-acct2'), 'later runs are not listed');
  assert.equal(board.me.id, RUN + '-first', 'asking with a later run answers with the run that counts');
  assert.equal(board.me.score, 20);
  const ana = (await call(null, '/daily/leaderboard?id=' + RUN + '-acct2')).body.me;
  assert.equal(ana.id, RUN + '-acct1');
  const all = await db.query(`SELECT COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id, 's:' || session_id))::int n FROM daily_runs WHERE date_int = $1`, [todayInt()]);
  assert.equal(board.players, all.rows[0].n, 'the player count is people, not runs');
  assert.ok(!JSON.stringify(board).includes(dev), 'device ids are not sent');
});

test('daily: a finished run in storage refuses a new start (as after a restart), by device and by account', { skip }, async () => {
  const dev = RUN + '-dev-done';
  const w = [{ word: 'banana', tier: 'COMMON', points: 20, prompt: 'an' }, { word: 'quartz', tier: 'RARE', points: 41, prompt: 'ar' }];
  await insertRun(RUN + '-done', dev, null, 'Done', 61, w);
  const again = (await call(null, '/daily/start', { name: 'Done', deviceId: dev })).body;
  assert.equal(again.finished, true);
  assert.equal(again.sessionId, RUN + '-done');
  assert.equal(again.result.finalScore, 61);
  assert.equal(again.result.round, 3);
  assert.deepEqual(again.result.words.map(x => x.word), ['banana', 'quartz']);
  assert.deepEqual(again.result.tiles, ['COMMON', 'RARE']);
  assert.ok(again.result.shareText.includes('61 pts'));
  assert.ok(!again.prompt);
  assert.equal((await call(null, '/daily/start', { deviceId: dev, resumeOnly: true })).body.finished, true);
  // The account's run counts on any device; another account on that device is free to play.
  await insertRun(RUN + '-ben', RUN + '-dev-ben', ids.ben, 'Bben', 20, w.slice(0, 1));
  assert.equal((await call(ids.ben, '/daily/start', { name: 'x', deviceId: RUN + '-dev-elsewhere' })).body.finished, true);
  const fresh = (await call(ids.ana, '/daily/start', { name: 'x', deviceId: RUN + '-dev-ana-new', resumeOnly: true })).body;
  assert.ok(fresh.finished, 'ana already has a run today (previous test)');
});

test('daily: a locked account plays under its stored name', { skip }, async () => {
  await db.query(`UPDATE accounts SET locked = true, display_name = 'Stored Name' WHERE id = $1`, [ids.lock]);
  const s = (await call(ids.lock, '/daily/start', { name: 'Typed Name', deviceId: RUN + '-dev-lock' })).body;
  assert.ok(s.sessionId && s.promptIndex === 0);
  const end = (await call(ids.lock, '/daily/submit', { sessionId: s.sessionId, promptIndex: 0, timeout: true })).body;
  assert.equal(end.gameOver, true);
  const me = (await call(null, '/daily/leaderboard?id=' + encodeURIComponent(s.sessionId))).body.me;
  assert.ok(me, 'on the board at once');
  assert.equal(me.name, 'Stored Name');
  await db.query(`UPDATE accounts SET locked = false WHERE id = $1`, [ids.lock]);
});

test('PATCH /me: nothing is written unless every field is valid; names are cleaned', { skip }, async () => {
  const name = async () => (await db.query(`SELECT display_name, bio FROM accounts WHERE id = $1`, [ids.ana])).rows[0];
  const before = await name();
  let r = await call(ids.ana, '/me', { displayName: 'Changed', bio: 'new bio', avatarAnimal: 'not-an-animal' }, 'PATCH');
  assert.equal(r.status, 400);
  assert.deepEqual(await name(), before, 'a bad later field leaves the earlier ones unwritten');
  r = await call(ids.ana, '/me', { displayName: 'Changed', bio: 'x'.repeat(81) }, 'PATCH');
  assert.equal(r.status, 400);
  assert.deepEqual(await name(), before);
  for (const bad of [42, null, ['a'], { a: 1 }, true]) {
    r = await call(ids.ana, '/me', { displayName: bad }, 'PATCH');
    assert.equal(r.status, 400, 'a name must be a string: ' + JSON.stringify(bad));
  }
  assert.deepEqual(await name(), before);
  r = await call(ids.ana, '/me', { displayName: '\u200b\u202e\u0007 \ufeff' }, 'PATCH');
  assert.equal(r.status, 400, 'a name of invisible characters is empty');
  r = await call(ids.ana, '/me', { displayName: 'A'.repeat(24) + '\u200b\u200d\u202e' }, 'PATCH');
  assert.equal(r.status, 200, 'invisible characters do not count toward the length');
  assert.equal((await name()).display_name, 'A'.repeat(24));
  r = await call(ids.ana, '/me', { displayName: 'Ze\u202ero\u0000 W\u200bidth', bio: 'hello' }, 'PATCH');
  assert.equal(r.status, 200);
  assert.deepEqual(await name(), { display_name: 'Zero Width', bio: 'hello' });
  assert.equal(r.body.user.displayName, 'Zero Width');
});

test('reports: the target must exist; a real one is stored once', { skip }, async () => {
  const dev = RUN + '-reporter';
  let r = await call(null, '/report', { targetUserId: 987654321, reason: 'name', deviceId: dev });
  assert.equal(r.status, 404);
  r = await call(null, '/report', { targetUserId: 9e20, reason: 'name', deviceId: dev });
  assert.equal(r.status, 400);
  r = await call(null, '/report', { targetUserId: ids.ben, reason: 'name', note: 'rude', deviceId: dev });
  assert.equal(r.status, 200);
  r = await call(null, '/report', { targetUserId: ids.ben, reason: 'bio', deviceId: dev });
  assert.equal(r.status, 200);
  const n = await db.query(`SELECT COUNT(*)::int n FROM reports WHERE target_user_id = $1`, [ids.ben]);
  assert.equal(n.rows[0].n, 1);
  assert.equal((await db.query(`SELECT COUNT(*)::int n FROM reports WHERE target_user_id = 987654321`)).rows[0].n, 0);
  // The per-reporter limit still answers 429 (5 an hour).
  let last = null;
  for (let i = 0; i < 6; i++) last = await call(null, '/report', { targetUserId: ids.ana, reason: 'other', deviceId: dev });
  assert.equal(last.status, 429);
});

test('word suggestions sent at the same moment are stored once', { skip }, async () => {
  const dev = RUN + '-suggest';
  const word = 'zzq' + RUN.replace(/[^a-f]/g, 'x') + 'kk';
  const send = () => call(null, '/feedback', { kind: 'word_add', word, text: '', deviceId: dev });
  const rs = await Promise.all([send(), send(), send(), send()]);
  for (const r of rs) assert.equal(r.status, 200);
  await sleep(500);
  const n = await db.query(`SELECT COUNT(*)::int n FROM feedback WHERE device_id = $1 AND word = $2`, [dev, word]);
  assert.equal(n.rows[0].n, 1);
});

test('career: a missing or impossible player id is a clean 404', { skip }, async () => {
  let r = await call(null, '/career/player/987654321');
  assert.equal(r.status, 404);
  r = await call(null, '/career/player/' + '9'.repeat(30));
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { error: 'not found' });
  assert.ok(!/bigint|out of range/i.test(server.log), 'nothing about bigint in the log');
  r = await call(null, '/career/player/' + ids.ana);
  assert.equal(r.status, 200);
});
