// ── It Was Right There (batch 94) ────────────────────────────────────────────
// After a player's fuse runs out, the server may show that one player a word
// that would have worked. Usually the most ordinary one (COMMON tier, 4 to 7
// letters). About one time in six, the rarest long one instead, as a joke. The
// one-in-six choice is seeded from the game id and the turn number, so it is the
// same every time for the same turn and has no effect on the game.
// LEGENDARY words are never shown: the game does not give those away.
const { validWords, wordsByMinLen, baseWordTier, baseRarityScore } = require('./dictionary');

const CACHE_MAX = 300;   // prompts remembered
const KEEP_PLAIN = 40;   // candidates kept per prompt
const KEEP_ODD = 12;
const cache = new Map(); // prompt -> { plain: [word], odd: [word], any: [word] }

function candidatesFor(prompt) {
  const hit = cache.get(prompt);
  if (hit) return hit;
  const plain = [], odd = [], any = [];
  for (const w of wordsByMinLen[2]) {
    if (w.length < 3 || !w.includes(prompt) || !validWords.has(w)) continue;
    const tier = baseWordTier(w);
    if (tier === 'LEGENDARY') continue;
    const r = baseRarityScore(w);
    if (tier === 'COMMON' && w.length >= 4 && w.length <= 7) plain.push([w, r]);
    else if (w.length >= 9 && w.length <= 14 && tier !== 'COMMON') odd.push([w, r]);
    if (any.length < KEEP_PLAIN) any.push([w, r]);
  }
  plain.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)); // most ordinary first
  odd.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));   // rarest first
  any.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  const entry = {
    plain: plain.slice(0, KEEP_PLAIN).map(x => x[0]),
    odd: odd.slice(0, KEEP_ODD).map(x => x[0]),
    any: any.map(x => x[0]),
  };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); // oldest out
  cache.set(prompt, entry);
  return entry;
}

// FNV-1a over "gameId:turn".
function seedOf(gameId, turn) {
  const s = String(gameId) + ':' + String(turn);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function isObviousTurn(gameId, turn) { return seedOf(gameId, turn) % 6 === 0; }

// { word, obvious } or null when nothing unplayed is left to show.
function pick(prompt, usedWords, gameId, turn) {
  const p = String(prompt || '').toLowerCase();
  if (p.length < 2 || p.length > 4) return null;
  const c = candidatesFor(p);
  const free = list => list.find(w => validWords.has(w) && !(usedWords && usedWords.has(w)));
  if (isObviousTurn(gameId, turn)) {
    const w = free(c.odd);
    if (w) return { word: w, obvious: true };
  }
  const w = free(c.plain) || free(c.any);
  return w ? { word: w, obvious: false } : null;
}

module.exports = { pick, isObviousTurn, candidatesFor, _cache: cache, CACHE_MAX };
