// Batch 96: family tiers, the day switches (family tiers, living rarity), admin
// word tiers, never-crude example words, and the Daily score chart v2.
// The dictionary, switch and chart tests need no database; the admin routes need
// TEST_DATABASE_URL (sign-in needs Postgres) and are skipped without it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');

const DB = process.env.TEST_DATABASE_URL;
const dictionary = require('../dictionary');
const daySwitch = require('../day-switch');
const lr = require('../live-rarity');
const chart = require('../daily-chart');
const rightThere = require('../right-there');

const D = 20300102, E = 20300103;
const withFamily = (fn) => {
  dictionary.setFamilyTiersProvider((d) => daySwitch.isOn('family_tiers', d));
  try { return fn(); } finally { dictionary.setFamilyTiersProvider(null); daySwitch.resetForTests(); }
};

// ── 1. Family tiers ──────────────────────────────────────────────────────────
test('family tiers: inflections take the tier of their base word, both directions', () => {
  // Off (the default): exactly the tiers-v2 grades.
  assert.equal(dictionary.getWordTier('etaerio'), 'LEGENDARY');
  assert.equal(dictionary.getWordTier('etaerios'), 'EPIC');
  assert.equal(dictionary.getWordTier('zoea'), 'RARE');
  assert.equal(dictionary.getWordTier('zoeae'), 'LEGENDARY');
  const offScore = dictionary.getWordScore('etaerios');
  withFamily(() => {
    daySwitch.setOverride('family_tiers', 'on');
    for (const [form, base] of [['etaerios', 'etaerio'], ['gusles', 'gusle'], ['ribworts', 'ribwort'], ['zoeae', 'zoea']]) {
      assert.equal(dictionary.familyBaseOf(form), base);
      assert.equal(dictionary.getWordTier(form), dictionary.getWordTier(base), form);
      assert.equal(dictionary.getWordTier(form, D), dictionary.getWordTier(base, D), form + ' on a Daily day');
    }
    assert.equal(dictionary.getWordTier('etaerios'), 'LEGENDARY');
    assert.equal(dictionary.getWordTier('zoeae'), 'RARE', 'down as well as up');
    // Points follow the tier exactly as tiers always map to points (6.0 vs 4.0 base).
    assert.equal(dictionary.getWordScore('etaerios') - offScore, 20);
    // The base word itself never moves.
    assert.equal(dictionary.getWordTier('etaerio'), 'LEGENDARY');
  });
});

