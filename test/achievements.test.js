// Batch 80: achievements.
// Part 1 (always runs): the catalogue and the pure evaluation functions, plus
// the tracker against a fake store.
// Part 2 (needs Postgres, skipped without TEST_DATABASE_URL): real play earns
// achievements, the API masks hidden ones, and the history backfill is safe to
// repeat. Never point TEST_DATABASE_URL at the live database: the suite creates
// and deletes its own test accounts (provider 'test') and their rows.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');
const A = require('../achievements');
const { createTracker } = require('../achievement-tracker');

const stats = ops => Object.fromEntries(ops.map(o => [o.stat, o.add ?? o.max ?? o.set]));
const fresh = () => ({});

// ── Part 1: pure ──────────────────────────────────────────────────────────────

test('catalogue: ids unique, fields valid, copy clean, every counter is fed', () => {
  const ids = new Set();
  const cats = new Set(A.CATEGORIES.map(c => c.id));
  // Every counter some op can write, gathered by running each builder broadly.
  const fed = new Set(Object.keys(A.derived({})));
  const feed = ops => ops.forEach(o => fed.add(o.stat));
  for (const w of ['bomb', 'partying', 'quizzical', 'sequoia', 'rhythm', 'racecar', 'jinx', 'internationalization', 'ate']) {
    for (const tier of ['RARE', 'EPIC', 'LEGENDARY']) feed(A.wordOps({ word: w, tier, points: 70, ms: 300, prompt: 'ate' }));
  }
  feed(A.dayOps({}, 20000));
  for (const mode of ['classic', 'scramble', 'sabotage']) {
    feed(A.gameOps({}, { mode, quickplay: true, seats: 6, real: true }, { won: true, lives: 3, livesLost: 0, extraLives: 1, longestStreak: 4, words: 4 }));
    feed(A.gameOps({}, { mode, quickplay: true, seats: 2, real: true }, { won: true, lives: 1, livesLost: 2, words: 4 }));
    feed(A.gameOps({ win_streak: 2 }, { mode, seats: 2, real: true }, { won: false, lives: 0, livesLost: 3, words: 0 }));
  }
  feed(A.socialOps({ friends: 1, coPlayers: 1, friendsHere: 1 }));
  feed(A.dailyOps({}, { dateInt: 20261217, score: 500, round: 30, completed: true, maxStreak: 30, alphabetClears: 1, total: 30 }));
  feed(A.practiceOps({ words: 3 }));
  feed(A.inviteOps());
  for (const d of A.CATALOGUE) {
    assert.ok(/^[a-z0-9_]+$/.test(d.id), d.id);
    assert.ok(!ids.has(d.id), 'duplicate id ' + d.id); ids.add(d.id);
    assert.ok(!d.id.startsWith('hidden_'), 'reserved prefix ' + d.id);
    assert.ok(cats.has(d.category), d.id + ' category');
    assert.ok(A.TIERS.includes(d.tier), d.id + ' tier');
    assert.ok(Number.isInteger(d.target) && d.target >= 1, d.id + ' target');
    assert.ok(d.name && d.desc && d.desc.endsWith('.'), d.id + ' copy');
    assert.ok(!/[\u2013\u2014]/.test(d.name + d.desc), d.id + ' has a dash');
    assert.ok(d.name.length <= 32 && d.desc.length <= 90, d.id + ' copy length');
    assert.ok(fed.has(d.stat), d.id + ' counter "' + d.stat + '" is never written');
    assert.equal(d.hidden, d.category === 'hidden', d.id + ' hidden flag matches its category');
  }
  assert.ok(A.CATALOGUE.length >= 60, 'a large catalogue');
  assert.equal(new Set(A.CATALOGUE.map(d => d.name)).size, A.CATALOGUE.length, 'names are unique');
});

