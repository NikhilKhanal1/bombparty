// Batch 92: secret trophies. Quirky things a player can stumble into; each one
// lands on the Trophy Case shelf as its own card. Nothing here is listed
// anywhere a player can read: the names, small print and icons below leave the
// server only for a trophy that account has already earned.
//
// Rules this file keeps:
//   - Signed-in accounts only. A seat or session with no account is ignored.
//   - Fair play. Nothing counts in a room game where every seat is the same
//     person (one account or one device). Practice never calls in here.
//   - Nothing here is awaited by gameplay and nothing here throws into it:
//     every hook is wrapped, synchronous work is a few comparisons, and the
//     database is only touched from a queue, one operation at a time, on the
//     achievements connection (never the game's pool).
//   - Awards are idempotent: one row per (account, trophy), ON CONFLICT DO
//     NOTHING. Each (account, trophy) is tried once and then remembered.
//   - With no database (memory backend) every hook is a no-op.
//
// Stored in the existing `trophies` table under opaque ids s01..s21 (the shelf
// already reads that table once per Career load, so secrets cost no new read).

// Icons: same technique as the twelve shelf trophies in public/index.html
// (16 x 16 grid, rects only, roles base/shade/hi/bg, one palette family each).
const DEFS = [
  { id: 's01', key: 'on_brand', name: 'On Brand', note: 'you said the thing.',
    icon: { f: 'volume', r: [[5, 6, 7, 8, 'base'], [4, 7, 9, 6, 'base'], [9, 3, 2, 3, 'shade'], [11, 1, 2, 2, 'hi'], [6, 8, 1, 2, 'hi']] } },
  { id: 's02', key: 'y_not', name: 'Y Not', note: 'vowels are optional, apparently.',
    icon: { f: 'unique', r: [[3, 2, 3, 4, 'base'], [10, 2, 3, 4, 'base'], [4, 6, 8, 2, 'base'], [6, 8, 4, 6, 'base'], [3, 2, 1, 1, 'hi']] } },
  { id: 's03', key: 'palindrome', name: 'There and Back', note: 'same both ways. checked twice.',
    icon: { f: 'speed', r: [[2, 4, 9, 2, 'base'], [10, 2, 2, 6, 'base'], [12, 4, 2, 2, 'base'], [5, 11, 9, 2, 'base'], [4, 9, 2, 6, 'base'], [2, 11, 2, 2, 'base']] } },
  { id: 's04', key: 'self_titled', name: 'Self-Titled', note: 'subtle.',
    icon: { f: 'streak', r: [[2, 3, 12, 10, 'base'], [2, 7, 12, 4, 'hi'], [4, 8, 6, 1, 'base'], [9, 9, 2, 1, 'base']] } },
  { id: 's05', key: 'copycat', name: 'Copycat', note: 'theirs, but longer.',
    icon: { f: 'streak', r: [[3, 2, 3, 3, 'base'], [10, 2, 3, 3, 'base'], [3, 4, 10, 9, 'base'], [5, 7, 2, 2, 'bg'], [9, 7, 2, 2, 'bg'], [7, 10, 2, 1, 'shade']] } },
  { id: 's06', key: 'long_way', name: 'The Long Way Round', note: 'two letters would have done.',
    icon: { f: 'daily', r: [[3, 2, 2, 9, 'base'], [3, 2, 10, 2, 'base'], [11, 2, 2, 8, 'base'], [9, 9, 6, 2, 'base'], [10, 11, 4, 1, 'base'], [11, 12, 2, 1, 'base'], [2, 12, 4, 2, 'base'], [7, 13, 1, 1, 'base'], [9, 13, 1, 1, 'base']] } },
  { id: 's07', key: 'first_discovery', name: 'First Discovery', note: 'nobody had played it. now somebody has.',
    icon: { f: 'streak', r: [[5, 2, 1, 11, 'shade'], [6, 2, 7, 5, 'base'], [2, 13, 12, 2, 'shade'], [6, 2, 2, 1, 'hi']] } },
  { id: 's08', key: 'snooze', name: 'Snooze', note: 'double z. well rested.',
    icon: { f: 'speed', r: [[1, 7, 8, 2, 'base'], [6, 9, 3, 2, 'base'], [3, 11, 3, 2, 'base'], [1, 13, 8, 2, 'base'], [10, 1, 5, 1, 'base'], [13, 2, 1, 1, 'base'], [12, 3, 1, 1, 'base'], [11, 4, 1, 1, 'base'], [10, 5, 5, 1, 'base']] } },
  { id: 's09', key: 'close_shave', name: 'Close Shave', note: '0.3 seconds is plenty.',
    icon: { f: 'volume', r: [[1, 4, 14, 8, 'base'], [1, 4, 2, 1, 'bg'], [13, 4, 2, 1, 'bg'], [1, 11, 2, 1, 'bg'], [13, 11, 2, 1, 'bg'], [4, 7, 8, 2, 'bg'], [7, 6, 2, 4, 'bg'], [3, 4, 10, 1, 'shade'], [3, 11, 10, 1, 'shade']] } },
  { id: 's10', key: 'rough_start', name: 'Rough Start', note: 'it got better.',
    icon: { f: 'streak', r: [[1, 5, 14, 6, 'base'], [6, 5, 4, 6, 'shade'], [3, 7, 1, 1, 'hi'], [3, 9, 1, 1, 'hi'], [12, 7, 1, 1, 'hi'], [12, 9, 1, 1, 'hi']] } },
  { id: 's11', key: 'typo_artist', name: 'Typo Artist', note: 'sixth time lucky.',
    icon: { f: 'unique', r: [[4, 4, 11, 8, 'base'], [2, 6, 2, 4, 'base'], [1, 7, 1, 2, 'base'], [7, 6, 1, 1, 'bg'], [10, 6, 1, 1, 'bg'], [8, 7, 2, 2, 'bg'], [7, 9, 1, 1, 'bg'], [10, 9, 1, 1, 'bg']] } },
  { id: 's12', key: 'great_minds', name: 'Great Minds', note: 'someone got there first.',
    icon: { f: 'leg', r: [[5, 1, 10, 7, 'shade'], [12, 8, 2, 2, 'shade'], [1, 6, 10, 7, 'base'], [2, 13, 2, 2, 'base'], [3, 8, 2, 1, 'hi']] } },
  { id: 's13', key: 'unlucky_13', name: 'Unlucky 13', note: 'out on round 13. of course.',
    icon: { f: 'unique', r: [[3, 3, 2, 10, 'base'], [1, 4, 2, 2, 'base'], [8, 3, 6, 2, 'base'], [12, 3, 2, 10, 'base'], [9, 7, 4, 2, 'base'], [8, 11, 6, 2, 'base']] } },
  { id: 's14', key: 'photo_finish', name: 'Photo Finish', note: 'one life was enough.',
    icon: { f: 'volume', r: [[1, 5, 14, 9, 'base'], [5, 3, 4, 2, 'base'], [5, 7, 6, 5, 'bg'], [6, 8, 4, 3, 'shade'], [12, 6, 2, 1, 'hi']] } },
  { id: 's15', key: 'hot_potato', name: 'Hot Potato', note: 'nobody held it for long.',
    icon: { f: 'leg', r: [[3, 8, 10, 6, 'base'], [2, 9, 12, 4, 'base'], [5, 7, 6, 1, 'base'], [5, 10, 1, 1, 'shade'], [9, 12, 1, 1, 'shade'], [10, 9, 1, 1, 'shade'], [5, 2, 1, 3, 'shade'], [8, 1, 1, 3, 'shade'], [11, 2, 1, 3, 'shade']] } },
  { id: 's16', key: 'nice', name: 'Nice.', note: '69. no further comment.',
    icon: { f: 'daily', r: [[5, 7, 9, 7, 'base'], [6, 2, 3, 5, 'base'], [2, 8, 2, 6, 'shade'], [10, 9, 4, 1, 'shade'], [10, 11, 4, 1, 'shade']] } },
  { id: 's17', key: 'midnight_oil', name: 'Midnight Oil', note: 'the day changed. you did not notice.',
    icon: { f: 'leg', r: [[6, 7, 4, 7, 'base'], [7, 2, 2, 4, 'shade'], [7, 4, 1, 1, 'hi'], [4, 14, 8, 1, 'shade']] } },
  { id: 's18', key: 'good_sport', name: 'Good Sport', note: 'said gg and meant it. probably.',
    icon: { f: 'daily', r: [[3, 3, 4, 2, 'base'], [9, 3, 4, 2, 'base'], [2, 5, 12, 4, 'base'], [4, 9, 8, 2, 'base'], [6, 11, 4, 2, 'base'], [7, 13, 2, 1, 'base'], [4, 5, 1, 2, 'hi']] } },
  { id: 's19', key: 'full_house', name: 'Full House', note: 'sixteen seats, all taken.',
    icon: { f: 'streak', r: [[7, 1, 2, 2, 'shade'], [5, 3, 6, 2, 'shade'], [3, 5, 10, 2, 'shade'], [4, 7, 8, 7, 'base'], [7, 10, 2, 4, 'bg']] } },
  { id: 's20', key: 'rock', name: "It's a rock.", note: 'attendance confirmed',
    icon: { f: 'stone', r: [[4, 8, 9, 5, 'base'], [3, 9, 11, 3, 'base'], [5, 7, 6, 1, 'base'], [4, 12, 9, 1, 'shade']] } },
  { id: 's21', key: 'wrong_box', name: 'Wrong Box', note: 'so close. wrong box.',
    icon: { f: 'volume', r: [[1, 4, 14, 9, 'base'], [2, 5, 2, 1, 'shade'], [4, 6, 2, 1, 'shade'], [6, 7, 4, 1, 'shade'], [10, 6, 2, 1, 'shade'], [12, 5, 2, 1, 'shade']] } },
];
const BY_KEY = new Map(DEFS.map(d => [d.key, d]));
const BY_ID = new Map(DEFS.map(d => [d.id, d]));

