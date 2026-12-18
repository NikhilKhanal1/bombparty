// ── It Was Right There (batch 94) ────────────────────────────────────────────
// After a player's fuse runs out, the server may show that one player a word
// that would have worked. Usually the most ordinary one: a COMMON word of 4 to 7
// letters, the most used in real text (data/wordfreq-en.txt, Zipf scale), then
// shorter, then alphabetical. A plural whose singular is also a word waits behind
// the base forms. About one time in six, the rarest long word instead, as a joke.
// The one-in-six choice is seeded from the game id and the turn number, so it is
// the same every time for the same turn and has no effect on the game.
// LEGENDARY words are never shown: the game does not give those away.
//
// Nothing here scans the dictionary per prompt. A small index (prompt -> a few
// candidates) is built once, in the background after boot, in slices of a few
// milliseconds. Until it is ready pick() returns null and no line is shown.
const fs = require('fs');
const path = require('path');
const { validWords, baseWordTier, baseRarityScore, noExampleWords } = require('./dictionary');

const KEEP_PLAIN = 40, KEEP_PLURAL = 6, KEEP_ODD = 6, KEEP_ANY = 5;
const SLICE_MS = 3;
const plainIdx = new Map();  // prompt -> ordinary words, best first
const pluralIdx = new Map(); // prompt -> ordinary plurals of a shorter word (used only when plainIdx has nothing left)
const oddIdx = new Map();    // prompt -> rarest long words, rarest first
const anyIdx = new Map();    // prompt -> the most used showable words of any tier or length, when the ordinary ones run out
let ready = false;

function addWord(idx, w, cap, unless) {
  for (let len = 2; len <= 4; len++) {
    for (let i = 0; i + len <= w.length; i++) {
      const s = w.slice(i, i + len);
      if (unless && unless.has(s)) continue;
      let a = idx.get(s);
      if (!a) idx.set(s, a = []);
      if (a.length < cap && a[a.length - 1] !== w) a.push(w);
    }
  }
}
function isPlural(w) {
  if (!w.endsWith('s') || w.endsWith('ss')) return false;
  const a = w.slice(0, -1);
  if (a.length >= 3 && validWords.has(a)) return true;
  if (w.endsWith('es')) { const b = w.slice(0, -2); if (b.length >= 3 && validWords.has(b)) return true; }
  return false;
}
// The build, as a generator that yields often so the driver can stop between slices.
function* build() {
  const zipf = new Map();
  const lines = fs.readFileSync(path.join(__dirname, 'data', 'wordfreq-en.txt'), 'utf8').split('\n');
  yield;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l && l[0] !== '#') { const t = l.indexOf('\t'); if (t > 0) zipf.set(l.slice(0, t), parseFloat(l.slice(t + 1)) || 0); }
    if (i % 4000 === 0) yield;
  }
  // Sort the words into buckets (no big sorts): ordinary ones by use, long rare ones by rarity.
  const plain = [];
  const oddBuckets = [], anyBuckets = [];
  let n = 0;
  for (const w of validWords) {
    if (++n % 2000 === 0) yield;
    if (w.length < 3) continue;
    const tier = baseWordTier(w);
    if (tier === 'LEGENDARY') continue;
    if (noExampleWords.has(w)) continue; // batch 96: crude words are never shown as examples
    const z = zipf.get(w) || 0;
    // Ordinary means measured: a word that is COMMON only by inheritance (no corpus count) is not offered as one.
    if (tier === 'COMMON' && z > 0 && w.length >= 4 && w.length <= 7) { plain.push([w, z]); continue; }
    if (tier === 'EPIC' && w.length >= 9 && w.length <= 14) {
      const b = Math.min(1000, Math.max(0, Math.round(baseRarityScore(w) * 1000)));
      (oddBuckets[b] || (oddBuckets[b] = [])).push(w);
    }
    if (z > 0) { const b = Math.min(800, Math.round(z * 100)); (anyBuckets[b] || (anyBuckets[b] = [])).push(w); }
  }
  plain.sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1)); // about 9,000 words
  yield;
  n = 0;
  for (const [w] of plain) {
    if (isPlural(w)) addWord(pluralIdx, w, KEEP_PLURAL); else addWord(plainIdx, w, KEEP_PLAIN);
    if (++n % 500 === 0) yield;
  }
  for (let b = oddBuckets.length - 1; b >= 0; b--) {
    for (const w of oddBuckets[b] || []) { addWord(oddIdx, w, KEEP_ODD); if (++n % 300 === 0) yield; }
  }
  for (let b = anyBuckets.length - 1; b >= 0; b--) {
    for (const w of anyBuckets[b] || []) { addWord(anyIdx, w, KEEP_ANY); if (++n % 300 === 0) yield; }
  }
  ready = true;
}
let job = build();
function step() {
  if (!job) return;
  const end = Date.now() + SLICE_MS;
  try {
    do { if (job.next().done) { job = null; return; } } while (Date.now() < end);
  } catch (err) { job = null; console.error('right-there index failed:', err.message); return; }
  setImmediate(step);
}
setImmediate(step);
// Finish the index at once (tests, scripts). The server never calls this.
function buildNow() { while (job) { if (job.next().done) job = null; } return true; }
function isReady() { return ready; }

const NONE = [];
function candidatesFor(prompt) {
  const p = String(prompt || '').toLowerCase();
  return { plain: plainIdx.get(p) || NONE, plural: pluralIdx.get(p) || NONE, odd: oddIdx.get(p) || NONE, any: anyIdx.get(p) || NONE };
}

// FNV-1a over "gameId:turn".
function seedOf(gameId, turn) {
  const s = String(gameId) + ':' + String(turn);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function isObviousTurn(gameId, turn) { return seedOf(gameId, turn) % 6 === 0; }

// { word, obvious } or null when nothing unplayed is left to show (or the index
// is still being built). avoid: an optional prompt the shown word must not answer
// (the prompt now in play, so the line can never hand out a live answer).
function pick(prompt, usedWords, gameId, turn, avoid) {
  if (!ready) return null;
  const p = String(prompt || '').toLowerCase();
  if (p.length < 2 || p.length > 4) return null;
  const no = avoid ? String(avoid).toLowerCase() : '';
  const free = list => list.find(w => validWords.has(w) && !(usedWords && usedWords.has(w)) && !(no && w.includes(no)));
  if (isObviousTurn(gameId, turn)) {
    const w = free(oddIdx.get(p) || NONE);
    if (w) return { word: w, obvious: true };
  }
  const w = free(plainIdx.get(p) || NONE) || free(pluralIdx.get(p) || NONE) || free(anyIdx.get(p) || NONE);
  return w ? { word: w, obvious: false } : null;
}

module.exports = { pick, isObviousTurn, candidatesFor, buildNow, isReady };
