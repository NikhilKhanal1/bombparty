// Batch 93: duel rating. The maths and rules run with no database. Everything
// that touches accounts (real duels through the queue, the ladder, the Career
// tile, the admin block) needs TEST_DATABASE_URL. Never point it at the live database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const R = require('../duelRating');
const { validWords } = require('../dictionary');

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'needs TEST_DATABASE_URL';
const ROOT = path.join(__dirname, '..');
const PORT = 9300 + Math.floor(Math.random() * 25) * 2; // main server (9300 to 9348, even); PORT + 1 is the no-database one (odd, up to 9349)
const URL = 'http://localhost:' + PORT;
const MEM = 'http://localhost:' + (PORT + 1);
const RUN = crypto.randomBytes(4).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }
const get = async (base, u, uid) => { const r = await fetch(base + u, { headers: uid ? { cookie: cookie(uid) } : {} }); return { status: r.status, body: await r.json().catch(() => null) }; };

let server, memServer, db, store;
const ENV = { SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_GRACE_MS: '300' };
async function boot(port, env) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ...ENV, PORT: String(port), ...env }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch('http://localhost:' + port + '/features')).ok) return child; } catch (e) {} await sleep(150); }
  child.kill();
  throw new Error('server did not start');
}
let seq = 0;
async function account(label) {
  const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, ['r93-' + RUN + '-' + (++seq), label || ('R' + seq)]);
  return Number(r.rows[0].id);
}
before(async () => {
  // The feature is in PREVIEW on the main server: account 1 (the admin) sees it,
  // everyone else is a feature-off player. One server shows both views.
  const jobs = [boot(PORT, { DATABASE_URL: DB || '', BP_FEATURES: 'duel_rating=preview' }).then(c => { server = c; }),
    boot(PORT + 1, { DATABASE_URL: '', BP_FEATURES: 'duel_rating=on' }).then(c => { memServer = c; })];
  await Promise.all(jobs);
  if (!DB) return;
  const { Client } = require('pg');
  db = new Client({ connectionString: DB });
  await db.connect();
  // Account 1 must exist for the admin view.
  if (!(await db.query(`SELECT 1 FROM accounts WHERE id = 1`)).rows.length) {
    const fresh = !(await db.query(`SELECT is_called FROM accounts_id_seq`)).rows[0].is_called;
    if (fresh) await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', 'r93-admin', 'Admin')`);
    else await db.query(`INSERT INTO accounts (id, provider, provider_id, display_name) VALUES (1, 'test', 'r93-admin', 'Admin')`);
  }
  process.env.DATABASE_URL = DB; // this process's own handle on the same storage code
  store = require('../storage');
});
after(async () => {
  if (server) server.kill();
  if (memServer) memServer.kill();
  if (db) await db.end();
  if (store && store.close) await store.close().catch(() => {});
});

// ── The maths, by hand ───────────────────────────────────────────────────────
test('rating: Elo numbers match hand-computed values', () => {
  // Equal ratings: Ew = 0.5, so 32 * 0.5 = 16.
  assert.deepEqual(R.elo(1000, 1000, 0, 0), { deltaW: 16, deltaL: -16 });
  // 1000 beats 1200: Ew = 1 / (1 + 10^0.5) = 0.24025; 32 * 0.75975 = 24.31 -> 24.
  assert.deepEqual(R.elo(1000, 1200, 0, 0), { deltaW: 24, deltaL: -24 });
  // 1200 beats 1000: Ew = 0.75975; 32 * 0.24025 = 7.69 -> 8.
  assert.deepEqual(R.elo(1200, 1000, 0, 0), { deltaW: 8, deltaL: -8 });
  // 400 apart: Ew = 1/11 for the underdog. 32 * 10/11 = 29.09 -> 29; favourite 32 / 11 = 2.91 -> 3.
  assert.deepEqual(R.elo(1000, 1400, 0, 0), { deltaW: 29, deltaL: -29 });
  assert.deepEqual(R.elo(1400, 1000, 0, 0), { deltaW: 3, deltaL: -3 });
  // A huge gap still moves both players by 1 (32 * 0.0001 would round to 0).
  assert.deepEqual(R.elo(2600, 1000, 0, 0), { deltaW: 1, deltaL: -1 });
  for (const [a, b] of [[1000, 1000], [987, 1311], [1500, 900]]) { const d = R.elo(a, b, 3, 40); assert.ok(Number.isInteger(d.deltaW) && Number.isInteger(d.deltaL)); }
});

