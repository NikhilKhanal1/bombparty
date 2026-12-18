// Batch 100: Haunting. A room setting for Classic (never Quick Play, Scramble
// or a duel). A player who is eliminated becomes a ghost and keeps watching.
// Once per lap of the living players, each ghost may choose the prompt for one
// upcoming turn of a living player:
//
//   1. The ghost opens a choice. The server draws three candidate prompts and
//      keeps them; the ghost sees three face-down cards (nothing about the
//      prompts leaves the server yet).
//   2. The ghost flips one card. Only that prompt is sent, to that ghost. The
//      flip commits the ghost's pick for this lap.
//   3. The ghost names a living player. The prompt is assigned to that
//      player's NEXT turn: never the turn currently burning, at the earliest the
//      victim's next turn. If another ghost already holds that player's next
//      turn, first come first served: this ghost keeps the flipped prompt and
//      chooses someone else.
//   A choice times out CHOICE_MS after opening if no card is turned (that
//   costs nothing), and CHOICE_MS after the flip if the prompt is not placed
//   (the lap's pick is then spent). Being told a player is taken never adds
//   time. A ghost cannot open a choice while every living player is taken.
//
// Fairness: the candidates come from the normal prompt generator at the
// room's own string length (generatePrompt, the same call every ordinary turn
// makes). A ghost picks among three ordinary prompts, blind, and only decides
// who gets the one they turned over. Ghosts cannot reach the hard end of the
// dictionary, so skill still decides the turn.
//
// Living players see nothing new while their own fuse burns: the only thing
// they ever see is the ghost's name on the turn the prompt was picked for,
// sent with that turn's start like the prompt itself, to the victim and the
// ghosts only (never the rest of the room). Everything else goes to ghosts only.
//
// State: game.haunt = { lap: { n, turns, length }, picks: Map(victimSeat ->
// { ghost, name, prompt }), by: name of the ghost behind the current turn's
// prompt or null }. Per ghost: seat.haunt = { usedLap, offer }. Seats are held
// by object, never by socket id, so a reconnect (which re-keys ids) keeps
// everything.

const CHOICE_MS = Number(process.env.BP_HAUNT_CHOICE_MS) || 10000;
const OPEN_GAP_MS = 1000; // a ghost can open a new choice at most once a second

