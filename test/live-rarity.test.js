// Batch 81: living rarity. The math tests need no database. The snapshot test
// needs Postgres and is skipped unless TEST_DATABASE_URL is set; it only ever
// touches rows it created (game ids "lr81-<run>", snapshot days in 2001).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DB = process.env.TEST_DATABASE_URL;
if (DB) process.env.DATABASE_URL = DB; // storage.js picks its backend at require time
const dictionary = require('../dictionary');
const lr = require('../live-rarity');

// A tiny dictionary so every number in the tests can be checked by hand.
const TIER = { cat: 'COMMON', cats: 'COMMON', catnip: 'UNCOMMON', scat: 'RARE', catalpa: 'EPIC', muscat: 'LEGENDARY', ducat: 'RARE', bobcat: 'UNCOMMON' };
const dict = { tierOf: w => TIER[w] || null, words: () => Object.keys(TIER) };
// 100 players active today with 10,000 words between them: gates are open.
const crowd = (players = 100, events = 10000, age = 0) => [{ age, players, events }];
const P = { minActivePlayers: 40, minEvents: 3000, down1Share: 0.04, down1MinPlayers: 8, down2Share: 0.10, down2MinPlayers: 20, upQuota: 0 };
const run = (input, params) => lr.computeAdjustments(input, { ...P, ...(params || {}) }, dict);
const mover = (res, word) => res.movers.find(m => m.word === word) || null;

test('nothing moves until the whole game has enough players and words', () => {
  const wordDays = [{ word: 'catalpa', age: 0, players: 30, plays: 300 }];
  const few = run({ activeDays: crowd(39, 10000), wordDays });
  assert.equal(few.gated, true); assert.equal(few.movers.length, 0);
  const thin = run({ activeDays: crowd(100, 2999), wordDays });
  assert.equal(thin.gated, true); assert.equal(thin.movers.length, 0);
  const open = run({ activeDays: crowd(100, 3000), wordDays });
  assert.equal(open.gated, false); assert.equal(mover(open, 'catalpa').delta, -2);
});

test('distinct players decide, not raw plays: one person cannot farm a word down', () => {
  const res = run({ activeDays: crowd(), wordDays: [{ word: 'catalpa', age: 0, players: 1, plays: 50000 }] });
  assert.equal(res.movers.length, 0);
  // Seven players is still under the floor of eight, however large their share.
  const seven = run({ activeDays: crowd(40, 5000), wordDays: [{ word: 'catalpa', age: 0, players: 7, plays: 900 }] });
  assert.equal(seven.movers.length, 0);
  const eight = run({ activeDays: crowd(40, 5000), wordDays: [{ word: 'catalpa', age: 0, players: 8, plays: 8 }] });
  assert.equal(mover(eight, 'catalpa').delta, -1);
  // Two tiers needs both the 10% share and twenty players.
  const nineteen = run({ activeDays: crowd(100), wordDays: [{ word: 'catalpa', age: 0, players: 19, plays: 19 }] });
  assert.equal(mover(nineteen, 'catalpa').delta, -1);
});

test('bounds: at most two down, never below COMMON, COMMON never moves', () => {
  const all = Object.keys(TIER).map(word => ({ word, age: 0, players: 100, plays: 5000 }));
  const res = run({ activeDays: crowd(), wordDays: all });
  assert.equal(mover(res, 'muscat').live, 'RARE');     // LEGENDARY, everyone plays it: two down, not three
  assert.equal(mover(res, 'catalpa').live, 'UNCOMMON');
  assert.equal(mover(res, 'scat').live, 'COMMON');
  assert.equal(mover(res, 'catnip').live, 'COMMON'); assert.equal(mover(res, 'catnip').delta, -1);
  assert.equal(mover(res, 'cat'), null);
  for (const m of res.movers) assert.ok(m.delta >= -2 && m.delta <= 1);
  // Words that are not playable are ignored entirely.
  const ghost = run({ activeDays: crowd(), wordDays: [{ word: 'notaword', age: 0, players: 90, plays: 90 }] });
  assert.equal(ghost.movers.length, 0);
});

