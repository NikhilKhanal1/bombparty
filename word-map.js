// ── Batch 98: The Map Of Everything Said ─────────────────────────────────────
// Every dictionary word is one pixel, in dictionary (sorted) order. A pixel is
// lit once the word has ever been accepted on the site (room games and the
// Daily, any player). The server keeps one Map word -> times played, filled at
// boot from word_events by a paced background job (one small page at a time,
// with a pause between pages) and then kept current in memory from accepted
// words (O(1) per word). Clients get:
//   bits:  a small binary payload, gzipped and cached behind an ETag, rebuilt at
//          most every REBUILD_MS when something changed:
//          'BPM1' | u32 total | u32 lit | u32 orderVersion | u8 complete |
//          bitset (bit i of byte i>>3, low bit first) | one tier nibble per lit
//          word, in index order (0 COMMON .. 4 LEGENDARY), two per byte, low first
//   words: the ordered word list, one per line, first line 'v<orderVersion>',
//          gzipped and cached; only the map page asks for it, lazily.
//   word:  one index -> { word, count, first? }, for hover. O(1).
const zlib = require('zlib');
const { createHash } = require('crypto');

const TIER_NIBBLE = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
const PAGE = 5000;

function createWordMap({ storage, validWords, baseWordTier, pageDelayMs = 150, rebuildMs = 10000, firstPlayer = null }) {
  const played = new Map(); // word -> count
  let order = null, orderVersion = 0, orderBuiltAt = 0;
  let bits = null, bitsDirty = true, bitsBuiltAt = 0;
  let words = null;
  let complete = false, building = false;

  // Sorted dictionary. The dictionary file is already sorted, so this is
  // usually a copy plus one O(n) check. Rebuilt when the size changes (an admin
  // added or removed a word) and at most hourly otherwise.
  function ensureOrder() {
    if (order && order.length === validWords.size && Date.now() - orderBuiltAt < 3600 * 1000) return order;
    const next = Array.from(validWords);
    let sorted = true;
    for (let i = 1; i < next.length; i++) if (!(next[i - 1] < next[i])) { sorted = false; break; }
    if (!sorted) next.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const changed = !order || order.length !== next.length || order.some((w, i) => w !== next[i]);
    order = next;
    orderBuiltAt = Date.now();
    if (changed) { orderVersion += 1; words = null; bitsDirty = true; }
    return order;
  }
  function indexOf(word) {
    const o = ensureOrder();
    let lo = 0, hi = o.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (o[m] === word) return m;
      if (o[m] < word) lo = m + 1; else hi = m - 1;
    }
    return -1;
  }

  function add(word, n = 1) {
    const w = String(word || '').toLowerCase();
    if (!w || !validWords.has(w)) return;
    const had = played.get(w) || 0;
    played.set(w, had + n);
    if (!had) bitsDirty = true;
  }
  // Called for every accepted word (via the word event write). Cheap.
  function onWord(evt) {
    if (!evt || !evt.word) return;
    if (evt.mode !== 'multiplayer' && evt.mode !== 'sabotage' && evt.mode !== 'daily') return;
    add(evt.word);
  }

  // Boot build: every word event up to the newest id seen when it starts, a
  // page at a time. Words accepted after that arrive through onWord.
  async function boot() {
    if (building) return;
    building = true;
    try {
      const maxId = await storage.maxWordEventId();
      let after = 0;
      while (after < maxId) {
        const rows = await storage.wordEventsPage(after, PAGE);
        if (!rows.length) break;
        for (const r of rows) { if (r.id > maxId) { after = maxId; break; } add(r.word); after = r.id; }
        await new Promise(r => setTimeout(r, pageDelayMs));
      }
      complete = true;
      bitsDirty = true;
    } catch (err) {
      console.error('word map build failed:', err.message);
    } finally { building = false; }
  }

  function buildBits() {
    const o = ensureOrder();
    const total = o.length;
    const bitset = Buffer.alloc((total + 7) >> 3);
    const lit = [];
    for (const w of played.keys()) {
      const i = indexOf(w);
      if (i >= 0) { bitset[i >> 3] |= 1 << (i & 7); lit.push(i); }
    }
    lit.sort((a, b) => a - b);
    const tiers = Buffer.alloc((lit.length + 1) >> 1);
    lit.forEach((i, k) => { const t = TIER_NIBBLE[baseWordTier(o[i])] ?? 4; tiers[k >> 1] |= (k & 1) ? (t << 4) : t; });
    const head = Buffer.alloc(17);
    head.write('BPM1', 0, 'ascii');
    head.writeUInt32LE(total, 4);
    head.writeUInt32LE(lit.length, 8);
    head.writeUInt32LE(orderVersion, 12);
    head.writeUInt8(complete ? 1 : 0, 16);
    const raw = Buffer.concat([head, bitset, tiers]);
    const gz = zlib.gzipSync(raw, { level: 6 });
    bits = { raw, gz, etag: 'W/"wm' + orderVersion + '-' + createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"', lit: lit.length, total };
    bitsDirty = false;
    bitsBuiltAt = Date.now();
    return bits;
  }
  function bitsPayload() {
    ensureOrder();
    if (!bits || (bitsDirty && Date.now() - bitsBuiltAt >= rebuildMs)) return buildBits();
    return bits;
  }
  function wordsPayload() {
    ensureOrder();
    if (!words) {
      const raw = Buffer.from('v' + orderVersion + '\n' + order.join('\n'), 'utf8');
      const gz = zlib.gzipSync(raw, { level: 9 });
      words = { raw, gz, etag: 'W/"wl' + orderVersion + '-' + createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"' };
    }
    return words;
  }
  async function lookup(i) {
    const o = ensureOrder();
    const n = Number(i);
    if (!Number.isInteger(n) || n < 0 || n >= o.length) return null;
    const word = o[n];
    const count = played.get(word) || 0;
    const out = { i: n, word, count };
    if (count && firstPlayer) {
      try { const f = await firstPlayer(word); if (f) out.first = f; } catch { /* optional */ }
    }
    return out;
  }

  // No database: nothing to read back, the map is just what this process saw.
  function markComplete() { complete = true; bitsDirty = true; }
  return { onWord, add, boot, markComplete, bitsPayload, wordsPayload, lookup, indexOf, stats: () => ({ played: played.size, complete, orderVersion }) };
}

module.exports = { createWordMap, TIER_NIBBLE };
