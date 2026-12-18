// Batch 97: play history, Nemesis, First Footprint, the Contagious and Finish
// Their Sentence secrets, full-page messages and the money tree data.
// Part 1 (always runs): the trackers against fake stores.
// Part 2 (needs Postgres, skipped without TEST_DATABASE_URL): real play over
// sockets, the routes with their switches on and off, the backfill and gold job.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { io } = require('socket.io-client');
const R = require('../records');
const ST = require('../secret-trophies');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');

// ── Part 1 ────────────────────────────────────────────────────────────────────

function fakeRecordsStore() {
  return {
    name: 'postgres', results: [], knocks: [], firsts: [], days: [], fail: false,
    async recordGameResults(rows) { if (this.fail) throw new Error('down'); this.results.push(...rows); },
    async recordKnockouts(items) { this.knocks.push(...items); },
    async claimFirstWords(items) { this.firsts.push(...items); return items.map(x => x.word); },
    async markPlayDays(items) { if (this.fail) throw new Error('down'); this.days.push(...items); },
  };
}
function mkGame(seats, mode = 'classic') {
  const players = seats.map((s, i) => ({ id: 'sock' + i, name: 'P' + i, userId: s.u ?? null, deviceId: s.d || null, lives: s.lives ?? 2, stats: { words: [] } }));
  return { mode, gameId: 'g' + Math.random(), players, seatIds: players.map(p => ({ u: p.userId, d: p.deviceId })), seatUserIds: new Set(players.map(p => p.userId).filter(u => u != null)),
    usedWords: new Set(), round: 0, currentIndex: 0, roundSubs: new Map() };
}
function setupRecords() {
  const store = fakeRecordsStore();
  const Rx = R.createRecords({ storage: store, log: () => {}, flushMs: 1 });
  return { Rx, store };
}
const out = (Rx, room, g, p) => { p.lives = 0; Rx.lifeLost(room, g, p); };
const play = (Rx, g, p, w) => { g.usedWords.add(w); p.stats.words.push({ word: w }); Rx.accepted(g, p, w); };

test('records: placements put the winner first, last out next, leavers last; a Scramble round shares a place', () => {
  const g = mkGame([{ u: 1 }, { u: 2 }, { u: 3 }, { u: 4 }]);
  const [a, b, c, d] = g.players;
  g.departed = [d]; g.players = [a, b, c]; b.lives = 0; c.lives = 0;
  const outs = [{ p: c, key: 's0' }, { p: b, key: 's1' }];
  const pl = R.placements(g, a, outs);
  assert.deepEqual([pl.get(a), pl.get(b), pl.get(c), pl.get(d)], [1, 2, 3, 4]);
  const s = mkGame([{ u: 1 }, { u: 2 }, { u: 3 }], 'scramble');
  const [x, y, z] = s.players; y.lives = 0; z.lives = 0;
  const pl2 = R.placements(s, x, [{ p: y, key: 'r4' }, { p: z, key: 'r4' }]);
  assert.deepEqual([pl2.get(x), pl2.get(y), pl2.get(z)], [1, 2, 2]);
});

test('records: a finished game stores one row per signed-in seat with place and player count; guests and wordless games are skipped', async () => {
  const { Rx, store } = setupRecords();
  const room = { quickplay: true };
  const g = mkGame([{ u: 7, d: 'a' }, { u: null, d: 'b' }, { u: 9, d: 'c' }]);
  Rx.gameStart(g);
  const [a, guest, c] = g.players;
  Rx.turnStart(g); play(Rx, g, a, 'cat');
  Rx.turnStart(g); out(Rx, room, g, guest);
  Rx.turnStart(g); out(Rx, room, g, c);
  Rx.gameEnd(room, g, a);
  await Rx._flush();
  assert.deepEqual(store.results.map(r => [r.userId, r.place, r.players, r.quickplay, r.mode, r.words]).sort(), [[7, 1, 3, true, 'classic', 1], [9, 2, 3, true, 'classic', 0]]);
  assert.equal(store.days.length, 2);
  assert.ok(store.days.every(d => d.room && !d.daily && /^\d{4}-\d\d-\d\d$/.test(d.day)));
  const empty = mkGame([{ u: 1, d: 'x' }, { u: 2, d: 'y' }]);
  Rx.gameStart(empty); Rx.gameEnd(room, empty, empty.players[0]);
  await Rx._flush();
  assert.equal(store.results.length, 2, 'a game with no word is not recorded');
});