test('rating: K is 32 for the first 20 rated duels, then 24, per player', () => {
  assert.equal(R.kFor(0), 32); assert.equal(R.kFor(19), 32); assert.equal(R.kFor(20), 24); assert.equal(R.kFor(500), 24);
  // Equal ratings: 24 * 0.5 = 12 for a settled player, 16 for a new one, in the same game.
  assert.deepEqual(R.elo(1000, 1000, 20, 19), { deltaW: 12, deltaL: -16 });
  assert.deepEqual(R.elo(1000, 1000, 19, 20), { deltaW: 16, deltaL: -12 });
  // 1000 beats 1200 with K 24: 24 * 0.75975 = 18.23 -> 18.
  assert.deepEqual(R.elo(1000, 1200, 20, 20), { deltaW: 18, deltaL: -18 });
});

test('rating: tier names come from one table', () => {
  const want = [[0, 'Damp Match'], [899, 'Damp Match'], [900, 'Spark'], [1000, 'Spark'], [1049, 'Spark'], [1050, 'Fuse'], [1199, 'Fuse'],
    [1200, 'Firecracker'], [1349, 'Firecracker'], [1350, 'Dynamite'], [1499, 'Dynamite'], [1500, 'Powder Keg'], [2400, 'Powder Keg']];
  for (const [r, name] of want) assert.equal(R.tierFor(r), name, String(r));
  assert.equal(R.TIERS.length, 6);
});

test('rating: which duels are rated and which are friendly', () => {
  const A = { uid: 10, deviceId: 'da' }, B = { uid: 11, deviceId: 'db' };
  assert.deepEqual(R.judge({ queue: true, winner: A, loser: B, winnerWords: 1 }), { record: true, eligible: true, reason: null });
  // A friend challenge, a private room, or anything else the queue did not pair.
  assert.deepEqual(R.judge({ queue: false, winner: A, loser: B, winnerWords: 9 }), { record: true, eligible: false, reason: 'not_queue' });
  assert.equal(R.judge({ queue: false, rematch: true, winner: A, loser: B, winnerWords: 9 }).reason, 'rematch');
  // No free points: the winner must have landed a word.
  assert.deepEqual(R.judge({ queue: true, winner: A, loser: B, winnerWords: 0 }), { record: true, eligible: false, reason: 'no_play' });
  assert.equal(R.judge({ queue: true, winner: A, loser: B }).reason, 'no_play');
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: null, deviceId: 'db' } }).reason, 'guest');
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: null, deviceId: 'db' } }).record, false);
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: 10, deviceId: 'db' } }).reason, 'same_account');
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: 10, deviceId: 'db' } }).record, false);
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: 11, deviceId: 'da' }, winnerWords: 3 }).reason, 'same_device');
  assert.equal(R.judge({ queue: true, winner: A, loser: { uid: 11, deviceId: null }, winnerWords: 3 }).reason, 'no_device');
  assert.equal(R.judge({ queue: true, winner: { uid: 10, deviceId: '' }, loser: B, winnerWords: 3 }).reason, 'no_device');
  assert.equal(R.judge({ queue: true, winner: A, loser: B, bothGone: true, winnerWords: 3 }).reason, 'both_disconnected');
  assert.equal(R.judge({ queue: true, winner: null, loser: B }).record, false); // no winner, nothing to rate
});

test('rating: the view a player sees', () => {
  assert.deepEqual(R.publicView(null), { rated: false });
  assert.deepEqual(R.publicView({ rating: 1000, games: 0, wins: 0, losses: 0, peak: 1000 }), { rated: false });
  assert.deepEqual(R.publicView({ rating: 1012, games: 10, wins: 7, losses: 3, peak: 1040 }), { rated: true, rating: 1012, tier: 'Spark', games: 10, wins: 7, losses: 3, peak: 1040 });
});

