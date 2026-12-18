// ── Batch 98: Dare Notes ─────────────────────────────────────────────────────
// After a room game a player may turn one prompt they answered into a dare link.
// Anyone who opens the link gets exactly one attempt per device (and per
// account when signed in, and at most a few per address) at that prompt,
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
const IP_PER_DARE = 3;              // attempts at one dare from one address (a coarse stop on device id swapping)
const MAX_TRIES = 80;               // wrong words in one attempt (free retries, like the Daily)
const DB_WAIT_MS = 1500;
const ID_RE = /^[A-Za-z0-9_-]{8}$/;

function within(promise, ms) {
  let t;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), ms); })]).finally(() => clearTimeout(t));
}

function createDares({ storage, isValidWord, getWordTier, getWordScore, isAllowedIdentityText, nameAllowed = async () => true, now = () => Date.now() }) {
  const offers = new Map();   // token -> { words, uid, name, expires, dareId }
  const cache = new Map();    // dare id -> dare row (insertion order = age)
  const attempts = new Map(); // dareId|key -> { startedAt, finished, result, tries, rowKeys }
  const hits = new Map();     // rate limit key -> [timestamps]
  const ipDare = new Map();   // dareId|ip -> attempts started

  // One attempt per dare per device, and per account when signed in. Keys are
  // hashes: the device id itself is never stored.
  const hashKey = (s) => createHash('sha256').update('dare:' + s).digest('base64url').slice(0, 32);
  function keysFor(dev, uid) {
    const keys = [];
    if (uid != null) keys.push(hashKey('u:' + uid));
    if (dev) keys.push(hashKey('d:' + dev));
    return keys;
  }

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
    let name = o.name;
    if (o.uid != null && !(await nameAllowed(o.uid))) name = 'Player'; // locked accounts are not named
    const dare = { id, prompt: w.prompt, word: w.word, tier: w.tier, points: w.points, fuseMs: w.fuseMs, creatorId: o.uid, creatorName: name };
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

  // The attempt any of these keys already has (memory first, then storage).
  async function loadAttempt(d, keys) {
    for (const key of keys) { const a = attempts.get(d.id + '|' + key); if (a) return a; }
    for (const key of keys) {
      const row = await within(storage.getDarePlay(d.id, key), DB_WAIT_MS);
      if (!row) continue;
      const a = { startedAt: row.startedAt, finished: row.finished, result: row.finished ? row : null, tries: 0, rowKeys: [key] };
      for (const k of keys) attempts.set(d.id + '|' + k, a);
      return a;
    }
    return null;
  }
  async function finish(d, a, result) {
    a.finished = true;
    a.result = result;
    for (const key of a.rowKeys) {
      try { await within(storage.finishDarePlay(d.id, key, result), DB_WAIT_MS); } catch (err) { console.error('dare result save failed:', err.message); }
    }
    return reveal(d, result);
  }
  // An attempt whose fuse ran out while nobody was answering is an explosion.
  async function settle(d, a) {
    if (a.finished) return reveal(d, a.result);
    if (now() - a.startedAt > d.fuseMs + GRACE_MS) return finish(d, a, { exploded: true });
    return null;
  }
  const live = (d, a) => ({ ...publicDare(d), state: 'live', remainingMs: Math.max(0, d.fuseMs - (now() - a.startedAt)) });

  async function info(id, dev, uid) {
    const d = await getDare(id);
    if (!d) return null;
    const out = { ...publicDare(d), state: 'new' };
    const keys = keysFor(dev, uid);
    if (!keys.length) return out;
    const a = await loadAttempt(d, keys);
    if (!a) return out;
    const done = await settle(d, a);
    return done ? { ...out, ...done } : live(d, a);
  }

  async function start(id, dev, uid, ip) {
    const d = await getDare(id);
    if (!d) return null;
    if (!dev) return { error: 'no_device' };
    const keys = keysFor(dev, uid);
    let a = await loadAttempt(d, keys);
    if (!a) {
      const ipKey = d.id + '|' + String(ip || '');
      if ((ipDare.get(ipKey) || 0) >= IP_PER_DARE) return { error: 'rate' };
      if (limited('s:' + String(ip || ''), [START_LIMIT])) return { error: 'rate' };
      const row = await within(storage.startDarePlay(d.id, keys[0], uid), DB_WAIT_MS);
      if (!row) return { error: 'unavailable' };
      a = attempts.get(d.id + '|' + keys[0]);
      if (!a) {
        a = { startedAt: row.startedAt, finished: row.finished, result: row.finished ? row : null, tries: 0, rowKeys: [keys[0]] };
        // Signed in: the device is marked too, so signing out does not give a second try.
        if (row.created && keys.length > 1) {
          try { const r2 = await within(storage.startDarePlay(d.id, keys[1], uid), DB_WAIT_MS); if (r2 && r2.created) a.rowKeys.push(keys[1]); } catch (err) { console.error('dare device mark failed:', err.message); }
        }
        for (const k of keys) attempts.set(d.id + '|' + k, a);
        if (attempts.size > 20000) attempts.delete(attempts.keys().next().value);
      }
      if (row.created) {
        if (ipDare.size > 50000) ipDare.clear();
        ipDare.set(ipKey, (ipDare.get(ipKey) || 0) + 1);
      }
    }
    const done = await settle(d, a);
    return done ? { ...publicDare(d), ...done } : live(d, a);
  }

  async function answer(id, dev, word, timeout, uid) {
    const d = await getDare(id);
    if (!d) return null;
    if (!dev) return { error: 'no_device' };
    const a = await loadAttempt(d, keysFor(dev, uid));
    if (!a) return { error: 'not_started' };
    const done = await settle(d, a);
    if (done) return done;
    if (timeout === true) return finish(d, a, { exploded: true });
    const w = String(word || '').trim().toLowerCase().slice(0, 64);
    a.tries += 1;
    if (a.tries > MAX_TRIES) return finish(d, a, { exploded: true });
    const v = isValidWord(w, d.prompt, new Set());
    if (!v.valid) return { state: 'live', valid: false, reason: v.reason, remainingMs: Math.max(0, d.fuseMs - (now() - a.startedAt)) };
    return finish(d, a, { word: w, tier: getWordTier(w), points: getWordScore(w) });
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