// ── Pure checks (unit tested) ────────────────────────────────────────────────
const lettersOnly = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const isPalindrome = w => w.length >= 3 && w === [...w].reverse().join('');
const GG = /^gg(s|wp| wp)?[.!]*$/i;
const isGg = text => GG.test(String(text || '').trim());

// The quirks one accepted word can set off on its own.
// w: { word, prompt, name, msLeft, rejectsThisTurn }
function wordSecrets(w) {
  const out = [];
  const word = String(w.word || '').toLowerCase();
  if (!word) return out;
  if (word === 'bomb' || word === 'fuse' || word === 'party') out.push('on_brand');
  if (!/[aeiou]/.test(word)) out.push('y_not');
  if (isPalindrome(word)) out.push('palindrome');
  const name = lettersOnly(w.name);
  if (name.length >= 3 && word.includes(name)) out.push('self_titled');
  if (String(w.prompt || '').length === 2 && word.length >= 15) out.push('long_way');
  if (word.includes('zz')) out.push('snooze');
  if (Number.isFinite(w.msLeft) && w.msLeft < 300) out.push('close_shave');
  if (Number(w.rejectsThisTurn) >= 5) out.push('typo_artist');
  return out;
}
// CAT then CATALOG: the word swallows the previous player's whole word.
const isCopycat = (word, prevWord) => !!prevWord && word.length > prevWord.length && word.includes(prevWord);