// ── Sockets ──────────────────────────────────────────────────────────────────
function client(base, uid) {
  const s = io(base, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: uid ? { cookie: cookie(uid) } : {} });
  s.seen = [];
  s.on('duel_rating', d => s.seen.push(d));
  return s;
}
const once = (s, ev, ms = 8000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('no ' + ev)), ms); s.once(ev, v => { clearTimeout(t); res(v); }); });
// Two players meet through the real queue. Returns once both are matched (ready window open).
async function meet(base, uidA, uidB, devA, devB) {
  const a = client(base, uidA), b = client(base, uidB);
  await Promise.all([once(a, 'connect'), once(b, 'connect')]);
  const ma = once(a, 'match_found'), mb = once(b, 'match_found');
  a.emit('sabotage_queue_join', { name: 'Ann', deviceId: devA || 'dev-a-' + RUN + (++seq) });
  b.emit('sabotage_queue_join', { name: 'Bob', deviceId: devB || 'dev-b-' + RUN + (++seq) });
  await Promise.all([ma, mb]);
  return { a, b };
}
async function start(pair) {
  const ga = once(pair.a, 'game_start'), gb = once(pair.b, 'game_start');
  pair.turn = null; pair.lastRound = 0;
  // Both sockets hear every turn; a copy of a turn already played must not count as a new one.
  for (const s of [pair.a, pair.b]) { s.removeAllListeners('turn_start'); s.on('turn_start', t => { if (t.round > pair.lastRound) pair.turn = t; }); }
  pair.a.emit('sabotage_ready'); pair.b.emit('sabotage_ready');
  await Promise.all([ga, gb]);
  for (let i = 0; i < 40 && !pair.turn; i++) await sleep(25);
}
// Whoever's turn it is plays a real word (never one already used, never a locked letter).
const usedWords = new Set();
async function playTurn(pair) {
  const t = pair.turn, me = t.currentId === pair.a.id ? pair.a : pair.b;
  const p = String(t.prompt).toLowerCase(), locked = (t.disabledLetters || []).map(x => String(x).toLowerCase());
  let word = null;
  for (const w of validWords) { if (w.length <= 9 && w.includes(p) && !usedWords.has(w) && !locked.some(c => w.includes(c))) { word = w; break; } }
  assert.ok(word, 'no word for ' + p);
  usedWords.add(word);
  const ok = once(me, 'word_accepted');
  pair.lastRound = t.round; pair.turn = null;
  me.emit('submit_word', { word });
  await ok;
  for (let i = 0; i < 80 && !pair.turn; i++) await sleep(25);
  return me;
}
// Play until `winner` has landed a word (at most two turns), so the duel counts.
async function landWord(pair, winner) {
  for (let i = 0; i < 2; i++) if ((await playTurn(pair)) === winner) return;
  throw new Error('the winner never got a turn');
}
const results = async (u1, u2) => (await db.query(`SELECT * FROM duel_results WHERE LEAST(winner_id, loser_id) = $1 AND GREATEST(winner_id, loser_id) = $2 ORDER BY id`, [Math.min(u1, u2), Math.max(u1, u2)])).rows;
async function waitResults(u1, u2, n) {
  for (let i = 0; i < 60; i++) { const r = await results(u1, u2); if (r.length >= n) return r; await sleep(100); }
  throw new Error('no duel result was stored');
}
const ratingRow = async (uid) => (await db.query(`SELECT rating, games, wins, losses, peak FROM duel_ratings WHERE user_id = $1`, [uid])).rows[0] || { rating: 1000, games: 0, wins: 0, losses: 0, peak: 1000 };

// ── No database ──────────────────────────────────────────────────────────────
test('rating: with no database a guest duel ends cleanly as a friendly', async () => {
  const lb = await get(MEM, '/duel/leaderboard');
  assert.equal(lb.status, 200);
  assert.deepEqual(lb.body.entries, []);
  const pair = await meet(MEM, null, null);
  await start(pair);
  const over = once(pair.a, 'game_over');
  pair.b.emit('leave_room');
  assert.equal((await over).winner.name, 'Ann');
  for (let i = 0; i < 60 && pair.a.seen.length < 2; i++) await sleep(50);
  assert.equal(pair.a.seen[0].pending, true);
  const d = pair.a.seen[1];
  assert.equal(d.rated, false);
  assert.equal(d.players, undefined);
  assert.equal((await fetch(MEM + '/features')).ok, true); // still up
  pair.a.close(); pair.b.close();
});