test('decay: old plays fade with a 30 day half life and vanish after the window', () => {
  assert.equal(lr.decayWeight(0, 30), 1);
  assert.equal(lr.decayWeight(30, 30), 0.5);
  assert.equal(lr.decayWeight(60, 30), 0.25);
  // 10 of 100 current players, played today: 10% share. The same 10 players'
  // plays from 60 days ago count a quarter: 2.5%, under the 4% line.
  const fresh = run({ activeDays: crowd(), wordDays: [{ word: 'catalpa', age: 0, players: 10, plays: 10 }] });
  assert.equal(mover(fresh, 'catalpa').delta, -1);
  const old = run({ activeDays: crowd(), wordDays: [{ word: 'catalpa', age: 60, players: 10, plays: 10 }] });
  assert.equal(old.movers.length, 0);
  // Past the window nothing counts at all, players included.
  const gone = run({ activeDays: [{ age: 90, players: 500, events: 90000 }], wordDays: [{ word: 'catalpa', age: 95, players: 400, plays: 400 }] });
  assert.equal(gone.gated, true);
  // A word that stops being played recovers: the same history, 80 days on.
  const later = run({ activeDays: crowd(), wordDays: [{ word: 'catalpa', age: 80, players: 20, plays: 300 }] });
  assert.equal(later.movers.length, 0);
});

test('fresh: chances without takers go up one, inside a quota, never into LEGENDARY', () => {
  // Prompt "ca" was answered by 100 players. bobcat/catnip are UNCOMMON and the
  // same length group; bobcat is widely played, catnip never. ducat/scat: RARE.
  const up = { upQuota: 1, upMinExpected: 4, upMaxRatio: 0.05, upMinBucketPlayers: 5, down1Share: 0.99, down2Share: 0.99 };
  const input = {
    activeDays: crowd(),
    promptDays: [{ prompt: 'ca', age: 0, players: 100 }],
    wordDays: [{ word: 'bobcat', age: 0, players: 30, plays: 40 }, { word: 'ducat', age: 0, players: 20, plays: 20 }, { word: 'catalpa', age: 0, players: 1, plays: 1 }],
  };
  const res = run(input, up);
  assert.deepEqual(mover(res, 'catnip') && [mover(res, 'catnip').base, mover(res, 'catnip').live, mover(res, 'catnip').delta], ['UNCOMMON', 'RARE', 1]);
  assert.equal(mover(res, 'scat').live, 'EPIC');
  assert.equal(mover(res, 'bobcat'), null);   // played: not fresh
  assert.equal(mover(res, 'ducat'), null);
  assert.equal(mover(res, 'catalpa'), null);  // EPIC can never become LEGENDARY
  assert.equal(mover(res, 'muscat'), null);
  for (const m of res.movers) assert.equal(m.delta, 1);
  // No chances (its prompts were never served), no evidence, no move.
  const none = run({ ...input, promptDays: [{ prompt: 'zz', age: 0, players: 100 }] }, up);
  assert.equal(none.movers.length, 0);
  // Thin evidence in the group: no move.
  assert.equal(run(input, { ...up, upMinBucketPlayers: 31 }).movers.filter(m => m.base === 'UNCOMMON').length, 0);
  // Quota 0 switches fresh off; a quota that rounds down to no words does too.
  assert.equal(run(input, { ...up, upQuota: 0 }).movers.length, 0);
  assert.equal(run(input, { ...up, upQuota: 0.4 }).movers.length, 0);
  // Once someone current plays it, it stops being fresh.
  const played = run({ ...input, wordDays: [...input.wordDays, { word: 'catnip', age: 0, players: 2, plays: 2 }] }, up);
  assert.equal(mover(played, 'catnip'), null);
});

test('same input, same table: order of the rows does not matter', () => {
  const input = {
    activeDays: [{ age: 0, players: 60, events: 6000 }, { age: 12, players: 40, events: 4000 }],
    promptDays: [{ prompt: 'ca', age: 0, players: 80 }, { prompt: 'at', age: 3, players: 50 }],
    wordDays: [{ word: 'catalpa', age: 0, players: 12, plays: 30 }, { word: 'catalpa', age: 9, players: 9, plays: 11 }, { word: 'muscat', age: 1, players: 30, plays: 30 }, { word: 'bobcat', age: 2, players: 25, plays: 25 }],
  };
  const up = { upQuota: 1, upMinBucketPlayers: 1, upMinExpected: 1 };
  const a = run(input, up);
  const b = run({ activeDays: [...input.activeDays].reverse(), promptDays: [...input.promptDays].reverse(), wordDays: [...input.wordDays].reverse() }, up);
  assert.ok(a.movers.length >= 2);
  assert.deepEqual(a.movers, b.movers);
});