function createHaunting({ io, generatePrompt, unplayedCount, now = Date.now }) {
  const living = game => game.players.filter(p => p.lives > 0);
  const gst = seat => seat.haunt || (seat.haunt = { usedLap: -1, offer: null, openedAt: 0, last: null });
  const isGhost = (game, seat) => !!(game && game.haunt && seat && seat.lives <= 0 && game.players.includes(seat));

  function start(game) {
    game.haunt = { lap: { n: 0, turns: 0, length: Math.max(1, living(game).length) }, picks: new Map(), by: null };
  }

  // What one ghost is told. Never anything about a card that is still face down.
  function stateFor(game, seat) {
    const h = game.haunt, g = gst(seat);
    const alive = living(game);
    const offer = g.offer;
    return {
      canPick: g.usedLap !== h.lap.n && alive.length >= 2,
      lap: h.lap.n,
      offer: offer ? {
        cards: offer.cards.length,
        flipped: offer.flipped,
        prompt: offer.flipped == null ? null : offer.cards[offer.flipped],
        msLeft: Math.max(0, offer.deadline - now()),
      } : null,
      taken: [...h.picks.keys()].filter(v => game.players.includes(v) && v.lives > 0).map(v => v.id),
      last: g.last,
    };
  }
  function tell(game, seat) {
    if (!isGhost(game, seat)) return;
    io.to(seat.id).emit('haunt:state', stateFor(game, seat));
  }
  function tellGhosts(game) {
    for (const p of game.players) if (p.lives <= 0) tell(game, p);
  }

  // From startTurn, after the normal prompt is drawn and before turn_start goes
  // out. Counts the lap and, if a ghost holds this player's turn, swaps in that
  // prompt. A prompt that is passing on (string persistence) keeps priority; the
  // ghost's pick then waits for the victim's following turn.
  function turnStart(game, current, carried) {
    const h = game.haunt;
    let lapChanged = false;
    if (h.lap.turns >= h.lap.length) {
      h.lap.n += 1; h.lap.turns = 0; h.lap.length = Math.max(1, living(game).length);
      lapChanged = true;
    }
    h.lap.turns += 1;
    h.by = null;
    const pick = h.picks.get(current);
    if (pick && !carried) {
      h.picks.delete(current);
      // A prompt whose answers ran out since it was flipped is dropped; the turn
      // keeps its ordinary prompt.
      if (unplayedCount(pick.prompt, game.usedWords) > 0) { game.prompt = pick.prompt; h.by = pick.name; }
      const pg = gst(pick.ghost);
      if (pg.last && pg.last.prompt === pick.prompt) pg.last = { ...pg.last, landed: true }; // the panel says it got there
      lapChanged = true; // the taken list changed
    }
    if (lapChanged) tellGhosts(game);
  }

  function clearOffer(seat) {
    const g = gst(seat);
    if (g.offer && g.offer.timer) clearTimeout(g.offer.timer);
    g.offer = null;
  }
  function armTimer(game, seat) {
    const g = gst(seat);
    if (g.offer.timer) clearTimeout(g.offer.timer);
    g.offer.deadline = now() + CHOICE_MS;
    const offer = g.offer;
    offer.timer = setTimeout(() => {
      if (g.offer !== offer) return;
      g.offer = null; // spent once flipped (open() refuses when nobody is free, so this is never a forced loss)
      tell(game, seat);
    }, CHOICE_MS);
  }

  function open(game, seat) {
    if (!isGhost(game, seat)) return;
    const h = game.haunt, g = gst(seat);
    const alive = living(game);
    if (g.offer || g.usedLap === h.lap.n || alive.length < 2 || !alive.some(v => !h.picks.has(v))) return tell(game, seat);
    if (now() - g.openedAt < OPEN_GAP_MS) return;
    g.openedAt = now();
    const len = game.settings.stringLength;
    const cards = [];
    for (let i = 0; i < 30 && cards.length < 3; i++) {
      const p = generatePrompt(len);
      if (!cards.includes(p)) cards.push(p);
    }
    while (cards.length < 3) cards.push(generatePrompt(len));
    g.offer = { cards, flipped: null, deadline: 0, timer: null };
    armTimer(game, seat);
    tell(game, seat);
  }

  function flip(game, seat, card) {
    if (!isGhost(game, seat)) return;
    const g = gst(seat);
    const i = card;
    if (!g.offer || g.offer.flipped != null || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= g.offer.cards.length) return;
    g.offer.flipped = i;
    g.usedLap = game.haunt.lap.n; // committed
    armTimer(game, seat); // from the flip the ghost has CHOICE_MS in all to place it, never more
    tell(game, seat);
  }

  // Returns 'ok', 'taken' or 'gone'; the ghost hears the outcome either way.
  function assign(game, seat, victimId) {
    if (!isGhost(game, seat)) return 'gone';
    const g = gst(seat);
    if (!g.offer || g.offer.flipped == null) return 'gone';
    const victim = game.players.find(p => p.id === victimId && p.lives > 0);
    if (!victim) { io.to(seat.id).emit('haunt:result', { ok: false, reason: 'gone' }); tell(game, seat); return 'gone'; }
    if (game.haunt.picks.has(victim)) {
      // The choice comes back, on the same clock (no re-arm: the hold ends CHOICE_MS after the flip).
      io.to(seat.id).emit('haunt:result', { ok: false, reason: 'taken', victimId: victim.id });
      tell(game, seat);
      return 'taken';
    }
    const prompt = g.offer.cards[g.offer.flipped];
    game.haunt.picks.set(victim, { ghost: seat, name: seat.name, prompt });
    g.usedLap = game.haunt.lap.n;
    clearOffer(seat);
    g.last = { prompt, victimName: victim.name };
    io.to(seat.id).emit('haunt:result', { ok: true, prompt, victimId: victim.id, victimName: victim.name });
    tellGhosts(game); // every ghost's taken list changed
    return 'ok';
  }

  // A seat is out (the fuse ran out on its last life): it is a ghost from now.
  // Any pick waiting on its turns goes back to the ghost who made it.
  function eliminated(game, seat) {
    releaseVictim(game, seat);
    tell(game, seat);
  }
  function releaseVictim(game, seat) {
    const pick = game.haunt.picks.get(seat);
    if (!pick) return;
    game.haunt.picks.delete(seat);
    const g = gst(pick.ghost);
    if (g.usedLap === game.haunt.lap.n) g.usedLap = -1; // the pick comes back this lap
    g.last = null;
    tellGhosts(game);
  }
  // A seat left the game (left the room, or its reconnect grace ran out).
  function left(game, seat) {
    clearOffer(seat);
    releaseVictim(game, seat);
  }
  function end(game) {
    if (!game.haunt) return;
    for (const p of [...game.players, ...(game.departed || [])]) if (p.haunt) clearOffer(p);
    game.haunt.picks.clear();
  }

  // Who may see "prompt picked by NAME" for the turn in progress: the victim and the ghosts.
  function labelSeesIds(game) {
    const cur = game.players[game.currentIndex];
    return game.players.filter(p => p === cur || p.lives <= 0).map(p => p.id);
  }
  function labelFor(game, seat) {
    if (!game.haunt || !game.haunt.by) return null;
    return (seat === game.players[game.currentIndex] || seat.lives <= 0) ? game.haunt.by : null;
  }

  return { start, stateFor, tell, tellGhosts, turnStart, labelSeesIds, labelFor, open, flip, assign, eliminated, left, end, CHOICE_MS };
}

module.exports = { createHaunting, CHOICE_MS };