test('rating: a caller without the feature gets nothing from the ladder', async () => {
  // Exactly what an unknown path returns: same status, same headers that matter, same body.
  const raw = async (u, uid) => { const r = await fetch(URL + u, { headers: uid ? { cookie: cookie(uid) } : {} }); return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), text: await r.text() }; };
  assert.deepEqual(await raw('/duel/leaderboard'), await raw('/duel/nothinghere'));
  assert.equal((await raw('/duel/leaderboard')).type.includes('json'), false);
});

// ── Storage rules (direct) ───────────────────────────────────────────────────
test('rating: one transaction per game, idempotent per game id, even when fired twice at once', { skip }, async () => {
  const w = await account(), l = await account();
  const g = 'g-' + RUN + '-idem';
  const both = await Promise.all([
    store.recordDuelResult({ gameId: g, winnerId: w, loserId: l, eligible: true }),
    store.recordDuelResult({ gameId: g, winnerId: w, loserId: l, eligible: true }),
  ]);
  assert.equal(both.filter(x => x.duplicate).length, 1);
  const again = await store.recordDuelResult({ gameId: g, winnerId: l, loserId: w, eligible: true }); // even with the roles swapped
  assert.equal(again.duplicate, true);
  assert.equal(again.winnerId, w);
  assert.deepEqual(await ratingRow(w), { rating: 1016, games: 1, wins: 1, losses: 0, peak: 1016 });
  assert.deepEqual(await ratingRow(l), { rating: 984, games: 1, wins: 0, losses: 1, peak: 1000 });
  assert.equal((await results(w, l)).length, 1);
  const row = (await results(w, l))[0];
  assert.deepEqual([row.winner_before, row.loser_before, row.delta_w, row.delta_l, row.rated], [1000, 1000, 16, -16, true]);
  assert.equal(await store.recordDuelResult({ gameId: 'x', winnerId: w, loserId: w, eligible: true }), null); // never against yourself
});

test('rating: K drops to 24 at the 20th rated duel, from the stored game count', { skip }, async () => {
  const w = await account(), l = await account();
  await db.query(`INSERT INTO duel_ratings (user_id, rating, games, wins, losses, peak) VALUES ($1, 1000, 20, 10, 10, 1000), ($2, 1200, 19, 10, 9, 1200)`, [w, l]);
  const r = await store.recordDuelResult({ gameId: 'g-' + RUN + '-k', winnerId: w, loserId: l, eligible: true });
  assert.equal(r.winner.delta, 18); // K 24: 24 * 0.75975
  assert.equal(r.loser.delta, -24); // K 32: 32 * 0.75975
  assert.deepEqual(await ratingRow(w), { rating: 1018, games: 21, wins: 11, losses: 10, peak: 1018 });
  assert.deepEqual(await ratingRow(l), { rating: 1176, games: 20, wins: 10, losses: 10, peak: 1200 });
});

test('rating: the sixth duel between the same two accounts in 24 hours is a friendly', { skip }, async () => {
  const a = await account(), b = await account(), c = await account();
  for (let i = 0; i < 5; i++) assert.equal((await store.recordDuelResult({ gameId: `g-${RUN}-cap-${i}`, winnerId: i % 2 ? a : b, loserId: i % 2 ? b : a, eligible: true })).rated, true);
  const before = [await ratingRow(a), await ratingRow(b)];
  const sixth = await store.recordDuelResult({ gameId: `g-${RUN}-cap-5`, winnerId: a, loserId: b, eligible: true });
  assert.equal(sixth.rated, false);
  assert.equal(sixth.reason, 'pair_cap');
  assert.equal(sixth.winner.delta, 0);
  assert.deepEqual([await ratingRow(a), await ratingRow(b)], before);
  // Either of them against someone else is still rated.
  assert.equal((await store.recordDuelResult({ gameId: `g-${RUN}-cap-c`, winnerId: a, loserId: c, eligible: true })).rated, true);
  // The window rolls: once the oldest of the five is over a day old, the pair is rated again.
  await db.query(`UPDATE duel_results SET created_at = now() - interval '25 hours' WHERE game_id = $1`, [`g-${RUN}-cap-0`]);
  assert.equal((await store.recordDuelResult({ gameId: `g-${RUN}-cap-6`, winnerId: a, loserId: b, eligible: true })).rated, true);
});