test('words: tiers, length, letters, speed and the funny ones', () => {
  const plain = stats(A.wordOps({ word: 'house', tier: 'COMMON', points: 14, ms: 2500, prompt: 'ou' }));
  assert.deepEqual(plain, { words: 1, longest_word: 5, points: 14, best_word_points: 14 });
  const q = stats(A.wordOps({ word: 'Quizzical', tier: 'RARE', points: 40, ms: 400, prompt: 'zz' }));
  assert.equal(q.rare_words, 1); assert.equal(q.q_words, 1); assert.equal(q.z_words, 1); assert.equal(q.qz_words, 1);
  assert.equal(q.quick_words, 1); assert.equal(q.blink_words, 1); assert.equal(q.long_words, undefined);
  const long = stats(A.wordOps({ word: 'internationalization', tier: 'EPIC', points: 61, ms: 2900 }));
  assert.equal(long.long_words, 1); assert.equal(long.longest_word, 20); assert.equal(long.speed_long, 1); assert.equal(long.epic_words, 1);
  assert.equal(stats(A.wordOps({ word: 'sequoia', tier: 'COMMON', points: 1 })).vowel_words, 1);
  assert.equal(stats(A.wordOps({ word: 'rhythm', tier: 'COMMON', points: 1 })).novowel_words, 1);
  assert.equal(stats(A.wordOps({ word: 'racecar', tier: 'COMMON', points: 1 })).palindromes, 1);
  assert.equal(stats(A.wordOps({ word: 'noon', tier: 'COMMON', points: 1 })).palindromes, undefined, 'short palindromes do not count');
  assert.equal(stats(A.wordOps({ word: 'bomb', tier: 'COMMON', points: 1 })).w_bomb, 1);
  assert.equal(stats(A.wordOps({ word: 'bombs', tier: 'COMMON', points: 1 })).w_bomb, undefined);
  assert.equal(stats(A.wordOps({ word: 'partygoer', tier: 'COMMON', points: 1 })).w_party, 1);
  assert.equal(stats(A.wordOps({ word: 'ate', tier: 'COMMON', points: 1, prompt: 'ATE' })).w_literal, 1);
  assert.equal(stats(A.wordOps({ word: 'cat', tier: 'COMMON', points: 1, ms: null })).quick_words, undefined, 'no time means no speed credit');
  assert.deepEqual(A.wordOps({}), []);
  assert.deepEqual(A.wordOps(null), []);
});

test('games: wins, streaks, flawless, clutch, modes, and losses', () => {
  const c = fresh();
  const g = { mode: 'classic', quickplay: false, seats: 3, real: true };
  A.applyOps(c, A.gameOps(c, g, { won: true, lives: 3, livesLost: 0, extraLives: 1, longestStreak: 16, words: 16 }));
  assert.equal(c.games, 1); assert.equal(c.wins, 1); assert.equal(c.classic_games, 1); assert.equal(c.classic_wins, 1);
  assert.equal(c.flawless_wins, 1); assert.equal(c.clutch_wins, undefined); assert.equal(c.win_streak, 1);
  assert.equal(c.alphabet_clears, 1); assert.equal(c.game_streak_best, 16); assert.equal(c.qp_games, undefined);
  A.applyOps(c, A.gameOps(c, { ...g, mode: 'scramble', quickplay: true, seats: 6 }, { won: true, lives: 1, livesLost: 2, words: 9 }));
  assert.equal(c.win_streak, 2); assert.equal(c.clutch_wins, 1); assert.equal(c.scramble_wins, 1); assert.equal(c.qp_wins, 1);
  assert.equal(c.biggest_win, 6); assert.equal(c.lives_lost, 2);
  A.applyOps(c, A.gameOps(c, { ...g, mode: 'sabotage', seats: 2 }, { won: false, lives: 0, livesLost: 3, words: 0 }));
  assert.equal(c.win_streak, 0, 'a loss ends the streak'); assert.equal(c.win_streak_best, 2);
  assert.equal(c.duel_games, 1); assert.equal(c.duel_wins, undefined); assert.equal(c.wordless_games, 1);
  // A solo game counts as played but can never be a win; an empty game is nothing.
  A.applyOps(c, A.gameOps(c, { ...g, seats: 1 }, { won: true, lives: 3, livesLost: 0, words: 5 }));
  assert.equal(c.games, 4); assert.equal(c.wins, 2);
  assert.deepEqual(A.gameOps(c, { ...g, real: false }, { won: true }), []);
  const earned = A.newlyEarned(c, new Set());
  for (const id of ['first_game', 'first_win', 'flawless_1', 'clutch_1', 'big_win', 'hot_streak_15', 'alphabet_1', 'duel_1', 'wordless']) assert.ok(earned.includes(id), id);
  assert.ok(!earned.includes('win_streak_3'));
});

