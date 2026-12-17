// Batch 81: living rarity simulation. Seeds synthetic word_events with a
// realistic skew into a SCRATCH database, runs the real snapshot rebuild, and
// prints the top movers so the thresholds can be judged.
//
//   SIM_DATABASE_URL=postgres://user:pw@localhost/scratch node scripts/simulate-live-rarity.js [players] [seed] [--keep]
//
// Safety: it refuses to run if the database holds any word_events that this
// script did not write (game ids starting "sim81-"), and it only ever deletes
// its own rows. Never point it at the live database.
const SIM = process.env.SIM_DATABASE_URL;
if (!SIM) { console.error('set SIM_DATABASE_URL to a scratch database'); process.exit(1); }
process.env.DATABASE_URL = SIM;
const { Pool } = require('pg');
const dictionary = require('../dictionary');
const storage = require('../storage');
const liveRarity = require('../live-rarity');

const PLAYERS = Math.max(1, Number(process.argv[2]) || 300);
let seed = Number(process.argv[3]) || 81;
function rnd() { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
function gauss() { return Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()); }

// Words a slice of the community "knows" and plays whenever the prompt allows:
// the show-off long words and the famous oddities.
const MEME = ['antidisestablishmentarianism', 'zyzzyva', 'floccinaucinihilipilification', 'syzygy', 'quizzical', 'onomatopoeia',
  'sesquipedalian', 'pneumonia', 'rhythm', 'jazz', 'xylophone', 'queue', 'borborygmus', 'defenestrate', 'lackadaisical'].filter(w => dictionary.validWords.has(w));

// prompt -> { words, cum } where the pick weight falls steeply with base rarity
// (people mostly play words they know) and mildly with length.
const index = new Map(); // every 2 and 3 letter piece -> the words containing it
for (const w of dictionary.validWords) {
  if (w.length < 3) continue;
  const seen = new Set();
  for (let len = 2; len <= 3; len++) for (let k = 0; k + len <= w.length; k++) {
    const sub = w.substr(k, len);
    if (seen.has(sub)) continue;
    seen.add(sub);
    let list = index.get(sub); if (!list) index.set(sub, list = []);
    list.push(w);
  }
}
const candCache = new Map();
function candidates(prompt) {
  let c = candCache.get(prompt);
  if (c) return c;
  const words = index.get(prompt) || [], cum = [];
  let total = 0;
  for (const w of words) {
    total += Math.exp(-13 * dictionary.rarityScore(w)) / (1 + Math.max(0, w.length - 5) * 0.35);
    cum.push(total);
  }
  c = { words, cum, total };
  candCache.set(prompt, c);
  return c;
}
function pick(c) {
  const x = rnd() * c.total;
  let lo = 0, hi = c.cum.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (c.cum[m] < x) lo = m + 1; else hi = m; }
  return c.words[lo];
}
// Prompts come from the game's own generator (2 and 3 letters, half and half).
function nextPrompt() {
  const saved = Math.random; Math.random = rnd;
  try { return dictionary.generatePrompt(rnd() < 0.5 ? 2 : 3); } finally { Math.random = saved; }
}