test('records: knockouts credit the last word before the fatal turn (Classic), the opponent (Sabotage), nobody (Scramble)', async () => {
  const { Rx, store } = setupRecords();
  const room = {};
  const g = mkGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: 3, d: 'c' }]);
  Rx.gameStart(g);
  const [a, b, c] = g.players;
  Rx.turnStart(g); play(Rx, g, a, 'one');
  Rx.turnStart(g); play(Rx, g, b, 'owt');
  Rx.turnStart(g); c.lives = 1; Rx.lifeLost(room, g, c);   // a life, not out: nothing
  Rx.turnStart(g); play(Rx, g, a, 'tre');
  Rx.turnStart(g); play(Rx, g, b, 'two');
  Rx.turnStart(g); out(Rx, room, g, c);                    // out: credit B, the word on the turn just before
  const s = mkGame([{ u: 4, d: 'd' }, { u: 5, d: 'e' }], 'sabotage');
  Rx.gameStart(s); Rx.turnStart(s); out(Rx, room, s, s.players[1]);
  const sc = mkGame([{ u: 6, d: 'f' }, { u: 7, d: 'g' }], 'scramble');
  Rx.gameStart(sc); play(Rx, sc, sc.players[0], 'xyz'); out(Rx, room, sc, sc.players[1]);
  await Rx._flush();
  assert.deepEqual(store.knocks.map(k => [k.victim, k.killer, k.n]).sort(), [[3, 2, 1], [5, 4, 1]]);
});

test('records: no Classic knockout when the last word was not on the turn just before, or the seat was retired as away', async () => {
  const { Rx, store } = setupRecords();
  const g = mkGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: 3, d: 'c' }]);
  Rx.gameStart(g);
  const [a, b, c] = g.players;
  Rx.turnStart(g); play(Rx, g, a, 'one');
  Rx.turnStart(g); b.lives = 1; Rx.lifeLost({}, g, b);     // B misses
  Rx.turnStart(g); out(Rx, {}, g, c);                      // C out: the last word was two turns ago
  const h = mkGame([{ u: 4, d: 'd' }, { u: 5, d: 'e' }]);
  Rx.gameStart(h);
  Rx.turnStart(h); play(Rx, h, h.players[0], 'one');
  Rx.turnStart(h); h.players[1].afkTimeouts = 3; out(Rx, {}, h, h.players[1]); // retired as away
  await Rx._flush();
  assert.deepEqual(store.knocks, []);
});

test('records: no knockout when every seat is one person, or the killer is a guest', async () => {
  const { Rx, store } = setupRecords();
  const g = mkGame([{ u: 1, d: 'same' }, { u: 2, d: 'same' }]);
  Rx.gameStart(g); Rx.turnStart(g); play(Rx, g, g.players[0], 'one'); Rx.turnStart(g); out(Rx, {}, g, g.players[1]);
  const h = mkGame([{ u: null, d: 'p' }, { u: 2, d: 'q' }]);
  Rx.gameStart(h); Rx.turnStart(h); play(Rx, h, h.players[0], 'one'); Rx.turnStart(h); out(Rx, {}, h, h.players[1]);
  await Rx._flush();
  assert.deepEqual(store.knocks, []);
});

test('records: First Footprint claims once per word per process, signed-in only', async () => {
  const { Rx, store } = setupRecords();
  const g = mkGame([{ u: 1, d: 'a' }, { u: null, d: 'b' }]);
  Rx.gameStart(g);
  play(Rx, g, g.players[1], 'guest');
  play(Rx, g, g.players[0], 'mine'); play(Rx, g, g.players[0], 'mine');
  await Rx._flush();
  play(Rx, g, g.players[0], 'mine');
  await Rx._flush();
  assert.deepEqual(store.firsts.map(f => [f.word, f.userId, f.mode]), [['mine', 1, 'classic']]);
});

test('records: the Daily marks a play day once; a failed write is let go and tried again later', async () => {
  const { Rx, store } = setupRecords();
  store.fail = true;
  Rx.dailyEnd({ userId: 5 }); Rx.dailyEnd({ userId: null });
  await Rx._flush();
  store.fail = false;
  Rx.dailyEnd({ userId: 5 }); Rx.dailyEnd({ userId: 5 });
  await Rx._flush();
  assert.equal(store.days.length, 1);
  assert.equal(store.days[0].daily, true);
});

test('records: with no database every hook is a no-op', () => {
  const Rx = R.createRecords({ storage: { name: 'memory' } });
  const g = mkGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }]);
  Rx.gameStart(g); Rx.accepted(g, g.players[0], 'x'); Rx.gameEnd({}, g, null); Rx.dailyEnd({ userId: 1 });
  assert.equal(g.r97, undefined);
  assert.deepEqual(Rx._state(), { results: 0, knocks: 0, firsts: 0, days: 0 });
});

test('records: gold is a top 1% Daily finish on a day with at least 100 finishers, nothing else', () => {
  const ranks = n => Array.from({ length: n }, (_, i) => ({ userId: i % 2 ? i + 1 : null, rank: i + 1 }));
  assert.deepEqual(R.goldUids(ranks(99)), []);
  assert.deepEqual(R.goldUids(ranks(100)), [], 'rank 1 is a guest');
  assert.deepEqual(R.goldUids(ranks(250)), [2]);
  const tied = [{ userId: 1, rank: 1 }, { userId: 2, rank: 1 }, ...Array.from({ length: 120 }, (_, i) => ({ userId: 10 + i, rank: 3 + i }))];
  assert.deepEqual(R.goldUids(tied).sort(), [1, 2]);
  assert.equal(R.nextDateInt(20261231), 20270101);
  assert.equal(R.nextDateInt(20240228), 20240229);
});

