// Batch 100: Defuse Together. A co-op room setting for Classic (never Quick
// Play, Scramble or a duel). The whole table shares one pool of lives against
// the bomb and tries to clear GOAL prompts. Turns rotate as in Classic; a
// timeout costs the shared pool one life and nobody is eliminated on their
// own. Every seat's `lives` mirrors the pool, so the existing rotation, hearts
// and "alive" checks keep working unchanged: the table goes out together.
//
// Co-op games are never rated and never count as a win or a loss anywhere
// (achievements, win streaks, duel rating, win-based secret trophies). Words
// still go to word_events with mode 'coop', so rarity, the vault, word
// achievements and legendaries count them like any room game: they are real
// play under a real fuse.
//
// game.coop exists only in a co-op game: { lives, cleared, goal }.

const GOAL = 40;      // prompts the table has to clear
const POOL = 3;       // shared lives
const MIN_FUSE = 3;   // seconds; the fuse never gets shorter than this

// The fuse for the next prompt, in seconds. Prompt 1 burns for the room's
// timer setting; each prompt cleared takes off an equal step, so prompt GOAL
// burns for half of it. Linear, rounded to a tenth, never below MIN_FUSE.
//   timer 15: 15.0, 14.8, ... 11.3 at prompt 20, ... 7.5 at prompt 40
//   timer 10: 10.0, ... 5.0 at prompt 40;  timer 5: 5.0, ... 3.0 from prompt 32
function fuseFor(baseSeconds, cleared) {
  const base = Math.max(MIN_FUSE, Number(baseSeconds) || 0);
  const k = Math.min(Math.max(0, cleared | 0), GOAL - 1);
  const t = base * (1 - 0.5 * k / (GOAL - 1));
  return Math.max(MIN_FUSE, Math.round(t * 10) / 10);
}

function createCoop({ record, hash }) {
  // Called once from beginGame, before the first turn.
  function start(game) {
    game.coop = { lives: POOL, cleared: 0, goal: GOAL };
    for (const p of game.players) p.lives = POOL;
  }
  function state(game) {
    const c = game.coop;
    return { lives: c.lives, cleared: c.cleared, goal: c.goal };
  }
  function fuse(game) { return fuseFor(game.settings.timerDuration, game.coop.cleared); }
  // An accepted word clears the prompt. Returns true when the table has won.
  function cleared(game) {
    game.coop.cleared += 1;
    return game.coop.cleared >= game.coop.goal;
  }
  // A timeout: one life off the pool, mirrored onto every seat. Returns true
  // when the pool is empty.
  function miss(game) {
    const c = game.coop;
    c.lives = Math.max(0, c.lives - 1);
    for (const p of game.players) p.lives = c.lives;
    return c.lives <= 0;
  }
  // The results block, the room's best run this session, and one stored row.
  // Never awaited: record() is the caller's fire-and-forget write with a timeout.
  function finish(code, room, game, everyone) {
    const c = game.coop;
    const won = c.cleared >= c.goal;
    const words = everyone.map(p => ({ id: p.id, name: p.name, accountId: p.userId ?? null, count: p.stats.words.length }));
    const run = { cleared: c.cleared, won };
    const prev = room.coopBest;
    if (!prev || run.cleared > prev.cleared) room.coopBest = run;
    // Only a game where someone played counts as a run worth keeping.
    if (c.cleared > 0 || everyone.some(p => p.stats.livesLost > 0)) {
      if (!room.coopKey) room.coopKey = String(Math.random()).slice(2) + Date.now();
      const uids = [...new Set([...(game.seatUserIds || []), ...everyone.map(p => p.userId)].filter(u => u != null).map(Number))];
      record({ roomHash: hash(code + ':' + room.coopKey), userIds: uids, cleared: c.cleared, clearedAll: won, gameId: game.gameId });
    }
    return { won, cleared: c.cleared, goal: c.goal, words, best: room.coopBest };
  }
  return { start, state, fuse, cleared, miss, finish };
}

module.exports = { createCoop, fuseFor, GOAL, POOL, MIN_FUSE };