(async () => {
  const pool = new Pool({ connectionString: SIM });
  await storage.init();
  const foreign = await pool.query(`SELECT COUNT(*)::int n FROM word_events WHERE game_id NOT LIKE 'sim81-%'`);
  if (foreign.rows[0].n > 0) { console.error(`refusing: this database has ${foreign.rows[0].n} word_events not written by the simulation`); process.exit(1); }
  await pool.query(`DELETE FROM word_events WHERE game_id LIKE 'sim81-%'`);

  const today = liveRarity.todayInt(), target = liveRarity.addDays(today, 1);
  const cutoff = liveRarity.cutoffFor(target).getTime(); // start of today, UTC
  const rows = [];
  let memePlays = 0;
  for (let p = 0; p < PLAYERS; p++) {
    const isAccount = rnd() < 0.3;
    const nWords = Math.max(3, Math.round(Math.exp(Math.log(90) + 1.1 * gauss()))); // median ~90 words, long tail
    const lastAgeDays = Math.pow(rnd(), 1.6) * 88;         // most players were here recently
    const spanDays = Math.min(88 - lastAgeDays, rnd() * 30); // and played over a few weeks
    const knowsMemes = rnd() < 0.25;
    const used = new Set();
    for (let i = 0; i < nWords; i++) {
      const prompt = nextPrompt();
      let word = null;
      if (knowsMemes && rnd() < 0.5) {
        const m = MEME.filter(w => w.includes(prompt));
        if (m.length) { word = m[Math.floor(rnd() * m.length)]; memePlays++; }
      }
      if (!word) { const c = candidates(prompt); if (!c.words.length) continue; word = pick(c); }
      if (used.has(word) && rnd() < 0.7) continue;
      used.add(word);
      const at = new Date(cutoff - (lastAgeDays + rnd() * spanDays) * 86400000 - 1000);
      const tier = dictionary.baseWordTier(word);
      rows.push(['multiplayer', isAccount ? null : 'simdev-' + p, isAccount ? 900000 + p : null, 'sim81-' + p + '-' + (i >> 4), i, word, tier, dictionary.getWordScore(word), 2000, prompt, at.toISOString()]);
    }
  }
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000), params = [], values = [];
    chunk.forEach((r, j) => { params.push('(' + r.map((_, k) => '$' + (j * 11 + k + 1)).join(',') + ')'); values.push(...r); });
    await pool.query(`INSERT INTO word_events (mode, device_id, user_id, game_id, round, word, tier, points, ms, prompt, played_at) VALUES ${params.join(',')}`, values);
  }

  // The real rebuild path: aggregate in Postgres, compute, store, load.
  await pool.query(`DELETE FROM live_rarity_words WHERE date_int = $1`, [target]);
  await pool.query(`DELETE FROM live_rarity_days WHERE date_int = $1`, [target]);
  const t0 = Date.now();
  const snap = await liveRarity.ensureSnapshot(storage, target, null, { allowPast: true });
  const ms = Date.now() - t0;
  const m = snap.meta;
  const distinct = new Set(rows.map(r => r[5])).size;
  console.log(`\n=== ${PLAYERS} simulated players, ${rows.length} words played (${distinct} distinct), ${memePlays} of them show-off plays ===`);
  console.log(`qualified players ${m.activePlayers} (decayed ${m.activeWeighted}), words counted ${m.events}, rebuild took ${ms}ms`);
  if (m.gated) console.log(`NO CHANGES: ${m.reason} (needs ${m.params.minActivePlayers} players and ${m.params.minEvents} words)`);
  else console.log(`${m.down} words down, ${m.up} words fresh`);
  const down = snap.rows.filter(r => r.delta < 0), up = snap.rows.filter(r => r.delta > 0);
  const line = r => `  ${r.word.padEnd(30)} ${r.base.padEnd(9)} -> ${r.live.padEnd(9)} players ${String(r.players).padStart(4)}  plays ${String(r.plays).padStart(5)}  share ${(r.share * 100).toFixed(1).padStart(5)}%` + (r.expected != null ? `  expected ${r.expected}` : '') + `  score ${dictionary.getWordScore(r.word)} -> ${dictionary.getWordScore(r.word, target)}`;
  liveRarity.activate();
  if (down.length) { console.log('Top movers down:'); down.slice(0, 25).forEach(r => console.log(line(r))); }
  if (up.length) {
    console.log('Top fresh words (up one):'); up.slice(0, 20).forEach(r => console.log(line(r)));
    const byTier = {}; up.forEach(r => { byTier[r.base] = (byTier[r.base] || 0) + 1; });
    console.log('  fresh by base tier:', JSON.stringify(byTier));
  }
  const byMove = {}; down.forEach(r => { const k = r.base + '->' + r.live; byMove[k] = (byMove[k] || 0) + 1; });
  if (down.length) console.log('  down by move:', JSON.stringify(byMove));
  // The synthetic rows are removed again unless --keep is passed (handy for looking at the admin page).
  if (!process.argv.includes('--keep')) await pool.query(`DELETE FROM word_events WHERE game_id LIKE 'sim81-%'`);
  await pool.end();
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