// Contagious and Finish Their Sentence (secret-trophies.js).
function secretsSetup(pz = 1) {
  const store = {
    name: 'postgres', rows: new Set(), contagion: new Map(),
    async secretAward(uid, id) { const k = uid + ':' + id; if (this.rows.has(k)) return false; this.rows.add(k); return true; },
    async secretWordIsNew() { return false; }, async secretAccountName() { return null; },
    async contagionSeed(uid) { if (this.contagion.has(uid)) return false; this.contagion.set(uid, { from: null, depth: 0 }); return true; },
    async contagionCarriers() { return [...this.contagion.keys()]; },
    async contagionCatch(uid, from) { const f = this.contagion.get(from); if (!f || this.contagion.has(uid)) return false; this.contagion.set(uid, { from, depth: f.depth + 1 }); return true; },
  };
  const S = ST.createSecrets({ storage: store, patientZero: pz, log: () => {}, retryMs: 5 });
  const id = key => ST.DEFS.find(d => d.key === key).id;
  const has = (uid, key) => store.rows.has(uid + ':' + id(key));
  return { S, store, has };
}
function sGame(seats, mode = 'classic') {
  const players = seats.map((s, i) => ({ id: 'sock' + i, name: 'P' + i, userId: s.u ?? null, deviceId: s.d, lives: 3, stats: { words: [], livesLost: 0 } }));
  return { mode, gameId: 'g' + Math.random(), players, seatIds: players.map(p => ({ u: p.userId, d: p.deviceId })), usedWords: new Set(), round: 0,
    currentIndex: 0, turnAttempts: 0, prompt: 'at', effTimer: 10, phase: 'round', roundSubs: new Map() };
}
const sTurn = (S, g, i) => { g.currentIndex = i; g.round += 1; S.turnStart(g); return g.players[i]; };
const sPlay = (S, g, p, w) => { g.usedWords.add(w); p.stats.words.push({ word: w }); S.accepted(g, p, w, 3000); };
const sMiss = (S, g, p, submitted = false) => { p.lives -= 1; p.stats.livesLost += 1; S.lifeLost({}, g, p, submitted); };

test('secrets: Contagious starts with patient zero and passes on the very next turn after a carrier lands a word', async () => {
  const { S, store, has } = secretsSetup(1);
  await S._idle();
  assert.ok(has(1, 'contagious'), 'patient zero carries it from the start');
  const g = sGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: 3, d: 'c' }]);
  S.gameStart(g);
  sPlay(S, g, sTurn(S, g, 0), 'cat');
  sMiss(S, g, sTurn(S, g, 1));            // the very next turn: caught
  sMiss(S, g, sTurn(S, g, 2));            // a turn later: the last word was two turns ago, and 2 missed too
  await S._idle();
  assert.ok(has(2, 'contagious'));
  assert.ok(!has(3, 'contagious'));
  assert.deepEqual(store.contagion.get(2), { from: 1, depth: 1 });
  // 2 now carries it: 3 catches it from 2, chain length 2.
  sPlay(S, g, sTurn(S, g, 1), 'bat');
  sMiss(S, g, sTurn(S, g, 2));
  await S._idle();
  assert.deepEqual(store.contagion.get(3), { from: 2, depth: 2 });
});

test('secrets: with no patient zero (ADMIN_USER_IDS unset) Contagious has no source and does nothing', async () => {
  const { S, store, has } = secretsSetup(null);
  await S._idle();
  const g = sGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }]);
  S.gameStart(g);
  sPlay(S, g, sTurn(S, g, 0), 'cat'); sMiss(S, g, sTurn(S, g, 1));
  await S._idle();
  assert.equal(store.contagion.size, 0);
  assert.ok(!has(1, 'contagious') && !has(2, 'contagious'));
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(server.includes("patientZero: Number(String(process.env.ADMIN_USER_IDS || '')"), 'no default account 1');
});

test('secrets: Contagious in Scramble is the same round; guests and one-person games never catch it', async () => {
  const { S, store, has } = secretsSetup(1);
  await S._idle();
  const g = sGame([{ u: 1, d: 'a' }, { u: 4, d: 'b' }, { u: null, d: 'c' }], 'scramble');
  S.gameStart(g);
  g.round = 1; g.roundSubs = new Map(); S.turnStart(g);
  g.roundSubs.set('sock0', { word: 'cat', points: 5, ms: 100 }); sPlay(S, g, g.players[0], 'cat');
  sMiss(S, g, g.players[1]); sMiss(S, g, g.players[2]);
  await S._idle();
  assert.ok(has(4, 'contagious'));
  assert.equal(store.contagion.size, 2);
  const solo = sGame([{ u: 1, d: 'same' }, { u: 5, d: 'same' }]);
  S.gameStart(solo);
  sPlay(S, solo, sTurn(S, solo, 0), 'cat'); sMiss(S, solo, sTurn(S, solo, 1));
  await S._idle();
  assert.ok(!has(5, 'contagious'));
});

