// Batch 101: every Legendary count is DIFFERENT Legendary words, not plays.
// Part 1 (no database): the achievement tracker's set of different words.
// Part 2 (Postgres, skipped without TEST_DATABASE_URL): trophies, career
// counts, rank snapshot, the one-time grandfather pass and claims. Part 2 runs
// in its own scratch database (made from TEST_DATABASE_URL's server), because
// the grandfather pass looks at every row in a database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const A = require('../achievements');
const { createTracker } = require('../achievement-tracker');

// ── Part 1: tracker ──────────────────────────────────────────────────────────

function fakeStore({ loadWords = [], histWords = [] } = {}) {
  const s = { name: 'postgres', counters: {}, earned: new Map(), saves: 0,
    async achDbNow() { return new Date(); },
    async achLoad() { return { counters: { ...s.counters }, earned: [...s.earned].map(([id, earned_at]) => ({ id, earned_at })), legendaryWords: loadWords }; },
    async achHistory() { return { legendaryWords: histWords }; },
    async achSave(uid, counters, ids) {
      s.saves += 1; Object.assign(s.counters, counters);
      const out = [];
      for (const id of ids || []) if (!s.earned.has(id)) { const at = new Date(); s.earned.set(id, at); out.push({ id, earned_at: at }); }
      return out;
    },
    async achSocial() { return { friends: 0, coPlayers: 0, friendsHere: 0 }; },
    async achAccountIds() { return [7]; },
  };
  return s;
}
const mk = (store) => {
  const sent = [];
  const t = createTracker({ storage: store, emit: (uid, p) => sent.push(...p.unlocked.map(x => x.id)), log: () => {}, tickMs: 0, now: () => 20000 * 86400000 });
  return { t, sent };
};
const leg = (w, extra = {}) => ({ userId: 7, word: w, tier: 'LEGENDARY', points: 90, ms: 3000, prompt: 'zz', mode: 'multiplayer', gameId: 'g1', ...extra });
const words = n => Array.from({ length: n }, (_, i) => 'legword' + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)));

test('tracker: one Legendary played 120 times counts once; Hall of Legends needs 100 different', async () => {
  const store = fakeStore();
  const { t, sent } = mk(store);
  for (let i = 0; i < 120; i++) t.onWord(leg('zyzzyva'));
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 1);
  assert.equal(store.counters.legendary_words, 120, 'the play counter still counts plays (bookkeeping only)');
  assert.ok(!store.earned.has('legendary_100'));
  const v = await t.view(7);
  assert.deepEqual(v.achievements.find(x => x.id === 'legendary_100').progress, { have: 1, need: 100 });

  for (const w of words(98)) t.onWord(leg(w));
  t.onWord(leg('ZYZZYVA')); // same word, other case
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 99);
  assert.ok(!store.earned.has('legendary_100'));
  t.onWord(leg('borborygmus', { mode: 'daily', gameId: 'd1' })); // Daily counts too
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 100);
  assert.ok(store.earned.has('legendary_100'));
  assert.equal(sent.filter(x => x === 'legendary_100').length, 1, 'announced once');
});

test('tracker: words already played (from the load) are not counted again live', async () => {
  const store = fakeStore({ loadWords: ['crwth', 'qoph'] });
  store.counters._bf = A.BACKFILL_VERSION; // history already merged
  const { t } = mk(store);
  t.onWord(leg('crwth')); t.onWord(leg('qoph')); t.onWord(leg('crwth'));
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 2);
  t.onWord(leg('xyst'));
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 3);
});

test('tracker: a history merge adds claimed words to the set; a stored counter is never lowered', async () => {
  const store = fakeStore({ loadWords: ['crwth'], histWords: ['crwth', 'qoph', 'xyst'] });
  const { t } = mk(store);
  t.onWord(leg('qoph'));
  await t._idle();
  assert.equal(store.counters[A.LEGENDARY_DISTINCT], 3);
  // Stored higher than what the words say (e.g. a Daily replay): max keeps it.
  const s2 = fakeStore({ loadWords: ['crwth'] });
  s2.counters = { [A.LEGENDARY_DISTINCT]: 5, _bf: A.BACKFILL_VERSION };
  const m2 = mk(s2);
  m2.t.onWord(leg('crwth'));
  await m2.t._idle();
  assert.equal(s2.counters[A.LEGENDARY_DISTINCT], 5);
});

test('tracker: an already-earned Hall of Legends stays earned with a low different-words count', async () => {
  const store = fakeStore();
  store.counters = { legendary_words: 150, _bf: A.BACKFILL_VERSION };
  store.earned.set('legendary_100', new Date(1000));
  const { t, sent } = mk(store);
  t.onWord(leg('crwth'));
  await t._idle();
  const v = await t.view(7);
  assert.ok(v.achievements.find(x => x.id === 'legendary_100').earned_at);
  assert.ok(!sent.includes('legendary_100'), 'not announced again');
});

