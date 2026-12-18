// ── Batch 98: Dare Notes ─────────────────────────────────────────────────────
// After a room game a player may turn one prompt they answered into a dare link.
// Anyone who opens the link gets exactly one attempt per device at that prompt,
// on the same fuse, and sees only the dared word's length and tier until the
// attempt ends. The server times the attempt (like the Daily: the clock starts
// when the attempt is handed out, and a late answer past the fuse plus a small
// network grace counts as an explosion) and checks words with the game's own
// isValidWord. The dared word never leaves the server before the attempt ends.
//
// Everything here is plain state plus the storage calls it is given, so the
// tests can drive it without sockets. No call ever sits on a turn path.
const { randomBytes, createHash } = require('crypto');

const GRACE_MS = 2000;              // same network slack as the Daily
const OFFER_TTL_MS = 30 * 60 * 1000; // a results screen offer lasts half an hour
const MAX_OFFERS = 4000;
const MAX_CACHE = 1000;
const CREATE_LIMITS = [[10 * 60 * 1000, 5], [24 * 60 * 60 * 1000, 40]]; // per creator: 5 in 10 min, 40 a day
const START_LIMIT = [60 * 1000, 20]; // attempts started per address per minute
const MAX_TRIES = 80;               // wrong words in one attempt (free retries, like the Daily)
const DB_WAIT_MS = 1500;
const ID_RE = /^[A-Za-z0-9_-]{8}$/;

function within(promise, ms) {
  let t;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), ms); })]).finally(() => clearTimeout(t));
}