test('family tiers: tricky cases that are not families, or are and must resolve right', () => {
  // [word, expected base or null]. A measured word (in wordfreq) keeps its own grade even when a base exists.
  const cases = [
    ['news', 'new'], ['physics', 'physic'], ['butter', 'butt'], ['clothes', 'clothe'], ['missed', 'miss'], ['morning', 'morn'],
    ['bus', null], ['gas', null], ['yes', null], ['this', null], ['glass', null], ['kiss', null],
    ['hoping', 'hope'], ['hopping', 'hop'], ['hoped', 'hope'], ['hopped', 'hop'], ['planned', 'plan'], ['singed', 'sing'], ['singing', 'sing'],
    ['springed', 'spring'], ['stealed', 'steal'], ['meaned', 'mean'], ['danced', 'dance'], ['tired', 'tire'],
    ['butted', 'butt'], ['carried', 'carry'], ['happier', 'happy'], ['cities', 'city'], ['pies', 'pie'], ['axes', 'axe'], ['bakers', 'baker'], ['baker', 'bake'],
    ['cacti', 'cactus'], ['firemen', 'fireman'], ['zoeae', 'zoea'], ['addenda', 'addendum'], ['crises', 'crise'],
    ['aggri', null],   // aggro is too short for the -i/-o rule (and aggri is not its plural)
    ['oaves', null],   // -ves needs a base of 4+ letters
    ['sices', 'sice'], // the plain plural wins before -ices/-ix (six) is tried
  ];
  for (const [w, base] of cases) assert.equal(dictionary.familyBaseOf(w), base, w);
  withFamily(() => {
    daySwitch.setOverride('family_tiers', 'on');
    // Measured words keep the grade tiers-v2 gives them.
    for (const w of ['news', 'physics', 'butter', 'clothes', 'missed', 'morning', 'hoping', 'singing', 'cacti', 'firemen', 'jasper', 'jaspers']) {
      assert.equal(dictionary.familyTierMap.has(w), false, w + ' is measured and must keep its own grade');
    }
  });
  // Compounds are not families: out+red, un+bed, co+designs keep their own grade.
  for (const w of ['outred', 'unbed', 'codesigns', 'springed', 'stealed', 'meaned']) assert.equal(dictionary.familyTierMap.has(w), false, w);
  // A COMMON form never jumps 2+ tiers through a base shorter than 5 letters.
  const R = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
  const fs = require('node:fs');
  const v2 = new Map(fs.readFileSync(path.join(__dirname, '..', 'data', 'tiers-v2.txt'), 'utf8').split('\n').filter(Boolean).map(l => { const a = l.split('\t'); return [a[0], a[2]]; }));
  for (const [w, t] of dictionary.familyTierMap) {
    if (v2.get(w) === 'COMMON' && R[t] >= 2) assert.ok(dictionary.familyBaseOf(w).length >= 5, w);
  }
  // A base must be a valid word of 3+ letters.
  assert.equal(dictionary.familyBaseOf('bus'), null);
  assert.equal(dictionary.familyBaseOf('qzxqzxs'), null);
});

test('family tiers: an admin removing or restoring a base word moves its forms with it', () => {
  assert.equal(dictionary.familyTierMap.get('etaerios'), 'LEGENDARY');
  try {
    dictionary.applyWordOverride('etaerio', 'remove');
    assert.equal(dictionary.familyTierMap.has('etaerios'), false);
  } finally { dictionary.applyWordOverride('etaerio', 'clear'); }
  assert.equal(dictionary.familyTierMap.get('etaerios'), 'LEGENDARY');
  // The incremental refresh matches a full rebuild.
  const snap = new Map(dictionary.familyTierMap);
  dictionary.buildFamilyTiers();
  assert.deepEqual([...dictionary.familyTierMap].sort(), [...snap].sort());
});

test('family tiers: precomputed, and the report numbers', () => {
  const s = dictionary.familyStats();
  assert.ok(s.changed > 5000 && s.changed < 9000, 'changed ' + s.changed);
  assert.ok(s.counts.LEGENDARY > 5500, 'LEGENDARY ' + s.counts.LEGENDARY);
  // Every changed word is unmeasured and has a base in the dictionary.
  let n = 0;
  for (const [w] of dictionary.familyTierMap) { if (n++ > 3000) break; assert.ok(dictionary.familyBaseOf(w), w); }
  // A grade read with the switch on is a Map lookup: 100k reads well under a second.
  withFamily(() => {
    daySwitch.setOverride('family_tiers', 'on');
    const t0 = Date.now();
    for (let i = 0; i < 100000; i++) dictionary.getWordTier('etaerios');
    assert.ok(Date.now() - t0 < 1000);
  });
});

