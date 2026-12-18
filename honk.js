'use strict';
// Batch 99: Honk Words. A fixed list of noise words (animal sounds, sound
// words, instruments). Landing one plays that word's short synth sound for
// everyone in the room who has the 'honk_words' feature, after the turn has
// passed (Classic) or at the round reveal (Scramble). Clients never get the
// list: the server names only the sound family to play. Purely cosmetic: it
// changes no score and no result.

// Sound family -> words. A family is one synth recipe on the client.
const FAMILIES = {
  // animals
  moo: ['moo', 'moos', 'mooed'],
  oink: ['oink', 'oinks', 'oinked'],
  quack: ['quack', 'quacks', 'quacked'],
  meow: ['meow', 'meows', 'meowed', 'purr', 'purrs'],
  woof: ['woof', 'woofs', 'bark', 'barks', 'barked', 'howl', 'howls'],
  baa: ['baa', 'baas', 'bleat', 'bleats', 'bleated'],
  neigh: ['neigh', 'neighs', 'neighed'],
  croak: ['croak', 'croaks', 'croaked'],
  hoot: ['hoot', 'hoots', 'hooted', 'coo', 'coos'],
  cluck: ['cluck', 'clucks', 'clucked'],
  honk: ['honk', 'honks', 'honked'],
  buzz: ['buzz', 'buzzes', 'buzzed'],
  hiss: ['hiss', 'hisses', 'hissed', 'fizz', 'fizzed', 'sizzle'],
  chirp: ['chirp', 'chirps', 'chirped', 'tweet', 'squeak', 'squeaked'],
  roar: ['roar', 'roars', 'roared', 'growl', 'growled'],
  // sound words
  boing: ['boing', 'boings'],
  splash: ['splash', 'splashed', 'splat'],
  pop: ['pop', 'pops', 'popped'],
  crash: ['crash', 'crashed', 'cymbal', 'cymbals'],
  zap: ['zap', 'zaps', 'zapped'],
  whoosh: ['whoosh', 'swish'],
  bang: ['bang', 'bangs', 'banged'],
  boom: ['boom', 'booms', 'boomed'],
  ding: ['ding', 'dinged', 'xylophone'],
  gong: ['gong', 'gongs', 'dong', 'bong'],
  click: ['click', 'clicked', 'clack', 'tick'],
  clang: ['clang', 'clanged', 'clank', 'clink'],
  thud: ['thud', 'thump', 'thumped', 'knock', 'knocked'],
  beep: ['beep', 'beeps', 'beeped', 'bleep', 'blip'],
  drip: ['drip', 'dripped', 'plop'],
  crunch: ['crunch', 'crunched', 'crackle'],
  // instruments
  drum: ['drum', 'drums', 'drummed'],
  bell: ['bell', 'bells', 'ring', 'rang', 'chime', 'chimes'],
  horn: ['horn', 'toot', 'tooted', 'bugle', 'trumpet', 'tuba', 'tubas'],
  pluck: ['banjo', 'banjos', 'twang', 'harp', 'harps'],
  flute: ['flute', 'flutes', 'whistle', 'whistled'],
  kazoo: ['kazoo', 'kazoos'],
  piano: ['piano', 'pianos'],
};

const WORD_FAMILY = new Map();
for (const [fam, words] of Object.entries(FAMILIES)) for (const w of words) WORD_FAMILY.set(w, fam);

function familyFor(word) {
  return WORD_FAMILY.get(String(word || '').trim().toLowerCase()) || null;
}

// Per room: at least GAP_MS between honks and at most WINDOW_MAX in WINDOW_MS.
const GAP_MS = 2500, WINDOW_MS = 60 * 1000, WINDOW_MAX = 8;

function createHonk({ io, featureOn, now = Date.now }) {
  function allowed(room) {
    const t = now();
    const h = room.honk || (room.honk = { times: [] });
    h.times = h.times.filter(x => t - x < WINDOW_MS);
    if (h.times.length && t - h.times[h.times.length - 1] < GAP_MS) return false;
    if (h.times.length >= WINDOW_MAX) return false;
    h.times.push(t);
    return true;
  }
  // skipIds: sockets whose own fuse is burning right now (they get nothing).
  function send(code, room, family, skipIds) {
    const ids = io.sockets.adapter.rooms.get(code);
    if (!ids || !ids.size) return false;
    const targets = [];
    for (const id of ids) {
      if (skipIds && skipIds.has(id)) continue;
      const s = io.sockets.sockets.get(id);
      if (s && featureOn('honk_words', s.data.uid)) targets.push(s);
    }
    if (!targets.length) return false; // nobody would hear it: the rate limit is not spent
    if (!allowed(room)) return false;
    for (const s of targets) s.emit('honk', { family });
    return true;
  }
  // Classic and Sabotage: called after the next turn has started, so
  // currentId is the player whose fuse is now burning. One word, one turn.
  function onTurnPassed({ code, room, word, currentId }) {
    const fam = familyFor(word);
    if (!fam || !room) return false;
    return send(code, room, fam, currentId ? new Set([currentId]) : null);
  }
  // Scramble: at the reveal, at most one honk for the round. The words come in
  // reveal order (best first); the first one with a sound wins.
  function onReveal({ code, room, words }) {
    if (!room) return false;
    for (const w of words || []) {
      const fam = familyFor(w);
      if (fam) return send(code, room, fam, null);
    }
    return false;
  }
  return { onTurnPassed, onReveal };
}

module.exports = { FAMILIES, familyFor, createHonk, GAP_MS, WINDOW_MS, WINDOW_MAX };