test('rating: a friendly is stored with its reason and changes nothing', { skip }, async () => {
  const a = await account(), b = await account();
  const r = await store.recordDuelResult({ gameId: `g-${RUN}-fr`, winnerId: a, loserId: b, eligible: false, reason: 'not_queue' });
  assert.deepEqual([r.rated, r.reason, r.winner.delta, r.loser.delta], [false, 'not_queue', 0, 0]);
  assert.deepEqual(await ratingRow(a), { rating: 1000, games: 0, wins: 0, losses: 0, peak: 1000 });
  assert.equal(R.publicView(await store.getDuelRating(a)).rated, false);
});

// ── Real duels through the queue ─────────────────────────────────────────────
test('rating: a queue duel is rated, the leaver loses, and only a feature-on player is told', { skip }, async () => {
  const p = await account('Leaver');
  const adminBefore = await ratingRow(1);
  const pair = await meet(URL, 1, p);
  await start(pair);
  await landWord(pair, pair.a);
  assert.equal((await results(1, p)).length, 0); // nothing during play
  assert.equal(pair.a.seen.length + pair.b.seen.length, 0);
  const over = once(pair.a, 'game_over');
  pair.b.emit('leave_room');
  await over;
  for (let i = 0; i < 60 && pair.a.seen.length < 2; i++) await sleep(50);
  assert.deepEqual(Object.keys(pair.a.seen[0]).sort(), ['gameId', 'pending']); // first, which game this is
  const d = pair.a.seen[1];
  assert.equal(d.gameId, pair.a.seen[0].gameId);
  const want = R.elo(adminBefore.rating, 1000, adminBefore.games, 0);
  assert.equal(d.rated, true);
  const mine = d.players.find(x => x.id === pair.a.id), theirs = d.players.find(x => x.id !== pair.a.id);
  assert.deepEqual([mine.rating, mine.delta], [adminBefore.rating + want.deltaW, want.deltaW]);
  assert.deepEqual([theirs.rating, theirs.delta], [1000 + want.deltaL, want.deltaL]);
  assert.equal(mine.tier, R.tierFor(mine.rating));
  const rows = await waitResults(1, p, 1);
  assert.deepEqual([Number(rows[0].winner_id), Number(rows[0].loser_id), rows[0].rated], [1, p, true]);
  assert.equal((await ratingRow(p)).rating, 1000 + want.deltaL);
  assert.equal((await ratingRow(p)).losses, 1);
  await sleep(300);
  assert.equal(pair.b.seen.length, 0); // the feature-off player was sent nothing
  assert.equal(pair.a.seen.length, 2);
  pair.a.close(); pair.b.close();
});

test('rating: two feature-off players are rated silently', { skip }, async () => {
  const x = await account(), y = await account();
  const pair = await meet(URL, x, y);
  await start(pair);
  await landWord(pair, pair.a);
  const over = once(pair.a, 'game_over');
  pair.b.emit('leave_room');
  await over;
  const rows = await waitResults(x, y, 1);
  assert.deepEqual([Number(rows[0].winner_id), rows[0].rated, rows[0].delta_w, rows[0].delta_l], [x, true, 16, -16]);
  await sleep(300);
  assert.equal(pair.a.seen.length + pair.b.seen.length, 0);
  pair.a.close(); pair.b.close();
});

test('rating: a match aborted in the ready window is not rated', { skip }, async () => {
  const x = await account(), y = await account();
  const pair = await meet(URL, x, y);
  const cancelled = once(pair.a, 'match_cancelled');
  pair.a.emit('sabotage_ready');
  pair.b.emit('leave_room');
  await cancelled;
  pair.a.emit('sabotage_queue_leave'); // the readied player was put back in the queue
  await sleep(400);
  assert.equal((await results(x, y)).length, 0);
  assert.equal((await db.query(`SELECT 1 FROM duel_ratings WHERE user_id = ANY($1::bigint[])`, [[x, y]])).rows.length, 0);
  pair.a.close(); pair.b.close();
});

test('rating: a player who disconnects past the grace loses a rated duel', { skip }, async () => {
  const x = await account(), y = await account();
  const pair = await meet(URL, x, y);
  await start(pair);
  await landWord(pair, pair.a);
  const over = once(pair.a, 'game_over');
  pair.b.close();
  await over;
  const rows = await waitResults(x, y, 1);
  assert.deepEqual([Number(rows[0].winner_id), Number(rows[0].loser_id), rows[0].rated], [x, y, true]);
  pair.a.close();
});

