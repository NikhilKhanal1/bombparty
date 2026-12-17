// ── Living rarity (batch 81) ─────────────────────────────────────────────────
// A word's base grade is still the frequency-corpus tier from tiers-v2.txt.
// This module lets real play nudge that grade inside tight bounds:
//   - a word many different players keep playing drifts DOWN (at most 2 tiers)
//   - a word that had plenty of chances but nobody plays drifts UP (at most 1,
//     never into LEGENDARY) and is called "fresh"
// Everything is computed once per UTC day into a stored snapshot. The table for
// day D is built from plays before the start of day D-1, so it is finished and
// stored hours before D begins and never changes during D: everyone who plays
// the same Daily is scored with the same table. Stored points are never
// rescored. Off unless BP_LIVE_RARITY is set, and off without a database.
//
// The math (computeAdjustments) is pure and has no database or clock in it.
const dictionary = require('./dictionary');

const TIERS = ['COMMON', 'UNCOMMON', 'RARE', 'EPIC', 'LEGENDARY'];
const TIER_INDEX = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };

const DEFAULTS = Object.freeze({
  windowDays: 90,        // only plays from the last 90 days count
  halfLifeDays: 30,      // a player's play of a word counts half as much every 30 days
  // Whole-game gates: below these nothing moves at all.
  minActivePlayers: 40,  // qualified players in the window
  minEvents: 3000,       // accepted words by qualified players in the window
  minGuestWords: 20,     // a guest device counts only after this many accepted words (accounts always count)
  // Down: share = decayed distinct players of the word / decayed active players.
  down1Share: 0.04, down1MinPlayers: 8,
  down2Share: 0.10, down2MinPlayers: 20,
  // Up ("fresh"): the word had chances (prompts it could answer were answered by
  // many players) but almost nobody played it, judged against words of the same
  // base tier and similar length.
  upMinExpected: 6,        // similar words with the same chances drew at least this many players
  upMaxRatio: 0.05,        // and this word drew at most 5% of that
  upMinBucketPlayers: 25,  // evidence needed in the tier/length group before it can judge anything
  upQuota: 0.01,           // at most 1% of a tier can be fresh at once (highest expected first); 0 turns fresh off
  upMaxLiveTier: 'EPIC',   // fresh never produces a LEGENDARY
});

// Optional tuning without a deploy: BP_LIVE_RARITY_PARAMS='{"upQuota":0}'. Only
// known numeric settings are read; anything else is ignored.
function envParams() {
  const out = {};
  try {
    const o = JSON.parse(process.env.BP_LIVE_RARITY_PARAMS || '{}');
    for (const k of Object.keys(o || {})) if (typeof DEFAULTS[k] === 'number' && Number.isFinite(o[k]) && o[k] >= 0) out[k] = o[k];
  } catch (_) { /* bad JSON: defaults */ }
  return out;
}
function enabled() { return /^(1|true|on|yes)$/i.test(String(process.env.BP_LIVE_RARITY || '')); }

// ── Date helpers (UTC day integers, YYYYMMDD) ────────────────────────────────
function dateIntOf(d) { return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); }
function dateOfInt(n) { return new Date(Date.UTC(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100)); }
function addDays(dateInt, k) { return dateIntOf(new Date(dateOfInt(dateInt).getTime() + k * 86400000)); }
let _dayNo = -1, _dayInt = 0;
function todayInt(now = Date.now()) {
  const dn = Math.floor(now / 86400000);
  if (dn !== _dayNo) { _dayNo = dn; _dayInt = dateIntOf(new Date(now)); }
  return _dayInt;
}
// The table for day D only reads plays before the start of day D-1.
function cutoffFor(dateInt) { return new Date(dateOfInt(dateInt).getTime() - 86400000); }

// ── The math ─────────────────────────────────────────────────────────────────
function decayWeight(ageDays, halfLifeDays) { return Math.pow(0.5, Math.max(0, ageDays) / halfLifeDays); }
function lengthBucket(len) { return len <= 5 ? 'S' : len <= 8 ? 'M' : len <= 11 ? 'L' : 'XL'; }