// ── Day switches ─────────────────────────────────────────────────────────────
test('day switch: a change waits for the next UTC midnight and never splits a day', async () => {
  const at = (iso) => () => Date.parse(iso);
  const saved = [];
  const fake = { async setDaySwitch(...a) { saved.push(a); return true; } };
  try {
    daySwitch.setClock(at('2030-01-02T15:00:00Z'));
    dictionary.setFamilyTiersProvider((d) => daySwitch.isOn('family_tiers', d));
    const v = await daySwitch.set(fake, 'family_tiers', 'on');
    assert.equal(v.state, 'off', 'today stays off');
    assert.deepEqual(v.pending, { state: 'on', from: E });
    assert.deepEqual(saved[0].slice(0, 4), ['family_tiers', 'on', 'off', E]);
    // The Daily of day D and a live game on day D grade the same: base grades.
    assert.equal(dictionary.getWordTier('etaerios', D), 'EPIC');
    assert.equal(dictionary.getWordTier('etaerios'), 'EPIC');
    // From the next day on.
    assert.equal(dictionary.getWordTier('etaerios', E), 'LEGENDARY');
    daySwitch.setClock(at('2030-01-03T00:00:01Z'));
    assert.equal(dictionary.getWordTier('etaerios'), 'LEGENDARY');
    assert.equal(daySwitch.view('family_tiers').pending, null);
    // Turning it off again also waits; choosing today's state cancels a pending change.
    const off = await daySwitch.set(fake, 'family_tiers', 'off');
    assert.deepEqual([off.state, off.pending.state, off.pending.from], ['on', 'off', 20300104]);
    const keep = await daySwitch.set(fake, 'family_tiers', 'on');
    assert.deepEqual([keep.state, keep.pending], ['on', null]);
    assert.equal(dictionary.getWordTier('etaerios', 20300104), 'LEGENDARY');
    await assert.rejects(daySwitch.set(fake, 'family_tiers', 'preview'));
    // Boot reads the stored rows.
    daySwitch.resetForTests();
    await daySwitch.load({ async getDaySwitches() { return [{ name: 'family_tiers', state: 'on', prev_state: 'off', effective_date: E }]; } });
    assert.equal(daySwitch.isOn('family_tiers', D), false);
    assert.equal(daySwitch.isOn('family_tiers', E), true);
    // A failed read is kept for the admin view.
    daySwitch.resetForTests();
    assert.equal(await daySwitch.load({ async getDaySwitches() { throw new Error('db down'); } }, { tries: 1 }), false);
    assert.equal(daySwitch.view('family_tiers').loadError, 'db down');
  } finally {
    daySwitch.setClock(null);
    daySwitch.resetForTests();
    dictionary.setFamilyTiersProvider(null);
  }
});

test('day switch: a Daily run of day 18 finishing in grace after midnight keeps day 18 state (two changes)', async () => {
  const at = (iso) => () => Date.parse(iso);
  let stored = null;
  const fake = { async setDaySwitch(...a) { stored = a[4]; return true; } };
  try {
    dictionary.setFamilyTiersProvider((d) => daySwitch.isOn('family_tiers', d));
    // Day 17: on from day 18.
    daySwitch.setClock(at('2030-01-17T12:00:00Z'));
    await daySwitch.set(fake, 'family_tiers', 'on');
    // Day 18: off from day 19.
    daySwitch.setClock(at('2030-01-18T20:00:00Z'));
    await daySwitch.set(fake, 'family_tiers', 'off');
    // Just after midnight on day 19: on again from day 20.
    daySwitch.setClock(at('2030-01-19T00:00:05Z'));
    await daySwitch.set(fake, 'family_tiers', 'on');
    // A day-18 run in its grace window is scored with its own date: still on.
    assert.equal(dictionary.getWordTier('etaerios', 20300118), 'LEGENDARY');
    assert.equal(dictionary.getWordTier('etaerios', 20300119), 'EPIC');
    assert.equal(dictionary.getWordTier('etaerios', 20300120), 'LEGENDARY');
    assert.equal(dictionary.getWordTier('etaerios', 20300117), 'EPIC');
    // And the same after a restart that reads the stored history.
    daySwitch.resetForTests();
    await daySwitch.load({ async getDaySwitches() { return [{ name: 'family_tiers', state: 'on', prev_state: 'off', effective_date: 20300120, history: stored }]; } });
    assert.deepEqual([18, 19, 20].map(d => daySwitch.isOn('family_tiers', 20300100 + d)), [true, false, true]);
  } finally {
    daySwitch.setClock(null);
    daySwitch.resetForTests();
    dictionary.setFamilyTiersProvider(null);
  }
});