test('the Daily is scored from the table of its own day, identically for everyone', async () => {
  const words = ['antidisestablishmentarianism', 'zyzzyva', 'happily', 'cannoli', 'perspicacious', 'heroon'];
  const base = words.map(w => [dictionary.getWordTier(w), dictionary.getWordScore(w)]);
  assert.equal(dictionary.getWordTier('antidisestablishmentarianism'), 'EPIC');
  const D = 20300102, E = 20300103;
  const rows = [{ word: 'antidisestablishmentarianism', delta: -2 }, { word: 'zyzzyva', delta: -1 }, { word: 'cannoli', delta: 1 }, { word: 'perspicacious', delta: 1 }, { word: 'happily', delta: -2 }];
  try {
    lr.activate();
    lr.setTable(D, rows);
    const scoreDaily = () => words.map(w => [dictionary.getWordTier(w, D), dictionary.getWordScore(w, D)]);
    const first = scoreDaily();
    assert.deepEqual(first.map(x => x[0]), ['UNCOMMON', 'EPIC', 'COMMON', 'EPIC', 'EPIC', 'UNCOMMON']);
    assert.ok(first[0][1] < base[0][1] && first[3][1] > base[3][1]);
    assert.equal(first[4][1], base[4][1], 'EPIC cannot be lifted into LEGENDARY');
    assert.equal(first[2][1], base[2][1], 'COMMON cannot go lower');
    // Another player later the same day, and a restart that reloads the stored rows: same scores.
    assert.deepEqual(scoreDaily(), first);
    lr.setTable(D, JSON.parse(JSON.stringify(rows)).reverse());
    assert.deepEqual(scoreDaily(), first);
    // Tomorrow's table being loaded early changes nothing about day D.
    lr.setTable(E, [{ word: 'antidisestablishmentarianism', delta: -1 }, { word: 'heroon', delta: 1 }]);
    assert.deepEqual(scoreDaily(), first);
    assert.equal(dictionary.getWordTier('antidisestablishmentarianism', E), 'RARE');
    // A day with no table (and today, which has none here) plays on base grades.
    assert.deepEqual(words.map(w => [dictionary.getWordTier(w, 20300110), dictionary.getWordScore(w, 20300110)]), base);
    assert.deepEqual(words.map(w => [dictionary.getWordTier(w), dictionary.getWordScore(w)]), base);
    // The payload field and the rarest-word ordering follow the live grade.
    assert.deepEqual(dictionary.getWordLive('antidisestablishmentarianism', D), { base: 'EPIC', tier: 'UNCOMMON', delta: -2, trend: 'down' });
    assert.deepEqual(dictionary.getWordLive('cannoli', D), { base: 'RARE', tier: 'EPIC', delta: 1, trend: 'fresh' });
    assert.equal(dictionary.getWordLive('perspicacious', D), null);
    assert.equal(dictionary.getWordLive('heroon', D), null);
    assert.ok(dictionary.rarityScore('cannoli', D) > dictionary.rarityScore('antidisestablishmentarianism', D));
    // Out of range deltas in a stored row are clamped, not trusted.
    lr.setTable(D, [{ word: 'zyzzyva', delta: -9 }, { word: 'heroon', delta: 7 }]);
    assert.equal(dictionary.getWordTier('zyzzyva', D), 'RARE');
    assert.equal(dictionary.getWordTier('heroon', D), 'RARE');
  } finally {
    lr.deactivate();
  }
  // Flag off (no provider): exactly the base grades, whatever tables existed.
  assert.deepEqual(words.map(w => [dictionary.getWordTier(w, D), dictionary.getWordScore(w, D)]), base);
  assert.ok(dictionary.rarityScore('happily') < 1);
});

