// ── Batch 98: The Map Of Everything Said ─────────────────────────────────────
// Every dictionary word is one pixel, in dictionary (sorted) order. A pixel is
// lit once the word has ever been accepted on the site (room games and the
// Daily, any player). The server keeps one Map word -> times played, filled at
// boot from word_events by a paced background job (one small page at a time,
// with a pause between pages) and then kept current in memory from accepted
// words. A word's bit is set the moment it is first played (one binary search),
// so nothing is ever rebuilt per word.
//
// Today's Daily is never spoiled: a word accepted in today's Daily waits in a
// pending set and is added when the UTC day rolls over (dailyRollover, called
// from the server's Daily rollover). At boot, Daily events from today go to the
// same pending set.
//
// Clients get:
//   bits:  a small binary payload, gzipped off the main thread and cached behind
//          an ETag, refreshed at most every rebuildMs when something changed:
//          'BPM1' | u32 total | u32 lit | u32 orderVersion | u8 complete |
//          bitset (bit i of byte i>>3, low bit first) | one tier nibble per lit
//          word, in index order (0 COMMON .. 4 LEGENDARY), two per byte, low first
//   words: the ordered word list, one per line, first line 'v<orderVersion>',
//          gzipped once in the background and cached; only the map page asks.
//   word:  one index -> { word, count, first? }, for hover. O(1).
const zlib = require('zlib');
const { createHash } = require('crypto');

const TIER_NIBBLE = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
const PAGE = 5000;
const gzip = (buf, level) => new Promise((resolve, reject) => zlib.gzip(buf, { level }, (err, out) => (err ? reject(err) : resolve(out))));
const utcDayStart = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

