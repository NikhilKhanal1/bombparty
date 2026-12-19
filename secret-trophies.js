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
// Stored in the existing `trophies` table under opaque ids s01..s25 (the shelf
// already reads that table once per Career load, so secrets cost no new read).

// Icons: same technique as the twelve shelf trophies in public/index.html
// (16 x 16 grid, rects only, roles base/shade/hi/bg, one palette family each).
// Two families are new and use theme variables only: 'stone' and 'bomb' (the logo's bomb).
const DEFS = [
  { id: 's01', key: 'on_brand', name: 'On Brand', note: 'you said the thing.', how: "Played BOMB, FUSE or PARTY.",
    icon: { f: 'bomb', r: [[5, 5, 6, 10, 'base'], [3, 7, 10, 6, 'base'], [4, 6, 8, 8, 'base'], [6, 3, 4, 2, 'shade'], [9, 1, 2, 2, 'shade'], [11, 0, 2, 2, 'hi']] } },
  { id: 's02', key: 'y_not', name: 'Y Not', note: "vowels are optional.", how: "Played a word with no vowels.",
    icon: { f: 'unique', r: [[3, 2, 3, 4, 'base'], [10, 2, 3, 4, 'base'], [4, 6, 8, 2, 'base'], [6, 8, 4, 6, 'base'], [3, 2, 1, 1, 'hi']] } },
  { id: 's03', key: 'palindrome', name: 'There and Back', note: "same both ways!", how: "Played a palindrome.",
    icon: { f: 'volume', r: [[1, 3, 2, 10, 'base'], [3, 8, 3, 5, 'base'], [3, 10, 2, 1, 'bg'], [13, 3, 2, 10, 'base'], [10, 8, 3, 5, 'base'], [11, 10, 2, 1, 'bg'], [7, 2, 2, 5, 'shade'], [7, 9, 2, 5, 'shade']] } },
  { id: 's04', key: 'self_titled', name: 'Self-Titled', note: 'subtle.', how: "Played a word containing your own name.",
    icon: { f: 'streak', r: [[2, 3, 12, 10, 'base'], [3, 7, 10, 5, 'hi'], [5, 4, 6, 1, 'hi'], [4, 9, 2, 2, 'base'], [7, 9, 2, 2, 'base'], [10, 9, 2, 2, 'base']] } },
  { id: 's05', key: 'copycat', name: 'Copycat', note: 'theirs, but longer.', how: "Played a word containing the previous player's whole word.",
    icon: { f: 'streak', r: [[3, 2, 3, 3, 'base'], [10, 2, 3, 3, 'base'], [3, 4, 10, 9, 'base'], [5, 7, 2, 2, 'bg'], [9, 7, 2, 2, 'bg'], [7, 10, 2, 1, 'shade']] } },
  { id: 's06', key: 'long_way', name: 'The Long Way Round', note: "Now you're showing off", how: "Played a 15+ letter word on a 2-letter prompt.",
    icon: { f: 'daily', r: [[1, 12, 13, 2, 'base'], [12, 4, 2, 8, 'base'], [5, 4, 7, 2, 'base'], [5, 4, 2, 5, 'base'], [3, 8, 6, 2, 'base']] } },
  { id: 's07', key: 'first_discovery', name: 'First Discovery', note: "You're the first to play this!", how: "Played a word nobody on the site had played before.",
    icon: { f: 'streak', r: [[5, 2, 1, 11, 'shade'], [6, 2, 7, 5, 'base'], [2, 13, 12, 2, 'shade'], [6, 2, 2, 1, 'hi']] } },
  { id: 's08', key: 'snooze', name: 'Snooze', note: "Eepy", how: "Played a word with a double z.",
    icon: { f: 'speed', r: [[1, 7, 8, 2, 'base'], [6, 9, 3, 2, 'base'], [3, 11, 3, 2, 'base'], [1, 13, 8, 2, 'base'], [10, 1, 6, 2, 'base'], [13, 3, 2, 1, 'base'], [11, 4, 2, 1, 'base'], [10, 5, 6, 2, 'base']] } },
  { id: 's09', key: 'close_shave', name: 'Close Shave', note: "By a bee's nosehair", how: "Landed a word with under 0.3 seconds left.",
    icon: { f: 'bomb', r: [[12, 3, 4, 12, 'base'], [10, 5, 2, 8, 'base'], [8, 8, 2, 3, 'shade'], [7, 9, 1, 1, 'shade'], [4, 8, 3, 3, 'hi'], [5, 6, 1, 2, 'hi'], [5, 11, 1, 2, 'hi'], [2, 9, 2, 1, 'hi']] } },
  { id: 's10', key: 'rough_start', name: 'Rough Start', note: "", how: "Lost a life on your first turn, then won the game.",
    icon: { f: 'streak', r: [[3, 2, 10, 12, 'base'], [3, 12, 10, 2, 'shade'], [1, 6, 14, 3, 'hi'], [6, 6, 1, 3, 'shade'], [9, 6, 1, 3, 'shade'], [3, 7, 1, 1, 'base'], [12, 7, 1, 1, 'base']] } },
  { id: 's11', key: 'typo_artist', name: 'Typo Artist', note: "Nobody rejects me six times and gets away with it!", how: "Landed a word after 5 rejected tries on one turn.",
    icon: { f: 'unique', r: [[5, 3, 10, 10, 'base'], [3, 5, 2, 6, 'base'], [1, 7, 2, 2, 'base'], [7, 5, 2, 2, 'bg'], [11, 5, 2, 2, 'bg'], [9, 7, 2, 2, 'bg'], [7, 9, 2, 2, 'bg'], [11, 9, 2, 2, 'bg']] } },
  { id: 's12', key: 'great_minds', name: 'Great Minds', note: "You're a follower", how: "Tried a word someone else had already played that game.",
    icon: { f: 'leg', r: [[7, 1, 8, 8, 'shade'], [1, 7, 8, 8, 'base'], [9, 3, 4, 1, 'bg'], [10, 4, 2, 2, 'bg'], [3, 9, 4, 1, 'bg'], [4, 10, 2, 3, 'bg'], [2, 8, 1, 1, 'hi']] } },
  { id: 's13', key: 'unlucky_13', name: 'Unlucky 13', note: "", how: "Went out on round 13.",
    icon: { f: 'unique', r: [[3, 3, 2, 10, 'base'], [1, 4, 2, 2, 'base'], [1, 11, 6, 2, 'base'], [8, 3, 6, 2, 'base'], [12, 3, 2, 10, 'base'], [9, 7, 4, 2, 'base'], [8, 11, 6, 2, 'base']] } },
  { id: 's14', key: 'photo_finish', name: 'Comeback SZN', note: "", how: "Won on your last life against a player who had lost none.",
    icon: { f: 'volume', r: [[3, 2, 1, 13, 'shade'], [4, 2, 9, 6, 'base'], [7, 2, 3, 2, 'bg'], [4, 4, 3, 2, 'bg'], [10, 4, 3, 2, 'bg'], [7, 6, 3, 2, 'bg'], [2, 0, 3, 2, 'hi']] } },
  { id: 's15', key: 'hot_potato', name: 'Hot Potato', note: "Ouch hot hot hot", how: "With 3 or more players left, everyone answered in under 2 seconds for a full lap.",
    icon: { f: 'leg', r: [[3, 8, 10, 6, 'base'], [2, 9, 12, 4, 'base'], [5, 7, 6, 1, 'base'], [5, 10, 1, 1, 'shade'], [9, 12, 1, 1, 'shade'], [10, 9, 1, 1, 'shade'], [5, 2, 1, 3, 'shade'], [8, 1, 1, 3, 'shade'], [11, 2, 1, 3, 'shade']] } },
  { id: 's16', key: 'nice', name: 'Nice.', note: "No comment", how: "Scored exactly 69 on the Daily.",
    icon: { f: 'daily', r: [[1, 3, 2, 10, 'base'], [3, 3, 4, 2, 'base'], [3, 8, 4, 5, 'base'], [4, 10, 2, 1, 'bg'], [13, 4, 2, 10, 'base'], [9, 12, 4, 2, 'base'], [9, 4, 4, 5, 'base'], [10, 6, 2, 1, 'bg']] } },
  { id: 's17', key: 'midnight_oil', name: 'Midnight Oil', note: "", how: "Your Daily fuse was burning as the UTC day changed.",
    icon: { f: 'leg', r: [[6, 7, 4, 7, 'base'], [7, 2, 2, 4, 'shade'], [7, 4, 1, 1, 'hi'], [4, 14, 8, 1, 'shade']] } },
  { id: 's18', key: 'good_sport', name: 'Good Sport', note: 'said gg and meant it. probably.', how: "Typed gg right after losing.",
    icon: { f: 'volume', r: [[5, 4, 6, 6, 'base'], [5, 8, 6, 2, 'shade'], [2, 10, 12, 2, 'base'], [6, 5, 1, 2, 'hi'], [13, 3, 1, 2, 'base'], [14, 6, 1, 1, 'base']] } },
  { id: 's19', key: 'full_house', name: 'Full House', note: "Sold out show!", how: "Played in a full 16-seat game.",
    icon: { f: 'streak', r: [[2, 2, 11, 11, 'base'], [4, 2, 1, 11, 'bg'], [7, 2, 1, 11, 'bg'], [10, 2, 1, 11, 'bg'], [2, 4, 11, 1, 'bg'], [2, 7, 11, 1, 'bg'], [2, 10, 11, 1, 'bg']] } },
  { id: 's20', key: 'rock', name: "It's a rock.", note: "Out there doing straight cardio", how: "Lost a whole game without landing a word.",
    icon: { f: 'stone', r: [[4, 8, 9, 5, 'base'], [3, 9, 11, 3, 'base'], [5, 7, 6, 1, 'base'], [4, 12, 9, 1, 'shade']] } },
  { id: 's21', key: 'wrong_box', name: 'Wrong Box', note: "Nice try, champ", how: "Typed the answer into chat on your own turn.",
    icon: { f: 'volume', r: [[8, 7, 7, 7, 'shade'], [9, 8, 5, 5, 'bg'], [1, 9, 5, 5, 'base'], [2, 5, 1, 2, 'base'], [4, 4, 1, 3, 'base'], [2, 10, 1, 1, 'hi']] } },
  // Batch 97. Contagious: the shelf card's small print is replaced with who it
  // was caught from and the chain length (see shelf()); this note is the fallback.
  { id: 's22', key: 'contagious', name: 'Contagious', note: 'caught it in a room game.', how: "Lost a life right after someone who had it landed a word.",
    icon: { f: 'unique', r: [[5, 5, 6, 6, 'base'], [4, 6, 8, 4, 'base'], [7, 2, 2, 3, 'shade'], [7, 11, 2, 3, 'shade'], [2, 7, 3, 2, 'shade'], [11, 7, 3, 2, 'shade'], [6, 6, 2, 2, 'hi']] } },
  { id: 's23', key: 'finish_sentence', name: 'Finish Their Sentence', note: 'played the word they were typing.', how: "Played the exact word the previous player was typing when their fuse ran out.",
    icon: { f: 'volume', r: [[2, 3, 12, 8, 'base'], [4, 11, 3, 2, 'base'], [4, 6, 2, 2, 'bg'], [7, 6, 2, 2, 'bg'], [10, 5, 1, 4, 'hi']] } },
  // Batch 110: Honk Words collections (see honkLanded below).
  { id: 's24', key: 'old_macdonald', name: 'Old MacDonald', note: 'E-I-E-I-O', how: "Played a word for every animal sound.",
    icon: { f: 'streak', r: [[6, 2, 4, 1, 'shade'], [4, 3, 8, 2, 'shade'], [2, 5, 12, 2, 'shade'], [3, 7, 10, 7, 'base'], [6, 9, 4, 5, 'bg'], [7, 5, 2, 1, 'hi'], [1, 14, 14, 1, 'shade']] } },
  { id: 's25', key: 'foley_artist', name: 'Foley Artist', note: 'Sound check.', how: "Played a word for every sound in the game.",
    icon: { f: 'volume', r: [[6, 1, 4, 6, 'base'], [7, 2, 1, 2, 'hi'], [4, 5, 1, 3, 'shade'], [11, 5, 1, 3, 'shade'], [4, 8, 8, 1, 'shade'], [7, 9, 2, 4, 'shade'], [5, 13, 6, 2, 'base']] } },
];
// Batch 110: Honk Words families. RECORDED is the client's own list of
// families with a clip (public/honk-sounds.js), so Foley Artist always asks for
// exactly the sounds the game can play.
const { familyFor: honkFamilyFor } = require('./honk');
const { HONK_LEVEL, HONK_ANIMALS } = require('./public/honk-sounds.js');
const HONK_RECORDED = Object.keys(HONK_LEVEL);
const BY_KEY = new Map(DEFS.map(d => [d.key, d]));
const BY_ID = new Map(DEFS.map(d => [d.id, d]));