test('off by default and off without a database', async () => {
  const saved = process.env.BP_LIVE_RARITY;
  try {
    delete process.env.BP_LIVE_RARITY;
    assert.equal(lr.enabled(), false);
    assert.equal(await lr.start({ name: 'postgres' }, { log() {} }), false);
    process.env.BP_LIVE_RARITY = '1';
    assert.equal(lr.enabled(), true);
    assert.equal(await lr.start({ name: 'memory' }, { log() {} }), false);
    assert.equal(dictionary.getWordLive('zyzzyva'), null);
  } finally {
    if (saved === undefined) delete process.env.BP_LIVE_RARITY; else process.env.BP_LIVE_RARITY = saved;
  }
});

test('cutoff: the table for a day reads only plays from before the previous day began', () => {
  assert.equal(lr.cutoffFor(20300102).toISOString(), '2030-01-01T00:00:00.000Z');
  assert.equal(lr.cutoffFor(20300301).toISOString(), '2030-02-28T00:00:00.000Z');
  assert.equal(lr.addDays(20301231, 1), 20310101);
  assert.equal(lr.todayInt(Date.UTC(2030, 0, 2, 23, 59, 59)), 20300102);
  assert.equal(lr.todayInt(Date.UTC(2030, 0, 3, 0, 0, 0)), 20300103);
});

// ── Postgres: aggregate, store once, reload ──────────────────────────────────
const skip = DB ? false : 'set TEST_DATABASE_URL to run the living rarity snapshot test';
let pool = null;
const RUN = crypto.randomBytes(4).toString('hex');
const GID = 'lr81-' + RUN;
// A day nobody else uses: 2001, offset by the run so reruns never collide.
const DAY = 20010601 + (parseInt(RUN.slice(0, 2), 16) % 28);
after(async () => {
  if (!pool) return;
  await pool.query(`DELETE FROM word_events WHERE game_id = $1`, [GID]);
  await pool.query(`DELETE FROM live_rarity_words WHERE date_int = $1`, [DAY]);
  await pool.query(`DELETE FROM live_rarity_days WHERE date_int = $1`, [DAY]);
  await pool.end();
  const storage = require('../storage');
  if (storage.close) await storage.close();
});