test('rating: when both players disconnect nobody gains or loses', { skip }, async () => {
  const x = await account(), y = await account();
  const pair = await meet(URL, x, y);
  await start(pair);
  pair.a.close(); pair.b.close();
  const rows = await waitResults(x, y, 1);
  assert.deepEqual([rows[0].rated, rows[0].reason, rows[0].delta_w, rows[0].delta_l], [false, 'both_disconnected', 0, 0]);
  assert.equal((await ratingRow(x)).games + (await ratingRow(y)).games, 0);
});

test('rating: two accounts on one device play a friendly, and the feature-on player is told so', { skip }, async () => {
  const p = await account();
  const adminBefore = await ratingRow(1);
  const pair = await meet(URL, 1, p, 'shared-' + RUN, 'shared-' + RUN);
  await start(pair);
  await landWord(pair, pair.a);
  pair.b.emit('leave_room');
  for (let i = 0; i < 60 && pair.a.seen.length < 2; i++) await sleep(50);
  const d = pair.a.seen[1];
  assert.deepEqual([d.rated, d.reason, d.players], [false, 'same_device', undefined]);
  const rows = await waitResults(1, p, 1);
  assert.deepEqual([rows[0].rated, rows[0].reason], [false, 'same_device']);
  assert.deepEqual(await ratingRow(1), adminBefore);
  await sleep(200);
  assert.equal(pair.b.seen.length, 0);
  pair.a.close(); pair.b.close();
});

test('rating: one account in two tabs and a guest opponent store nothing', { skip }, async () => {
  const x = await account();
  const count = async () => (await db.query(`SELECT COUNT(*)::int AS n FROM duel_results WHERE winner_id = $1 OR loser_id = $1`, [x])).rows[0].n;
  for (const other of [x, null]) {
    const pair = await meet(URL, x, other);
    await start(pair);
    const over = once(pair.a, 'game_over');
    pair.b.emit('leave_room');
    await over;
    pair.a.close(); pair.b.close();
  }
  await sleep(500);
  assert.equal(await count(), 0);
});

// ── What players can see ─────────────────────────────────────────────────────
test('rating: the Career tile data goes only to a viewer with the feature', { skip }, async () => {
  const p = await account('Tile');
  await db.query(`INSERT INTO duel_ratings (user_id, rating, games, wins, losses, peak) VALUES ($1, 1012, 10, 7, 3, 1040)`, [p]);
  const asAdmin = await get(URL, '/career/player/' + p, 1);
  assert.deepEqual(asAdmin.body.duel, { rated: true, rating: 1012, tier: 'Spark', games: 10, wins: 7, losses: 3, peak: 1040 });
  const fresh = await account('Fresh');
  assert.deepEqual((await get(URL, '/career/player/' + fresh, 1)).body.duel, { rated: false });
  assert.equal(typeof (await get(URL, '/career/stats', 1)).body.duel.rated, 'boolean');
  // Feature off: the player themselves, another player and a guest get the old payload.
  for (const viewer of [p, fresh, null]) {
    const r = await get(URL, '/career/player/' + p, viewer);
    assert.equal(r.body.available, true);
    assert.equal('duel' in r.body, false);
  }
  assert.equal('duel' in (await get(URL, '/career/stats', p)).body, false);
  assert.equal((await get(URL, '/duel/leaderboard', p)).status, (await get(URL, '/duel/nothinghere', p)).status);
  assert.equal((await get(URL, '/duel/leaderboard', p)).body, (await get(URL, '/duel/nothinghere', p)).body);
  assert.deepEqual((await get(URL, '/features', p)).body.features, {});
});