test('living rarity: the admin switch decides, by day; BP_LIVE_RARITY still overrides', () => {
  const saved = process.env.BP_LIVE_RARITY;
  try {
    delete process.env.BP_LIVE_RARITY;
    assert.equal(lr.enabled(D), false);
    daySwitch.setOverride('living_rarity', 'on');
    assert.equal(lr.enabled(D), true);
    process.env.BP_LIVE_RARITY = '0';
    assert.equal(lr.enabled(D), false, 'the environment wins');
    process.env.BP_LIVE_RARITY = '1';
    daySwitch.setOverride('living_rarity', 'off');
    assert.equal(lr.enabled(D), true);
  } finally {
    if (saved === undefined) delete process.env.BP_LIVE_RARITY; else process.env.BP_LIVE_RARITY = saved;
    daySwitch.resetForTests();
  }
});

test('family tiers and living rarity compose: shifts sit on the family tier', () => {
  try {
    dictionary.setFamilyTiersProvider((d) => daySwitch.isOn('family_tiers', d));
    lr.activate();
    lr.setTable(D, [{ word: 'etaerios', delta: -1 }, { word: 'gusles', delta: -2 }, { word: 'zoeae', delta: -1 }]);
    // Living rarity off: no shift at all, whatever the table says.
    assert.equal(dictionary.getWordTier('etaerios', D), 'EPIC');
    daySwitch.setOverride('living_rarity', 'on');
    // Family off: the shift is on the tiers-v2 grade (EPIC - 1).
    assert.equal(dictionary.getWordTier('etaerios', D), 'RARE');
    daySwitch.setOverride('family_tiers', 'on');
    // Family on: the base is LEGENDARY, which loses at most one tier.
    assert.equal(dictionary.getWordTier('etaerios', D), 'EPIC');
    assert.equal(dictionary.getWordTier('gusles', D), 'EPIC', 'a LEGENDARY base loses at most one');
    assert.equal(dictionary.getWordTier('zoeae', D), 'UNCOMMON', 'family RARE, then one down');
    assert.deepEqual(dictionary.getWordLive('etaerios', D), { base: 'LEGENDARY', tier: 'EPIC', delta: -1, trend: 'down' });
    // The table builder sees the base of the day it builds for.
    const dict = { tierOf: (w) => dictionary.baseWordTier(w, D), words: () => ['etaerios'] };
    const res = lr.computeAdjustments({ activeDays: [{ age: 0, accounts: 100, events: 9000 }], wordDays: [{ word: 'etaerios', age: 0, accounts: 60, plays: 60 }] }, null, dict);
    assert.deepEqual([res.movers[0].base, res.movers[0].delta], ['LEGENDARY', -1]);
  } finally {
    lr.deactivate();
    daySwitch.resetForTests();
    dictionary.setFamilyTiersProvider(null);
  }
  // Everything off again: base grades.
  assert.equal(dictionary.getWordTier('etaerios', D), 'EPIC');
});