test('days: a new day counts once and streaks follow the calendar', () => {
  const c = fresh();
  A.applyOps(c, A.dayOps(c, 100));
  assert.deepEqual(A.dayOps(c, 100), [], 'same day again is nothing');
  A.applyOps(c, A.dayOps(c, 101)); A.applyOps(c, A.dayOps(c, 102));
  assert.equal(c.days_played, 3); assert.equal(c.day_streak, 3);
  A.applyOps(c, A.dayOps(c, 105));
  assert.equal(c.days_played, 4); assert.equal(c.day_streak, 1); assert.equal(c.day_streak_best, 3);
  assert.deepEqual(A.dayOps(c, 104), [], 'a clock that goes backwards is ignored');
  assert.equal(A.dateIntToDay(19700102), 1);
  assert.equal(A.dateIntToDay(20240229) - A.dateIntToDay(20240228), 1);
  assert.equal(A.dateIntToDay(20240301) - A.dateIntToDay(20240229), 1);
  assert.equal(A.dateIntToDay(20261340), null); assert.equal(A.dateIntToDay('x'), null);
});

test('daily: first run of a date only, streaks, scores, perfect and clean', () => {
  const c = fresh();
  const run = (dateInt, o = {}) => A.applyOps(c, A.dailyOps(c, { dateInt, score: 320, round: 12, completed: false, maxStreak: 5, alphabetClears: 0, total: 30, ...o }));
  run(20261230);
  assert.equal(c.dailies, 1); assert.equal(c.daily_best_score, 320); assert.equal(c.daily_best_round, 12); assert.equal(c.daily_streak, 1);
  run(20261230, { score: 900, round: 30, completed: true });
  assert.equal(c.dailies, 1, 'a replay of the same date earns nothing'); assert.equal(c.daily_best_score, 320);
  run(20261231); run(20270101, { score: 600, round: 30, completed: true, maxStreak: 30, alphabetClears: 1 });
  assert.equal(c.daily_streak, 3, 'the streak crosses a year end'); assert.equal(c.daily_perfects, 1); assert.equal(c.daily_clean, 1);
  assert.equal(c.daily_alphabets, 1); assert.equal(c.daily_round_score, 1);
  run(20270103, { round: 30, completed: false, maxStreak: 29 });
  assert.equal(c.daily_streak, 1); assert.equal(c.daily_streak_best, 3);
  assert.equal(c.daily_perfects, 1, 'timing out on the last round is not a clear');
  assert.deepEqual(A.dailyOps(c, { dateInt: 'nope', score: 1 }), []);
  assert.deepEqual(A.dailyOps({}, { dateInt: 20270110, score: 0, round: 1 }), [], 'a run with no word is not a finish');
  const earned = A.newlyEarned(c, new Set());
  for (const id of ['first_daily', 'daily_streak_3', 'daily_round_20', 'daily_score_500', 'daily_clean', 'daily_alphabet', 'daily_round_score']) assert.ok(earned.includes(id), id);
  assert.ok(!earned.includes('daily_score_750'));
});

test('applyOps: add, max, set, derived counters and junk', () => {
  const c = { words: 5 };
  const changed = A.applyOps(c, [{ stat: 'words', add: 2 }, { stat: 'best', max: 9 }, { stat: 'best', max: 4 }, { stat: 'cur', set: 3 },
    { stat: 'words', add: -5 }, { stat: 'words', add: NaN }, null, { nope: 1 }, { stat: 'dailies', add: 1 }, { stat: 'practice_runs', add: 1 }]);
  assert.deepEqual({ ...c }, { words: 7, best: 9, cur: 3, dailies: 1, practice_runs: 1, modes_played: 2 });
  assert.deepEqual([...changed].sort(), ['best', 'cur', 'dailies', 'modes_played', 'practice_runs', 'words']);
  assert.equal(A.applyOps(c, [{ stat: 'best', max: 9 }, { stat: 'cur', set: 3 }]).size, 0, 'no change, nothing to write');
  for (const k of ['classic_games', 'scramble_games', 'qp_games', 'duel_games']) A.applyOps(c, [{ stat: k, add: 1 }]);
  assert.ok(A.newlyEarned(c, new Set()).includes('all_modes'));
});