test('rating: the ladder lists only eligible accounts, best first, and is cached for a minute', { skip }, async () => {
  const mk = async (label, rating, games, extra) => {
    const id = await account(label);
    await db.query(`INSERT INTO duel_ratings (user_id, rating, games, wins, losses, peak, updated_at) VALUES ($1, $2, $3, $3, 0, $2, now() - ($4 || ' days')::interval)`, [id, rating, games, String((extra && extra.daysAgo) || 0)]);
    if (extra && extra.locked) await db.query(`UPDATE accounts SET locked = true WHERE id = $1`, [id]);
    return id;
  };
  const top = await mk('Top' + RUN, 3000 + seq, 12);
  const second = await mk('Second' + RUN, 2990, 5);
  const few = await mk('Few' + RUN, 3500, 4);                       // under 5 rated duels
  const stale = await mk('Stale' + RUN, 3500, 30, { daysAgo: 31 }); // none in the last 30 days
  const locked = await mk('Locked' + RUN, 3500, 30, { locked: true });
  const raw = await store.duelLadder();
  const ids = raw.map(x => x.id);
  assert.ok(ids.includes(top) && ids.includes(second));
  for (const out of [few, stale, locked]) assert.equal(ids.includes(out), false);
  assert.ok(ids.indexOf(top) < ids.indexOf(second));
  for (let i = 1; i < raw.length; i++) assert.ok(raw[i - 1].rating >= raw[i].rating);

  const first = await get(URL, '/duel/leaderboard', 1);
  assert.equal(first.status, 200);
  assert.equal(first.body.available, true);
  assert.ok(first.body.entries.length <= 50);
  const e = first.body.entries.find(x => x.id === top);
  assert.deepEqual([e.name, e.tier, e.wins, e.losses, e.rank], ['Top' + RUN, 'Powder Keg', 12, 0, first.body.entries.indexOf(e) + 1]);
  assert.equal(Object.keys(e).some(k => /device|email|provider/i.test(k)), false);
  // Someone new qualifies: the cached list does not change for the next minute.
  const late = await mk('Late' + RUN, 3999, 9);
  const again = await get(URL, '/duel/leaderboard', 1);
  assert.equal(again.body.entries.some(x => x.id === late), false);
  assert.deepEqual(again.body.entries.map(x => x.id), first.body.entries.map(x => x.id));
  assert.ok((await store.duelLadder()).some(x => x.id === late)); // the database itself has them
  // The caller's own place: on the ladder with a rank, or their rating with no rank yet.
  const me = again.body.me;
  if (me) assert.ok(me.rank === null || Number.isInteger(me.rank));
  await db.query(`UPDATE duel_ratings SET rating = 0 WHERE user_id = ANY($1::bigint[])`, [[top, second, few, stale, locked, late]]); // keep the test database's ladder tidy
});

test('rating: the admin block is for admins only', { skip }, async () => {
  const p = await account();
  assert.equal((await get(URL, '/admin/api/duel-ratings')).status, 401);
  assert.equal((await get(URL, '/admin/api/duel-ratings', p)).status, 403);
  const r = await get(URL, '/admin/api/duel-ratings', 1);
  assert.equal(r.status, 200);
  assert.ok(r.body.duel.rated_week >= 1 && r.body.duel.rated_today >= 1);
  assert.ok(r.body.duel.top.length >= 1 && r.body.duel.top.length <= 10);
  assert.ok(r.body.duel.recent.length >= 1 && r.body.duel.recent.length <= 20);
  assert.equal(r.body.tiers.length, 6);
});

// ── Review fixes ─────────────────────────────────────────────────────────────
test('rating: a duel won without playing a word is a friendly (no free points)', { skip }, async () => {
  const p = await account();
  const adminBefore = await ratingRow(1);
  const pair = await meet(URL, 1, p);
  await start(pair);
  pair.b.emit('leave_room'); // the opponent leaves at once
  for (let i = 0; i < 60 && pair.a.seen.length < 2; i++) await sleep(50);
  assert.deepEqual([pair.a.seen[1].rated, pair.a.seen[1].reason], [false, 'no_play']);
  const rows = await waitResults(1, p, 1);
  assert.deepEqual([rows[0].rated, rows[0].reason, rows[0].delta_w, rows[0].delta_l], [false, 'no_play', 0, 0]);
  assert.deepEqual(await ratingRow(1), adminBefore);
  assert.equal((await ratingRow(p)).games, 0);
  pair.a.close(); pair.b.close();
});