// ── 2. Admin word tiers ──────────────────────────────────────────────────────
test('admin words: the suggested tier, and added words play at the chosen tier', () => {
  assert.deepEqual(dictionary.suggestTier('etaerio'), { tier: 'LEGENDARY', source: 'dictionary', base: null });
  assert.deepEqual(dictionary.suggestTier('etaerioed'), { tier: 'LEGENDARY', source: 'family', base: 'etaerio' });
  assert.deepEqual(dictionary.suggestTier('happilyed'), { tier: 'COMMON', source: 'family', base: 'happily' });
  assert.equal(dictionary.suggestTier('blorptastic'), null, 'not an inflection of a known word: no suggestion');
  assert.equal(dictionary.suggestTier('qzvbxk'), null);
  assert.equal(dictionary.tierForZipf(6), 'COMMON');
  assert.equal(dictionary.tierForZipf(1), 'EPIC');
  const w = 'qzvbxkal';
  try {
    assert.equal(dictionary.isBaseWord(w), false);
    dictionary.applyWordOverride(w, 'add', 'RARE');
    assert.equal(dictionary.validWords.has(w), true);
    assert.equal(dictionary.getWordTier(w), 'RARE');
    dictionary.applyWordOverride(w, 'add', 'LEGENDARY');
    assert.equal(dictionary.getWordTier(w), 'LEGENDARY');
    assert.deepEqual(dictionary.adminAddedWords().find(a => a.word === w), { word: w, tier: 'LEGENDARY', valid: true });
    // An old stored add with no tier keeps the tier it already has.
    dictionary.applyWordOverride(w, 'add');
    assert.equal(dictionary.getWordTier(w), 'LEGENDARY');
  } finally {
    dictionary.applyWordOverride(w, 'clear');
  }
  // An add stored before batch 96 (no tier) plays as it did: UNCOMMON at rarity 0.40.
  try {
    dictionary.applyWordOverride(w, 'add', null);
    assert.equal(dictionary.getWordTier(w), 'UNCOMMON');
    assert.equal(dictionary.rarityScore(w), 0.40);
  } finally {
    dictionary.applyWordOverride(w, 'clear');
  }
  assert.equal(dictionary.validWords.has(w), false);
  assert.equal(dictionary.adminAddedWords().some(a => a.word === w), false);
  assert.equal(dictionary.getWordTier(w), 'LEGENDARY', 'gone: grades alien like any non-word');
});

// ── 3. Example words ─────────────────────────────────────────────────────────
test('examples: never a crude word, and ordinary words first', () => {
  for (const w of ['slutchiest', 'sluttish', 'fucking', 'shitfaced', 'penis', 'cocaine', 'orgasm', 'rape', 'nigger', 'faggot']) {
    assert.equal(dictionary.isExampleSafe(w), false, w);
    assert.equal(dictionary.validWords.has(w) || dictionary.removedWords.has(w), true, w + ' is still a word');
  }
  for (const w of ['class', 'grape', 'therapist', 'sturdy', 'swank', 'scannable', 'peacock', 'cucumber']) assert.equal(dictionary.isExampleSafe(w), true, w);
  const bad = (w) => w && !dictionary.isExampleSafe(w);
  for (const p of ['hi', 'ut', 'sl', 'lut', 'sex', 'ape', 'cum', 'nis', 'oca']) {
    for (let i = 0; i < 150; i++) assert.equal(bad(dictionary.exampleWordFor(p)), false, p);
    for (const k of dictionary.killerAnswersFor(p)) assert.equal(bad(k.word), false, p + ' killer ' + k.word);
  }
  // Blocklist slurs match exact words only; roots match the start of a word only.
  for (const w of ['squawk', 'snigger', 'niggle', 'charlotte', 'retardant', 'retardation', 'angiosperm', 'asexual', 'pussycat', 'pussyfoot', 'haboob', 'aspics', 'monazite', 'inspissate', 'swanker', 'malingeries']) {
    assert.equal(dictionary.isExampleSafe(w), true, w);
  }
  // A prompt only listed words answer still gets an example, never a slur.
  const e = dictionary.exampleWordFor('slutc');
  assert.ok(e && e.includes('slutc') && !dictionary.exampleSlurs.has(e));
  // Every playable prompt keeps an example; count the ones that need the fallback.
  const safeSubs = new Set();
  for (const w of dictionary.validWords) {
    if (w.length < 3 || dictionary.noExampleWords.has(w)) continue;
    for (let L = 2; L <= 4; L++) for (let i = 0; i + L <= w.length; i++) safeSubs.add(w.slice(i, i + L));
  }
  const fallback = [];
  for (const L of [2, 3, 4]) for (const p of dictionary.playablePrompts[L]) if (!safeSubs.has(p)) fallback.push(p);
  assert.ok(fallback.length <= 10, 'fallback prompts: ' + fallback.join(' '));
  for (const p of fallback) { const w = dictionary.exampleWordFor(p); assert.ok(w && !dictionary.exampleSlurs.has(w), p); assert.ok(dictionary.killerAnswersFor(p).length > 0, p); }
  // Ordinary first: examples for HI are mostly short and low tier.
  const picks = Array.from({ length: 200 }, () => dictionary.exampleWordFor('hi'));
  const tierIdx = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
  const avg = picks.reduce((a, w) => a + tierIdx[dictionary.getWordTier(w)], 0) / picks.length;
  assert.ok(avg < 1.5, 'average tier ' + avg);
  // It Was Right There never offers one either.
  rightThere.buildNow();
  for (const p of ['sl', 'lut', 'nis', 'oca', 'ape', 'hi']) {
    const c = rightThere.candidatesFor(p);
    for (const w of [...c.plain, ...c.plural, ...c.odd, ...c.any]) assert.equal(bad(w), false, p + ': ' + w);
  }
});

