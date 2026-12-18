'use strict';
// Batch 91: Distant Thunder (Nuke words).
// A small secret list of words, kept in the nuke_words table and edited only
// from the admin page. Landing one in a real multiplayer game marks the room
// and, at most once per ten minutes sitewide, sends a far-off rumble to every
// connected player who has the 'nuke' feature. The list never leaves the
// server except through the admin endpoint, and nothing here hints at which
// words qualify. Everything players can see or hear is gated on featureOn;
// the tracking itself (nuke_events) runs for everyone.

// The list is NEVER in this repository. It lives only in the nuke_words table
// and is filled by the owner on the admin page. An empty list means nothing
// triggers.
const LINE_MS = 60 * 60 * 1000;      // how long the home screen line stays
const MAX_WORDS = 200;               // the list is meant to be short
const WORD_RE = /^[a-z]{8,45}$/;     // admin additions: 8+ letters
const BULK_MAX = 100;                // words per bulk add

function createNuke({ storage, io, featureOn, validWords, now = Date.now, cooldownMs }) {
  const COOLDOWN_MS = cooldownMs != null ? cooldownMs : (/^\d+$/.test(process.env.BP_NUKE_COOLDOWN_MS || '') ? Number(process.env.BP_NUKE_COOLDOWN_MS) : 10 * 60 * 1000);
  let words = new Set();           // the live list
  let lastRumbleAt = 0;            // last sitewide rumble (ms); 0 = none known
  let firedDay = '';               // UTC day the set below belongs to
  let firedToday = new Set();      // "accountId|word" that already had a sitewide rumble today
  const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
  const clean = (w) => String(w == null ? '' : w).trim().toLowerCase();

  // BP_NUKE_WORDS (tests and local runs only; production does not set it)
  // replaces the stored list, the same way BP_FEATURES does for flags.
  const envWords = String(process.env.BP_NUKE_WORDS || '').split(',').map(clean).filter(w => /^[a-z]{3,45}$/.test(w));

  async function reload() {
    if (envWords.length) { words = new Set(envWords); return; }
    const rows = await storage.getNukeWords();
    words = new Set(rows.map(r => clean(r.word)).filter(Boolean));
  }

  async function init() {
    try {
      await reload();
      // A restart keeps the cooldown, the home line and today's per-player limit.
      const boot = await storage.nukeBootState(new Date(utcDay(now()) + 'T00:00:00Z'));
      if (boot) {
        if (boot.lastRumbleAt) lastRumbleAt = Math.max(lastRumbleAt, new Date(boot.lastRumbleAt).getTime());
        firedDay = utcDay(now());
        for (const r of boot.today || []) if (r.user_id != null) firedToday.add(r.user_id + '|' + clean(r.word));
      }
      console.log(`nuke words loaded: ${words.size}`);
    } catch (err) {
      console.error('nuke words not loaded:', err.message); // never blocks boot; the feature simply never triggers
    }
  }

  // A Nuke only counts in a game with at least two different signed-in
  // accounts seated. Guests never count toward the two.
  function realGame(game) {
    const ids = new Set();
    for (const p of (game && game.players) || []) if (p.userId != null) ids.add(Number(p.userId));
    return ids.size >= 2;
  }

  // Detonation records: at most one insert in flight, a short queue behind it,
  // and anything beyond that is dropped. A slow or locked database can never
  // pile work up or hold more than one pool connection.
  const RECORD_QUEUE_MAX = 50;
  const recordQueue = [];
  let recording = false;
  function record(evt) {
    if (recordQueue.length >= RECORD_QUEUE_MAX) { console.error('nuke_event dropped: record queue full'); return; }
    recordQueue.push(evt);
    if (!recording) pump();
  }
  function pump() {
    const evt = recordQueue.shift();
    if (!evt) { recording = false; return; }
    recording = true;
    Promise.resolve().then(() => storage.recordNukeEvent(evt))
      .catch(err => console.error('nuke_event insert failed:', err && err.message))
      .then(pump);
  }

  function isNuke(word) {
    const w = clean(word);
    return words.has(w) && validWords.has(w); // a word removed from the dictionary can no longer be one
  }

  function eachFeatureSocket(fn, ids) {
    const all = io.sockets.sockets;
    if (ids) { for (const id of ids) { const s = all.get(id); if (s && featureOn('nuke', s.data.uid)) fn(s); } return; }
    for (const s of all.values()) if (featureOn('nuke', s.data.uid)) fn(s);
  }

  function rumble(extra) {
    const payload = { at: now(), ...(extra || {}) };
    eachFeatureSocket(s => s.emit('nuke_rumble', payload));
  }

  // Show the room moment for words already public in this room.
  function showInRoom(code, game, list) {
    if (!game || !game.nukes) return;
    const fresh = game.nukes.filter(n => !n.shown && list.includes(n.word));
    if (!fresh.length) return;
    for (const n of fresh) n.shown = true;
    const ids = io.sockets.adapter.rooms.get(code);
    if (!ids) return;
    for (const n of fresh) eachFeatureSocket(s => s.emit('nuke_room', { word: n.word }), ids);
  }

  // Called for every accepted word in a room game (Classic, Scramble, Sabotage,
  // Quick Play). The Daily and Practice never come through here. In-memory
  // only; the one database write is queued and never awaited. With `defer` the
  // room moment waits for showInRoom (Scramble: the round reveal).
  // Nothing at all happens, and nothing is recorded, unless the player who
  // landed the word is signed in and the game seats two different accounts.
  function onAccepted({ code, game, player, word, roomMode, defer }) {
    const w = clean(word);
    if (!isNuke(w) || !game || !player) return false;
    if (player.userId == null || !realGame(game)) return false;
    const t = now();
    const day = utcDay(t);
    if (day !== firedDay) { firedDay = day; firedToday = new Set(); }
    const key = player.userId + '|' + w;
    const sitewide = !firedToday.has(key) && (t - lastRumbleAt >= COOLDOWN_MS);
    if (sitewide) { firedToday.add(key); lastRumbleAt = t; }
    (game.nukes || (game.nukes = [])).push({ word: w, shown: false });
    record({
      word: w, userId: player.userId, deviceId: player.deviceId || null, name: String(player.name || '').slice(0, 40),
      roomMode: String(roomMode || ''), gameId: game.gameId || null, sitewide,
    });
    if (sitewide) rumble();
    if (!defer) showInRoom(code, game, [w]);
    return true;
  }

  // What a (re)joining or newly switched-on player should already see.
  function stateFor(game) {
    return { words: ((game && game.nukes) || []).filter(n => n.shown).map(n => n.word) };
  }

  // For GET /nuke/last. Says only that it happened, never which word or who.
  function last(uid) {
    if (!featureOn('nuke', uid)) return {};
    if (!lastRumbleAt || now() - lastRumbleAt >= LINE_MS) return {};
    return { at: lastRumbleAt, until: lastRumbleAt + LINE_MS, now: now() };
  }

  // ── Admin ──
  async function adminList() {
    const rows = envWords.length ? envWords.map(w => ({ word: w, added_at: null })) : await storage.getNukeWords();
    return {
      words: rows.map(r => ({ word: r.word, addedAt: r.added_at, playable: validWords.has(clean(r.word)) })),
      events: await storage.nukeEventsRecent(20),
      lastRumbleAt: lastRumbleAt || null, cooldownMs: COOLDOWN_MS, fromEnv: envWords.length > 0,
    };
  }
  function refusal(w) {
    if (!WORD_RE.test(w)) return 'Words need 8 or more letters, a to z only.';
    if (!validWords.has(w)) return 'That is not in the dictionary.';
    if (words.has(w)) return 'Already on the list.';
    if (words.size >= MAX_WORDS) return 'The list is full.';
    return null;
  }
  async function adminAdd(raw) {
    const w = clean(raw);
    const why = refusal(w);
    if (why) return { error: why };
    await storage.addNukeWord(w);
    await reload();
    return { ok: true, word: w };
  }
  // Many at once: words separated by spaces, commas or new lines. Says which
  // went in and why each of the others did not.
  async function adminAddMany(raw) {
    const tokens = String(raw == null ? '' : raw).split(/[\s,;]+/).map(clean).filter(Boolean);
    if (!tokens.length) return { error: 'No words given.' };
    if (tokens.length > BULK_MAX) return { error: 'Too many words at once. ' + BULK_MAX + ' at most.' };
    const added = [], refused = [], seen = new Set();
    for (const w of tokens) {
      const shown = w.slice(0, 45);
      if (seen.has(w)) { refused.push({ word: shown, why: 'Given twice.' }); continue; }
      seen.add(w);
      const why = refusal(w) || (words.size + added.length >= MAX_WORDS ? 'The list is full.' : null);
      if (why) { refused.push({ word: shown, why }); continue; }
      await storage.addNukeWord(w);
      added.push(w);
    }
    if (added.length) await reload();
    return { ok: true, added, refused };
  }
  async function adminRemove(raw) {
    const w = clean(raw);
    if (!/^[a-z]{3,45}$/.test(w)) return { error: 'Bad word.' };
    const gone = await storage.removeNukeWord(w);
    await reload();
    return gone ? { ok: true, word: w } : { error: 'Not on the list.' };
  }
  // The sitewide effect for whoever can see the feature, with nothing recorded
  // and the cooldown untouched.
  function testRumble() {
    let n = 0;
    const payload = { at: now(), test: true };
    eachFeatureSocket(s => { s.emit('nuke_rumble', payload); n++; });
    return n;
  }

  return { init, reload, isNuke, onAccepted, showInRoom, stateFor, last, adminList, adminAdd, adminAddMany, adminRemove, testRumble,
    _size: () => words.size, _queued: () => recordQueue.length };
}

module.exports = { createNuke, LINE_MS };