const defaultDict = {
  // Base tier of a playable word, or null for anything not currently playable.
  tierOf: (w) => (dictionary.validWords.has(w) && w.length >= 3 ? dictionary.baseWordTier(w) : null),
  words: () => dictionary.validWords,
};

// Input (all counts are DISTINCT QUALIFIED PLAYERS, bucketed by how many whole
// days before the cutoff that player last did the thing):
//   activeDays: [{ age, players, events }]   last play of anything
//   wordDays:   [{ word, age, players, plays }]  last play of that word
//   promptDays: [{ prompt, age, players }]   last accepted answer to that prompt
// A generator so the big dictionary pass can give the event loop room; drain it
// with computeAdjustments (sync) or computeAdjustmentsAsync.
function* computeSteps(input, params, dict) {
  const P = { ...DEFAULTS, ...(params || {}) };
  const D = dict || defaultDict;
  const wt = (age) => (age >= P.windowDays ? 0 : decayWeight(age, P.halfLifeDays));

  let activePlayers = 0, activeWeighted = 0, events = 0;
  for (const r of input.activeDays || []) {
    if (r.age >= P.windowDays) continue;
    activePlayers += r.players; activeWeighted += r.players * wt(r.age); events += (r.events || 0);
  }
  const stats = { activePlayers, activeWeighted: Math.round(activeWeighted * 100) / 100, events };
  const out = (gated, reason, movers) => ({ gated, reason, stats, movers, params: P });
  if (activePlayers < P.minActivePlayers) return out(true, 'not enough active players', []);
  if (events < P.minEvents) return out(true, 'not enough words played', []);
  if (!(activeWeighted > 0)) return out(true, 'no recent play', []);

  // Per-word totals.
  const words = new Map(); // word -> { n (distinct players), w (decayed), plays }
  for (const r of input.wordDays || []) {
    if (r.age >= P.windowDays) continue;
    let s = words.get(r.word);
    if (!s) words.set(r.word, s = { n: 0, w: 0, plays: 0 });
    s.n += r.players; s.w += r.players * wt(r.age); s.plays += (r.plays || 0);
  }

  const movers = [];
  const round = (x, k) => Math.round(x * k) / k;

  // Down: widely played words.
  for (const [word, s] of words) {
    const base = D.tierOf(word);
    if (!base || base === 'COMMON') continue;
    const share = s.w / activeWeighted;
    let d = 0;
    if (share >= P.down2Share && s.n >= P.down2MinPlayers) d = -2;
    else if (share >= P.down1Share && s.n >= P.down1MinPlayers) d = -1;
    if (!d) continue;
    const live = TIERS[Math.max(0, TIER_INDEX[base] + d)];
    movers.push({ word, delta: TIER_INDEX[live] - TIER_INDEX[base], base, live, players: s.n, plays: s.plays, share: round(share, 10000), expected: null });
  }

  // Up: chances without takers.
  const prompts = new Map(); // prompt -> decayed distinct players who answered it
  for (const r of input.promptDays || []) {
    if (r.age >= P.windowDays || !r.prompt) continue;
    prompts.set(r.prompt, (prompts.get(r.prompt) || 0) + r.players * wt(r.age));
  }
  const maxUp = TIER_INDEX[P.upMaxLiveTier];
  if (prompts.size && P.upQuota > 0) {
    const tierSize = {}, bucket = new Map(), cands = [];
    let i = 0;
    for (const word of D.words()) {
      if ((++i & 2047) === 0) yield;
      const base = D.tierOf(word);
      if (!base) continue;
      tierSize[base] = (tierSize[base] || 0) + 1;
      if (TIER_INDEX[base] + 1 > maxUp) continue;
      // Chances: every distinct 2 to 4 letter piece of the word that was served as a prompt.
      let x = 0;
      const seen = new Set();
      for (let len = 2; len <= 4; len++) {
        for (let k = 0; k + len <= word.length; k++) {
          const sub = word.substr(k, len);
          const pw = prompts.get(sub);
          if (pw && !seen.has(sub)) { seen.add(sub); x += pw; }
        }
      }
      if (!x) continue;
      const s = words.get(word);
      const key = base + ':' + lengthBucket(word.length);
      let b = bucket.get(key);
      if (!b) bucket.set(key, b = { w: 0, x: 0 });
      b.w += s ? s.w : 0; b.x += x;
      cands.push({ word, base, key, x, s });
    }
    const fresh = {};
    for (const c of cands) {
      const b = bucket.get(c.key);
      if (b.w < P.upMinBucketPlayers) continue;
      const expected = c.x * (b.w / b.x);
      if (expected < P.upMinExpected) continue;
      if ((c.s ? c.s.w : 0) > P.upMaxRatio * expected) continue;
      (fresh[c.base] = fresh[c.base] || []).push({ c, expected });
    }
    for (const base of Object.keys(fresh)) {
      const list = fresh[base];
      list.sort((a, b) => (b.expected - a.expected) || (a.c.word < b.c.word ? -1 : a.c.word > b.c.word ? 1 : 0));
      const quota = Math.floor(P.upQuota * (tierSize[base] || 0));
      for (const f of list.slice(0, quota)) {
        const s = f.c.s;
        movers.push({ word: f.c.word, delta: 1, base, live: TIERS[TIER_INDEX[base] + 1], players: s ? s.n : 0, plays: s ? s.plays : 0,
          share: s ? round(s.w / activeWeighted, 10000) : 0, expected: round(f.expected, 100) });
      }
    }
  }
  // Stable order so the same input always stores the same rows.
  movers.sort((a, b) => (a.delta - b.delta) || (a.delta > 0 ? ((b.expected || 0) - (a.expected || 0)) : (b.players - a.players)) || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  return out(false, null, movers);
}
function computeAdjustments(input, params, dict) {
  const it = computeSteps(input, params, dict);
  for (;;) { const r = it.next(); if (r.done) return r.value; }
}
async function computeAdjustmentsAsync(input, params, dict) {
  const it = computeSteps(input, params, dict);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    await new Promise(res => setImmediate(res));
  }
}