// ── Pure checks (unit tested) ────────────────────────────────────────────────
const lettersOnly = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const isPalindrome = w => w.length >= 3 && w === [...w].reverse().join('');
const GG = /^gg(s|wp| wp)?[.!]*$/i;
const isGg = text => GG.test(String(text || '').trim());

// The quirks one accepted word can set off on its own.
// w: { word, prompt, msLeft, rejectsThisTurn }
function wordSecrets(w) {
  const out = [];
  const word = String(w.word || '').toLowerCase();
  if (!word) return out;
  if (word === 'bomb' || word === 'fuse' || word === 'party') out.push('on_brand');
  if (!/[aeiou]/.test(word)) out.push('y_not');
  if (isPalindrome(word)) out.push('palindrome');
  if (String(w.prompt || '').length === 2 && word.length >= 15) out.push('long_way');
  if (word.includes('zz')) out.push('snooze');
  if (Number.isFinite(w.msLeft) && w.msLeft < 300) out.push('close_shave');
  if (Number(w.rejectsThisTurn) >= 5) out.push('typo_artist');
  return out;
}
// Self-Titled: the word contains the ACCOUNT's display name (letters only, four or more).
function isSelfTitled(word, accountName) {
  const name = lettersOnly(accountName);
  return name.length >= 4 && String(word || '').toLowerCase().includes(name);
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
// The stored id (s01..s23) never leaves the server: it would give away how many
// there are. Each card carries `key`, whatever opaque string keyOf makes of the id.
// Batch 97: notes (optional) replaces the small print per trophy key, e.g.
// { contagious: 'caught from Ana. chain length 2.' }.
function shelf(earnedRows, keyOf, notes) {
  const out = [];
  for (const r of earnedRows || []) {
    const d = BY_ID.get(r.id);
    const note = (notes && typeof notes[d && d.key] === 'string') ? notes[d.key] : (d && d.note);
    if (d && r.earned_at) out.push({ key: String(keyOf(d.id)), name: d.name, note, how: d.how || '', earned_at: r.earned_at, icon: d.icon });
  }
  out.sort((a, b) => new Date(a.earned_at) - new Date(b.earned_at) || (a.key < b.key ? -1 : 1));
  return out;
}

const FULL_HOUSE_SEATS = 16;
const FULL_HOUSE_ACCOUNTS = 8;
const NAME_TTL_MS = 10 * 60 * 1000;
const HOT_POTATO_MS = 2000;
const GG_WINDOW_MS = 15 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Batch 97: Contagious small print. info is { depth, fromName } (fromName null
// when the name may not be shown); depth 0 is patient zero.
function contagiousNote(info) {
  if (!info) return null;
  if (!info.depth) return 'started the chain.';
  return 'caught from ' + (info.fromName || 'another player') + '. chain length ' + info.depth + '.';
}
// Batch 97: what Finish Their Sentence compares (the typing relay is raw text).
const typedWord = t => String(t || '').toLowerCase().replace(/[^a-z]/g, '');

function createSecrets({
  storage,
  patientZero = null,           // batch 97: the account that starts the Contagious chain
  isValid = () => false,        // (word, prompt, usedWords) -> boolean: the game's own word check
  onNew = null,                 // (uid, id) after a trophy is really new for that account
  now = () => Date.now(),
  log = (...x) => console.error(...x),
  queueMax = 2000,              // waiting database work; when full, new work is dropped
  cacheMax = 5000,              // accounts whose earned ids are remembered
  seenMax = 20000,              // words known to have been played before
  retryMs = 5000, maxTries = 3,
  afkRetire = 3,                // consecutive silent turns after which the game calls a seat "away"
} = {}) {
  const enabled = !!storage && storage.name === 'postgres' && typeof storage.secretAward === 'function';
  const known = new Map();      // uid -> Set of ids already tried (earned, or being written)
  const seenWords = new Set();  // words that are certainly not new to the site
  const names = new Map();      // uid -> { name, at, wait }: account display names, read off the turn
  const honkHave = new Map();   // batch 110: uid -> Set of Honk Words families already stored
  const queue = [];
  let working = false, dropped = 0;
  const stats = { ops: 0, awarded: 0, failed: 0 };

  const okUid = uid => Number.isSafeInteger(uid) && uid > 0;
  // Batch 97: Contagious. Every carrier, loaded once through the queue; null
  // until loaded (nothing is caught in the first moments after a boot).
  let carriers = null;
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
  // Self-Titled goes by the account's own display name, never the nickname a
  // client sent with a room or a Daily. The name is read once per account every
  // ten minutes, through the queue; words played while it loads are checked after.
  function checkSelfTitled(uid, word) {
    if (!enabled || !okUid(Number(uid)) || word.length < 4) return;
    uid = Number(uid);
    if (knownSet(uid).has(BY_KEY.get('self_titled').id)) return;
    const c = names.get(uid);
    if (c && c.wait) { if (c.wait.length < 20) c.wait.push(word); return; }
    if (c && now() - c.at < NAME_TTL_MS) { if (isSelfTitled(word, c.name)) award(uid, 'self_titled'); return; }
    if (names.size >= cacheMax) names.delete(names.keys().next().value);
    const entry = { name: null, at: now(), wait: [word] };
    names.set(uid, entry);
    push({
      run: async () => {
        entry.name = await storage.secretAccountName(uid);
        const words = entry.wait; entry.wait = null; entry.at = now();
        if (words.some(w => isSelfTitled(w, entry.name))) award(uid, 'self_titled');
      },
      undo: () => { if (names.get(uid) === entry) names.delete(uid); },
    });
  }
  function noteSeen(word) {
    if (seenWords.size >= seenMax) seenWords.clear();
    seenWords.add(word);
  }

  // Batch 110: Old MacDonald and Foley Artist. Every family an account has
  // landed a Honk Words word for is stored once (lifetime, own words, room
  // games). This runs from the accepted word, not from the honk itself, so a
  // sound the room rate limit (or Scramble's one honk per round) kept quiet
  // still counts. A family already known for the account costs nothing; a new
  // one is one write through the queue, which returns the account's full set.
  function honkCheck(uid, have) {
    if (HONK_ANIMALS.every(f => have.has(f))) award(uid, 'old_macdonald');
    if (HONK_RECORDED.length && HONK_RECORDED.every(f => have.has(f))) award(uid, 'foley_artist');
  }
  function honkLanded(uid, word) {
    if (!enabled || uid == null || typeof storage.honkFamilyAdd !== 'function') return;
    uid = Number(uid);
    if (!okUid(uid)) return;
    const fam = honkFamilyFor(word);
    if (!fam) return;
    let have = honkHave.get(uid);
    if (have && have.has(fam)) return;
    if (!have) {
      if (honkHave.size >= cacheMax) honkHave.delete(honkHave.keys().next().value);
      honkHave.set(uid, have = new Set());
    }
    have.add(fam);
    push({
      run: async () => {
        const all = await storage.honkFamilyAdd(uid, fam);
        const s = honkHave.get(uid) || have;
        for (const f of all || []) s.add(f);
        honkCheck(uid, s);
      },
      undo: () => { const s = honkHave.get(uid); if (s) s.delete(fam); }, // not stored: a later word tries again
    });
  }

  const safe = fn => (...args) => { try { return fn(...args); } catch (err) { log('secret trophies failed:', err && err.message); } };
  const st = p => p.sec || (p.sec = { turns: 0, rough: false, rej: 0, tries: 0, box: 0, photo: null });
  const fair = game => !!(game && game.sec && game.sec.fair);
  function wordHits(p, word, prompt, msLeft, rejects, gameId) {
    for (const key of wordSecrets({ word, prompt, msLeft, rejectsThisTurn: rejects })) award(p.userId, key);
    if (p.userId != null) { checkSelfTitled(p.userId, word); checkFirst(p.userId, word, gameId); } else noteSeen(word);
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
    game.sec = { fair: countIdentities(game.seatIds) >= 2, prev: null, who: new Map(), potato: [], lastOut: null,
      seq: 0, lastAcc: null, typed: new Map(), finish: null }; // batch 97
    if (!game.sec.fair) return;
    // Full House: sixteen seats, sixteen different people, at least eight of them signed in.
    if (game.players.length >= FULL_HOUSE_SEATS && countIdentities(game.seatIds) >= FULL_HOUSE_SEATS
      && new Set(game.players.map(p => p.userId).filter(u => u != null)).size >= FULL_HOUSE_ACCOUNTS) {
      for (const p of game.players) award(p.userId, 'full_house');
    }
  });
  // Classic: the player whose turn begins. Scramble: called once per round.
  const turnStart = safe((game) => {
    if (!fair(game)) return;
    const alive = game.players.filter(p => p.lives > 0);
    if (game.mode === 'scramble') { for (const p of alive) { const s = st(p); s.turns += 1; s.rej = 0; } }
    else {
      const cur = game.players[game.currentIndex]; if (cur) st(cur).turns += 1;
      game.sec.seq = (game.sec.seq || 0) + 1; // batch 97: turn counter
      if (cur && game.sec.typed) game.sec.typed.delete(cur.id); // batch 97: a fresh turn starts with nothing typed
    }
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
    const s = st(p);
    s.tries += 1;
    if (game.mode === 'scramble') s.rej += 1;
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
    honkLanded(p.userId, word); // batch 110: Honk Words fire in every room game mode
    sec.who.set(word, p);
    if (scramble) return; // hidden, simultaneous words: no previous player, no lap
    // Batch 97: Finish Their Sentence. The word the player before was visibly
    // typing when their fuse ran out, landed on the very next turn.
    const fin = sec.finish;
    if (game.mode === 'classic' && fin && fin.seq === sec.seq - 1 && fin.p !== p && fin.word === word) award(p.userId, 'finish_sentence');
    sec.lastAcc = { p, seq: sec.seq }; // batch 97: Contagious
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
    // Batch 97: what this player was visibly typing when the fuse ran out (Classic).
    sec.finish = null;
    if (game.mode === 'classic' && !submitted) {
      const w = typedWord(sec.typed && sec.typed.get(p.id));
      if (w.length >= 2) sec.finish = { word: w, seq: sec.seq || 0, p };
    }
    caught(game, p);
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
      // It's a rock.: there, trying, and still nothing. A seat the game retired as away is not there.
      const away = Number(p.afkTimeouts || 0) >= afkRetire || Number(p.scrambleMissStreak || 0) >= afkRetire;
      if (p.stats.words.length === 0 && s.turns >= 3 && s.tries >= 1 && !away) award(p.userId, 'rock');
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

  // ── Batch 97: Contagious ──
  // Patient zero carries it from the start. Anyone signed in catches it by
  // losing a life right after a carrier landed a word: Classic and Sabotage,
  // the very next turn; Scramble, the same round (from the best word a carrier
  // landed that round). Fair-play games only, like every other secret.
  function loadCarriers() {
    if (!enabled || typeof storage.contagionCarriers !== 'function') return;
    push({ run: async () => {
      const pz = Number(patientZero);
      if (okUid(pz)) { await storage.contagionSeed(pz); award(pz, 'contagious'); } // both idempotent
      const list = await storage.contagionCarriers();
      carriers = new Set(list.map(Number));
      if (okUid(pz)) carriers.add(pz);
    } });
  }
  function caught(game, p) {
    if (!carriers || p.userId == null) return;
    const uid = Number(p.userId);
    if (!okUid(uid) || carriers.has(uid)) return;
    const sec = game.sec;
    let from = null;
    if (game.mode === 'scramble') {
      let best = null;
      for (const [sid, sub] of game.roundSubs || []) {
        const x = game.players.find(q => q.id === sid);
        if (!x || x === p || x.userId == null || !carriers.has(Number(x.userId))) continue;
        if (!best || sub.points > best.sub.points || (sub.points === best.sub.points && sub.ms < best.sub.ms)) best = { x, sub };
      }
      from = best && best.x;
    } else if (sec.lastAcc && sec.lastAcc.seq === (sec.seq || 0) - 1 && sec.lastAcc.p !== p) {
      const x = sec.lastAcc.p;
      if (x.userId != null && carriers.has(Number(x.userId))) from = x;
    }
    if (!from || Number(from.userId) === uid) return;
    const fromUid = Number(from.userId);
    carriers.add(uid);
    push({
      run: async () => { if (await storage.contagionCatch(uid, fromUid, game.gameId)) award(uid, 'contagious'); },
      undo: () => { if (carriers) carriers.delete(uid); },
    });
  }
  // The Classic typing relay: the last text each seat showed the room this turn.
  const typing = safe((game, socketId, text) => {
    if (!fair(game) || game.mode !== 'classic') return;
    const cur = game.players[game.currentIndex];
    if (!cur || cur.id !== socketId) return;
    game.sec.typed.set(socketId, String(text || '').slice(0, 64));
  });
  loadCarriers();

  // ── Daily (solo by design; the run is the scoring run, one per day) ──
  const dailyReject = safe((session) => { if (enabled && session) session.secRej = (session.secRej || 0) + 1; });
  const dailyWord = safe((session, word, prompt, elapsedMs, timerMs) => {
    if (!enabled || !session) return;
    const rejects = session.secRej || 0;
    session.secRej = 0;
    wordHits({ userId: session.userId }, word, prompt, timerMs - elapsedMs, rejects, session.id);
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
  return { enabled, award, gameStart, turnStart, rejected, accepted, lifeLost, gameEnd, chat, typing, dailyReject, dailyWord, dailyEnd, dailyRollover,
    _idle: idle, _stats: stats, _state: () => ({ queued: queue.length, known: known.size, honk: honkHave.size, seen: seenWords.size, carriers: carriers ? carriers.size : null }) };
}

module.exports = { HONK_RECORDED, HONK_ANIMALS, createSecrets, shelf, contagiousNote, typedWord, wordSecrets, isSelfTitled, isCopycat, isPalindrome, isGg, countIdentities, DEFS };