// ── 4. Daily chart v2 ────────────────────────────────────────────────────────
test('daily chart: fixed axis from the last 14 days, bins, the line, hidden under 20 players', async () => {
  assert.equal(chart.axisMaxFrom([]), 100);
  assert.equal(chart.axisMaxFrom([40]), 100);
  assert.equal(chart.axisMaxFrom([301, 120]), 400);
  assert.equal(chart.axisMaxFrom([300]), 300);
  const few = chart.buildChart([0, 10, 20, 30, 900], 0, 400);
  assert.equal(few.bins, null, 'under 20 players: no chart');
  assert.equal(few.players, 5);
  const scores = [];
  for (let i = 0; i < 30; i++) scores.push(i * 5); // 0..145
  scores.push(1000, 2000); // over the axis: the last bar
  const c = chart.buildChart(scores, 0, 400);
  assert.equal(c.bins.length, 20);
  assert.equal(c.width, 20);
  assert.equal(c.bins.reduce((a, b) => a + b, 0), 32);
  assert.equal(c.bins[19], 2);
  assert.equal(c.you, 0);
  // 32 players; more than 16 are under 80 (0..75 is 16 runs, so 80 is not enough; 100 is).
  assert.equal(c.under, 100);
  const top = chart.buildChart(Array(25).fill(5000), 5000, 100);
  assert.deepEqual([top.under, top.over, top.you], [null, 95, 19]);
  // The axis is read once per day and cached; a failed read is not cached.
  let reads = 0, fail = true;
  const axis = chart.createAxis({ async getDailyTopScores(from, to) { reads++; if (fail) throw new Error('down'); assert.deepEqual([from, to], [20291218, 20300101]); return [{ date_int: 20291220, top: 512 }]; } });
  await assert.rejects(axis(20300101));
  fail = false;
  assert.equal(await axis(20300101), 600);
  assert.equal(await axis(20300101), 600);
  assert.equal(reads, 2);
});