test('views: hidden achievements give nothing away until earned', () => {
  const c = { words: 40, w_bomb: 0 };
  const own = A.ownView(c, new Map([['first_word', new Date('2026-12-01T00:00:00Z')]]));
  assert.equal(own.total, A.CATALOGUE.length); assert.equal(own.earned, 1);
  assert.equal(own.achievements.length, A.CATALOGUE.length);
  const text = JSON.stringify(own);
  for (const d of A.CATALOGUE.filter(x => x.hidden)) { assert.ok(!text.includes('"' + d.id + '"'), d.id + ' leaked'); assert.ok(!text.includes(d.name), d.name + ' leaked'); assert.ok(!text.includes(d.desc)); }
  assert.deepEqual(own.achievements.find(x => x.id === 'words_100').progress, { have: 40, need: 100 });
  assert.equal(own.achievements.find(x => x.id === 'first_word').earned_at, '2026-12-01T00:00:00.000Z');
  assert.equal(own.achievements.find(x => x.id === 'first_win').progress, null, 'single-step achievements carry no fraction');
  const after = A.ownView(c, new Map([['w_bomb', new Date()]]));
  assert.equal(after.achievements.find(x => x.id === 'w_bomb').name, 'Self Aware');
  const pub = A.publicView([{ id: 'w_bomb', earned_at: new Date() }, { id: 'gone_from_catalogue', earned_at: new Date() }]);
  assert.deepEqual(pub.earned.map(x => x.id), ['w_bomb']);
  assert.ok(!('progress' in pub.earned[0]) && !('stat' in pub.earned[0]));
});

test('history merge: takes the larger value and repeating it changes nothing', () => {
  const c = { words: 10, wins: 4, last_day: 500, day_streak: 2, days_played: 3 };
  const h = { words: 250, rare_words: 3, days_played: 40, day_streak_best: 9, last_day: 500, day_streak: 6, dailies: 4, daily_last_day: 498, daily_streak: 2, daily_streak_best: 3, games: 0 };
  A.applyOps(c, A.historyOps(c, h));
  assert.equal(c.words, 250); assert.equal(c.wins, 4, 'things history cannot know are left alone');
  assert.equal(c.days_played, 40); assert.equal(c.day_streak, 6); assert.equal(c.daily_last_day, 498); assert.equal(c.games, undefined);
  const snap = JSON.stringify(c);
  assert.equal(A.applyOps(c, A.historyOps(c, h)).size, 0);
  assert.equal(JSON.stringify(c), snap);
  // Live numbers that are ahead of history are never pulled back.
  const d = { words: 900, last_day: 510, day_streak: 4 };
  A.applyOps(d, A.historyOps(d, h));
  assert.equal(d.words, 900); assert.equal(d.last_day, 510); assert.equal(d.day_streak, 4);
  assert.deepEqual(A.historyOps({}, null), []);
});

// A stand-in for storage.js: same method names, kept in memory.
function fakeStore(history) {
  const s = { name: 'postgres', counters: {}, earned: new Map(), saves: 0, loads: 0, failNext: false,
    async achLoad() { s.loads++; return { counters: { ...s.counters }, earned: [...s.earned].map(([id, earned_at]) => ({ id, earned_at })) }; },
    async achSave(uid, counters, ids) {
      if (s.failNext) { s.failNext = false; throw new Error('db down'); }
      s.saves++; Object.assign(s.counters, counters);
      const out = [];
      for (const id of ids || []) if (!s.earned.has(id)) { const at = new Date(); s.earned.set(id, at); out.push({ id, earned_at: at }); }
      return out;
    },
    async achHistory() { return history || {}; },
    async achSocial() { return { friends: 2, coPlayers: 3, friendsHere: 1 }; },
    async achAccountIds() { return [7]; },
  };
  return s;
}