test('secrets: Finish Their Sentence is the word the last player was typing when their fuse ran out, on the very next turn', async () => {
  const { S, has } = secretsSetup(null);
  const g = sGame([{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: 3, d: 'c' }]);
  S.gameStart(g);
  const a = sTurn(S, g, 0);
  S.typing(g, a.id, 'Plat'); S.typing(g, a.id, 'Plate '); S.typing(g, 'sock1', 'nope'); // only the seat whose turn it is counts
  sMiss(S, g, a);
  sPlay(S, g, sTurn(S, g, 1), 'plate');
  await S._idle();
  assert.ok(has(2, 'finish_sentence'));
  // Not the very next turn, or a different word: nothing.
  const c = sTurn(S, g, 2); S.typing(g, c.id, 'slate'); sMiss(S, g, c);
  sMiss(S, g, sTurn(S, g, 0));
  sPlay(S, g, sTurn(S, g, 1), 'slate');
  const d = sTurn(S, g, 2); S.typing(g, d.id, 'crate'); sMiss(S, g, d);
  sPlay(S, g, sTurn(S, g, 0), 'grate');
  await S._idle();
  assert.ok(!has(1, 'finish_sentence')); assert.ok(!has(3, 'finish_sentence'));
  // Text typed on an earlier turn does not carry over to a later one.
  const e = sTurn(S, g, 1); S.typing(g, e.id, 'state'); sPlay(S, g, e, 'stat');
  const f = sTurn(S, g, 1); sMiss(S, g, f);
  sPlay(S, g, sTurn(S, g, 2), 'state');
  await S._idle();
  assert.ok(!has(3, 'finish_sentence'));
});

test('secrets: the Contagious small print says who it came from and the chain length, plainly', () => {
  assert.equal(ST.contagiousNote({ depth: 0 }), 'started the chain.');
  assert.equal(ST.contagiousNote({ depth: 3, fromName: 'Ana' }), 'caught from Ana. chain length 3.');
  assert.equal(ST.contagiousNote({ depth: 2, fromName: null }), 'caught from another player. chain length 2.');
  const rows = [{ id: 's22', earned_at: new Date(1) }, { id: 's23', earned_at: new Date(2) }];
  const out = ST.shelf(rows, id => 'k' + id, { contagious: 'caught from Ana. chain length 3.' });
  assert.equal(out[0].note, 'caught from Ana. chain length 3.');
  assert.equal(out[1].note, ST.DEFS.find(d => d.id === 's23').note);
});

test('page: every new visible part checks its switch; no dashes in what this batch shows', () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const name of ['play_history', 'messages_page', 'nemesis', 'first_footprint']) assert.ok(page.includes(`BP.feature('${name}')`), name);
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const name of ['play_history', 'messages_page', 'nemesis', 'first_footprint']) assert.ok(server.includes(`name: '${name}'`), name + ' registered');
  for (const f of ['records.js', 'records-store.js', 'records-routes.js']) {
    assert.ok(!/[\u2013\u2014]/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f + ' has a dash');
  }
  assert.ok(!server.includes('DM_RETENTION_DAYS'), 'messages are no longer deleted');
});

// ── Part 2: Postgres ──────────────────────────────────────────────────────────

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the records database tests';
// Servers boot on PORT=0 and report the port they got (no collisions with other files).
let URL = null, URL_OFF = null;
const SECRET = 'records-test-secret';
const RUN = crypto.randomBytes(4).toString('hex');
const servers = [], clients = [];
const ids = {};
let db;
const { validWords } = require('../dictionary.js');
const words = [...validWords].filter(w => w.length >= 4 && w.length <= 8);
const wordFor = (prompt, avoid = new Set()) => words.find(w => w.includes(String(prompt).toLowerCase()) && !avoid.has(w));
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
async function get(base, uid, u) {
  const r = await fetch(base + u, { headers: uid != null ? { cookie: cookie(uid) } : {} });
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch (e) { body = null; }
  return { status: r.status, body, text };
}
async function post(base, uid, u, json) {
  const r = await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json', ...(uid != null ? { cookie: cookie(uid) } : {}) }, body: JSON.stringify(json || {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function client(uid) {
  const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: uid != null ? { cookie: cookie(uid) } : {} });
  clients.push(c);
  return c;
}
function once(c, event, pred = () => true, ms = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const connected = c => (c.connected ? Promise.resolve() : once(c, 'connect'));
function boot(features, admin) {
  const env = { ...process.env, PORT: '0', DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y',
    BP_GRACE_MS: '300', BP_FEATURES: features, ADMIN_USER_IDS: String(admin), BP_RECORDS_DELAY_MS: '600000' };
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(server);
  server.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => {
      server.log += d;
      const m = server.log.match(/Server running at (http:\/\/localhost:\d+)/);
      if (m && server.log.includes('persistence: postgres')) { clearTimeout(t); resolve(m[1]); }
    };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
}
async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(80); }
  return last;
}