// One distinct person per account or device, the same rule batch 80 uses.
function countIdentities(seats) {
  const parent = new Map();
  const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const add = (k) => { if (!parent.has(k)) parent.set(k, k); return k; };
  let lone = 0;
  for (const seat of Array.isArray(seats) ? seats : []) {
    if (!seat) continue;
    const keys = [];
    if (seat.u != null) keys.push(add('u:' + seat.u));
    if (seat.d) keys.push(add('d:' + seat.d));
    if (!keys.length) { lone += 1; continue; }
    if (keys.length === 2) parent.set(find(keys[0]), find(keys[1]));
  }
  const roots = new Set();
  for (const k of parent.keys()) roots.add(find(k));
  return roots.size + lone;
}

// What the shelf gets: earned secrets only, oldest first, each with its name,
// small print and icon. Nothing about the ones not earned, not even a count.
function shelf(earnedRows) {
  const out = [];
  for (const r of earnedRows || []) {
    const d = BY_ID.get(r.id);
    if (d && r.earned_at) out.push({ id: d.id, name: d.name, note: d.note, earned_at: r.earned_at, icon: d.icon });
  }
  out.sort((a, b) => new Date(a.earned_at) - new Date(b.earned_at) || (a.id < b.id ? -1 : 1));
  return out;
}

