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
const sleep = ms => new Promise(r => setTimeout(r, ms));
const WIN = { won: true, lives: 3, livesLost: 0, extraLives: 0, longestStreak: 3, words: 3 };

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
    feed(A.gameOps({}, { mode, quickplay: true, identities: 6 }, { won: true, lives: 3, livesLost: 0, extraLives: 1, longestStreak: 4, words: 4 }));
    feed(A.gameOps({}, { mode, quickplay: true, identities: 2 }, { won: true, lives: 1, livesLost: 2, words: 4 }));
    feed(A.gameOps({ win_streak: 2 }, { mode, identities: 2 }, { won: false, lives: 0, livesLost: 3, words: 0 }));
  }
  feed(A.socialOps({ friends: 1, coPlayers: 1, friendsHere: 1 }));
  feed(A.dailyOps({}, { dateInt: 20261217, score: 500, round: 30, completed: true, maxStreak: 30, alphabetClears: 1, total: 30 }));
  feed(A.practiceOps({ words: 6 }));
  feed(A.inviteOps());
  fed.add(A.LEGENDARY_DISTINCT); // batch 101: written by the tracker from its set of different Legendary words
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
  // Gold must not be easier than silver on the tier ladder: Epic words are the
  // biggest slice of the dictionary, so the Epic target sits above the Rare one.
  assert.ok(A.BY_ID.get('epic_250').target > A.BY_ID.get('rare_100').target);
  for (const name of ['Long-winded', 'Self-Aware']) assert.ok(A.CATALOGUE.some(d => d.name === name), name);
});