test('tracker: events earn once, in order, and tell the player', async () => {
  const store = fakeStore();
  const sent = [];
  const t = createTracker({ storage: store, emit: (uid, p) => sent.push({ uid, ids: p.unlocked.map(x => x.id) }), now: () => 20000 * 86400000, log: () => {} });
  for (let i = 0; i < 3; i++) t.onWord({ userId: 7, word: 'bomb', tier: 'COMMON', points: 12, ms: 900, prompt: 'om' });
  t.onWord({ userId: null, word: 'guest', tier: 'COMMON', points: 12 }); // guests never earn
  t.onGameEnd({ mode: 'classic', quickplay: false, seats: 2, real: true, players: [
    { uid: 7, won: true, lives: 3, livesLost: 0, extraLives: 0, longestStreak: 3, words: 3 }, { uid: null, won: false, lives: 0, words: 0 }] });
  await t._idle(7);
  assert.equal(store.loads, 1, 'one read, then the in-memory copy');
  assert.equal(store.counters.words, 3); assert.equal(store.counters.w_bomb, 3); assert.equal(store.counters.days_played, 1);
  assert.equal(store.counters.wins, 1); assert.equal(store.counters._bf, A.BACKFILL_VERSION);
  const all = sent.flatMap(s => s.ids);
  assert.deepEqual(sent.map(s => s.uid), sent.map(() => 7));
  for (const id of ['first_word', 'w_bomb', 'first_game', 'first_win', 'flawless_1']) assert.equal(all.filter(x => x === id).length, 1, id + ' announced exactly once');
  assert.ok(!all.includes('friend_games_1'), 'no other signed-in seat, no social read');
  const view = await t.view(7);
  assert.ok(view.achievements.find(x => x.id === 'w_bomb').earned_at, 'earned hidden ones are shown to their owner');
  assert.deepEqual(view.achievements.find(x => x.id === 'wins_10').progress, { have: 1, need: 10 });
});

test('tracker: a failed write is logged, never thrown, and heals', async () => {
  const store = fakeStore();
  const logs = [];
  const sent = [];
  const t = createTracker({ storage: store, emit: (uid, p) => sent.push(...p.unlocked.map(x => x.id)), log: (...a) => logs.push(a.join(' ')) });
  t.onWord({ userId: 7, word: 'cat', tier: 'COMMON', points: 11 });
  await t._idle(7);
  store.failNext = true;
  assert.doesNotThrow(() => t.onPractice(7, { words: 4 }));
  await t._idle(7);
  assert.equal(logs.length, 1); assert.ok(!sent.includes('practice_1'));
  t.onPractice(7, { words: 4 });
  await t._idle(7);
  assert.ok(sent.includes('practice_1')); assert.equal(store.counters.practice_runs, 1, 'the lost event is gone but nothing is double counted');
  assert.doesNotThrow(() => { t.onWord(undefined); t.onGameEnd(null); t.onDaily(7, null); t.onJoin(7, null); t.noteInvite(1, 1, ''); });
  await t._idle(7);
});

test('tracker: history backfill is silent and repeatable; invites credit the inviter once', async () => {
  const store = fakeStore({ words: 150, rare_words: 2, dailies: 12, friends: 1 });
  const sent = [];
  const t = createTracker({ storage: store, emit: (uid, p) => sent.push(...p.unlocked.map(x => x.id)), log: () => {} });
  const first = await t.backfillUser(7);
  assert.ok(first >= 5, 'history awarded achievements');
  for (const id of ['first_word', 'words_100', 'first_rare', 'first_daily', 'dailies_10', 'first_friend']) assert.ok(store.earned.has(id), id);
  assert.deepEqual(sent, [], 'no toasts for old history');
  const snap = JSON.stringify(store.counters);
  assert.equal(await t.backfillUser(7), 0); assert.equal(JSON.stringify(store.counters), snap);
  assert.deepEqual(await t.backfillAll({ pauseMs: 0 }), { accounts: 1, awarded: 0, failed: 0 });
  t.noteInvite(7, 8, 'ABCD'); t.onJoin(9, 'ABCD'); t.onJoin(8, 'WXYZ');
  await t._idle(7); assert.equal(store.counters.invites_accepted, undefined);
  t.onJoin(8, 'ABCD'); t.onJoin(8, 'ABCD');
  await t._idle(7); assert.equal(store.counters.invites_accepted, 1); assert.deepEqual(sent, ['invite_1']);
});

test('tracker: with no database every call is a quiet no-op', async () => {
  const mem = { name: 'memory', async achLoad() { throw new Error('must not be called'); } };
  const t = createTracker({ storage: mem, emit: () => { throw new Error('must not emit'); } });
  assert.equal(t.enabled, false);
  t.onWord({ userId: 7, word: 'cat' }); t.onGameEnd({ real: true, players: [{ uid: 7, won: true }] }); t.onDaily(7, {}); t.onFriends(7); t.onPractice(7, { words: 2 }); t.refresh(7);
  assert.equal(await t.view(7), null); assert.equal(await t.backfillUser(7), 0);
});