test('catalogue: Hall of Legends reads the different-words counter', () => {
  const d = A.BY_ID.get('legendary_100');
  assert.equal(d.stat, A.LEGENDARY_DISTINCT);
  assert.equal(d.target, 100);
  assert.ok(/different/.test(d.desc));
  assert.ok(!/[\u2013\u2014]/.test(d.desc));
});

// ── Part 2: Postgres ─────────────────────────────────────────────────────────

const BASE = process.env.TEST_DATABASE_URL;
const skip = BASE ? false : 'set TEST_DATABASE_URL to run the database tests';
const SCRATCH = 'b101_scratch_' + process.pid;
let storage = null, db = null, admin = null;

function urlFor(name) {
  const u = new URL(BASE);
  u.pathname = '/' + name;
  return u.toString();
}

before(async () => {
  if (skip) return;
  const { Client } = require('pg');
  admin = new Client(urlFor('postgres')); await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  process.env.DATABASE_URL = urlFor(SCRATCH);
  storage = require('../storage');
  await storage.init();
  db = new Client(urlFor(SCRATCH)); await db.connect();
});
after(async () => {
  if (db) await db.end();
  if (storage && storage.close) await storage.close().catch(() => {});
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`).catch(() => {}); await admin.end(); }
});

const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);
async function account(name) {
  return Number((await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $1) RETURNING id`, ['b101-' + name])).rows[0].id);
}
// rows: [word, tier, dayOffset, mode?]
async function plays({ userId = null, deviceId = 'dev', game = 'g' }, rows) {
  for (const [word, tier, d, mode] of rows) {
    await db.query(`INSERT INTO word_events (mode, device_id, user_id, game_id, round, word, tier, points, ms, played_at)
                    VALUES ($1, $2, $3, $4, 1, $5, $6, 50, 2000, $7)`,
      [mode || 'multiplayer', deviceId, userId, game, word, tier, new Date(T0 + d * DAY)]);
  }
}
const trophyIds = rows => rows.map(r => r.id).sort();
const day = d => new Date(d).toISOString().slice(0, 10);

test('database: one Legendary played 25 times earns leg_1 only and counts as 1 everywhere', { skip }, async () => {
  const uid = await account('repeat');
  await plays({ userId: uid, deviceId: 'd-rep' }, [
    ...Array.from({ length: 25 }, (_, i) => ['zyzzyva', 'LEGENDARY', i, i % 3 === 0 ? 'daily' : 'multiplayer']),
    ['cat', 'COMMON', 1], ['cat', 'COMMON', 2], ['dog', 'COMMON', 3],
  ]);
  const earned = await storage.awardTrophies({ userId: uid });
  assert.deepEqual(trophyIds(earned).filter(id => id.startsWith('leg_')), ['leg_1']);
  const c = await storage.careerStats({ userId: uid });
  assert.equal(c.overview.tiers.LEGENDARY, 1);
  assert.equal(c.overview.tiers.COMMON, 2, 'the tier breakdown counts different words in every tier');
  assert.equal(c.overview.words, 28, 'total words stay plays');
  assert.deepEqual(await storage.careerSummary({ userId: uid }), { words: 28, legendaries: 1 });
  assert.equal((await storage.legendaryWall({ userId: uid })).length, 1, 'the wall already lists different words');
  const lw = await storage.achLegendaryWords(uid);
  assert.deepEqual(lw, ['zyzzyva']);
});

test('database: ten different Legendaries earn leg_10 dated at the tenth different word', { skip }, async () => {
  const uid = await account('ten');
  const rows = [];
  for (let i = 0; i < 10; i++) { rows.push(['legend' + i, 'LEGENDARY', i * 2]); rows.push(['legend' + i, 'LEGENDARY', i * 2 + 1]); }
  await plays({ userId: uid, deviceId: 'd-ten', game: 'g2' }, rows);
  const earned = await storage.awardTrophies({ userId: uid });
  const m = new Map(earned.map(r => [r.id, r.earned_at]));
  assert.ok(m.has('leg_1') && m.has('leg_10') && !m.has('leg_25'));
  assert.equal(day(m.get('leg_10')), day(T0 + 18 * DAY), 'first play of the tenth different word');
  assert.equal(day(m.get('leg_1')), day(T0));
  // A guest (device) identity uses the same rule.
  await plays({ deviceId: 'guest-ten', game: 'g3' }, rows);
  const g = await storage.awardTrophies({ deviceId: 'guest-ten' });
  assert.ok(trophyIds(g).includes('leg_10'));
  assert.equal((await storage.careerSummary({ deviceId: 'guest-ten' })).legendaries, 10);
});