// The HTTP side with no database: the old payload is unchanged without the switch.
function startServer(port, features) {
  const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), DATABASE_URL: '', BP_FEATURES: features }, stdio: 'ignore' });
  return srv;
}
async function waitUp(url) {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(url + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
}
const jpost = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

test('daily chart over HTTP: curve2 only with the switch, chart after 20 players', async () => {
  const p1 = 8960 + Math.floor(Math.random() * 20), p2 = p1 + 30;
  const on = startServer(p1, 'daily_chart_v2=on'), off = startServer(p2, '');
  try {
    const U1 = 'http://localhost:' + p1, U2 = 'http://localhost:' + p2;
    await Promise.all([waitUp(U1), waitUp(U2)]);
    const finish = async (U, i) => {
      const dev = 'b96-' + crypto.randomBytes(4).toString('hex') + '-' + i;
      const s = await jpost(U + '/daily/start', { name: 'P' + i, deviceId: dev });
      await jpost(U + '/daily/submit', { sessionId: s.sessionId, promptIndex: 0, timeout: true });
      return { id: s.sessionId, dev };
    };
    const ins = async (U, r) => (await fetch(U + '/daily/insights?id=' + r.id + '&dev=' + r.dev)).json();
    const a = await finish(U1, 0);
    const first = await ins(U1, a);
    assert.equal(first.curve2.players, 1);
    assert.equal(first.curve2.bins, null);
    assert.equal(first.curve2.max, 100, 'no history in memory: the 100 floor');
    const b = await finish(U2, 0);
    const plain = await ins(U2, b);
    assert.deepEqual(Object.keys(plain).sort(), ['curve', 'date', 'mine', 'players', 'rounds']);
    for (let i = 1; i < 20; i++) await finish(U1, i);
    const later = await ins(U1, a);
    assert.equal(later.curve2.players, 20);
    assert.equal(later.curve2.bins.length, 20);
    assert.equal(later.curve2.bins[0], 20);
    assert.equal(later.curve2.under, 5);
    assert.ok(later.curve, 'the old curve is still sent');
  } finally {
    on.kill(); off.kill();
  }
});

// ── Admin routes (Postgres) ──────────────────────────────────────────────────
const skip = DB ? false : 'needs TEST_DATABASE_URL';
const APORT = 9200 + Math.floor(Math.random() * 300);
const AURL = 'http://localhost:' + APORT;
const SECRET = 'b96-secret';
const RUN = crypto.randomBytes(3).toString('hex').replace(/[0-9]/g, c => 'abcdefghij'[c]);
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('base64url'); }
async function call(uid, u, body) {
  const r = await fetch(AURL + u, { method: body ? 'POST' : 'GET', headers: { ...(uid ? { cookie: cookie(uid) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}
let admin, db;
const W1 = 'qzb' + RUN + 'aa', W2 = 'qzb' + RUN + 'bb';
before(async () => {
  if (skip) return;
  admin = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(APORT), DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_FEATURES: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  admin.log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start\n' + admin.log)), 30000);
    const on = d => { admin.log += d; if (admin.log.includes('persistence: postgres')) { clearTimeout(t); resolve(); } };
    admin.stdout.on('data', on); admin.stderr.on('data', on);
  });
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
});
after(async () => {
  if (db) {
    await db.query(`DELETE FROM word_overrides WHERE word IN ($1, $2)`, [W1, W2]);
    await db.query(`DELETE FROM feedback WHERE word IN ($1, $2)`, [W1, W2]);
    await db.query(`DELETE FROM day_switches`);
    await db.end();
  }
  if (admin) admin.kill();
});

test('boot: with both switches off nothing waits (Daily start answers at once after boot)', { skip }, async () => {
  const port = APORT + 1;
  const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), DATABASE_URL: DB, SESSION_SECRET: SECRET, BP_FEATURES: '', BP_LIVE_RARITY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let log = '';
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no listen\n' + log)), 30000);
      const on = d => { log += d; if (log.includes('Server running')) { clearTimeout(t); resolve(); } };
      srv.stdout.on('data', on); srv.stderr.on('data', on);
    });
    const t0 = Date.now();
    const r = await fetch('http://localhost:' + port + '/daily/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Boot', deviceId: 'b96boot' + RUN }) });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t0 < 1500, 'took ' + (Date.now() - t0) + ' ms');
  } finally { srv.kill(); }
});

test('admin: day switches are Off/On only, pending until the next UTC midnight', { skip }, async () => {
  const list = (await call(1, '/admin/api/features')).body.features;
  const fam = list.find(f => f.name === 'family_tiers');
  assert.deepEqual([fam.day, fam.state, fam.pending], [true, 'off', null]);
  assert.ok(list.find(f => f.name === 'living_rarity').day);
  assert.equal((await call(1, '/admin/api/feature', { name: 'family_tiers', state: 'preview' })).status, 400);
  assert.equal((await call(2, '/admin/api/feature', { name: 'family_tiers', state: 'on' })).status, 403);
  const r = await call(1, '/admin/api/feature', { name: 'family_tiers', state: 'on' });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'off', 'today is unchanged');
  assert.equal(r.body.pending.state, 'on');
  const row = (await db.query(`SELECT state, prev_state, effective_date FROM day_switches WHERE name = 'family_tiers'`)).rows[0];
  assert.deepEqual([row.state, row.prev_state], ['on', 'off']);
  assert.equal(row.effective_date, r.body.pending.from);
  // Not in any player's feature list, and nothing changes in today's grades.
  assert.equal('family_tiers' in (await call(null, '/features')).body.features, false);
  const again = (await call(1, '/admin/api/features')).body.features.find(f => f.name === 'family_tiers');
  assert.deepEqual([again.state, again.pending.state], ['off', 'on']);
  // Cancel.
  const c = await call(1, '/admin/api/feature', { name: 'family_tiers', state: 'off' });
  assert.deepEqual([c.body.state, c.body.pending], ['off', null]);
});