const FULL_HOUSE_SEATS = 16;
const HOT_POTATO_MS = 2000;
const GG_WINDOW_MS = 15 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function createSecrets({
  storage,
  isValid = () => false,        // (word, prompt, usedWords) -> boolean: the game's own word check
  onNew = null,                 // (uid, id) after a trophy is really new for that account
  now = () => Date.now(),
  log = (...x) => console.error(...x),
  queueMax = 2000,              // waiting database work; when full, new work is dropped
  cacheMax = 5000,              // accounts whose earned ids are remembered
  seenMax = 20000,              // words known to have been played before
  retryMs = 5000, maxTries = 3,
} = {}) {
  const enabled = !!storage && storage.name === 'postgres' && typeof storage.secretAward === 'function';
  const known = new Map();      // uid -> Set of ids already tried (earned, or being written)
  const seenWords = new Set();  // words that are certainly not new to the site
  const queue = [];
  let working = false, dropped = 0;
  const stats = { ops: 0, awarded: 0, failed: 0 };

  const okUid = uid => Number.isSafeInteger(uid) && uid > 0;
  function knownSet(uid) {
    let s = known.get(uid);
    if (!s) {
      if (known.size >= cacheMax) known.delete(known.keys().next().value);
      known.set(uid, s = new Set());
    }
    return s;
  }
  function push(job) {
    if (queue.length >= queueMax) { dropped += 1; if (job.undo) job.undo(); return; }
    queue.push(job);
    kick();
  }
  function kick() {
    if (working) return;
    working = true;
    setImmediate(async () => { // after the turn that queued it has finished
      try {
      while (queue.length) {
        const job = queue.shift();
        try { stats.ops += 1; await job.run(); }
        catch (err) {
          stats.failed += 1;
          job.tries = (job.tries || 0) + 1;
          if (job.tries < maxTries) { const t = setTimeout(() => push(job), retryMs); if (t.unref) t.unref(); }
          else { if (job.undo) job.undo(); log('secret trophy write failed:', err && err.message); }
        }
      }
      } catch (err) { log('secret trophies worker failed:', err && err.message); }
      working = false;
      if (dropped) { log('secret trophies: dropped ' + dropped + ' waiting items (queue full)'); dropped = 0; }
      if (queue.length) kick();
    });
  }

  function award(uid, key) {
    if (!enabled || uid == null) return;
    uid = Number(uid);
    const d = BY_KEY.get(key);
    if (!okUid(uid) || !d) return;
    const mine = knownSet(uid);
    if (mine.has(d.id)) return;
    mine.add(d.id);
    push({
      run: async () => {
        const fresh = await storage.secretAward(uid, d.id);
        if (fresh) { stats.awarded += 1; if (onNew) { try { onNew(uid, d.id); } catch (e) { /* a notice never breaks the queue */ } } }
      },
      undo: () => { const s = known.get(uid); if (s) s.delete(d.id); }, // not written: let a later play try again
    });
  }
  // First Discovery: has any OTHER game ever recorded this word? One indexed
  // read, off the turn, and only for a word this process has not seen before.
  function checkFirst(uid, word, gameId) {
    if (!enabled || !okUid(Number(uid))) return;
    uid = Number(uid);
    const id = BY_KEY.get('first_discovery').id;
    const wasSeen = seenWords.has(word);
    noteSeen(word);
    if (wasSeen || knownSet(uid).has(id)) return;
    push({ run: async () => { if (await storage.secretWordIsNew(word, String(gameId))) award(uid, 'first_discovery'); } });
  }
  function noteSeen(word) {
    if (seenWords.size >= seenMax) seenWords.clear();
    seenWords.add(word);
  }

  const safe = fn => (...args) => { try { return fn(...args); } catch (err) { log('secret trophies failed:', err && err.message); } };
  const st = p => p.sec || (p.sec = { turns: 0, rough: false, rej: 0, box: 0, photo: null });
  const fair = game => !!(game && game.sec && game.sec.fair);
  function wordHits(p, word, prompt, msLeft, rejects, gameId) {
    for (const key of wordSecrets({ word, prompt, name: p.name, msLeft, rejectsThisTurn: rejects })) award(p.userId, key);
    if (p.userId != null) checkFirst(p.userId, word, gameId); else noteSeen(word);
  }
  // Someone is out or has lost: a "gg" in room chat within 15 s counts.
  function markLost(room, p) {
    if (!room || p.userId == null) return;
    const m = room.secOut || (room.secOut = new Map());
    if (m.size >= 64) { for (const [u, at] of m) if (now() - at > GG_WINDOW_MS) m.delete(u); }
    m.set(Number(p.userId), now());
  }

  // ── Room games (Classic, Scramble, Duel) ──
  const gameStart = safe((game) => {
    if (!enabled || !game) return;
    game.sec = { fair: countIdentities(game.seatIds) >= 2, prev: null, who: new Map(), potato: [], lastOut: null };
    if (!game.sec.fair) return;
    if (game.players.length >= FULL_HOUSE_SEATS) for (const p of game.players) award(p.userId, 'full_house');
  });
  // Classic: the player whose turn begins. Scramble: called once per round.
  const turnStart = safe((game) => {
    if (!fair(game)) return;
    const alive = game.players.filter(p => p.lives > 0);
    if (game.mode === 'scramble') { for (const p of alive) { const s = st(p); s.turns += 1; s.rej = 0; } }
    else { const cur = game.players[game.currentIndex]; if (cur) st(cur).turns += 1; }
    // Photo Finish, part one: down to two, one on a last life, the other untouched.
    if (alive.length === 2) {
      const [a, b] = alive;
      if (a.lives === 1 && b.stats.livesLost === 0 && b.lives >= 2) st(a).photo = b;
      if (b.lives === 1 && a.stats.livesLost === 0 && a.lives >= 2) st(b).photo = a;
    }
  });
  // A word the game turned down (already counted in game.turnAttempts for Classic).
  const rejected = safe((game, p, word) => {
    if (!fair(game) || !p) return;
    if (game.mode === 'scramble') st(p).rej += 1;
    const owner = game.sec.who.get(word);
    if (owner && owner !== p) award(p.userId, 'great_minds');
  });
  // An accepted word. msTaken is from the start of the turn or round.
  const accepted = safe((game, p, word, msTaken) => {
    if (!enabled || !game || !p) return;
    if (!fair(game)) { noteSeen(word); return; }
    const sec = game.sec;
    const scramble = game.mode === 'scramble';
    const msLeft = Number(game.effTimer) * 1000 - msTaken;
    const rejects = scramble ? st(p).rej : Number(game.turnAttempts || 0);
    wordHits(p, word, game.prompt, msLeft, rejects, game.gameId);
    sec.who.set(word, p);
    if (scramble) return; // hidden, simultaneous words: no previous player, no lap
    if (sec.prev && sec.prev.p !== p && isCopycat(word, sec.prev.word)) award(p.userId, 'copycat');
    sec.prev = { p, word };
    // Hot Potato: every living seat answers in under two seconds, one full lap.
    if (game.mode === 'classic' && msTaken < HOT_POTATO_MS) {
      sec.potato.push(p);
      if (sec.potato.length > 48) sec.potato = sec.potato.slice(-16);
      const alive = game.players.filter(x => x.lives > 0);
      const lap = sec.potato.slice(-alive.length);
      if (alive.length >= 3 && lap.length === alive.length && alive.every(x => lap.includes(x))) {
        for (const x of alive) award(x.userId, 'hot_potato');
        sec.potato = [];
      }
    } else sec.potato = [];
  });
  // A life is gone (Classic: the fuse ran out; Scramble: the round's losers).
  const lifeLost = safe((room, game, p, submitted) => {
    if (!fair(game) || !p) return;
    const sec = game.sec, s = st(p);
    sec.prev = null; sec.potato = [];
    if (s.turns === 1) s.rough = true;
    if (s.box === game.round && !submitted) award(p.userId, 'wrong_box');
    if (p.lives === 0) {
      sec.lastOut = p;
      if (game.round === 13) award(p.userId, 'unlucky_13');
      markLost(room, p);
    }
  });
  const gameEnd = safe((room, game, winner) => {
    if (!fair(game)) return;
    for (const p of game.players) { // players who left early are not in this list
      const s = st(p);
      if (winner && p === winner) {
        if (s.rough) award(p.userId, 'rough_start');
        if (p.lives === 1 && s.photo && s.photo === game.sec.lastOut && game.players.includes(s.photo)) award(p.userId, 'photo_finish');
        continue;
      }
      if (p.stats.words.length === 0 && s.turns >= 3) award(p.userId, 'rock');
      markLost(room, p); // the game is lost now, whenever they went out
    }
  });
  // Room chat. Wrong Box: the answer, typed into chat on your own turn.
  // Good Sport: "gg" soon after going out or losing.
  const chat = safe((room, socketId, uid, text) => {
    if (!enabled || !room || uid == null) return;
    uid = Number(uid);
    const game = room.game;
    if (fair(game)) {
      const word = String(text).trim().toLowerCase();
      if (/^[a-z]{3,45}$/.test(word)) {
        if (game.mode === 'scramble') {
          const p = game.players.find(x => x.id === socketId);
          if (p && p.lives > 0 && game.phase === 'round' && !game.roundSubs.has(p.id) && !game.usedWords.has(word) && isValid(word, game.prompt, new Set())) st(p).box = game.round;
        } else {
          const cur = game.players[game.currentIndex];
          const blocked = game.currentRestriction && [...word].some(ch => game.currentRestriction.has(ch));
          if (cur && cur.id === socketId && !blocked && isValid(word, game.prompt, game.usedWords)) st(cur).box = game.round;
        }
      }
    }
    const out = room.secOut && room.secOut.get(uid);
    if (out != null && isGg(text)) {
      room.secOut.delete(uid);
      if (now() - out <= GG_WINDOW_MS) award(uid, 'good_sport');
    }
  });

  // ── Daily (solo by design; the run is the scoring run, one per day) ──
  const dailyReject = safe((session) => { if (enabled && session) session.secRej = (session.secRej || 0) + 1; });
  const dailyWord = safe((session, word, prompt, elapsedMs, timerMs) => {
    if (!enabled || !session) return;
    const rejects = session.secRej || 0;
    session.secRej = 0;
    wordHits({ userId: session.userId, name: session.name }, word, prompt, timerMs - elapsedMs, rejects, session.id);
  });
  const dailyEnd = safe((session) => {
    if (!enabled || !session) return;
    if (session.score === 69) award(session.userId, 'nice');
  });
  // The UTC day just rolled over. Any run of the old day whose fuse was still
  // burning at midnight was in the middle of it.
  const dailyRollover = safe((sessions, oldDateInt, fuseMs) => {
    if (!enabled || !sessions || !oldDateInt) return;
    const y = Math.floor(oldDateInt / 10000), m = Math.floor(oldDateInt / 100) % 100, d = oldDateInt % 100;
    const midnight = Date.UTC(y, m - 1, d) + DAY_MS;
    for (const s of sessions.values()) {
      if (s.finished || s.date !== oldDateInt || s.userId == null) continue;
      if (s.promptStartedAt < midnight && midnight - s.promptStartedAt <= fuseMs) award(s.userId, 'midnight_oil');
    }
  });

  async function idle() {
    for (let i = 0; i < 5000; i++) {
      if (!working && !queue.length) return;
      await new Promise(r => setTimeout(r, 2));
    }
  }
  return { enabled, award, gameStart, turnStart, rejected, accepted, lifeLost, gameEnd, chat, dailyReject, dailyWord, dailyEnd, dailyRollover,
    _idle: idle, _stats: stats, _state: () => ({ queued: queue.length, known: known.size, seen: seenWords.size }) };
}

module.exports = { createSecrets, shelf, wordSecrets, isCopycat, isPalindrome, isGg, countIdentities, DEFS };