before(async () => {
  if (skip) return;
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
  // The tables come from the server's migrations: boot once on the way in.
  await boot('play_history=on,nemesis=on,first_footprint=on,secret_trophies=on,messages_page=on', 999999999);
  servers.pop().kill();
  await sleep(300);
  for (const name of ['ana', 'ben', 'cy', 'dee', 'eve', 'lok']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'R' + name]);
    ids[name] = Number(r.rows[0].id);
  }
  await db.query(`UPDATE accounts SET locked = true WHERE id = $1`, [ids.lok]);
  URL = await boot('play_history=on,nemesis=on,first_footprint=on,secret_trophies=on,messages_page=on', ids.ana);
  URL_OFF = await boot('play_history=off,nemesis=off,first_footprint=off,secret_trophies=off,messages_page=off', ids.ana);
});
after(async () => {
  for (const c of clients) c.close();
  if (db) {
    const all = Object.values(ids);
    for (const sql of [
      `DELETE FROM game_results WHERE user_id = ANY($1)`, `DELETE FROM knockouts WHERE victim = ANY($1) OR killer = ANY($1)`,
      `DELETE FROM word_firsts WHERE user_id = ANY($1)`, `DELETE FROM contagion WHERE user_id = ANY($1)`, `DELETE FROM play_days WHERE user_id = ANY($1)`,
      `DELETE FROM blocks WHERE user_id = ANY($1) OR blocked_id = ANY($1)`, `DELETE FROM daily_runs WHERE user_id = ANY($1)`,
      `DELETE FROM achievements_earned WHERE user_id = ANY($1)`, `DELETE FROM achievement_progress WHERE user_id = ANY($1)`,
      `DELETE FROM played_with WHERE user_id = ANY($1) OR other_id = ANY($1)`, `DELETE FROM word_events WHERE user_id = ANY($1)`,
      `DELETE FROM trophies WHERE identity_key = ANY(SELECT 'u:' || x FROM unnest($1::bigint[]) x)`,
    ]) await db.query(sql, [all]).catch(() => {});
    await db.query(`DELETE FROM word_events WHERE device_id LIKE $1`, ['rec-%-' + RUN]).catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  for (const s of servers) s.kill();
});

// Ana (patient zero) and Ben, two lives, string persistence on. Ana lands a
// word; Ben types a word and lets the fuse run out (he catches Contagious);
// the prompt passes to Ana, who lands exactly what Ben was typing (Finish
// Their Sentence); Ben's fuse runs out again and he is out (Ana's knockout).
test('database: a real game records the result, placement, knockout, first plays, play days and both secrets', { skip }, async () => {
  const { ana, ben } = ids;
  const A = client(ana), B = client(ben);
  await Promise.all([A, B].map(connected));
  A.emit('create_room', { name: 'Ana', isPublic: false, mode: 'classic', deviceId: 'rec-a-' + RUN });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Ben', deviceId: 'rec-b-' + RUN });
  await once(B, 'room_joined');
  A.emit('update_settings', { timerDuration: 5, startingLives: 2, stringLength: 2, longWordBonus: false, overtime: false, overtimeStart: 20, stringPersistence: true, mode: 'classic' });
  A.emit('join_game'); B.emit('join_game');
  await once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2 && r.settings.startingLives === 2);
  const used = new Set();
  const over = once(A, 'game_over', () => true, 60000);
  let next = once(A, 'turn_start');
  A.emit('start_game');
  let done = false; over.then(() => { done = true; });
  let step = 0, typed = null;
  while (!done) {
    const t = await Promise.race([next, over.then(() => null)]);
    if (!t) break;
    next = once(A, 'turn_start', () => true, 20000).catch(() => null);
    const w = wordFor(t.prompt, used);
    if (t.currentId === A.id) {
      const word = (step === 1 && typed && typed.includes(t.prompt.toLowerCase())) ? typed : w;
      used.add(word);
      const acc = once(A, 'word_accepted'); A.emit('submit_word', { word }); await acc;
      continue;
    }
    if (step === 0) { typed = w; for (let i = 1; i <= w.length; i++) B.emit('typing', { text: w.slice(0, i).toUpperCase() }); }
    step += 1; // Ben lets the fuse run out
  }
  await over;
  A.emit('leave_room'); B.emit('leave_room');
  assert.ok(typed, 'Ben typed a word');

  const rows = await waitFor(async () => { const r = (await db.query(`SELECT user_id, place, players, mode, legacy FROM game_results WHERE user_id = ANY($1) ORDER BY place`, [[ana, ben]])).rows; return r.length === 2 ? r : null; });
  assert.deepEqual(rows.map(r => [Number(r.user_id), r.place, r.players, r.mode, r.legacy]), [[ana, 1, 2, 'classic', false], [ben, 2, 2, 'classic', false]]);
  const ko = await waitFor(async () => (await db.query(`SELECT n FROM knockouts WHERE victim = $1 AND killer = $2`, [ben, ana])).rows[0]);
  assert.equal(ko.n, 1);
  const days = (await db.query(`SELECT user_id, room FROM play_days WHERE user_id = ANY($1)`, [[ana, ben]])).rows;
  assert.equal(days.length, 2); assert.ok(days.every(d => d.room));
  const firsts = (await db.query(`SELECT word, user_id FROM word_firsts WHERE word = ANY($1)`, [[...used]])).rows;
  assert.equal(firsts.length, used.size, 'every word Ana played has an owner');
  const c = await waitFor(async () => (await db.query(`SELECT caught_from, depth FROM contagion WHERE user_id = $1`, [ben])).rows[0]);
  assert.deepEqual([Number(c.caught_from), c.depth], [ana, 1]);
  const sec = async uid => (await db.query(`SELECT trophy_id FROM trophies WHERE identity_key = $1 AND trophy_id IN ('s22', 's23') ORDER BY trophy_id`, ['u:' + uid])).rows.map(r => r.trophy_id);
  assert.deepEqual(await waitFor(async () => { const x = await sec(ana); return x.length === 2 ? x : null; }), ['s22', 's23']);
  assert.deepEqual(await sec(ben), ['s22']);

  // The shelf, feature on: Ben's Contagious card names Ana and the chain length.
  const own = (await get(URL, ben, '/career/stats')).body;
  const card = own.secrets.find(s => s.name === 'Contagious');
  assert.equal(card.note, 'caught from Rana. chain length 1.');
  assert.equal((await get(URL, ana, '/career/stats')).body.secrets.find(s => s.name === 'Contagious').note, 'started the chain.');
  assert.ok(!('secrets' in (await get(URL_OFF, ben, '/career/stats')).body));

  // History: Ben's game, Ana's words with tiers.
  const hb = (await get(URL, ben, '/career/history/' + ben + '?section=games')).body;
  assert.equal(hb.available, true);
  assert.equal(hb.games.length, 1);
  assert.deepEqual([hb.games[0].place, hb.games[0].players, hb.games[0].mode, hb.games[0].words.length], [2, 2, 'classic', 0]);
  const ha = (await get(URL, null, '/career/history/' + ana + '?section=games')).body;
  assert.deepEqual(ha.games[0].words.map(w => w.word).sort(), [...used].sort());
  assert.ok(ha.games[0].words.every(w => typeof w.tier === 'string'));
  // Feature off: the route does not exist.
  const off = await get(URL_OFF, ben, '/career/history/' + ben + '?section=games');
  assert.ok(!off.body || off.body.available === undefined, 'no history when the switch is off');

  // Hover: who first played a word.
  const anyWord = [...used][0];
  const owner = Number(firsts.find(f => f.word === anyWord).user_id);
  const fp = (await get(URL, ben, '/words/first?w=' + anyWord)).body;
  assert.ok(fp.first && fp.first.date);
  if (owner === ana) assert.equal(fp.first.name, 'Rana');
  const fpOff = await get(URL_OFF, ben, '/words/first?w=' + anyWord);
  assert.ok(!fpOff.body || fpOff.body.first === undefined);
});