// ── Part 2: Postgres ──────────────────────────────────────────────────────────

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the achievement database tests';
const ROOT = path.join(__dirname, '..');
const PORT = 5400 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
const SECRET = 'achievements-test-secret';
const RUN = crypto.randomBytes(4).toString('hex');
let server, db;
const clients = [];
const ids = {};
const { validWords } = require('../dictionary.js');
const words = [...validWords];
const wordFor = (prompt, avoid = new Set()) => words.find(w => w.length >= 3 && w.includes(String(prompt).toLowerCase()) && !avoid.has(w));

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
  c.unlocked = [];
  c.on('achievement_unlocked', p => c.unlocked.push(...p.unlocked.map(x => x.id)));
  clients.push(c);
  return c;
}
function once(c, event, pred = () => true, ms = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const connected = c => (c.connected ? Promise.resolve() : once(c, 'connect'));
// Wait until this client has been told about every id (unlocks are fire-and-forget).
async function unlocked(c, want, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (want.every(id => c.unlocked.includes(id))) return; await sleep(40); }
  assert.fail('never unlocked ' + want.filter(id => !c.unlocked.includes(id)).join(', ') + ' (got ' + c.unlocked.join(', ') + ')');
}
const mine = async uid => (await call(uid, '/me/achievements')).body;
const item = (view, id) => view.achievements.find(x => x.id === id);