test('rating: only the first game of a queue pairing is rated; a rematch is a friendly', { skip, timeout: 90000 }, async () => {
  const x = await account(), y = await account();
  const pair = await meet(URL, x, y);
  await start(pair);
  // Played to the end with both still seated: a lands words, b lets every fuse run out.
  const over = once(pair.a, 'game_over', 70000);
  let done = false; over.then(() => { done = true; });
  while (!done) {
    if (pair.turn && pair.turn.currentId === pair.a.id) await playTurn(pair).catch(() => {});
    else await sleep(100);
  }
  assert.equal((await over).winner.id, pair.a.id);
  const first = await waitResults(x, y, 1);
  assert.deepEqual([Number(first[0].winner_id), first[0].rated], [x, true]);
  const afterFirst = [await ratingRow(x), await ratingRow(y)];
  // The host starts a rematch on their own; the other player lands a word, then leaves.
  await sleep(300);
  const ga = once(pair.a, 'game_start'), gb = once(pair.b, 'game_start');
  pair.turn = null; pair.lastRound = 0;
  pair.a.emit('start_game'); pair.b.emit('start_game'); // only the host's counts
  await Promise.all([ga, gb]);
  for (let i = 0; i < 40 && !pair.turn; i++) await sleep(25);
  await landWord(pair, pair.a);
  const over2 = once(pair.a, 'game_over');
  pair.b.emit('leave_room');
  await over2;
  const rows = await waitResults(x, y, 2);
  assert.equal(rows.filter(r => r.rated).length, 1); // exactly one rated row
  assert.deepEqual([rows[1].rated, rows[1].reason, rows[1].delta_w], [false, 'rematch', 0]);
  assert.deepEqual([await ratingRow(x), await ratingRow(y)], afterFirst);
  pair.a.close(); pair.b.close();
});

test('rating: a locked duel table never slows the rest of the site, and the result is written once it clears', { skip, timeout: 60000 }, async () => {
  const { Client } = require('pg');
  const x = await account(), y = await account(), target = await account('Target');
  const pair = await meet(URL, x, y);
  await start(pair);
  await landWord(pair, pair.a);
  const locker = new Client({ connectionString: DB });
  await locker.connect();
  await locker.query('BEGIN');
  await locker.query('LOCK TABLE duel_ratings IN ACCESS EXCLUSIVE MODE');
  const lockedAt = Date.now();
  try {
    // One result write, several rating lookups for the same and different accounts, several queue joins.
    pair.b.emit('leave_room');
    const timed = async (u, uid) => { const t = Date.now(); const r = await get(URL, u, uid); return { ms: Date.now() - t, status: r.status, body: r.body }; };
    const waiting = [];
    for (let i = 0; i < 6; i++) waiting.push(timed('/career/player/' + target, 1)); // feature-on viewer: needs the rating
    waiting.push(timed('/career/stats', 1), timed('/duel/leaderboard', 1));
    const joiners = [];
    for (let i = 0; i < 4; i++) { const s = client(URL, await account()); joiners.push(s); s.on('connect', () => s.emit('sabotage_queue_join', { name: 'J' + i, deviceId: 'lock-' + RUN + i })); }
    await sleep(300);
    // The rest of the site answers promptly while all of that is stuck.
    for (let i = 0; i < 3; i++) {
      const [career, daily, feats] = await Promise.all([timed('/career/player/' + target, y), timed('/daily/leaderboard'), timed('/features')]);
      assert.ok(career.ms < 1500 && daily.ms < 1500 && feats.ms < 1500, `slow: ${career.ms} ${daily.ms} ${feats.ms}`);
      assert.equal(career.body.available, true);
      assert.equal(daily.status, 200);
    }
    // The feature-on views come back too (without a rating they could not read), none of them hanging.
    for (const r of await Promise.all(waiting)) assert.ok(r.ms < 5000, 'hung for ' + r.ms);
    const prof = await timed('/career/player/' + target, 1);
    assert.ok(prof.ms < 500, 'the unknown rating was not cached: ' + prof.ms); // cached as unknown for 10 s
    assert.equal(prof.body.available, true);
    assert.equal('duel' in prof.body, false);
    assert.equal((await results(x, y)).length, 0); // nothing could be written yet
    for (const s of joiners) s.close();
    await sleep(Math.max(0, 2600 - (Date.now() - lockedAt))); // the first write attempt has given up by now
  } finally {
    await locker.query('ROLLBACK');
    await locker.end();
  }
  // The retry lands once the lock is gone.
  const rows = await waitResults(x, y, 1);
  assert.deepEqual([Number(rows[0].winner_id), rows[0].rated], [x, true]);
  assert.equal((await ratingRow(x)).wins, 1);
  await sleep(4000); // any late retry must not count it twice
  assert.equal((await results(x, y)).length, 1);
  assert.equal((await ratingRow(x)).games, 1);
  assert.equal((await get(URL, '/features')).status, 200);
  pair.a.close();
});