test('database: history pages, Daily runs, room-game legendaries only, and locked accounts', { skip }, async () => {
  const { cy, lok } = ids;
  // 45 legacy games of one word each, 3 Daily runs, legendaries in a room game and in the Daily.
  for (let i = 0; i < 45; i++) {
    await db.query(`INSERT INTO game_results (user_id, game_id, mode, words, legacy, ended_at) VALUES ($1, $2, 'classic', 1, true, now() - ($3 || ' minutes')::interval)`, [cy, 'rec-g' + i + '-' + RUN, String(i)]);
    await db.query(`INSERT INTO word_events (mode, user_id, game_id, word, tier, points) VALUES ('multiplayer', $1, $2, $3, 'COMMON', 1)`, [cy, 'rec-g' + i + '-' + RUN, 'word' + i]);
  }
  await db.query(`INSERT INTO word_events (mode, user_id, game_id, word, tier, points, played_at) VALUES
    ('multiplayer', $1, 'rec-g0-${RUN}', 'zyzzyva', 'LEGENDARY', 50, now() - interval '2 days'),
    ('scramble', $1, 'rec-g1-${RUN}', 'zyzzyva', 'LEGENDARY', 50, now()),
    ('daily', $1, 'rec-d-${RUN}', 'quixotic', 'LEGENDARY', 50, now())`, [cy]);
  for (let d = 1; d <= 3; d++) {
    await db.query(`INSERT INTO daily_runs (date_int, session_id, user_id, name, score, round_reached, words) VALUES ($1, $2, $3, 'Rcy', $4, 5, $5)`,
      [20260100 + d, 'rec-s' + d + '-' + RUN, cy, d * 10, JSON.stringify([{ word: 'cat', tier: 'COMMON', points: 1 }])]);
  }
  const p1 = (await get(URL, cy, '/career/history/' + cy + '?section=games')).body;
  assert.equal(p1.games.length, 20); assert.ok(p1.next);
  assert.equal(p1.games[0].place, null, 'legacy games have no place');
  const p2 = (await get(URL, cy, '/career/history/' + cy + '?section=games&cursor=' + encodeURIComponent(p1.next))).body;
  const p3 = (await get(URL, cy, '/career/history/' + cy + '?section=games&cursor=' + encodeURIComponent(p2.next))).body;
  assert.equal(p2.games.length, 20); assert.equal(p3.games.length, 5); assert.equal(p3.next, null);
  const all = [...p1.games, ...p2.games, ...p3.games];
  assert.equal(new Set(all.map(g => g.at + g.words.map(w => w.word).join())).size, 45, 'no game twice');
  const daily = (await get(URL, cy, '/career/history/' + cy + '?section=daily')).body;
  assert.deepEqual(daily.runs.map(r => [r.date, r.score]), [['2026-01-03', 30], ['2026-01-02', 20], ['2026-01-01', 10]]);
  assert.deepEqual(daily.runs[0].words, [{ word: 'cat', tier: 'COMMON' }]);
  const leg = (await get(URL, null, '/career/history/' + cy + '?section=legendaries')).body;
  assert.deepEqual(leg.legendaries.map(l => [l.word, l.n]), [['zyzzyva', 2]], 'Daily legendaries are not counted');
  assert.equal(leg.legendaries[0].first, new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10));
  assert.equal((await get(URL, cy, '/career/history/' + cy + '?section=bogus')).status, 400);
  // A locked account's history is for its owner only.
  assert.equal((await get(URL, cy, '/career/history/' + lok + '?section=games')).body.available, false);
  assert.equal((await get(URL, lok, '/career/history/' + lok + '?section=games')).body.available, true);
  assert.equal((await get(URL, cy, '/career/history/99999999999?section=games')).status, 404);
});

