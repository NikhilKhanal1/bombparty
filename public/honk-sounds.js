// Batch 110: the Honk Words families that have a recording, and the level each
// clip plays at (times the effects volume). One list for the client (loaded as
// a plain script before the app) and the server (require), so the sounds the
// client fetches and the set the Foley Artist trophy asks for never drift apart.
// Each family here has public/sfx/honk/<family>.ogg and .mp3; sources and
// licences are in docs/honk-sounds.json and on /credits. Batch 112: crash,
// whoosh and roar have recordings now, so every family in honk.js is here.
(function (root) {
  var HONK_LEVEL = {
    // animals (batch 108)
    moo: 0.5, oink: 0.7, quack: 0.5, meow: 0.5, woof: 0.5, baa: 0.5, neigh: 0.5,
    croak: 0.5, hoot: 0.5, cluck: 0.5, honk: 0.5, buzz: 0.7, hiss: 0.5, chirp: 0.5,
    // sound words
    boing: 0.6, splash: 0.55, pop: 0.5, zap: 0.7, bang: 0.8, boom: 0.7, ding: 0.35,
    gong: 0.7, click: 0.7, clang: 0.7, thud: 0.6, beep: 0.7, drip: 0.8, crunch: 0.5,
    // instruments
    drum: 0.8, bell: 0.65, horn: 0.45, pluck: 0.8, flute: 0.65, kazoo: 0.45, piano: 0.8,
    // batch 112: the last three, levels matched to the others by loudness
    crash: 0.75, whoosh: 1, roar: 0.5,
  };
  // The animal families (Old MacDonald). All of them have a recording.
  var HONK_ANIMALS = ['moo', 'oink', 'quack', 'woof', 'baa', 'neigh', 'cluck', 'honk', 'chirp', 'meow', 'croak', 'hoot', 'buzz', 'hiss'];
  if (typeof module === 'object' && module.exports) module.exports = { HONK_LEVEL: HONK_LEVEL, HONK_ANIMALS: HONK_ANIMALS };
  else { root.BP_HONK_LEVEL = HONK_LEVEL; root.BP_HONK_ANIMALS = HONK_ANIMALS; }
})(this);