test('postgres: the rebuild counts qualified distinct players, stores once, and reloads the same table', { skip }, async () => {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB });
  const storage = require('../storage');
  assert.equal(storage.name, 'postgres');
  await storage.init();
  const cutoff = lr.cutoffFor(DAY);
  const at = (daysBefore) => new Date(cutoff.getTime() - daysBefore * 86400000 - 3600000).toISOString();
  const rows = [];
  const add = (who, word, daysBefore, prompt, n = 1) => {
    for (let i = 0; i < n; i++) rows.push(['multiplayer', who.dev || null, who.uid || null, GID, i, word, dictionary.baseWordTier(word), 10, 1000, prompt, at(daysBefore)]);
  };
  const acct = i => ({ uid: 81000000 + i });
  const guest = i => ({ dev: 'lr81dev-' + RUN + '-' + i });
  // 22 accounts play the show-off word (account 0 plays it 500 times: still one player).
  for (let i = 0; i < 22; i++) add(acct(i), 'antidisestablishmentarianism', i < 11 ? 0 : 10, 'ti', i === 0 ? 500 : 1);
  // 20 more accounts play ordinary words; 3 busy guests (25 words) play it too.
  for (let i = 22; i < 42; i++) add(acct(i), 'happily', 1, 'pp', 3);
  for (let i = 0; i < 3; i++) { add(guest(i), 'happily', 2, 'pp', 24); add(guest(i), 'antidisestablishmentarianism', 2, 'ti'); }
  // 40 throwaway guest devices play it once each: under 20 words, so they do not count.
  for (let i = 100; i < 140; i++) add(guest(i), 'antidisestablishmentarianism', 0, 'ti');
  // Outside the window and after the cutoff: ignored.
  add(acct(200), 'zyzzyva', 120, 'zy', 5);
  rows.push(['multiplayer', null, 81000201, GID, 0, 'zyzzyva', 'LEGENDARY', 10, 1000, 'zy', new Date(cutoff.getTime() + 3600000).toISOString()]);
  for (let i = 0; i < rows.length; i += 800) {
    const chunk = rows.slice(i, i + 800), params = [], values = [];
    chunk.forEach((r, j) => { params.push('(' + r.map((_, k) => '$' + (j * 11 + k + 1)).join(',') + ')'); values.push(...r); });
    await pool.query(`INSERT INTO word_events (mode, device_id, user_id, game_id, round, word, tier, points, ms, prompt, played_at) VALUES ${params.join(',')}`, values);
  }

  const agg = await storage.liveRarityAggregate({ cutoffIso: cutoff.toISOString(), windowDays: 90, minGuestWords: 20 });
  const sum = (list, f) => list.reduce((n, r) => n + f(r), 0);
  assert.equal(sum(agg.activeDays, r => r.players), 45, '42 accounts + 3 busy guests; throwaway devices and out-of-window players excluded');
  const anti = agg.wordDays.filter(r => r.word === 'antidisestablishmentarianism');
  assert.equal(sum(anti, r => r.players), 25);
  assert.equal(sum(anti, r => r.plays), 22 - 1 + 500 + 3);
  assert.deepEqual(anti.map(r => r.age).sort((a, b) => a - b), [0, 2, 10]);
  assert.equal(agg.wordDays.filter(r => r.word === 'zyzzyva').length, 0);
  assert.equal(sum(agg.promptDays.filter(r => r.prompt === 'ti'), r => r.players), 25);

  const params = { minActivePlayers: 40, minEvents: 100, upQuota: 0 };
  const snap = await lr.ensureSnapshot(storage, DAY, params);
  assert.equal(snap.meta.gated, false);
  assert.equal(snap.meta.activePlayers, 45);
  assert.equal(snap.rows.length, 1);
  assert.deepEqual([snap.rows[0].word, snap.rows[0].base, snap.rows[0].live, snap.rows[0].delta, snap.rows[0].players, snap.rows[0].plays], ['antidisestablishmentarianism', 'EPIC', 'UNCOMMON', -2, 25, 524]);
  try {
    lr.activate();
    assert.equal(dictionary.getWordTier('antidisestablishmentarianism', DAY), 'UNCOMMON');
    const scoreThatDay = dictionary.getWordScore('antidisestablishmentarianism', DAY);

    // More plays arrive (even backdated) and a "restart" asks again: the stored
    // table for the day is reused untouched, so the Daily stays consistent.
    for (let i = 300; i < 360; i++) await pool.query(
      `INSERT INTO word_events (mode, user_id, game_id, round, word, tier, points, ms, prompt, played_at) VALUES ('multiplayer', $1, $2, 0, 'perspicacious', 'EPIC', 10, 1000, 'sp', $3)`,
      [81000000 + i, GID, at(0)]);
    lr.deactivate(); lr.activate();
    assert.equal(lr.hasTable(DAY), false);
    const again = await lr.ensureSnapshot(storage, DAY, params);
    assert.deepEqual(again.rows, snap.rows);
    assert.equal(again.meta.builtAt, snap.meta.builtAt);
    assert.equal(dictionary.getWordScore('antidisestablishmentarianism', DAY), scoreThatDay);
    assert.equal(dictionary.getWordTier('perspicacious', DAY), 'EPIC');
    assert.equal(await storage.saveLiveRaritySnapshot(DAY, { x: 1 }, []), false, 'a second writer for the same day is refused');
  } finally {
    lr.deactivate();
  }
  // Stored points are never rescored: the events still carry what was earned.
  const kept = await pool.query(`SELECT DISTINCT tier, points FROM word_events WHERE game_id = $1 AND word = 'antidisestablishmentarianism'`, [GID]);
  assert.deepEqual(kept.rows, [{ tier: 'EPIC', points: 10 }]);
  // Pruning removes only older days.
  await storage.pruneLiveRaritySnapshots(DAY);
  assert.ok(await storage.loadLiveRaritySnapshot(DAY));
  await storage.pruneLiveRaritySnapshots(DAY + 1);
  assert.equal(await storage.loadLiveRaritySnapshot(DAY), null);
});