test('database: history respects blocks and appear offline; guests see the same as anyone', { skip }, async () => {
  const { dee, eve, lok } = ids;
  const g = (i, mins) => db.query(`INSERT INTO game_results (user_id, game_id, mode, place, players, words, ended_at) VALUES ($1, $2, 'classic', 1, 2, 0, now() - ($3 || ' minutes')::interval)`, [dee, 'rec-p' + i + '-' + RUN, String(mins)]);
  await g(1, 30); await g(2, 60 * 24 * 3);
  // A guest sees exact times while Dee is visible.
  const guest = (await get(URL, null, '/career/history/' + dee + '?section=games')).body;
  assert.equal(guest.games.length, 2);
  assert.ok(guest.games[0].at.length > 10, 'exact time');
  // Blocked either way: not available to the other side, still there for the owner.
  await db.query(`INSERT INTO blocks (user_id, blocked_id) VALUES ($1, $2)`, [dee, lok]);
  assert.equal((await get(URL, lok, '/career/history/' + dee + '?section=games')).body.available, false);
  await db.query(`INSERT INTO blocks (user_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [eve, dee]);
  assert.equal((await get(URL, eve, '/career/history/' + dee + '?section=daily')).body.available, false);
  assert.equal((await get(URL, dee, '/career/history/' + dee + '?section=games')).body.available, true);
  // Appear offline: others get the day only and nothing from the last 6 hours; the owner sees everything.
  await db.query(`UPDATE accounts SET appear_offline = true WHERE id = $1`, [dee]);
  for (const viewer of [null, ids.ana]) {
    const b = (await get(URL, viewer, '/career/history/' + dee + '?section=games')).body;
    assert.equal(b.games.length, 1);
    assert.match(b.games[0].at, /^\d{4}-\d\d-\d\d$/);
  }
  const mine = (await get(URL, dee, '/career/history/' + dee + '?section=games')).body;
  assert.equal(mine.games.length, 2); assert.ok(mine.games[0].at.length > 10);
  await db.query(`UPDATE accounts SET appear_offline = false WHERE id = $1`, [dee]);
  await db.query(`DELETE FROM blocks WHERE user_id = ANY($1)`, [[dee, eve]]);
});

test('database: the Nemesis card shows the top knockout (3 or more) both ways, skips blocks, and is absent with the switch off', { skip }, async () => {
  const { cy, dee, eve, ana } = ids;
  await db.query(`INSERT INTO knockouts (victim, killer, n) VALUES ($1, $2, 4), ($2, $1, 1), ($1, $3, 2)`, [cy, dee, eve]);
  const own = (await get(URL, cy, '/career/stats')).body;
  assert.deepEqual([own.nemesis.id, own.nemesis.name, own.nemesis.them, own.nemesis.you], [dee, 'Rdee', 4, 1]);
  const pub = (await get(URL, ana, '/career/player/' + cy)).body;
  assert.equal(pub.nemesis.id, dee);
  assert.equal(typeof pub.wordsFirstPlayed, 'number');
  // Eve blocked Dee: Eve never sees Dee on Cy's profile.
  await db.query(`INSERT INTO blocks (user_id, blocked_id) VALUES ($1, $2)`, [eve, dee]);
  assert.equal((await get(URL, eve, '/career/player/' + cy)).body.nemesis, null);
  assert.equal((await get(URL, ana, '/career/player/' + dee)).body.nemesis, null, 'one knockout is not a nemesis');
  const offPub = (await get(URL_OFF, ana, '/career/player/' + cy)).body;
  assert.ok(!('nemesis' in offPub) && !('wordsFirstPlayed' in offPub));
  const offOwn = (await get(URL_OFF, cy, '/career/stats')).body;
  assert.ok(!('nemesis' in offOwn) && !('wordsFirstPlayed' in offOwn));
});

test('database: the backfill fills first plays, legacy games and play days, resumes, and the gold job marks only top 1% of big Dailies', { skip }, async () => {
  const { dee, eve, ana } = ids;
  // Legacy history: Eve played a word before Dee; Dee played it again later (and claimed it live by mistake).
  const word = 'qqrec' + RUN.replace(/[^a-z]/g, 'x');
  await db.query(`INSERT INTO word_events (mode, user_id, game_id, word, tier, points, played_at) VALUES
    ('multiplayer', $1, 'rec-old-${RUN}', $3, 'RARE', 5, now() - interval '30 days'),
    ('scramble', $2, 'rec-new-${RUN}', $3, 'RARE', 5, now() - interval '1 day'),
    ('daily', $2, 'rec-day-${RUN}', $3 || 'z', 'RARE', 5, now() - interval '40 days')`, [eve, dee, word]);
  await db.query(`INSERT INTO word_firsts (word, user_id, mode, played_at) VALUES ($1, $2, 'scramble', now())`, [word, dee]);
  // A big Daily day: 150 finishers, so the top 1 is gold (a signed-in one), and a small day with 20.
  const big = 20250301, small = 20250302;
  await db.query(`DELETE FROM daily_runs WHERE date_int IN ($1, $2)`, [big, small]);
  await db.query(`INSERT INTO daily_runs (date_int, session_id, device_id, name, score, round_reached, words)
    SELECT $1, 'rec-big' || g || '-${RUN}', 'rec-dev' || g, 'x', g, 3, '[]' FROM generate_series(1, 149) g`, [big]);
  await db.query(`INSERT INTO daily_runs (date_int, session_id, user_id, name, score, round_reached, words) VALUES ($1, 'rec-bigtop-${RUN}', $2, 'top', 9999, 30, '[]')`, [big, ana]);
  await db.query(`INSERT INTO daily_runs (date_int, session_id, user_id, name, score, round_reached, words) VALUES ($1, 'rec-smalltop-${RUN}', $2, 'top', 9999, 30, '[]')`, [small, eve]);
  await db.query(`INSERT INTO daily_runs (date_int, session_id, device_id, name, score, round_reached, words)
    SELECT $1, 'rec-small' || g || '-${RUN}', 'rec-dev' || g, 'x', g, 3, '[]' FROM generate_series(1, 19) g`, [small]);

  // Run the jobs in this process against the same database.
  process.env.DATABASE_URL = DB;
  const storage = require('../storage');
  await storage.recordsMetaSet('b97_backfill', { stage: 'firsts', cursor: 0 });
  await storage.recordsMetaSet('b97_gold_through', 20250228);
  const logs = [];
  const clock = { t: Date.UTC(2025, 2, 3, 12) };
  const Rx = R.createRecords({ storage, log: (...x) => logs.push(x.join(' ')), now: () => clock.t });
  const res = await Rx.runBackfill({ pauseMs: 0, usersPerStep: 50 });
  assert.equal(res.error, null); assert.equal(res.done, true);
  assert.ok(logs.some(l => l.includes('first footprint done')) && logs.some(l => l.includes('days done')), 'progress is logged');
  const f = (await db.query(`SELECT user_id, mode FROM word_firsts WHERE word = $1`, [word])).rows[0];
  assert.deepEqual([Number(f.user_id), f.mode], [eve, 'classic'], 'the earliest room play wins; the Daily never claims');
  assert.equal((await db.query(`SELECT 1 FROM word_firsts WHERE word = $1`, [word + 'z'])).rows.length, 0);
  const legacy = (await db.query(`SELECT mode, place, legacy FROM game_results WHERE user_id = $1 AND game_id = $2`, [eve, 'rec-old-' + RUN])).rows[0];
  assert.deepEqual([legacy.mode, legacy.place, legacy.legacy], ['classic', null, true]);
  const pd = (await db.query(`SELECT day::text, room, daily FROM play_days WHERE user_id = $1 ORDER BY day`, [dee])).rows;
  assert.ok(pd.some(d => d.room) && pd.some(d => d.daily && !d.room));
  // Resumable: a second run starts from "done" and does nothing.
  assert.equal((await Rx.runBackfill({ pauseMs: 0 })).done, true);
  const g = await Rx.runGold({ pauseMs: 0 });
  assert.equal(g.judged, 1, 'on Mar 3 only Mar 1 is judged; yesterday waits a day');
  clock.t = Date.UTC(2025, 2, 4, 0, 5);
  assert.equal((await Rx.runGold({ pauseMs: 0 })).judged, 1, 'Mar 2, once, the next day');
  const gold = (await db.query(`SELECT user_id, day::text, gold FROM play_days WHERE gold IS NOT NULL AND user_id = ANY($1)`, [[ana, eve]])).rows;
  assert.deepEqual(gold.map(x => [Number(x.user_id), x.day, x.gold]), [[ana, '2025-03-01', 'daily_top1']]);
  // Admin check route only.
  assert.equal((await get(URL, eve, '/admin/api/money-tree?uid=' + ana)).status, 403);
  const adm = (await get(URL, ana, '/admin/api/money-tree?uid=' + ana)).body;
  assert.ok(adm.account.gold >= 1 && adm.totals.rows >= 1);
  await storage.close();
});