function createWordMap({ storage, validWords, baseWordTier, pageDelayMs = 150, rebuildMs = 10000, firstPlayer = null, now = () => Date.now() }) {
  const played = new Map();       // word -> count
  const pendingDaily = new Map(); // today's Daily words -> count, added at rollover
  let order = null, orderVersion = 0, orderBuiltAt = 0;
  let tierOf = null;              // Uint8Array, base tier nibble per index
  let bitset = null, litCount = 0;
  let bits = null, bitsDirty = true, bitsBuiltAt = 0, bitsBuilding = null;
  let words = null, wordsBuilding = null;
  let complete = false, building = false;

  // Sorted dictionary. The dictionary file is already sorted, so this is
  // usually a copy plus one O(n) check. Rechecked when the size changes (an
  // admin added or removed a word) and at most hourly otherwise; a changed
  // order re-derives the bitset from the played map.
  function ensureOrder() {
    if (order && order.length === validWords.size && now() - orderBuiltAt < 3600 * 1000) return order;
    const next = Array.from(validWords);
    let sorted = true;
    for (let i = 1; i < next.length; i++) if (!(next[i - 1] < next[i])) { sorted = false; break; }
    if (!sorted) next.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const changed = !order || order.length !== next.length || order.some((w, i) => w !== next[i]);
    orderBuiltAt = now();
    if (!changed) return order;
    order = next;
    orderVersion += 1;
    tierOf = new Uint8Array(order.length);
    for (let i = 0; i < order.length; i++) tierOf[i] = TIER_NIBBLE[baseWordTier(order[i])] ?? 4;
    bitset = Buffer.alloc((order.length + 7) >> 3);
    litCount = 0;
    for (const w of played.keys()) setBit(w);
    bitsDirty = true;
    if (words) getWords().catch(() => {}); // a new list for the new order, in the background
    return order;
  }
  function search(word) {
    let lo = 0, hi = order.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (order[m] === word) return m;
      if (order[m] < word) lo = m + 1; else hi = m - 1;
    }
    return -1;
  }
  function indexOf(word) { ensureOrder(); return search(word); }
  function setBit(w) {
    const i = search(w);
    if (i < 0) return;
    const m = 1 << (i & 7);
    if (!(bitset[i >> 3] & m)) { bitset[i >> 3] |= m; litCount++; bitsDirty = true; }
  }

  function add(word, n = 1) {
    const w = String(word || '').toLowerCase();
    if (!w || !validWords.has(w)) return;
    const had = played.get(w) || 0;
    played.set(w, had + n);
    if (!had) { ensureOrder(); setBit(w); }
  }
  function holdDaily(word, n = 1) {
    const w = String(word || '').toLowerCase();
    if (!w || (pendingDaily.size >= 200000 && !pendingDaily.has(w))) return;
    pendingDaily.set(w, (pendingDaily.get(w) || 0) + n);
  }
  // Called for every accepted word (via the word event write). Cheap.
  function onWord(evt) {
    if (!evt || !evt.word) return;
    if (evt.mode === 'daily') { holdDaily(evt.word); return; } // today's Daily stays dark until tomorrow
    if (evt.mode !== 'multiplayer' && evt.mode !== 'sabotage') return;
    add(evt.word);
  }
  // The Daily's UTC day ended: its words may be shown now.
  function dailyRollover() {
    const held = [...pendingDaily];
    pendingDaily.clear();
    for (const [w, n] of held) add(w, n);
  }

  // Boot build: every word event up to the newest id seen when it starts, a
  // page at a time. Words accepted after that arrive through onWord.
  async function boot() {
    if (building) return;
    building = true;
    try {
      const maxId = await storage.maxWordEventId();
      const today = utcDayStart(now());
      let after = 0;
      while (after < maxId) {
        const rows = await storage.wordEventsPage(after, PAGE);
        if (!rows.length) break;
        for (const r of rows) {
          if (r.id > maxId) { after = maxId; break; }
          if (r.mode === 'daily' && (r.at == null || r.at >= today)) holdDaily(r.word);
          else add(r.word);
          after = r.id;
        }
        await new Promise(r => setTimeout(r, pageDelayMs));
      }
      complete = true;
      bitsDirty = true;
    } catch (err) {
      console.error('word map build failed:', err.message);
    } finally { building = false; }
    warm();
  }
  // No database: nothing to read back, the map is just what this process saw.
  function markComplete() { complete = true; bitsDirty = true; warm(); }
  // Build both payloads in the background so no request waits for the big one.
  function warm() { getBits().catch(() => {}); getWords().catch(() => {}); }

  // One scan of the bitset (about 34 KB) for the tier nibbles, then gzip off
  // the main thread.
  async function buildBits() {
    ensureOrder();
    const total = order.length;
    const snap = Buffer.from(bitset);
    const tiers = Buffer.alloc((litCount + 1) >> 1);
    let k = 0;
    for (let b = 0; b < snap.length; b++) {
      const byte = snap[b];
      if (!byte) continue;
      for (let j = 0; j < 8; j++) {
        if (!(byte & (1 << j))) continue;
        const i = (b << 3) + j;
        if (i >= total) break;
        tiers[k >> 1] |= (k & 1) ? (tierOf[i] << 4) : tierOf[i];
        k++;
      }
    }
    const head = Buffer.alloc(17);
    head.write('BPM1', 0, 'ascii');
    head.writeUInt32LE(total, 4);
    head.writeUInt32LE(k, 8);
    head.writeUInt32LE(orderVersion, 12);
    head.writeUInt8(complete ? 1 : 0, 16);
    bitsDirty = false;
    bitsBuiltAt = now();
    const raw = Buffer.concat([head, snap, tiers.subarray(0, (k + 1) >> 1)]);
    const gz = await gzip(raw, 6);
    bits = { raw, gz, etag: 'W/"wm' + orderVersion + '-' + createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"', lit: k, total };
    return bits;
  }
  // The current payload. When it is due for a refresh, callers share the one
  // build in flight (a short scan, then gzip in the thread pool).
  function getBits() {
    ensureOrder();
    const due = !bits || (bitsDirty && now() - bitsBuiltAt >= rebuildMs);
    if (due && !bitsBuilding) bitsBuilding = buildBits().finally(() => { bitsBuilding = null; });
    return bitsBuilding || Promise.resolve(bits);
  }
  // An older list stays valid to serve: the client checks the version against the bits.
  function getWords() {
    ensureOrder();
    if (words && words.version === orderVersion) return Promise.resolve(words);
    if (!wordsBuilding) {
      const version = orderVersion;
      const raw = Buffer.from('v' + version + '\n' + order.join('\n'), 'utf8');
      wordsBuilding = gzip(raw, 9).then(gz => {
        words = { version, raw, gz, etag: 'W/"wl' + version + '-' + createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"' };
        return words;
      }).finally(() => { wordsBuilding = null; });
    }
    return words ? Promise.resolve(words) : wordsBuilding;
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

  return {
    onWord, add, boot, markComplete, dailyRollover, getBits, getWords, lookup, indexOf,
    stats: () => ({ played: played.size, pendingDaily: pendingDaily.size, complete, orderVersion }),
  };
}

module.exports = { createWordMap, TIER_NIBBLE };