// ── In-memory tables ─────────────────────────────────────────────────────────
const tables = new Map(); // dateInt -> Map(word -> delta)
function provider(word, dateInt) {
  if (!tables.size) return 0;
  const t = tables.get(dateInt == null ? todayInt() : dateInt);
  return t ? (t.get(word) || 0) : 0;
}
function activate() { dictionary.setLiveRarityProvider(provider); }
function deactivate() { dictionary.setLiveRarityProvider(null); tables.clear(); }
function setTable(dateInt, rows) {
  const m = new Map();
  for (const r of rows || []) {
    const d = Math.max(-2, Math.min(1, r.delta | 0));
    if (d && typeof r.word === 'string') m.set(r.word, d);
  }
  tables.set(dateInt, m);
  return m;
}
function hasTable(dateInt) { return tables.has(dateInt); }

// ── Snapshot build / load / schedule ─────────────────────────────────────────
async function buildResult(storage, cutoff, params) {
  const P = { ...DEFAULTS, ...envParams(), ...(params || {}) };
  const agg = await storage.liveRarityAggregate({ cutoffIso: cutoff.toISOString(), windowDays: P.windowDays, minGuestWords: P.minGuestWords });
  if (!agg) return null;
  return computeAdjustmentsAsync(agg, P);
}
function metaOf(result, cutoff) {
  return {
    builtAt: new Date().toISOString(), cutoff: cutoff.toISOString(), gated: result.gated, reason: result.reason,
    activePlayers: result.stats.activePlayers, activeWeighted: result.stats.activeWeighted, events: result.stats.events,
    down: result.movers.filter(m => m.delta < 0).length, up: result.movers.filter(m => m.delta > 0).length,
    params: result.params,
  };
}
// Builds and stores the snapshot for dateInt unless one is already stored (the
// first stored snapshot for a day always wins), then loads whatever is stored.
async function ensureSnapshot(storage, dateInt, params) {
  let snap = await storage.loadLiveRaritySnapshot(dateInt);
  if (!snap) {
    const cutoff = cutoffFor(dateInt);
    const result = await buildResult(storage, cutoff, params);
    if (!result) return null;
    await storage.saveLiveRaritySnapshot(dateInt, metaOf(result, cutoff), result.movers);
    snap = await storage.loadLiveRaritySnapshot(dateInt);
  }
  if (snap) setTable(dateInt, snap.rows);
  return snap;
}

