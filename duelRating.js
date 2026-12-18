// Batch 93: duel rating. Pure rules and maths, no database and no sockets, so
// every number here can be checked by hand (test/rating.test.js does).
//
// Elo, integer ratings, everyone starts at START:
//   expected score of the winner  Ew = 1 / (1 + 10 ^ ((Rloser - Rwinner) / 400))
//   winner gains                  round(Kw * (1 - Ew))
//   loser loses                   round(Kl * (1 - Ew))
// K is per player: K_NEW for their first K_NEW_GAMES rated duels, then K_SETTLED.
// The two K values can differ, so a game is not always zero-sum. Every rated
// duel moves both players by at least 1 point.

const START = 1000;
const K_NEW = 32;
const K_SETTLED = 24;
const K_NEW_GAMES = 20;
const PAIR_CAP = 5;                       // rated duels between the same two accounts...
const PAIR_WINDOW_MS = 24 * 60 * 60 * 1000; // ...in a rolling window this long
const LADDER_MIN_GAMES = 5;               // rated duels needed to appear on the ladder
const LADDER_ACTIVE_DAYS = 30;            // and one of them this recently
const LADDER_SIZE = 50;

// Tier names by rating. `min` is the lowest rating in the tier; keep the list
// sorted high to low. Rename freely: nothing else depends on the names.
const TIERS = [
  { min: 1500, name: 'Powder Keg' },
  { min: 1350, name: 'Dynamite' },
  { min: 1200, name: 'Firecracker' },
  { min: 1050, name: 'Fuse' },
  { min: 900, name: 'Spark' },
  { min: -Infinity, name: 'Damp Match' },
];

function tierFor(rating) {
  for (const t of TIERS) if (rating >= t.min) return t.name;
  return TIERS[TIERS.length - 1].name;
}

function kFor(games) { return games < K_NEW_GAMES ? K_NEW : K_SETTLED; }

// games = rated duels each player had finished BEFORE this one.
function elo(winnerRating, loserRating, winnerGames, loserGames) {
  const ew = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const deltaW = Math.max(1, Math.round(kFor(winnerGames) * (1 - ew)));
  const deltaL = -Math.max(1, Math.round(kFor(loserGames) * (1 - ew)));
  return { deltaW, deltaL };
}

// Whether a finished duel may be rated, from what the server itself knows.
// d = { queue, rematch, winner: {uid, deviceId}, loser: {uid, deviceId}, bothGone, winnerWords }
// Returns { record, eligible, reason }. `record` false means nothing is stored
// (a guest was playing, or one account on both sides). The per-pair daily cap
// is applied later, inside the storage transaction.
function judge(d) {
  const w = d && d.winner, l = d && d.loser;
  if (!w || !l) return { record: false, eligible: false, reason: 'no_winner' };
  if (w.uid == null || l.uid == null) return { record: false, eligible: false, reason: 'guest' };
  if (w.uid === l.uid) return { record: false, eligible: false, reason: 'same_account' };
  if (!d.queue) return { record: true, eligible: false, reason: d.rematch ? 'rematch' : 'not_queue' };
  if (!w.deviceId || !l.deviceId) return { record: true, eligible: false, reason: 'no_device' };
  if (w.deviceId === l.deviceId) return { record: true, eligible: false, reason: 'same_device' };
  if (d.bothGone) return { record: true, eligible: false, reason: 'both_disconnected' };
  // No free points: the winner must have landed at least one accepted word.
  if (!(d.winnerWords >= 1)) return { record: true, eligible: false, reason: 'no_play' };
  return { record: true, eligible: true, reason: null };
}

// What a player may see about a rating row (or the lack of one).
function publicView(row) {
  if (!row || !row.games) return { rated: false };
  return { rated: true, rating: row.rating, tier: tierFor(row.rating), games: row.games, wins: row.wins, losses: row.losses, peak: row.peak };
}

module.exports = { START, K_NEW, K_SETTLED, K_NEW_GAMES, PAIR_CAP, PAIR_WINDOW_MS, LADDER_MIN_GAMES, LADDER_ACTIVE_DAYS, LADDER_SIZE,
  TIERS, tierFor, kFor, elo, judge, publicView };