test('words: tiers, length, letters, speed and the funny ones', () => {
  const plain = stats(A.wordOps({ word: 'house', tier: 'COMMON', points: 14, ms: 2500, prompt: 'ou' }));
  assert.deepEqual(plain, { words: 1, longest_word: 5, points: 14, best_word_points: 14 });
  const q = stats(A.wordOps({ word: 'Quizzical', tier: 'RARE', points: 40, ms: 400, prompt: 'zz' }));
  assert.equal(q.rare_words, 1); assert.equal(q.q_words, 1); assert.equal(q.z_words, 1); assert.equal(q.qz_words, 1);
  assert.equal(q.quick_words, 1); assert.equal(q.blink_words, 1); assert.equal(q.long_words, undefined);
  const long = stats(A.wordOps({ word: 'internationalization', tier: 'EPIC', points: 61, ms: 2900 }));
  assert.equal(long.long_words, 1); assert.equal(long.longest_word, 20); assert.equal(long.speed_long, 1); assert.equal(long.epic_words, 1);
  // The tier is whatever the event says was shown for that play, never recomputed.
  assert.equal(stats(A.wordOps({ word: 'cat', tier: 'LEGENDARY', points: 1 })).legendary_words, 1);
  assert.equal(stats(A.wordOps({ word: 'zyzzyva', tier: 'COMMON', points: 1 })).legendary_words, undefined);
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

test('rule 3: who counts as a different person', () => {
  const n = A.countIdentities;
  assert.equal(n([{ u: 1, d: 'a' }, { u: 2, d: 'b' }]), 2);
  assert.equal(n([{ u: 1, d: 'a' }, { u: 1, d: 'b' }]), 1, 'two tabs of one account');
  assert.equal(n([{ u: null, d: 'a' }, { u: null, d: 'a' }]), 1, 'two guest tabs on one device');
  assert.equal(n([{ u: 1, d: 'a' }, { u: null, d: 'a' }]), 1, 'signed in on one tab, guest on another, same device');
  assert.equal(n([{ u: 1, d: 'a' }, { u: null, d: 'b' }]), 2, 'an account against a guest elsewhere');
  assert.equal(n([{ u: 1, d: 'a' }, { u: 2, d: 'a' }]), 1, 'two accounts on one device are treated as one person');
  assert.equal(n([{ u: null, d: null, s: 'x' }, { u: null, d: null, s: 'y' }]), 2, 'seats with no identity stand alone');
  assert.equal(n([{ u: 1, d: 'a' }, { u: 1, d: 'b' }, { u: null, d: 'b' }, { u: 3, d: 'c' }]), 2);
  assert.equal(n(null), 0); assert.equal(n([null, undefined]), 0);
});

test('rule 3 and 7: games count for everyone seated; wins need a contest and three words', () => {
  const c = fresh();
  const g = { mode: 'classic', quickplay: false, identities: 3 };
  A.applyOps(c, A.gameOps(c, g, { won: true, lives: 3, livesLost: 0, extraLives: 1, longestStreak: 16, words: 16 }));
  assert.equal(c.games, 1); assert.equal(c.wins, 1); assert.equal(c.classic_games, 1); assert.equal(c.classic_wins, 1);
  assert.equal(c.flawless_wins, 1); assert.equal(c.clutch_wins, undefined); assert.equal(c.win_streak, 1);
  assert.equal(c.alphabet_clears, 1); assert.equal(c.game_streak_best, 16); assert.equal(c.qp_games, undefined);
  A.applyOps(c, A.gameOps(c, { mode: 'scramble', quickplay: true, identities: 6 }, { won: true, lives: 1, livesLost: 2, words: 9 }));
  assert.equal(c.win_streak, 2); assert.equal(c.clutch_wins, 1); assert.equal(c.scramble_wins, 1); assert.equal(c.qp_wins, 1);
  assert.equal(c.biggest_win, 6); assert.equal(c.lives_lost, 2);

  // Standing last with fewer than three words: the game counts, the win does
  // not (no flawless either), and the streak is left alone.
  A.applyOps(c, A.gameOps(c, g, { won: true, lives: 3, livesLost: 0, words: 2 }));
  assert.equal(c.games, 3); assert.equal(c.wins, 2); assert.equal(c.flawless_wins, 1); assert.equal(c.win_streak, 2);
  // Not a contest (one person, however many tabs): played, never won or lost.
  A.applyOps(c, A.gameOps(c, { ...g, identities: 1 }, { won: true, lives: 3, livesLost: 0, words: 9 }));
  assert.equal(c.games, 4); assert.equal(c.wins, 2); assert.equal(c.win_streak, 2);
  // Leaving a started game: played, lost, streak over. No "knocked out" credit.
  A.applyOps(c, A.gameOps(c, g, { left: true, won: false, words: 0, lives: 0 }));
  assert.equal(c.games, 5); assert.equal(c.win_streak, 0); assert.equal(c.win_streak_best, 2); assert.equal(c.wordless_games, undefined);
  // An ordinary loss, knocked out without a word.
  A.applyOps(c, A.gameOps(c, { mode: 'sabotage', identities: 2 }, { won: false, lives: 0, livesLost: 3, words: 0 }));
  assert.equal(c.duel_games, 1); assert.equal(c.duel_wins, undefined); assert.equal(c.wordless_games, 1);
  // A game nobody played a word in still counts as played (seated and it ended).
  A.applyOps(c, A.gameOps(c, g, { won: false, lives: 0, livesLost: 3, words: 0 }));
  assert.equal(c.games, 7);
  assert.deepEqual(A.gameOps(c, null, WIN), []); assert.deepEqual(A.gameOps(c, g, null), []);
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

test('daily: first scoring run of a date only, streaks, scores, perfect and clean', () => {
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

test('rule 4: Practice needs five words and is not a mode played or a day played', () => {
  assert.deepEqual(A.practiceOps({ words: 4 }), []);
  assert.deepEqual(A.practiceOps(null), []);
  const c = fresh();
  A.applyOps(c, A.practiceOps({ words: 5 }));
  assert.deepEqual({ ...c }, { practice_runs: 1, practice_best_words: 5 });
  assert.equal(A.derived(c).modes_played, 0);
  assert.ok(!A.CATALOGUE.find(d => d.id === 'all_modes').desc.includes('Practice'));
});

test('applyOps: add, max, set, derived counters and junk', () => {
  const c = { words: 5 };
  const changed = A.applyOps(c, [{ stat: 'words', add: 2 }, { stat: 'best', max: 9 }, { stat: 'best', max: 4 }, { stat: 'cur', set: 3 },
    { stat: 'words', add: -5 }, { stat: 'words', add: NaN }, null, { nope: 1 }, { stat: 'dailies', add: 1 }, { stat: 'practice_runs', add: 1 }]);
  assert.deepEqual({ ...c }, { words: 7, best: 9, cur: 3, dailies: 1, practice_runs: 1, modes_played: 1 });
  assert.deepEqual([...changed].sort(), ['best', 'cur', 'dailies', 'modes_played', 'practice_runs', 'words']);
  assert.equal(A.applyOps(c, [{ stat: 'best', max: 9 }, { stat: 'cur', set: 3 }]).size, 0, 'no change, nothing to write');
  for (const k of ['classic_games', 'scramble_games', 'qp_games']) A.applyOps(c, [{ stat: k, add: 1 }]);
  assert.ok(!A.newlyEarned(c, new Set()).includes('all_modes'));
  A.applyOps(c, [{ stat: 'duel_games', add: 1 }]);
  assert.ok(A.newlyEarned(c, new Set()).includes('all_modes'));
});

test('rule 5: your own list masks hidden ones; a profile shows their name, never how', () => {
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
  assert.equal(after.achievements.find(x => x.id === 'w_bomb').name, 'Self-Aware');
  assert.equal(after.achievements.find(x => x.id === 'w_bomb').desc, 'Play the word BOMB.', 'the owner sees how they got it');

  const pub = A.publicView([{ id: 'w_bomb', earned_at: new Date() }, { id: 'first_word', earned_at: new Date() }, { id: 'gone_from_catalogue', earned_at: new Date() }]);
  assert.deepEqual(pub.earned.map(x => x.id), ['first_word', 'w_bomb']);
  const bomb = pub.earned.find(x => x.id === 'w_bomb');
  assert.equal(bomb.name, 'Self-Aware'); assert.equal(bomb.desc, '', 'no description for a hidden one'); assert.equal(bomb.hidden, true);
  assert.equal(pub.earned.find(x => x.id === 'first_word').desc, 'Play your first word.');
  const ptext = JSON.stringify(pub);
  for (const d of A.CATALOGUE.filter(x => x.hidden)) assert.ok(!ptext.includes(d.desc), d.id + ' description leaked on a profile');
  assert.ok(!('progress' in bomb) && !('stat' in bomb));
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

// ── Part 1b: the tracker against a stand-in for storage.js ───────────────────

// Same method names as storage.js, kept in memory, one record per account.
// It measures how many operations overlap and can be made slow or broken.
function fakeStore(history) {
  const s = { name: 'postgres', users: new Map(), calls: [], inFlight: 0, maxInFlight: 0, delay: 0, hang: null, fail: {}, historyArgs: [],
    user(uid) { if (!s.users.has(uid)) s.users.set(uid, { counters: {}, earned: new Map() }); return s.users.get(uid); },
    async run(name, uid, fn) {
      s.calls.push(name + ':' + uid);
      s.inFlight++; s.maxInFlight = Math.max(s.maxInFlight, s.inFlight);
      try {
        if (s.hang && s.hang.name === name) await s.hang.promise;
        if (s.delay) await sleep(s.delay);
        if (s.fail[name]) { if (s.fail[name] !== true) s.fail[name]--; throw new Error(name + ' down'); }
        return fn();
      } finally { s.inFlight--; }
    },
    achDbNow() { return s.run('now', 0, () => new Date()); },
    achLoad(uid) { return s.run('load', uid, () => { const u = s.user(uid); return { counters: { ...u.counters }, earned: [...u.earned].map(([id, earned_at]) => ({ id, earned_at })) }; }); },
    achSave(uid, counters, ids) {
      return s.run('save', uid, () => {
        const u = s.user(uid); Object.assign(u.counters, counters);
        const out = [];
        for (const id of ids || []) if (!u.earned.has(id)) { const at = new Date(); u.earned.set(id, at); out.push({ id, earned_at: at }); }
        return out;
      });
    },
    achHistory(uid, before) { return s.run('history', uid, () => { s.historyArgs.push(before); return typeof history === 'function' ? history(uid) : (history || {}); }); },
    achSocial(uid) { return s.run('social', uid, () => ({ friends: 2, coPlayers: 3, friendsHere: 1 })); },
    achAccountIds() { return s.run('ids', 0, () => [...s.users.keys()]); },
    count(name) { return s.calls.filter(c => c.startsWith(name + ':')).length; },
  };
  return s;
}
const mkTracker = (store, opts = {}) => {
  const sent = [], logs = [];
  const t = createTracker({ storage: store, emit: (uid, p) => sent.push(...p.unlocked.map(x => uid + ':' + x.id)), log: (...a) => logs.push(a.join(' ')), tickMs: 0, ...opts });
  return { t, sent, logs };
};
const word = (uid, w = 'cat', extra = {}) => ({ userId: uid, word: w, tier: 'COMMON', points: 11, ms: 2500, prompt: 'a', mode: 'multiplayer', gameId: 'g', ...extra });
const game = (o = {}) => ({ mode: 'classic', quickplay: false, seatIds: [{ u: 7, d: 'a' }, { u: null, d: 'b' }], seatUids: [7], players: [{ uid: 7, ...WIN }], ...o });

test('tracker: events earn once, in order, and tell the player', async () => {
  const store = fakeStore();
  const { t, sent } = mkTracker(store, { now: () => 20000 * 86400000 });
  for (let i = 0; i < 3; i++) t.onWord(word(7, 'bomb'));
  t.onWord({ ...word(7), userId: null }); // guests never earn
  t.onGameEnd(game());
  await t._idle();
  assert.equal(store.count('load'), 1, 'one read, then the in-memory copy');
  const c = store.user(7).counters;
  assert.equal(c.words, 3); assert.equal(c.w_bomb, 3); assert.equal(c.days_played, 1);
  assert.equal(c.wins, 1); assert.equal(c._bf, A.BACKFILL_VERSION);
  for (const id of ['first_word', 'w_bomb', 'first_game', 'first_win', 'flawless_1']) assert.equal(sent.filter(x => x === '7:' + id).length, 1, id + ' announced exactly once');
  assert.ok(!sent.includes('7:friend_games_1')); assert.equal(store.count('social'), 0, 'no other signed-in seat, no social read');
  const view = await t.view(7);
  assert.ok(view.achievements.find(x => x.id === 'w_bomb').earned_at, 'earned hidden ones are shown to their owner');
  assert.deepEqual(view.achievements.find(x => x.id === 'wins_10').progress, { have: 1, need: 10 });
  // A loaded account answers from memory and a no-change event writes nothing.
  const calls = store.calls.length;
  await t.view(7); t.onPractice(7, { words: 2 });
  await t._idle();
  assert.equal(store.calls.length, calls);
});

test('rule 1: nothing loads until an account does something', async () => {
  const store = fakeStore();
  const { t } = mkTracker(store);
  await sleep(20);
  assert.equal(store.calls.length, 0, 'creating the tracker (and players connecting) touches no database');
  assert.equal(typeof t.warm, 'undefined', 'there is no connect-time warm-up');
  await t.view(9);
  assert.deepEqual(store.calls.filter(c => c.endsWith(':9')), ['load:9', 'history:9', 'save:9'], 'opening the list loads that account');
});

test('rule 1: one database operation at a time, across every account', async () => {
  const store = fakeStore();
  store.delay = 3;
  const { t, sent } = mkTracker(store);
  for (let uid = 1; uid <= 40; uid++) { t.onWord(word(uid)); t.onFriends(uid); }
  const views = Promise.all([41, 42, 43].map(uid => t.view(uid)));
  for (let uid = 1; uid <= 40; uid++) t.onGameEnd(game({ seatIds: [{ u: uid }, { u: 99 }], seatUids: [uid, 99], players: [{ uid, ...WIN }] }));
  await views; await t._idle();
  assert.equal(store.maxInFlight, 1, 'never two operations in flight');
  assert.equal(t._stats.maxInFlight, 1);
  for (let uid = 1; uid <= 40; uid++) { assert.equal(store.user(uid).counters.words, 1); assert.equal(store.user(uid).counters.wins, 1); assert.ok(sent.includes(uid + ':first_word')); }
  assert.equal(store.user(99).counters.games, 40, 'the seat that left every game still played them');
});

test('rule 1: a slow operation times out, holds the only slot, and is retried later', async () => {
  const store = fakeStore();
  let clock = 1e12;
  const { t, sent, logs } = mkTracker(store, { opTimeoutMs: 30, saveRetryMs: 1000, now: () => clock });
  t.onWord(word(7)); await t._idle();
  let release; store.hang = { name: 'save', promise: new Promise(r => { release = r; }) };
  t.onWord(word(7, 'dog')); t.onWord(word(8));
  await sleep(45); // past the limit: the save has been given up on
  assert.equal(t._stats.timeouts, 1);
  assert.equal(store.inFlight, 1, 'the slow one is still the only one');
  assert.ok(!store.calls.includes('load:8'), 'nothing else starts behind a statement that has not ended');
  for (let i = 0; i < 50; i++) t.onWord(word(7, 'w' + i)); // play carries on in memory meanwhile
  store.hang = null; release();
  await t._idle();
  assert.equal(store.maxInFlight, 1);
  assert.ok(logs.some(l => l.includes('timed out')));
  assert.equal(store.user(8).counters.words, 1, 'other accounts proceed once the slot is free');
  const saves = store.count('save');
  t.onWord(word(7, 'cow')); await t._idle();
  assert.equal(store.count('save'), saves, 'no retry on every event while waiting');
  clock += 1500; t._tick(); await t._idle();
  assert.equal(store.user(7).counters.words, 53, 'the next save writes everything counted in memory');
  assert.ok(sent.includes('7:first_word'));
});

test('rule 1: the waiting queue is capped and the oldest gives way', async () => {
  const store = fakeStore();
  let release; store.hang = { name: 'load', promise: new Promise(r => { release = r; }) };
  const { t, logs } = mkTracker(store, { queueMax: 10 });
  for (let uid = 1; uid <= 60; uid++) t.onWord(word(uid));
  for (let i = 0; i < 40; i++) t.onWord(word(60, 'w' + i));
  const st = t._state();
  assert.ok(st.queued <= 10, 'at most queueMax accounts wait: ' + st.queued);
  assert.ok(st.pending <= 10, 'at most queueMax buffered events: ' + st.pending);
  store.hang = null; release();
  await t._idle(); t._tick();
  assert.ok(logs.some(l => l.includes('dropped')), 'drops are logged');
  assert.equal(store.maxInFlight, 1);
  assert.ok(store.user(60).counters.words >= 1, 'the newest work survived');
});

test('rule 2: a failing history read is not retried on every event', async () => {
  const store = fakeStore({ words: 500, dailies: 3 });
  store.fail.history = true;
  let clock = 1e12;
  const { t, sent, logs } = mkTracker(store, { now: () => clock, historyRetryMs: 600000 });
  for (let i = 0; i < 25; i++) { t.onWord(word(7, 'w' + i)); await t._idle(); }
  assert.equal(store.count('history'), 1, 'one attempt, then a wait');
  assert.equal(logs.filter(l => l.includes('history failed')).length, 1);
  assert.equal(store.user(7).counters.words, 25, 'live counting carries on');
  assert.equal(store.user(7).counters._bf, undefined);
  assert.ok(store.user(7).earned.has('first_word'), 'still awarded');
  assert.deepEqual(sent, [], 'but quietly: without history a veteran would look brand new');
  clock += 5 * 60 * 1000; t.onWord(word(7, 'x1')); t._tick(); await t._idle();
  assert.equal(store.count('history'), 1, 'still waiting at five minutes');
  store.fail.history = false;
  clock += 6 * 60 * 1000; t.onWord(word(7, 'x2')); await t._idle();
  assert.equal(store.count('history'), 2, 'retried after ten minutes');
  assert.equal(store.user(7).counters.words, 501, 'history (500 rows before the cut-off) replaces the 26 counted live, then the one new event');
  assert.equal(store.user(7).counters._bf, A.BACKFILL_VERSION);
  assert.ok(store.user(7).earned.has('words_100')); assert.deepEqual(sent, []);
  t.onWord(word(7, 'bomb')); await t._idle();
  assert.deepEqual(sent, ['7:w_bomb'], 'new unlocks are announced again once history is in');
});

test('history is cut off at a database time just before the first event', async () => {
  const store = fakeStore({ words: 10 });
  const base = Date.now();
  const realNow = () => new Date(base + 7000);                 // the database clock runs 7 s ahead of ours
  store.achDbNow = () => store.run('now', 0, realNow);
  const { t } = mkTracker(store, { now: () => base });
  t.onWord(word(7)); await t._idle();
  assert.equal(store.historyArgs.length, 1);
  const cut = store.historyArgs[0].getTime();
  assert.ok(cut <= base + 7000 && cut >= base + 7000 - 50, 'the cut-off is on the database clock, a hair before the event: ' + (cut - base));
  assert.equal(store.user(7).counters.words, 11, 'ten from history plus the one live event, counted once');
});

test('rule 3 in the tracker: leavers lose, same-person games are not contests, two-word wins do not count', async () => {
  const store = fakeStore();
  const { t, sent } = mkTracker(store);
  // 7 wins, then leaves the next game: streak back to zero, both games played.
  t.onGameEnd(game({ seatIds: [{ u: 7, d: 'a' }, { u: 8, d: 'b' }], seatUids: [7, 8], players: [{ uid: 7, ...WIN }, { uid: 8, won: false, lives: 0, livesLost: 3, words: 2 }] }));
  t.onGameEnd(game({ seatIds: [{ u: 7, d: 'a' }, { u: 8, d: 'b' }], seatUids: [7, 8], players: [{ uid: 8, ...WIN }] }));
  await t._idle();
  let c7 = store.user(7).counters, c8 = store.user(8).counters;
  assert.equal(c7.games, 2); assert.equal(c7.wins, 1); assert.equal(c7.win_streak, 0); assert.equal(c7.win_streak_best, 1);
  assert.equal(c8.games, 2); assert.equal(c8.wins, 1); assert.equal(c8.win_streak, 1);
  assert.equal(c7.friend_games, 2, 'both seats were signed in, so the social read ran');
  // Two tabs of one account, and an account against its own guest tab: no win.
  t.onGameEnd(game({ seatIds: [{ u: 7, d: 'a' }, { u: 7, d: 'z' }], seatUids: [7], players: [{ uid: 7, ...WIN }] }));
  t.onGameEnd(game({ seatIds: [{ u: 7, d: 'a' }, { u: null, d: 'a' }], seatUids: [7], players: [{ uid: 7, ...WIN }] }));
  // A real opponent who quit at once: two words is not a win.
  t.onGameEnd(game({ players: [{ uid: 7, ...WIN, words: 2 }] }));
  await t._idle();
  c7 = store.user(7).counters;
  assert.equal(c7.games, 5); assert.equal(c7.wins, 1); assert.equal(c7.flawless_wins, 1);
  t.onGameEnd(game()); await t._idle();
  assert.equal(store.user(7).counters.wins, 2); assert.equal(store.user(7).counters.flawless_wins, 2);
  assert.equal(sent.filter(x => x === '7:first_win').length, 1);
});

test('rule 4 in the tracker: Practice touches only its two counters', async () => {
  const store = fakeStore();
  const { t, sent } = mkTracker(store);
  t.onPractice(7, { words: 4 }); t.onPractice(7, { words: 12 }); t.onPractice(7, { words: 6 });
  await t._idle();
  const c = store.user(7).counters;
  assert.deepEqual(Object.keys(c).filter(k => k !== '_bf').sort(), ['modes_played', 'practice_best_words', 'practice_runs'].filter(k => k in c).sort());
  assert.equal(c.practice_runs, 2); assert.equal(c.practice_best_words, 12);
  assert.equal(c.days_played, undefined); assert.equal(c.last_day, undefined); assert.ok(!c.modes_played);
  assert.deepEqual(sent, ['7:practice_1']);
});

test('daily replays feed nothing: not the run, not its words', async () => {
  const store = fakeStore();
  const day = 20000;
  const { t } = mkTracker(store, { now: () => day * 86400000 + 5000 });
  const dateInt = Number(new Date(day * 86400000).toISOString().slice(0, 10).replace(/-/g, ''));
  const dword = (g, w) => word(7, w, { mode: 'daily', gameId: g });
  t.onWord(dword('run1', 'bomb')); t.onWord(dword('run1', 'cat'));
  t.onWord(dword('run2', 'partygoer'));                       // a second tab before the first run ends
  t.onDaily(7, { sessionId: 'run2', dateInt, score: 900, round: 30, completed: true, total: 30 }); // not the run that counts
  t.onDaily(7, { sessionId: 'run1', dateInt, score: 40, round: 3, completed: false, total: 30 });
  t.onWord(dword('run3', 'quizzical')); t.onWord(dword('run1', 'late'));
  t.onDaily(7, { sessionId: 'run3', dateInt, score: 999, round: 30, completed: true, total: 30 });
  t.onWord(word(7, 'dog')); // ordinary play still counts
  await t._idle();
  const c = store.user(7).counters;
  assert.equal(c.words, 3, 'two words of the first run plus one room word');
  assert.equal(c.w_party, undefined); assert.equal(c.q_words, undefined);
  assert.equal(c.dailies, 1); assert.equal(c.daily_best_score, 40); assert.equal(c.daily_perfects, undefined);
});

test('tracker: a failed write is logged, never thrown, and heals', async () => {
  const store = fakeStore();
  let clock = 1e12;
  const { t, sent, logs } = mkTracker(store, { now: () => clock, saveRetryMs: 1000 });
  t.onWord(word(7)); await t._idle();
  store.fail.save = 1;
  assert.doesNotThrow(() => t.onPractice(7, { words: 6 }));
  await t._idle();
  assert.equal(logs.length, 1); assert.ok(!sent.includes('7:practice_1'));
  clock += 2000; t._tick(); await t._idle();
  assert.ok(sent.includes('7:practice_1'), 'the event was kept in memory and saved on the retry');
  assert.equal(store.user(7).counters.practice_runs, 1, 'and not double counted');
  assert.doesNotThrow(() => { t.onWord(undefined); t.onGameEnd(null); t.onDaily(7, null); t.onJoin(7, null); t.noteInvite(1, 1, ''); t.onGameEnd({ players: 'x' }); });
  store.fail.load = true;
  t.onWord(word(8)); await t._idle();
  assert.equal(await t.view(8), null, 'no list while the account cannot be loaded');
});

test('tracker: history backfill is silent and repeatable; invites credit the inviter once', async () => {
  const store = fakeStore({ words: 150, rare_words: 2, dailies: 12, friends: 1 });
  store.user(7);
  const { t, sent } = mkTracker(store);
  const first = await t.backfillUser(7);
  assert.ok(first >= 5, 'history awarded achievements');
  for (const id of ['first_word', 'words_100', 'first_rare', 'first_daily', 'dailies_10', 'first_friend']) assert.ok(store.user(7).earned.has(id), id);
  assert.deepEqual(sent, [], 'no toasts for old history');
  const snap = JSON.stringify(store.user(7).counters);
  assert.equal(await t.backfillUser(7), 0); assert.equal(JSON.stringify(store.user(7).counters), snap);
  const seen = [];
  assert.deepEqual(await t.backfillAll({ pauseMs: 0, onProgress: p => seen.push(p.done + '/' + p.total) }), { accounts: 1, awarded: 0, failed: 0 });
  assert.deepEqual(seen, ['1/1']);
  store.fail.history = 1;
  assert.deepEqual(await t.backfillAll({ pauseMs: 0 }), { accounts: 1, awarded: 0, failed: 1 }, 'a failure is counted, not thrown');
  t.noteInvite(7, 8, 'ABCD'); t.onJoin(9, 'ABCD'); t.onJoin(8, 'WXYZ');
  await t._idle(); assert.equal(store.user(7).counters.invites_accepted, undefined);
  t.onJoin(8, 'ABCD'); t.onJoin(8, 'ABCD');
  await t._idle(); assert.equal(store.user(7).counters.invites_accepted, 1); assert.deepEqual(sent, ['7:invite_1']);
  assert.equal(store.user(7).counters.days_played, undefined, 'an accepted invite is not a day played');
  assert.equal(store.maxInFlight, 1);
});

test('tracker: with no database every call is a quiet no-op', async () => {
  const mem = { name: 'memory', async achLoad() { throw new Error('must not be called'); } };
  const t = createTracker({ storage: mem, emit: () => { throw new Error('must not emit'); } });
  assert.equal(t.enabled, false);
  t.onWord({ userId: 7, word: 'cat' }); t.onGameEnd({ players: [{ uid: 7, won: true }], seatUids: [7] }); t.onDaily(7, {}); t.onFriends(7); t.onPractice(7, { words: 9 }); t.refresh(7);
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
  // Six turns, three words each, then Ben walks out: Ana wins a real game.
  const used = new Set();
  let next = once(Aa, 'turn_start');
  Aa.emit('start_game');
  for (let i = 0; i < 6; i++) {
    const t = await next;
    const cur = t.currentId === Aa.id ? Aa : Bb;
    const w = wordFor(t.prompt, used); used.add(w);
    next = once(Aa, 'turn_start');
    const acc = once(Aa, 'word_accepted');
    cur.emit('submit_word', { word: w });
    await acc;
  }
  await unlocked(Aa, ['first_word']); await unlocked(Bb, ['first_word']);
  const over = once(Aa, 'game_over');
  Bb.emit('leave_room');
  await over;
  await unlocked(Aa, ['first_game', 'first_win', 'flawless_1', 'friend_games_1']);
  await unlocked(Bb, ['first_game', 'friend_games_1']); // the leaver played the game too, as a loss
  for (const c of [Aa, Bb]) assert.equal(c.unlocked.length, new Set(c.unlocked).size, 'nothing is announced twice');
  assert.ok(!Bb.unlocked.includes('first_win'));

  const v = await mine(ana);
  assert.ok(item(v, 'first_win').earned_at); assert.ok(item(v, 'first_word').earned_at);
  assert.deepEqual(item(v, 'wins_10').progress, { have: 1, need: 10 });
  assert.deepEqual(item(v, 'classic_10').progress, { have: 1, need: 10 });
  assert.deepEqual(item(v, 'days_10').progress, { have: 1, need: 10 });
  const vb = await mine(ben);
  assert.deepEqual(item(vb, 'games_10').progress, { have: 1, need: 10 });
  assert.deepEqual(item(vb, 'wins_10').progress, { have: 0, need: 10 });
  // The public profile lists what was earned, and only that.
  const pub = (await call(null, '/career/player/' + ana)).body;
  assert.equal(pub.achievements.total, A.CATALOGUE.length);
  assert.ok(pub.achievements.earned.some(x => x.id === 'first_win' && x.name === 'Last One Standing'));
  assert.ok(pub.achievements.earned.every(x => x.earned_at && !('progress' in x)));
  const rows = (await db.query(`SELECT achievement_id FROM achievements_earned WHERE user_id = $1`, [ana])).rows.map(r => r.achievement_id);
  assert.deepEqual(rows.sort(), pub.achievements.earned.map(x => x.id).sort());
  Aa.emit('leave_room');

  // One person in two seats is not a contest: the game counts, the win does not.
  // Batch 85 refuses a second seat to the same account, so the second seat here
  // is a signed-out tab on the same device, which can still sit.
  const A2 = client(ana), A3 = client(null);
  await Promise.all([A2, A3].map(connected));
  A2.emit('create_room', { name: 'Ana', isPublic: false, mode: 'classic', deviceId: 'ach-a-' + RUN });
  const solo = await once(A2, 'room_joined');
  A3.emit('join_room', { code: solo.code, name: 'Ana2', deviceId: 'ach-a-' + RUN });
  await once(A3, 'room_joined');
  A2.emit('join_game'); A3.emit('join_game');
  await once(A2, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  next = once(A2, 'turn_start');
  A2.emit('start_game');
  for (let i = 0; i < 6; i++) {
    const t = await next;
    const cur = t.currentId === A2.id ? A2 : A3;
    const w = wordFor(t.prompt, used); used.add(w);
    next = once(A2, 'turn_start');
    const acc = once(A2, 'word_accepted');
    cur.emit('submit_word', { word: w });
    await acc;
  }
  const over2 = once(A2, 'game_over');
  A3.emit('leave_room');
  await over2;
  await sleep(400);
  const v2 = await mine(ana);
  assert.deepEqual(item(v2, 'games_10').progress, { have: 2, need: 10 });
  assert.deepEqual(item(v2, 'wins_10').progress, { have: 1, need: 10 }, 'beating your own second tab is not a win');
  A2.emit('leave_room');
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
  // Batch 85: a second run the same day is refused with the finished result, so nothing can count twice.
  const replay = (await call(ana, '/daily/start', { name: 'Ana', deviceId: 'ach-a-' + RUN })).body;
  assert.equal(replay.finished, true);
  assert.ok(!replay.prompt);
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
    ['sabotage', 'd1', 'internationalization', 'EPIC', 61, 2800, day(3)],
    ['daily', '-run0', 'racecar', 'COMMON', 15, 3000, day(9)],   // a word of the first Daily run of its date: counts
    ['daily', '-run1', 'partygoer', 'COMMON', 15, 3000, day(9)], // a word of the replay: must not count
    ['daily', '-nofinish', 'jukebox', 'RARE', 15, 3000, day(9)]); // a Daily run that was never finished: not in history
  for (const e of ev) await db.query(`INSERT INTO word_events (mode, user_id, game_id, word, tier, points, ms, played_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [e[0], cy, RUN + e[1], e[2], e[3], e[4], e[5], e[6]]);
  const runWords = n => JSON.stringify(Array.from({ length: n }, (_, i) => ({ word: 'w' + i, tier: 'COMMON', points: 11 })));
  const runs = [[20260601, 300, 12, 11, '2026-06-01T10:00:00Z'], [20260601, 999, 30, 30, '2026-06-01T11:00:00Z'], // the replay must not count
    [20260602, 520, 30, 30, '2026-06-02T10:00:00Z'], [20260603, 210, 30, 29, '2026-06-03T10:00:00Z'], [20260605, 100, 3, 2, '2026-06-05T10:00:00Z']];
  for (const [i, r] of runs.entries()) await db.query(`INSERT INTO daily_runs (date_int, session_id, user_id, name, score, round_reached, words, created_at) VALUES ($1, $2, $3, 'Cy', $4, $5, $6, $7)`, [r[0], RUN + '-run' + i, cy, r[1], r[2], runWords(r[3]), r[4]]);
  // Two friends, three games with one and two with the other (possibly the same games).
  for (const [other, games] of [[ana, 3], [ids.ben, 2]]) {
    await db.query(`INSERT INTO friends (a, b, requester, status, accepted_at) VALUES ($1, $2, $1, 'accepted', now() - interval '1 hour')`, [Math.min(cy, other), Math.max(cy, other)]);
    await db.query(`INSERT INTO played_with (user_id, other_id, games, last_at) VALUES ($1, $2, $3, now() - interval '1 hour'), ($2, $1, $3, now() - interval '1 hour')`, [cy, other, games]);
  }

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
  assert.equal(c1.friend_games, 3, 'a game with two friends in it is never counted twice'); assert.equal(c1.co_players, 2);

  // Again, in this process and from a cold one (the running server).
  assert.equal(await tracker.backfillUser(cy), 0);
  const fresh2 = createTracker({ storage, emit: () => {}, log: () => {} });
  assert.equal(await fresh2.backfillUser(cy), 0);
  assert.deepEqual(await counters(), c1);
  const v = await mine(cy);
  assert.equal(v.earned, earned.length);
  assert.equal(item(v, 'w_bomb').name, 'Self-Aware');
  // On the public profile a hidden one shows its name but not how to get it.
  const pubCy = (await call(null, '/career/player/' + cy)).body.achievements.earned;
  assert.deepEqual(pubCy.filter(x => x.hidden).map(x => x.desc), pubCy.filter(x => x.hidden).map(() => ''));
  assert.ok(pubCy.some(x => x.id === 'w_bomb' && x.name === 'Self-Aware'));
  assert.ok(pubCy.some(x => x.id === 'first_word' && x.desc));
  assert.deepEqual(await counters(), c1, 'reading the list changes nothing');
  await storage.close?.();
});

test('database: the admin table is admin only', { skip }, async () => {
  assert.equal((await call(null, '/admin/api/achievements')).status, 401);
  const r = await call(ids.cy, '/admin/api/achievements');
  if (ids.cy !== 1) { assert.equal(r.status, 403); assert.equal((await call(ids.cy, '/admin/api/achievements/backfill', {})).status, 403); }
});