let running = false;
async function tick(storage, log) {
  if (running) return;
  running = true;
  try {
    const today = todayInt(), tomorrow = addDays(today, 1);
    if (!tables.has(tomorrow)) {
      const t0 = Date.now();
      const snap = await ensureSnapshot(storage, tomorrow);
      if (snap) log(`living rarity: table for ${tomorrow} ready (${snap.meta.gated ? 'no changes: ' + snap.meta.reason : snap.meta.down + ' down, ' + snap.meta.up + ' fresh'}), took ${Date.now() - t0}ms`);
    }
    for (const k of [...tables.keys()]) if (k < addDays(today, -1)) tables.delete(k);
    await storage.pruneLiveRaritySnapshots(addDays(today, -30));
  } catch (err) {
    console.error('living rarity: tick failed:', err.message);
  } finally {
    running = false;
  }
}
// Called once after storage.init. Today's table is only ever loaded from what
// was stored before today began; if there is none, today plays on base grades.
async function start(storage, opts) {
  const log = (opts && opts.log) || console.log;
  if (!enabled()) return false;
  if (!storage || storage.name !== 'postgres') { log('living rarity: off (no database)'); return false; }
  activate();
  try {
    const today = todayInt();
    for (const d of [today, addDays(today, 1)]) {
      const snap = await storage.loadLiveRaritySnapshot(d);
      if (snap) setTable(d, snap.rows);
    }
    const t = tables.get(today);
    log(`living rarity: on, ${t ? t.size + ' words adjusted today' : 'no stored table for today (base grades until tomorrow)'}`);
  } catch (err) {
    console.error('living rarity: boot load failed:', err.message);
  }
  const envMs = Number(process.env.BP_LIVE_RARITY_BOOT_MS); // test override for the first build delay
  const bootMs = process.env.BP_LIVE_RARITY_BOOT_MS && envMs >= 0 ? envMs : 45 * 1000;
  setTimeout(() => tick(storage, log), bootMs);
  setInterval(() => tick(storage, log), 30 * 60 * 1000);
  return true;
}

// ── Admin view ───────────────────────────────────────────────────────────────
// Today's applied table when the flag is on, plus a dry run from play up to
// now ("what tomorrow's rebuild would do"), cached for ten minutes. The dry
// run works with the flag off, so the numbers can be judged before switching on.
let previewCache = null; // { at, promise }
const PREVIEW_TTL_MS = 10 * 60 * 1000;
function trimMovers(movers) {
  const down = movers.filter(m => m.delta < 0).slice(0, 150);
  const up = movers.filter(m => m.delta > 0).slice(0, 100);
  return { down, up };
}
async function adminView(storage) {
  const today = todayInt();
  let applied = null;
  if (enabled()) {
    const snap = await storage.loadLiveRaritySnapshot(today);
    if (snap) applied = { dateInt: today, meta: snap.meta, ...trimMovers(snap.rows) };
  }
  const now = Date.now();
  if (!previewCache || now - previewCache.at > PREVIEW_TTL_MS) {
    const entry = { at: now, promise: buildResult(storage, new Date(now)).then(r => (r ? { meta: metaOf(r, new Date(now)), ...trimMovers(r.movers) } : null)) };
    entry.promise.catch(() => { if (previewCache === entry) previewCache = null; });
    previewCache = entry;
  }
  return { enabled: enabled(), today, applied, preview: await previewCache.promise, defaults: DEFAULTS };
}

module.exports = {
  DEFAULTS, enabled, start, tick, ensureSnapshot, adminView,
  computeAdjustments, computeAdjustmentsAsync, decayWeight, lengthBucket,
  activate, deactivate, setTable, hasTable,
  todayInt, addDays, cutoffFor, dateIntOf,
};