before(async () => {
  if (skip) return;
  const env = { ...process.env, PORT: String(PORT), DATABASE_URL: DB, SESSION_SECRET: SECRET,
    DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_GRACE_MS: '300' };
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
  for (const name of ['ana', 'ben', 'cy']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'T' + name]);
    ids[name] = Number(r.rows[0].id);
  }
});
after(async () => {
  for (const c of clients) c.close();
  if (db) {
    const all = Object.values(ids);
    for (const sql of [
      `DELETE FROM achievements_earned WHERE user_id = ANY($1)`, `DELETE FROM achievement_progress WHERE user_id = ANY($1)`,
      `DELETE FROM friends WHERE a = ANY($1) OR b = ANY($1)`, `DELETE FROM played_with WHERE user_id = ANY($1) OR other_id = ANY($1)`,
      `DELETE FROM word_events WHERE user_id = ANY($1)`, `DELETE FROM daily_runs WHERE user_id = ANY($1)`,
      `DELETE FROM trophies WHERE identity_key = ANY(SELECT 'u:' || x FROM unnest($1::bigint[]) x)`,
    ]) await db.query(sql, [all]).catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  if (server) server.kill();
});

test('database: the list needs an account, starts empty and masks hidden ones', { skip }, async () => {
  assert.equal((await call(null, '/me/achievements')).status, 401);
  const v = await mine(ids.ana);
  assert.equal(v.available, true); assert.equal(v.total, A.CATALOGUE.length); assert.equal(v.earned, 0);
  assert.equal(v.achievements.length, A.CATALOGUE.length);
  const text = JSON.stringify(v);
  for (const d of A.CATALOGUE.filter(x => x.hidden)) assert.ok(!text.includes(d.name) && !text.includes('"' + d.id + '"'), d.id + ' leaked');
  assert.deepEqual(item(v, 'words_100').progress, { have: 0, need: 100 });
});

test('database: friends, an accepted invite, a word and a win all unlock live', { skip }, async () => {
  const { ana, ben } = ids;
  const Aa = client(ana), Bb = client(ben);
  await Promise.all([Aa, Bb].map(connected));
  assert.equal((await call(ana, '/me/friends/request', { userId: ben })).body.result, 'sent');
  assert.equal((await call(ben, '/me/friends/respond', { userId: ana, accept: true })).body.ok, true);
  await unlocked(Aa, ['first_friend']); await unlocked(Bb, ['first_friend']);

  Aa.emit('create_room', { name: 'Ana', isPublic: false, mode: 'classic', deviceId: 'ach-a-' + RUN });
  const { code } = await once(Aa, 'room_joined');
  const card = once(Bb, 'room_invite');
  Aa.emit('invite', { toUserId: ben });
  assert.equal((await card).code, code);
  Bb.emit('join_room', { code, name: 'Ben', deviceId: 'ach-b-' + RUN });
  await once(Bb, 'room_joined');
  await unlocked(Aa, ['invite_1']);

  Aa.emit('join_game'); Bb.emit('join_game');
  await once(Aa, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const turn = once(Aa, 'turn_start');
  Aa.emit('start_game');
  const t = await turn;
  const [cur, other] = t.currentId === Aa.id ? [Aa, Bb] : [Bb, Aa];
  const acc = once(cur, 'word_accepted');
  cur.emit('submit_word', { word: wordFor(t.prompt) });
  await acc;
  await unlocked(cur, ['first_word']);
  const over = once(cur, 'game_over');
  other.emit('leave_room'); // the last player standing wins
  await over;
  await unlocked(cur, ['first_game', 'first_win', 'flawless_1', 'friend_games_1']);
  assert.equal(cur.unlocked.length, new Set(cur.unlocked).size, 'nothing is announced twice');

  const winner = cur === Aa ? ana : ben;
  const v = await mine(winner);
  assert.ok(item(v, 'first_win').earned_at); assert.ok(item(v, 'first_word').earned_at);
  assert.deepEqual(item(v, 'wins_10').progress, { have: 1, need: 10 });
  assert.deepEqual(item(v, 'classic_10').progress, { have: 1, need: 10 });
  assert.deepEqual(item(v, 'days_10').progress, { have: 1, need: 10 });
  // The public profile lists what was earned, and only that.
  const pub = (await call(null, '/career/player/' + winner)).body;
  assert.equal(pub.achievements.total, A.CATALOGUE.length);
  assert.ok(pub.achievements.earned.some(x => x.id === 'first_win' && x.name === 'Last One Standing'));
  assert.ok(pub.achievements.earned.every(x => x.earned_at && !('progress' in x)));
  const rows = (await db.query(`SELECT achievement_id FROM achievements_earned WHERE user_id = $1`, [winner])).rows.map(r => r.achievement_id);
  assert.deepEqual(rows.sort(), pub.achievements.earned.map(x => x.id).sort());
  cur.emit('leave_room');
});

test('database: a signed-in Daily counts once per date; a guest earns nothing', { skip }, async () => {
  const { ana } = ids;
  const Aa = client(ana);
  await connected(Aa);
  const play = async (uid, deviceId) => {
    const s = (await call(uid, '/daily/start', { name: 'Ana', deviceId })).body;
    const r1 = await call(uid, '/daily/submit', { sessionId: s.sessionId, promptIndex: 0, word: wordFor(s.prompt) });
    assert.equal(r1.body.valid, true);
    const end = await call(uid, '/daily/submit', { sessionId: s.sessionId, promptIndex: 1, timeout: true });
    assert.equal(end.body.gameOver, true);
    return end.body;
  };
  const before = (await db.query(`SELECT COUNT(*)::int n FROM achievements_earned`)).rows[0].n;
  await play(null, 'ach-guest-' + RUN);
  await sleep(300);
  assert.equal((await db.query(`SELECT COUNT(*)::int n FROM achievements_earned`)).rows[0].n, before, 'guests do not earn');
  await play(ana, 'ach-a-' + RUN);
  await unlocked(Aa, ['first_daily']);
  await play(ana, 'ach-a-' + RUN);
  await sleep(300);
  const v = await mine(ana);
  assert.deepEqual(item(v, 'dailies_10').progress, { have: 1, need: 10 }, 'the replay did not count');
  assert.deepEqual(item(v, 'daily_streak_3').progress, { have: 1, need: 3 });
});

test('database: history backfill awards from old rows and is safe to repeat', { skip }, async () => {
  const { cy, ana } = ids;
  // Old play for cy, written straight into the historical tables.
  const day = n => new Date(Date.UTC(2026, 5, n, 12)).toISOString();
  const ev = [];
  for (let i = 0; i < 110; i++) ev.push(['multiplayer', 'g' + (i % 12), 'word' + i, 'COMMON', 11, 2500, day(1 + (i % 4))]);
  ev.push(['multiplayer', 'g1', 'bomb', 'COMMON', 12, 900, day(1)], ['scramble', 's1', 'quizzical', 'RARE', 40, 450, day(2)],
    ['sabotage', 'd1', 'internationalization', 'EPIC', 61, 2800, day(3)], ['daily', 'x1', 'racecar', 'COMMON', 15, 3000, day(9)]);
  for (const e of ev) await db.query(`INSERT INTO word_events (mode, user_id, game_id, word, tier, points, ms, played_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [e[0], cy, RUN + e[1], e[2], e[3], e[4], e[5], e[6]]);
  const runWords = n => JSON.stringify(Array.from({ length: n }, (_, i) => ({ word: 'w' + i, tier: 'COMMON', points: 11 })));
  const runs = [[20260601, 300, 12, 11, '2026-06-01T10:00:00Z'], [20260601, 999, 30, 30, '2026-06-01T11:00:00Z'], // the replay must not count
    [20260602, 520, 30, 30, '2026-06-02T10:00:00Z'], [20260603, 210, 30, 29, '2026-06-03T10:00:00Z'], [20260605, 100, 3, 2, '2026-06-05T10:00:00Z']];
  for (const [i, r] of runs.entries()) await db.query(`INSERT INTO daily_runs (date_int, session_id, user_id, name, score, round_reached, words, created_at) VALUES ($1, $2, $3, 'Cy', $4, $5, $6, $7)`, [r[0], RUN + '-run' + i, cy, r[1], r[2], runWords(r[3]), r[4]]);
  await db.query(`INSERT INTO friends (a, b, requester, status, accepted_at) VALUES ($1, $2, $1, 'accepted', now())`, [Math.min(cy, ana), Math.max(cy, ana)]);
  await db.query(`INSERT INTO played_with (user_id, other_id, games) VALUES ($1, $2, 3), ($2, $1, 3)`, [cy, ana]);

  // The same code path the admin backfill uses, run in this process.
  process.env.DATABASE_URL = DB;
  const storage = require('../storage');
  assert.equal(storage.name, 'postgres');
  const sent = [];
  const tracker = createTracker({ storage, emit: (u, p) => sent.push(p), log: () => {} });
  const awarded = await tracker.backfillUser(cy);
  const earned = (await storage.achEarned(cy)).map(x => x.id);
  assert.equal(awarded, earned.length);
  for (const id of ['first_word', 'words_100', 'first_rare', 'first_epic', 'first_long', 'len_15', 'len_20', 'qz_1', 'speed_long', 'points_60',
    'w_bomb', 'palindrome', 'blink', 'first_game', 'games_10', 'classic_10', 'duel_1', 'day_streak_3', 'first_daily', 'daily_streak_3',
    'daily_round_10', 'daily_round_20', 'daily_score_300', 'daily_score_500', 'daily_round_score', 'first_friend', 'friend_games_1']) assert.ok(earned.includes(id), id + ' should be earned from history');
  for (const id of ['first_win', 'daily_score_750', 'daily_perfect_5', 'scramble_10', 'days_10', 'w_party']) assert.ok(!earned.includes(id), id + ' should not be earned');
  assert.deepEqual(sent, [], 'backfill is silent');
  const counters = async () => Object.fromEntries((await db.query(`SELECT stat, value FROM achievement_progress WHERE user_id = $1 ORDER BY stat`, [cy])).rows.map(r => [r.stat, Number(r.value)]));
  const c1 = await counters();
  assert.equal(c1.words, 114); assert.equal(c1.games, 14); assert.equal(c1.days_played, 5); assert.equal(c1.day_streak_best, 4);
  assert.equal(c1.dailies, 4, 'one run per date'); assert.equal(c1.daily_best_score, 520, 'the replay score is ignored');
  assert.equal(c1.daily_perfects, 1, 'thirty answered words, not just reaching round thirty'); assert.equal(c1.daily_streak_best, 3);
  assert.equal(c1.friend_games, 3); assert.equal(c1.co_players, 1);

  // Again, in this process and from a cold one (the running server).
  assert.equal(await tracker.backfillUser(cy), 0);
  const fresh2 = createTracker({ storage, emit: () => {}, log: () => {} });
  assert.equal(await fresh2.backfillUser(cy), 0);
  assert.deepEqual(await counters(), c1);
  const v = await mine(cy);
  assert.equal(v.earned, earned.length);
  assert.equal(item(v, 'w_bomb').name, 'Self Aware');
  assert.deepEqual(await counters(), c1, 'reading the list changes nothing');
  await storage.close?.();
});

test('database: the admin table is admin only', { skip }, async () => {
  assert.equal((await call(null, '/admin/api/achievements')).status, 401);
  const r = await call(ids.cy, '/admin/api/achievements');
  if (ids.cy !== 1) { assert.equal(r.status, 403); assert.equal((await call(ids.cy, '/admin/api/achievements/backfill', {})).status, 403); }
});