test('database: grandfather pass keeps play-count awards; earned trophies are never removed', { skip }, async () => {
  // Under the old rule: 30 plays of 3 words = leg_10 and leg_25. New rule: leg_1 only.
  const uid = await account('veteran');
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(['oldleg' + (i % 3), 'LEGENDARY', i]);
  await plays({ userId: uid, deviceId: 'd-vet', game: 'g4' }, rows);
  // An unclaimed guest with 12 plays of one word (old rule: leg_10).
  await plays({ deviceId: 'guest-vet', game: 'g5' }, Array.from({ length: 12 }, (_, i) => ['crwth', 'LEGENDARY', i]));
  // Hall of Legends: 100 room plays of one word; a second account only has the old live counter.
  const hall = await account('hall');
  await plays({ userId: hall, deviceId: 'd-hall', game: 'g6' }, Array.from({ length: 100 }, (_, i) => ['qoph', 'LEGENDARY', i % 40]));
  const counterOnly = await account('counter');
  await db.query(`INSERT INTO achievement_progress (user_id, stat, value) VALUES ($1, 'legendary_words', 104)`, [counterOnly]);
  // Someone at 99 plays gets nothing.
  const short = await account('short');
  await plays({ userId: short, deviceId: 'd-short', game: 'g7' }, Array.from({ length: 99 }, (_, i) => ['xyst', 'LEGENDARY', i % 40]));
  // A trophy already in the table with no words behind it at all.
  const kept = await account('kept');
  await db.query(`INSERT INTO trophies (identity_key, trophy_id, earned_at) VALUES ($1, 'leg_25', $2)`, ['u:' + kept, new Date(T0)]);

  // init() already ran the pass on the empty database: it is marked and does not repeat.
  assert.equal((await storage.grandfatherLegendaries()).ran, false);
  await db.query(`DELETE FROM snapshot_meta WHERE key = 'b101_legendary_grandfather'`);
  const r = await storage.grandfatherLegendaries();
  assert.equal(r.ran, true);
  assert.equal((await storage.grandfatherLegendaries()).ran, false, 'runs once');
  const meta = (await db.query(`SELECT value FROM snapshot_meta WHERE key = 'b101_legendary_grandfather'`)).rows[0].value;
  assert.equal(meta.trophies, r.trophies);

  const vet = new Map((await storage.awardTrophies({ userId: uid })).map(x => [x.id, x.earned_at]));
  assert.ok(vet.has('leg_1') && vet.has('leg_10') && vet.has('leg_25'), 'veteran keeps both');
  assert.equal(day(vet.get('leg_10')), day(T0 + 9 * DAY), 'dated by the old rule (tenth play)');
  assert.equal(day(vet.get('leg_25')), day(T0 + 24 * DAY));
  const c = await storage.careerStats({ userId: uid });
  assert.equal(c.overview.tiers.LEGENDARY, 3, 'the count shown is the honest one');

  assert.ok(trophyIds(await storage.awardTrophies({ deviceId: 'guest-vet' })).includes('leg_10'));
  assert.ok(trophyIds(await storage.awardTrophies({ userId: kept })).includes('leg_25'), 'an earned row with no words behind it stays');

  // Claiming the guest device carries its Legendary trophies to the account.
  const claimer = await account('claimer');
  await storage.claimDevice('guest-vet', claimer);
  const cl = trophyIds(await storage.awardTrophies({ userId: claimer }));
  assert.ok(cl.includes('leg_10') && cl.includes('leg_1'));

  const earnedAch = async u => (await db.query(`SELECT achievement_id FROM achievements_earned WHERE user_id = $1`, [u])).rows.map(x => x.achievement_id);
  assert.deepEqual(await earnedAch(hall), ['legendary_100']);
  assert.deepEqual(await earnedAch(counterOnly), ['legendary_100']);
  assert.deepEqual(await earnedAch(short), []);
  const loaded = await storage.achLoad(hall);
  assert.deepEqual(loaded.legendaryWords, ['qoph']);
  assert.ok(loaded.earned.some(e => e.id === 'legendary_100'));

  // After the pass, new play-count progress earns nothing more.
  await plays({ userId: short, deviceId: 'd-short', game: 'g8' }, [['xyst', 'LEGENDARY', 50]]);
  assert.equal((await storage.grandfatherLegendaries()).ran, false);
  assert.deepEqual(await earnedAch(short), []);
});

test('database: rank snapshot rates different Legendary words', { skip }, async () => {
  await storage.rebuildRankSnapshots();
  const uid = Number((await db.query(`SELECT id FROM accounts WHERE provider_id = 'b101-repeat'`)).rows[0].id);
  const row = (await db.query(`SELECT stats FROM rank_snapshots WHERE identity_key = $1`, ['u:' + uid])).rows[0];
  assert.ok(row, 'the repeat player qualifies (28 words over several days)');
  // 1 different Legendary word over 28 plays, not 25 over 28.
  assert.equal(row.stats.legendaryRate.value, Number((100 / 28).toFixed(2)));
});
