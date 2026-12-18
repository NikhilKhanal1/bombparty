'use strict';
// Batch 91: Distant Thunder (Nuke words).
// A small secret list of words, kept in the nuke_words table and edited only
// from the admin page. Landing one in a real multiplayer game marks the room
// and, at most once per ten minutes sitewide, sends a far-off rumble to every
// connected player who has the 'nuke' feature. The list never leaves the
// server except through the admin endpoint, and nothing here hints at which
// words qualify. Everything players can see or hear is gated on featureOn;
// the tracking itself (nuke_events) runs for everyone.

// The list is NEVER in this repository (the repo is public). It lives only in the
// nuke_words table and is filled by the owner on the admin page. An empty list
// simply means nothing triggers. Kept as an empty constant for tests.
const SEED_CANDIDATES = [];
const SEED_COUNT = 12;
const LINE_MS = 60 * 60 * 1000;      // how long the home screen line stays
const MAX_WORDS = 200;               // the list is meant to be about a dozen
const WORD_RE = /^[a-z]{8,45}$/;     // admin additions: 8+ letters

function createNuke({ storage, io, featureOn, validWords, baseWordTier, now = Date.now, cooldownMs }) {
  const COOLDOWN_MS = cooldownMs != null ? cooldownMs : (/^\d+$/.test(process.env.BP_NUKE_COOLDOWN_MS || '') ? Number(process.env.BP_NUKE_COOLDOWN_MS) : 10 * 60 * 1000);
  let words = new Set();           // the live list
  let lastRumbleAt = 0;            // last sitewide rumble (ms); 0 = none known
  let firedDay = '';               // UTC day the set below belongs to
  let firedToday = new Set();      // "who|word" that already had a sitewide rumble today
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

  // Which seed candidates really qualify right now.
  async function qualifyingSeeds() {
    const ok = SEED_CANDIDATES.filter(w => validWords.has(w) && w.length >= 12 && baseWordTier(w) === 'LEGENDARY');
    const played = new Set((await storage.wordsEverPlayed(ok)).map(clean));
    return ok.filter(w => !played.has(w)).slice(0, SEED_COUNT);
  }

  async function init() {
    try {
      if (!envWords.length) {
        const have = await storage.getNukeWords();
        if (!have.length) {
          const seeds = await qualifyingSeeds();
          const n = await storage.seedNukeWords(seeds); // no-op unless the table is empty and was never edited
          if (n) console.log(`nuke words seeded: ${n}`);
        }
      }
      await reload();
      // A restart keeps the cooldown, the home line and today's per-player limit.
      const boot = await storage.nukeBootState(new Date(utcDay(now()) + 'T00:00:00Z'));
      if (boot) {
        if (boot.lastRumbleAt) lastRumbleAt = Math.max(lastRumbleAt, new Date(boot.lastRumbleAt).getTime());
        firedDay = utcDay(now());
        for (const r of boot.today || []) firedToday.add(whoKey(r.user_id, r.device_id) + '|' + clean(r.word));
      }
      console.log(`nuke words loaded: ${words.size}`);
    } catch (err) {
      console.error('nuke words not loaded:', err.message); // never blocks boot; the feature simply never triggers
    }
  }

  function whoKey(userId, deviceId) {
    if (userId != null) return 'u' + userId;
    return deviceId ? 'd' + deviceId : null;
  }

  // A real game has at least two different people in it. Seats that share an
  // account or a device are one person, and that chains (A shares a device
  // with B, B shares an account with C: one person). A seat with neither an
  // account nor a device id cannot be told apart from anyone, so it never counts.
  function realGame(game) {
    const seats = ((game && game.players) || []).filter(p => p.userId != null || !!p.deviceId);
    const parent = seats.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    const seen = new Map(); // identity -> first seat index that had it
    seats.forEach((p, i) => {
      for (const k of [p.userId != null ? 'u' + p.userId : null, p.deviceId ? 'd' + p.deviceId : null]) {
        if (!k) continue;
        if (seen.has(k)) parent[find(i)] = find(seen.get(k)); else seen.set(k, i);
      }
    });
    return new Set(seats.map((_, i) => find(i))).size >= 2;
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
  // only; the one database write is fire-and-forget. With `defer` the room
  // moment waits for showInRoom (Scramble: the round reveal).
  function onAccepted({ code, game, player, word, roomMode, defer }) {
    const w = clean(word);
    if (!isNuke(w) || !game || !player) return false;
    if (!realGame(game)) return false; // every seat is the same person or device: not a real game
    const t = now();
    const day = utcDay(t);
    if (day !== firedDay) { firedDay = day; firedToday = new Set(); }
    const who = whoKey(player.userId, player.deviceId);
    const key = who + '|' + w;
    const sitewide = !!who && !firedToday.has(key) && (t - lastRumbleAt >= COOLDOWN_MS);
    if (sitewide) { firedToday.add(key); lastRumbleAt = t; }
    (game.nukes || (game.nukes = [])).push({ word: w, shown: false });
    Promise.resolve().then(() => storage.recordNukeEvent({
      word: w, userId: player.userId ?? null, deviceId: player.deviceId || null, name: String(player.name || '').slice(0, 40),
      roomMode: String(roomMode || ''), gameId: game.gameId || null, sitewide,
    })).catch(err => console.error('nuke_event insert failed:', err.message));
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
  async function adminAdd(raw) {
    const w = clean(raw);
    if (!WORD_RE.test(w)) return { error: 'Words need 8 or more letters, a to z only.' };
    if (!validWords.has(w)) return { error: 'That is not in the dictionary.' };
    if (words.has(w)) return { error: 'Already on the list.' };
    if (words.size >= MAX_WORDS) return { error: 'The list is full.' };
    await storage.addNukeWord(w);
    await reload();
    return { ok: true, word: w };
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

  return { init, reload, isNuke, onAccepted, showInRoom, stateFor, last, adminList, adminAdd, adminRemove, testRumble, qualifyingSeeds,
    _size: () => words.size };
}

module.exports = { createNuke, SEED_CANDIDATES, LINE_MS };