function createDares({ storage, isValidWord, getWordTier, getWordScore, isAllowedIdentityText, now = () => Date.now() }) {
  const offers = new Map();   // token -> { words, uid, name, expires, dareId }
  const cache = new Map();    // dare id -> dare row (insertion order = age)
  const attempts = new Map(); // dareId|deviceKey -> { startedAt, finished, result, tries }
  const hits = new Map();     // rate limit key -> [timestamps]

  const deviceKey = (dev) => createHash('sha256').update('dare:' + String(dev)).digest('base64url').slice(0, 32);

  function limited(key, windows) {
    const t = now();
    const longest = Math.max(...windows.map(w => w[0]));
    const list = (hits.get(key) || []).filter(x => t - x < longest);
    for (const [ms, max] of windows) if (list.filter(x => t - x < ms).length >= max) { hits.set(key, list); return true; }
    list.push(t);
    if (hits.size > 20000) hits.clear();
    hits.set(key, list);
    return false;
  }

  function sweepOffers() {
    const t = now();
    for (const [k, o] of offers) if (o.expires < t) offers.delete(k);
    while (offers.size > MAX_OFFERS) offers.delete(offers.keys().next().value);
  }

  // At game end: the words this player answered, as a private offer. Returns
  // { token, words: [{ i, prompt, word, tier }] } or null when there is nothing.
  function offer(player, uid) {
    const words = ((player && player.stats && player.stats.words) || [])
      .filter(w => w && w.word && w.prompt && w.fuseMs > 0)
      .map(w => ({ prompt: String(w.prompt).toLowerCase(), word: String(w.word).toLowerCase(), tier: w.tier || 'COMMON', points: Number(w.points) || 0, fuseMs: Math.round(w.fuseMs) }));
    if (!words.length) return null;
    sweepOffers();
    const token = randomBytes(12).toString('base64url');
    const name = player.name && isAllowedIdentityText(player.name) ? String(player.name).slice(0, 20) : 'Player';
    offers.set(token, { words, uid: uid ?? null, name, expires: now() + OFFER_TTL_MS, dareId: null });
    return { token, words: words.map((w, i) => ({ i, prompt: w.prompt, word: w.word, tier: w.tier })) };
  }

  function remember(d) {
    cache.delete(d.id);
    cache.set(d.id, d);
    while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  }
  async function getDare(id) {
    if (!ID_RE.test(String(id || ''))) return null;
    if (cache.has(id)) return cache.get(id);
    const d = await within(storage.getDare(id), DB_WAIT_MS);
    if (d) remember(d);
    return d;
  }

  // One dare per offer (one per player per game). Asking again returns the same link.
  async function create({ token, index, uid, ip }) {
    const o = offers.get(String(token || ''));
    if (!o || o.expires < now()) return { error: 'expired' };
    if (o.uid != null && uid !== o.uid) return { error: 'expired' };
    if (o.dareId) return { id: o.dareId };
    const w = o.words[Number(index)];
    if (!Number.isInteger(Number(index)) || !w) return { error: 'bad_word' };
    const who = uid != null ? 'u:' + uid : 'ip:' + String(ip || '');
    if (limited('c:' + who, CREATE_LIMITS)) return { error: 'rate' };
    const id = randomBytes(6).toString('base64url');
    const dare = { id, prompt: w.prompt, word: w.word, tier: w.tier, points: w.points, fuseMs: w.fuseMs, creatorId: o.uid, creatorName: o.name };
    await within(storage.createDare(dare), DB_WAIT_MS);
    o.dareId = id;
    remember({ ...dare, createdAt: new Date(now()) });
    return { id };
  }

  // What the page may show before the attempt ends: never the word.
  function publicDare(d) {
    return { id: d.id, prompt: d.prompt, length: d.word.length, tier: d.tier, fuseMs: d.fuseMs, by: d.creatorName || 'Player' };
  }
  function reveal(d, play) {
    return {
      state: 'done',
      dare: { word: d.word, tier: d.tier, points: d.points },
      you: play.exploded || !play.word ? { exploded: true } : { word: play.word, tier: play.tier, points: play.points },
    };
  }

  async function loadAttempt(d, key) {
    const k = d.id + '|' + key;
    let a = attempts.get(k);
    if (a) return a;
    const row = await within(storage.getDarePlay(d.id, key), DB_WAIT_MS);
    if (!row) return null;
    a = { startedAt: row.startedAt, finished: row.finished, result: row.finished ? row : null, tries: 0 };
    attempts.set(k, a);
    return a;
  }
  async function finish(d, key, a, result) {
    a.finished = true;
    a.result = result;
    try { await within(storage.finishDarePlay(d.id, key, result), DB_WAIT_MS); } catch (err) { console.error('dare result save failed:', err.message); }
    return reveal(d, result);
  }
  // An attempt whose fuse ran out while nobody was answering is an explosion.
  async function settle(d, key, a) {
    if (a.finished) return reveal(d, a.result);
    if (now() - a.startedAt > d.fuseMs + GRACE_MS) return finish(d, key, a, { exploded: true });
    return null;
  }

  async function info(id, dev) {
    const d = await getDare(id);
    if (!d) return null;
    const out = { ...publicDare(d), state: 'new' };
    if (!dev) return out;
    const key = deviceKey(dev);
    const a = await loadAttempt(d, key);
    if (!a) return out;
    const done = await settle(d, key, a);
    if (done) return { ...out, ...done };
    return { ...out, state: 'live', remainingMs: Math.max(0, d.fuseMs - (now() - a.startedAt)) };
  }

  async function start(id, dev, uid, ip) {
    const d = await getDare(id);
    if (!d) return null;
    if (!dev) return { error: 'no_device' };
    const key = deviceKey(dev);
    const k = d.id + '|' + key;
    let a = attempts.get(k);
    if (!a) {
      if (limited('s:' + String(ip || ''), [START_LIMIT])) return { error: 'rate' };
      const row = await within(storage.startDarePlay(d.id, key, uid), DB_WAIT_MS);
      if (!row) return { error: 'unavailable' };
      a = attempts.get(k) || { startedAt: row.startedAt, finished: row.finished, result: row.finished ? row : null, tries: 0 };
      attempts.set(k, a);
      if (attempts.size > 20000) attempts.delete(attempts.keys().next().value);
    }
    const done = await settle(d, key, a);
    if (done) return { ...publicDare(d), ...done };
    return { ...publicDare(d), state: 'live', remainingMs: Math.max(0, d.fuseMs - (now() - a.startedAt)) };
  }

  async function answer(id, dev, word, timeout) {
    const d = await getDare(id);
    if (!d) return null;
    if (!dev) return { error: 'no_device' };
    const key = deviceKey(dev);
    const a = await loadAttempt(d, key);
    if (!a) return { error: 'not_started' };
    const done = await settle(d, key, a);
    if (done) return done;
    if (timeout === true) return finish(d, key, a, { exploded: true });
    const w = String(word || '').trim().toLowerCase().slice(0, 64);
    a.tries += 1;
    if (a.tries > MAX_TRIES) return finish(d, key, a, { exploded: true });
    const v = isValidWord(w, d.prompt, new Set());
    if (!v.valid) return { state: 'live', valid: false, reason: v.reason, remainingMs: Math.max(0, d.fuseMs - (now() - a.startedAt)) };
    return finish(d, key, a, { word: w, tier: getWordTier(w), points: getWordScore(w) });
  }

  // For the link preview: the prompt, the length and the tier, from the cache or
  // a quick lookup. Never waits long; null gives the generic card.
  async function previewFacts(id) {
    try {
      const d = await within(getDare(id), 250);
      return d ? { prompt: d.prompt, length: d.word.length, tier: d.tier } : null;
    } catch { return null; }
  }

  return { offer, create, info, start, answer, previewFacts, ID_RE, GRACE_MS, _offers: offers };
}

module.exports = { createDares, GRACE_MS };