test('admin: approving a new word needs a tier, which is stored and editable with undo', { skip }, async () => {
  const fb = await db.query(`INSERT INTO feedback (device_id, text, kind, word) VALUES ('b96', '', 'word_add', $1) RETURNING id`, [W1]);
  const id = Number(fb.rows[0].id);
  const list = (await call(1, '/admin/api/feedback')).body;
  const row = list.feedback.find(f => f.id == id);
  assert.equal(row.needs_tier, true);
  assert.equal(row.suggest, null, 'unknown word: no pre-selection');
  assert.equal((await call(1, '/admin/api/action', { action: 'word_decision', id, approve: true })).status, 400);
  assert.equal((await call(1, '/admin/api/action', { action: 'word_decision', id, approve: true, tier: 'MYTHIC' })).status, 400);
  assert.equal((await call(1, '/admin/api/action', { action: 'word_decision', id, approve: true, tier: 'EPIC' })).status, 200);
  let o = (await db.query(`SELECT action, tier, prev_tier FROM word_overrides WHERE word = $1`, [W1])).rows[0];
  assert.deepEqual([o.action, o.tier, o.prev_tier], ['add', 'EPIC', null]);
  let added = (await call(1, '/admin/api/feedback')).body.added.find(a => a.word === W1);
  assert.equal(added.tier, 'EPIC');
  // Change the tier, then undo the change.
  assert.equal((await call(1, '/admin/api/word', { word: W1, change: 'add', tier: 'COMMON' })).status, 200);
  o = (await db.query(`SELECT tier, prev_tier FROM word_overrides WHERE word = $1`, [W1])).rows[0];
  assert.deepEqual([o.tier, o.prev_tier], ['COMMON', 'EPIC']);
  added = (await call(1, '/admin/api/feedback')).body.added.find(a => a.word === W1);
  assert.deepEqual([added.tier, added.prev_tier], ['COMMON', 'EPIC']);
  assert.equal((await call(1, '/admin/api/word', { word: W1, change: 'add', tier: 'EPIC' })).status, 200);
  assert.equal((await db.query(`SELECT tier FROM word_overrides WHERE word = $1`, [W1])).rows[0].tier, 'EPIC');
  // Saving the same tier again keeps prev_tier (undo still works).
  assert.equal((await call(1, '/admin/api/word', { word: W1, change: 'add', tier: 'EPIC' })).status, 200);
  assert.equal((await db.query(`SELECT prev_tier FROM word_overrides WHERE word = $1`, [W1])).rows[0].prev_tier, 'COMMON');
  // The manual form also needs a tier for a new word; a base word needs none.
  assert.equal((await call(1, '/admin/api/word', { word: W2, change: 'add' })).status, 400);
  assert.equal((await call(1, '/admin/api/word', { word: 'happily', change: 'remove' })).status, 200);
  assert.equal((await call(1, '/admin/api/word', { word: 'happily', change: 'add' })).status, 200);
  assert.equal((await call(1, '/admin/api/word', { word: 'happily', change: 'clear' })).status, 200);
  // Remove the added word.
  assert.equal((await call(1, '/admin/api/word', { word: W1, change: 'clear' })).status, 200);
  assert.equal((await call(1, '/admin/api/feedback')).body.added.some(a => a.word === W1), false);
});
