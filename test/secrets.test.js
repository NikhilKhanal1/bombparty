// Batch 92: secret trophies.
// Part 1 (always runs): every trigger against the tracker with a fake store,
// the fair-play guards, guests, idempotent awards, and what the shelf is sent.
// Part 2 (needs Postgres, skipped without TEST_DATABASE_URL): real play over
// sockets, and the Career payload with the feature on and off.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { io } = require('socket.io-client');
const ST = require('../secret-trophies');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const idOf = key => ST.DEFS.find(d => d.key === key).id;

// ── Part 1: tracker ───────────────────────────────────────────────────────────

function fakeStore() {
  return {
    name: 'postgres', rows: new Map(), freshWords: new Set(), fail: false, calls: 0, reads: 0,
    async secretAward(uid, id) {
      this.calls += 1;
      if (this.fail) throw new Error('db down');
      const k = uid + ':' + id;
      if (this.rows.has(k)) return false;
      this.rows.set(k, new Date());
      return true;
    },
    async secretWordIsNew(word) { this.reads += 1; return this.freshWords.has(word); },
    names: new Map(), nameReads: 0,
    async secretAccountName(uid) { this.nameReads += 1; return this.names.get(uid) ?? null; },
  };
}
const DICT = new Set(['cat', 'catalog', 'bomb', 'rhythm', 'level', 'pizza', 'plate', 'slate', 'crate', 'grate', 'state']);
function setup(opts = {}) {
  const store = fakeStore();
  const news = [];
  const clock = { t: 1000000 };
  const S = ST.createSecrets({ storage: store, isValid: (w, prompt, used) => DICT.has(w) && w.includes(prompt) && !used.has(w),
    onNew: (uid, id) => news.push(uid + ':' + id), now: () => clock.t, log: () => {}, retryMs: 5, ...opts });
  const has = (uid, key) => store.rows.has(uid + ':' + idOf(key));
  return { S, store, news, clock, has };
}
// A room game the way server.js builds one. seats: [{ u, d, name, lives }]
function mkGame(seats, { mode = 'classic', lives = 3, prompt = 'at', effTimer = 10 } = {}) {
  const players = seats.map((s, i) => ({ id: 'sock' + i, name: s.name || 'P' + i, userId: s.u ?? null, deviceId: s.d || null, lives: s.lives || lives,
    stats: { words: [], livesLost: 0 } }));
  return { mode, gameId: 'g-' + Math.random(), players, seatIds: players.map(p => ({ u: p.userId, d: p.deviceId, s: p.id })),
    usedWords: new Set(), round: 0, currentIndex: 0, turnAttempts: 0, prompt, effTimer, phase: 'round', roundSubs: new Map() };
}
const three = () => [{ u: 1, d: 'a', name: 'Ana' }, { u: 2, d: 'b', name: 'Ben' }, { u: 3, d: 'c', name: 'Cy' }];
function turn(S, game, i) { game.currentIndex = i; game.round += 1; game.turnAttempts = 0; S.turnStart(game); return game.players[i]; }
function round(S, game) { game.round += 1; game.roundSubs = new Map(); game.phase = 'round'; S.turnStart(game); }
function play(S, game, p, word, ms = 3000) {
  game.usedWords.add(word); p.stats.words.push({ word });
  if (game.mode === 'scramble') game.roundSubs.set(p.id, { word });
  S.accepted(game, p, word, ms);
}
function bad(S, game, p, word) { game.turnAttempts += 1; S.rejected(game, p, word); }
function miss(S, room, game, p, submitted = false) { p.lives -= 1; p.stats.livesLost += 1; S.lifeLost(room, game, p, submitted); }
function started(S, seats, o) { const game = mkGame(seats, o); S.gameStart(game); return game; }

test('secrets: the list is 25 opaque ids with dry, dash-free copy and small hand-sized icons', () => {
  assert.equal(ST.DEFS.length, 25);
  const families = new Set(['leg', 'speed', 'streak', 'volume', 'unique', 'daily', 'stone', 'bomb']);
  ST.DEFS.forEach((d, i) => {
    assert.equal(d.id, 's' + String(i + 1).padStart(2, '0'));
    assert.ok(d.name && typeof d.note === 'string' && d.note.length <= 60 && d.how, d.id + ' copy');
    assert.ok(!/[\u2013\u2014]/.test(d.name + d.note + d.how), d.id + ' has a dash');
    assert.ok(!/[\u{1F000}-\u{1FFFF}]/u.test(d.name + d.note), d.id + ' has an emoji');
    assert.ok(families.has(d.icon.f), d.id + ' palette');
    assert.ok(d.icon.r.length >= 3 && d.icon.r.length <= 9, d.id + ' is as simple as the shelf icons');
    for (const [x, y, w, h, role] of d.icon.r) {
      assert.ok(Number.isInteger(x) && Number.isInteger(y) && w >= 1 && h >= 1 && x >= 0 && y >= 0 && x + w <= 16 && y + h <= 16, d.id + ' stays on the 16 grid');
      assert.ok(['base', 'shade', 'hi', 'bg'].includes(role), d.id + ' role');
    }
    assert.ok(new Set(d.icon.r.map(q => q[4])).size <= 4, d.id + ' colours');
  });
  assert.equal(new Set(ST.DEFS.map(d => d.name)).size, 25);
  const rock = ST.DEFS.find(d => d.key === 'rock');
  assert.equal(rock.name, "It's a rock."); assert.equal(rock.note, 'Out there doing straight cardio'); assert.equal(rock.how, 'Lost a whole game without landing a word.'); assert.equal(rock.icon.f, 'stone');
  assert.equal(ST.DEFS.find(d => d.key === 'wrong_box').note, 'Nice try, champ');
});

test('secrets: word quirks (On Brand, Y Not, There and Back, The Long Way Round, Snooze)', () => {
  const k = w => ST.wordSecrets({ prompt: 'omb', msLeft: 5000, rejectsThisTurn: 0, ...w });
  for (const w of ['bomb', 'fuse', 'party']) assert.ok(k({ word: w }).includes('on_brand'), w);
  assert.ok(!k({ word: 'bombs' }).includes('on_brand'));
  assert.ok(k({ word: 'rhythm' }).includes('y_not')); assert.ok(k({ word: 'crypt' }).includes('y_not')); assert.ok(!k({ word: 'cat' }).includes('y_not'));
  assert.ok(k({ word: 'level' }).includes('palindrome')); assert.ok(k({ word: 'racecar' }).includes('palindrome')); assert.ok(!k({ word: 'lever' }).includes('palindrome'));
  assert.ok(k({ word: 'uncopyrightable', prompt: 'op' }).includes('long_way'));
  assert.ok(!k({ word: 'uncopyrightable', prompt: 'opy' }).includes('long_way'), 'two-letter prompts only');
  assert.ok(!k({ word: 'copyrightable', prompt: 'op' }).includes('long_way'), 'needs 15 letters');
  assert.ok(k({ word: 'pizza' }).includes('snooze')); assert.ok(!k({ word: 'zebra' }).includes('snooze'));
  assert.deepEqual(k({ word: 'house' }), []);
});

test('secrets: Self-Titled goes by the account name (four letters or more), never the room nickname', async () => {
  assert.equal(ST.isSelfTitled('catalog', 'C.a_T-A 99'), true, 'name letters only, any case');
  assert.equal(ST.isSelfTitled('catalog', 'Cat'), false, 'three letters is not enough');
  assert.equal(ST.isSelfTitled('catalog', '1234'), false); assert.equal(ST.isSelfTitled('catalog', null), false);
  const { S, store, has } = setup();
  store.names.set(1, 'Slate'); store.names.set(2, 'Zed'); store.names.set(3, 'Crate!');
  // Seat nicknames say otherwise: Ben calls himself "plate" in the room.
  const g = started(S, [{ u: 1, d: 'a', name: 'Nobody' }, { u: 2, d: 'b', name: 'plate' }, { u: 3, d: 'c', name: 'Cy' }]);
  let p = turn(S, g, 1); play(S, g, p, 'plate');
  assert.equal(store.nameReads, 0, 'the name is read off the turn');
  p = turn(S, g, 0); play(S, g, p, 'slate'); play(S, g, p, 'state'); // two words while the name loads: one read
  p = turn(S, g, 2); play(S, g, p, 'grate');
  await S._idle();
  p = turn(S, g, 2); play(S, g, p, 'crate'); // name already cached
  await S._idle();
  assert.equal(has(1, 'self_titled'), true); assert.equal(has(2, 'self_titled'), false, 'a nickname earns nothing'); assert.equal(has(3, 'self_titled'), true);
  assert.equal(store.nameReads, 3, 'one read per account');
  S.dailyWord({ id: 'd9', userId: 4, name: 'pizza' }, 'pizza', 'zz', 100, 15000);
  await S._idle();
  assert.equal(has(4, 'self_titled'), false, 'the Daily name box does not count either');
});

test('secrets: Close Shave needs under 0.3 s left; Typo Artist needs five rejections that turn', async () => {
  const { S, has } = setup();
  const g = started(S, three());
  let p = turn(S, g, 0); play(S, g, p, 'plate', 9650); // 350 ms left
  p = turn(S, g, 1); play(S, g, p, 'slate', 9701);     // 299 ms left
  p = turn(S, g, 2); for (let i = 0; i < 4; i++) bad(S, g, p, 'xx' + i); play(S, g, p, 'crate');
  p = turn(S, g, 0); for (let i = 0; i < 5; i++) bad(S, g, p, 'yy' + i); play(S, g, p, 'grate');
  await S._idle();
  assert.equal(has(1, 'close_shave'), false); assert.equal(has(2, 'close_shave'), true);
  assert.equal(has(3, 'typo_artist'), false); assert.equal(has(1, 'typo_artist'), true);
});

test('secrets: Copycat is the previous player\'s whole word, same game, not after a miss', async () => {
  const { S, has } = setup();
  const g = started(S, three());
  let p = turn(S, g, 0); play(S, g, p, 'cat');
  p = turn(S, g, 1); play(S, g, p, 'catalog');
  await S._idle();
  assert.equal(has(2, 'copycat'), true);
  const g2 = started(S, three());
  p = turn(S, g2, 0); play(S, g2, p, 'cat');
  p = turn(S, g2, 1); miss(S, {}, g2, p);
  p = turn(S, g2, 2); play(S, g2, p, 'catalog');
  await S._idle();
  assert.equal(has(3, 'copycat'), false, 'a miss in between breaks it');
  assert.equal(ST.isCopycat('cat', 'cat'), false);
});

test('secrets: Great Minds is trying a word someone else already played this game', async () => {
  const { S, has } = setup();
  const g = started(S, three());
  let p = turn(S, g, 0); play(S, g, p, 'plate');
  p = turn(S, g, 1); bad(S, g, p, 'plate');
  p = turn(S, g, 0); bad(S, g, p, 'plate'); // your own word again is just a repeat
  await S._idle();
  assert.equal(has(2, 'great_minds'), true); assert.equal(has(1, 'great_minds'), false);
});

test('secrets: First Discovery asks the database once per unseen word, off the turn', async () => {
  const { S, store, has } = setup();
  store.freshWords.add('slate');
  const g = started(S, three());
  let p = turn(S, g, 0); play(S, g, p, 'plate');
  assert.equal(store.reads, 0, 'nothing is read while the turn is handled');
  p = turn(S, g, 1); play(S, g, p, 'slate');
  await S._idle();
  assert.equal(has(1, 'first_discovery'), false); assert.equal(has(2, 'first_discovery'), true);
  assert.equal(store.reads, 2);
  const g2 = started(S, three());
  p = turn(S, g2, 2); play(S, g2, p, 'slate'); play(S, g2, g2.players[0], 'plate');
  await S._idle();
  assert.equal(store.reads, 2, 'a word this server has seen is never looked up again');
  assert.equal(has(3, 'first_discovery'), false);
});

test('secrets: Rough Start is a life lost on the very first turn, then the win', async () => {
  const { S, has } = setup();
  const g = started(S, [{ u: 1, d: 'a' }, { u: 2, d: 'b' }], { lives: 2 });
  const room = {};
  let p = turn(S, g, 0); miss(S, room, g, p);
  p = turn(S, g, 1); play(S, g, p, 'plate');
  p = turn(S, g, 0); play(S, g, p, 'slate');
  p = turn(S, g, 1); miss(S, room, g, p);
  p = turn(S, g, 0); play(S, g, p, 'crate');
  p = turn(S, g, 1); miss(S, room, g, p);
  S.gameEnd(room, g, g.players[0]);
  await S._idle();
  assert.equal(has(1, 'rough_start'), true);
  assert.equal(has(2, 'rough_start'), false, 'losing a later life is not a rough start, and the loser never gets it');
});

test('secrets: Unlucky 13 is going out on round 13 exactly', async () => {
  const { S, has } = setup();
  const g = started(S, three(), { lives: 1 });
  for (let i = 0; i < 11; i++) turn(S, g, 0);
  let p = turn(S, g, 1); miss(S, {}, g, p); // round 12
  p = turn(S, g, 2); miss(S, {}, g, p);     // round 13
  await S._idle();
  assert.equal(has(2, 'unlucky_13'), false); assert.equal(has(3, 'unlucky_13'), true);
});

test('secrets: Photo Finish is winning on a last life against a final opponent who had not lost one', async () => {
  const { S, has } = setup();
  const room = {};
  const g = started(S, [{ u: 1, d: 'a' }, { u: 2, d: 'b' }], { lives: 2 });
  let p = turn(S, g, 0); miss(S, room, g, p);      // Ana is on her last life, Ben untouched
  p = turn(S, g, 1); miss(S, room, g, p);
  p = turn(S, g, 0); play(S, g, p, 'plate');
  p = turn(S, g, 1); miss(S, room, g, p);          // Ben is out
  S.gameEnd(room, g, g.players[0]);
  // The other way round: the winner still has both lives.
  const g2 = started(S, [{ u: 3, d: 'c' }, { u: 4, d: 'd' }], { lives: 2 });
  p = turn(S, g2, 1); miss(S, room, g2, p);
  p = turn(S, g2, 0); play(S, g2, p, 'slate');
  p = turn(S, g2, 1); miss(S, room, g2, p);
  S.gameEnd(room, g2, g2.players[0]);
  // The opponent walked out instead of losing: not a finish.
  const g3 = started(S, [{ u: 5, d: 'e' }, { u: 6, d: 'f' }], { lives: 2 });
  p = turn(S, g3, 0); miss(S, room, g3, p);
  turn(S, g3, 1);
  g3.players.splice(1, 1);
  S.gameEnd(room, g3, g3.players[0]);
  await S._idle();
  assert.equal(has(1, 'photo_finish'), true);
  assert.equal(has(3, 'photo_finish'), false); assert.equal(has(5, 'photo_finish'), false);
});

test('secrets: Hot Potato is a full lap of three or more under two seconds each; the whole table gets it', async () => {
  const { S, has } = setup();
  const g = started(S, three());
  const words = ['plate', 'slate', 'crate', 'grate', 'state', 'cat'];
  let p = turn(S, g, 0); play(S, g, p, words[0], 1500);
  p = turn(S, g, 1); play(S, g, p, words[1], 2100); // too slow: the lap starts again
  p = turn(S, g, 2); play(S, g, p, words[2], 1900);
  p = turn(S, g, 0); play(S, g, p, words[3], 1000);
  await S._idle();
  assert.equal(has(1, 'hot_potato'), false);
  p = turn(S, g, 1); play(S, g, p, words[4], 1999);
  await S._idle();
  for (const uid of [1, 2, 3]) assert.equal(has(uid, 'hot_potato'), true);
  const duo = started(S, [{ u: 7, d: 'x' }, { u: 8, d: 'y' }]);
  p = turn(S, duo, 0); play(S, duo, p, 'plate', 500); p = turn(S, duo, 1); play(S, duo, p, 'slate', 500);
  await S._idle();
  assert.equal(has(7, 'hot_potato'), false, 'two seats are not a table');
});

test('secrets: Nice. is a Daily that ends on exactly 69; Midnight Oil is a run still burning at the UTC rollover', async () => {
  const { S, has } = setup();
  S.dailyEnd({ userId: 1, score: 69 }); S.dailyEnd({ userId: 2, score: 70 }); S.dailyEnd({ userId: null, score: 69 });
  const midnight = Date.UTC(2026, 11, 18);
  const sessions = new Map([
    ['a', { userId: 3, date: 20261217, finished: false, promptStartedAt: midnight - 4000 }],
    ['b', { userId: 4, date: 20261217, finished: false, promptStartedAt: midnight - 60000 }], // walked away long before
    ['c', { userId: 5, date: 20261217, finished: true, promptStartedAt: midnight - 1000 }],
    ['d', { userId: null, date: 20261217, finished: false, promptStartedAt: midnight - 1000 }],
  ]);
  S.dailyRollover(sessions, 20261217, 17000);
  await S._idle();
  assert.equal(has(1, 'nice'), true); assert.equal(has(2, 'nice'), false);
  assert.equal(has(3, 'midnight_oil'), true); assert.equal(has(4, 'midnight_oil'), false); assert.equal(has(5, 'midnight_oil'), false);
});

test('secrets: Daily words count too, with their own rejection count and fuse', async () => {
  const { S, has } = setup();
  const s = { id: 'd1', userId: 1, name: 'rhythm', score: 0 };
  for (let i = 0; i < 5; i++) S.dailyReject(s);
  S.dailyWord(s, 'rhythm', 'yt', 14800, 15000);
  S.dailyWord(s, 'pizza', 'zz', 2000, 15000);
  await S._idle();
  assert.equal(has(1, 'y_not'), true); assert.equal(has(1, 'typo_artist'), true); assert.equal(has(1, 'close_shave'), true); assert.equal(has(1, 'snooze'), true);
  assert.equal(s.secRej, 0); assert.equal(has(1, 'self_titled'), false);
});

test('secrets: Good Sport is "gg" in room chat within 15 s of going out or losing', async () => {
  const { S, has, clock } = setup();
  const room = {};
  const g = started(S, three(), { lives: 1 }); room.game = g;
  assert.ok(ST.isGg('gg') && ST.isGg(' GG! ') && ST.isGg('ggs') && ST.isGg('gg wp'));
  assert.ok(!ST.isGg('egg') && !ST.isGg('gg no re lol') && !ST.isGg('g'));
  S.chat(room, 'sock0', 1, 'gg'); // nobody has lost yet
  let p = turn(S, g, 1); miss(S, room, g, p);
  clock.t += 14000; S.chat(room, 'sock1', 2, 'gg');
  p = turn(S, g, 2); miss(S, room, g, p);
  S.gameEnd(room, g, g.players[0]); room.game = null;
  clock.t += 16000; S.chat(room, 'sock2', 3, 'gg'); // too late
  S.chat(room, 'sock0', 1, 'gg');                    // the winner is not being a good sport, just polite
  await S._idle();
  assert.equal(has(2, 'good_sport'), true); assert.equal(has(3, 'good_sport'), false); assert.equal(has(1, 'good_sport'), false);
});

test('secrets: Full House is 16 seats, 16 different people, at least 8 of them signed in', async () => {
  const seats = (n, accounts = n) => Array.from({ length: n }, (_, i) => ({ u: i < accounts ? i + 1 : null, d: 'dev' + i }));
  let t = setup();
  started(t.S, seats(15)); await t.S._idle();
  assert.equal(t.has(1, 'full_house'), false, 'fifteen is not full');
  started(t.S, seats(16, 7)); await t.S._idle();
  assert.equal(t.has(1, 'full_house'), false, 'seven accounts and nine guests');
  const shared = seats(16); shared[15].d = 'dev0'; shared[15].u = 1; // one person in two seats
  started(t.S, shared); await t.S._idle();
  assert.equal(t.has(2, 'full_house'), false, 'sixteen seats but fifteen people');
  started(t.S, seats(16, 8)); await t.S._idle();
  for (let u = 1; u <= 8; u++) assert.equal(t.has(u, 'full_house'), true);
  assert.equal(t.store.rows.size, 8, 'the guests at the table earn nothing');
});

test('secrets: It\'s a rock. is a lost game of three or more turns, trying, with no word landed. Away seats get nothing', async () => {
  const { S, has } = setup();
  const room = {};
  const seats = [{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: 3, d: 'c' }, { u: 4, d: 'd' }, { u: 5, d: 'e' }];
  const g = started(S, seats, { lives: 3 });
  for (let r = 0; r < 3; r++) {
    let p = turn(S, g, 0); play(S, g, p, ['plate', 'slate', 'crate'][r]);
    p = turn(S, g, 1); if (r === 1) bad(S, g, p, 'zzz'); miss(S, room, g, p);   // Ben: three turns, one honest try
    if (r < 2) { p = turn(S, g, 2); bad(S, g, p, 'qqq'); miss(S, room, g, p); } // Cy: tried, but only two turns
    p = turn(S, g, 3); miss(S, room, g, p);                                     // Dee: three turns, never typed a thing
    p = turn(S, g, 4); if (r === 0) bad(S, g, p, 'xxx'); miss(S, room, g, p);   // Eli: tried once, then the game retired the seat
  }
  g.players[3].afkTimeouts = 3; g.players[4].afkTimeouts = 3;
  S.gameEnd(room, g, null);
  await S._idle();
  assert.equal(has(2, 'rock'), true);
  assert.equal(has(3, 'rock'), false, 'two turns is not a full game'); assert.equal(has(1, 'rock'), false);
  assert.equal(has(4, 'rock'), false, 'no attempt, no rock'); assert.equal(has(5, 'rock'), false, 'retired as away');
});

test('secrets: Wrong Box is a valid answer typed into chat on your own turn, then the life is lost', async () => {
  const { S, has } = setup();
  const room = {};
  const g = started(S, three()); room.game = g;
  let p = turn(S, g, 0);
  S.chat(room, 'sock1', 2, 'plate'); // not Ben's turn
  S.chat(room, 'sock0', 1, 'Plate ');
  miss(S, room, g, p);
  p = turn(S, g, 1); S.chat(room, 'sock1', 2, 'zzzzz'); miss(S, room, g, p); // not an answer
  p = turn(S, g, 2); S.chat(room, 'sock2', 3, 'slate'); play(S, g, p, 'crate'); // typed it, then played another word in time
  p = turn(S, g, 2); miss(S, room, g, p);                                       // a later miss does not reach back
  await S._idle();
  assert.equal(has(1, 'wrong_box'), true); assert.equal(has(2, 'wrong_box'), false); assert.equal(has(3, 'wrong_box'), false);
  // Scramble: the round is everyone's turn.
  const sg = started(S, [{ u: 4, d: 'x' }, { u: 5, d: 'y' }], { mode: 'scramble' }); room.game = sg;
  round(S, sg);
  S.chat(room, 'sock0', 4, 'grate');
  play(S, sg, sg.players[1], 'state');
  miss(S, room, sg, sg.players[0], false);
  await S._idle();
  assert.equal(has(4, 'wrong_box'), true);
});

test('secrets: scramble counts rounds as turns and keeps its own rejection count', async () => {
  const { S, has } = setup();
  const g = started(S, [{ u: 1, d: 'a' }, { u: 2, d: 'b' }], { mode: 'scramble', lives: 1, effTimer: 8 });
  round(S, g);
  for (let i = 0; i < 5; i++) S.rejected(g, g.players[0], 'nope' + i);
  play(S, g, g.players[0], 'plate', 7900);
  S.rejected(g, g.players[1], 'plate'); // already claimed by someone else
  await S._idle();
  assert.equal(has(1, 'typo_artist'), true); assert.equal(has(1, 'close_shave'), true); assert.equal(has(2, 'great_minds'), true);
});

test('secrets: fair play. Nothing counts when every seat is one account or one device', async () => {
  const { S, store } = setup();
  const room = {};
  for (const seats of [[{ u: 1, d: 'a' }, { u: 1, d: 'b' }], [{ u: 1, d: 'same' }, { u: 2, d: 'same' }], [{ u: 1, d: 'a' }]]) {
    const g = started(S, seats, { lives: 1 }); room.game = g;
    let p = turn(S, g, 0); for (let i = 0; i < 5; i++) bad(S, g, p, 'x' + i);
    play(S, g, p, 'bomb', 9900);
    if (g.players[1]) { p = turn(S, g, 1); bad(S, g, p, 'bomb'); S.chat(room, p.id, p.userId, 'plate'); miss(S, room, g, p); S.chat(room, p.id, p.userId, 'gg'); }
    S.gameEnd(room, g, g.players[0]);
  }
  await S._idle();
  assert.equal(store.rows.size, 0); assert.equal(store.calls, 0); assert.equal(store.reads, 0);
});

test('secrets: guests earn nothing, in a room or in the Daily', async () => {
  const { S, store, has } = setup();
  const room = {};
  const g = started(S, [{ u: null, d: 'guest' }, { u: 9, d: 'b' }], { lives: 1 }); room.game = g;
  let p = turn(S, g, 0); play(S, g, p, 'bomb', 9900);
  p = turn(S, g, 1); play(S, g, p, 'rhythm');
  p = turn(S, g, 0); miss(S, room, g, p); S.chat(room, 'sock0', null, 'gg');
  S.gameEnd(room, g, g.players[1]);
  S.dailyWord({ id: 'd', userId: null, name: 'Guest' }, 'pizza', 'zz', 100, 15000); S.dailyEnd({ userId: null, score: 69 });
  await S._idle();
  assert.equal(has(9, 'y_not'), true, 'the signed-in player across the table still earns');
  assert.deepEqual([...store.rows.keys()].filter(k => !k.startsWith('9:')), []);
});

test('secrets: awards are written once, announced once, and a failing database never throws', async () => {
  const { S, store, news } = setup();
  const g = started(S, three());
  for (let i = 0; i < 4; i++) { const p = turn(S, g, 0); S.accepted(g, p, 'bomb', 3000); }
  await S._idle();
  assert.equal(store.calls, 1, 'the same trophy is not written again');
  assert.deepEqual(news, ['1:' + idOf('on_brand')]);
  // A second server process (or a restart) meets the row that is already there.
  const again = ST.createSecrets({ storage: store, onNew: (u, id) => news.push(u + ':' + id), log: () => {} });
  again.award(1, 'on_brand');
  await again._idle();
  assert.equal(news.length, 1, 'an existing row is never announced');
  assert.equal(store.rows.size, 1);
  // Database down: play carries on, the award is retried, then dropped, and may be earned again later.
  const down = setup({ maxTries: 2 });
  down.store.fail = true;
  const g2 = started(down.S, three());
  assert.doesNotThrow(() => { const p = turn(down.S, g2, 0); play(down.S, g2, p, 'bomb'); });
  await sleep(40); await down.S._idle();
  assert.equal(down.store.calls, 2); assert.equal(down.store.rows.size, 0);
  down.store.fail = false;
  { const p = turn(down.S, g2, 0); down.S.accepted(g2, p, 'bomb', 3000); }
  await down.S._idle();
  assert.equal(down.has(1, 'on_brand'), true);
  // Garbage in: hooks swallow it.
  assert.doesNotThrow(() => { S.accepted(null); S.lifeLost(null, null, null); S.gameEnd(null, null, null); S.chat(null); S.turnStart(undefined); S.dailyWord(null); S.dailyRollover(null); S.award('x', 'nope'); });
});

test('secrets: with no database every hook is a no-op', () => {
  const S = ST.createSecrets({ storage: { name: 'memory', async secretAward() { throw new Error('never'); } } });
  assert.equal(S.enabled, false);
  const g = mkGame(three()); S.gameStart(g);
  assert.equal(g.sec, undefined);
  const p = turn(S, g, 0); play(S, g, p, 'bomb'); S.dailyEnd({ userId: 1, score: 69 });
  assert.equal(S._state().queued, 0);
});

test('secrets: the shelf is sent earned secrets only, oldest first, under opaque keys', () => {
  const key = id => 'k' + [...id].reverse().join('x');
  const rows = [{ id: 'leg_1', earned_at: new Date(5) }, { id: 's20', earned_at: new Date(3000) }, { id: 's01', earned_at: new Date(1000) }, { id: 's99', earned_at: new Date(1) }];
  const out = ST.shelf(rows, key);
  assert.deepEqual(out.map(x => x.key), [key('s01'), key('s20')]);
  assert.deepEqual(Object.keys(out[0]).sort(), ['earned_at', 'how', 'icon', 'key', 'name', 'note']);
  assert.equal(out[1].name, "It's a rock.");
  assert.deepEqual(ST.shelf([], key), []); assert.deepEqual(ST.shelf(null, key), []);
  const text = JSON.stringify(out);
  for (const d of ST.DEFS) if (!['s01', 's20'].includes(d.id)) assert.ok(!text.includes(d.name) && (!d.note || !text.includes(d.note)) && !text.includes(d.how), d.id + ' leaked');
  assert.ok(!/"s\d\d"/.test(JSON.stringify(ST.shelf(rows, () => 'abcd1234'))), 'the stored id is never in the payload');
});

test('secrets: the page carries no names, small print or criteria', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const d of ST.DEFS) {
    if (d.name.length > 5) assert.ok(!page.includes(d.name), d.name + ' is in the page');
    assert.ok(!d.note || !page.includes(d.note), d.id + ' small print is in the page');
    assert.ok(!page.includes(JSON.stringify(d.icon.r)), d.id + ' icon is in the page');
  }
  assert.ok(!/['"]s(0[1-9]|1\d|2[0-3])['"]/.test(page), 'no secret ids in the page');
});

// ── Part 2: Postgres ──────────────────────────────────────────────────────────

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the secret trophy database tests';
const ROOT = path.join(__dirname, '..');
const PORT = 9200 + Math.floor(Math.random() * 25) * 2; // 9200 to 9249 with its feature-off twin
const URL = `http://localhost:${PORT}`, URL_OFF = `http://localhost:${PORT + 1}`;
const SECRET = 'secrets-test-secret';
const RUN = crypto.randomBytes(4).toString('hex');
const servers = [];
let db;
const clients = [];
const ids = {};
const { validWords } = require('../dictionary.js');
const words = [...validWords];
const wordFor = (prompt, avoid = new Set()) => words.find(w => w.length >= 3 && w.includes(String(prompt).toLowerCase()) && !avoid.has(w));

const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
async function get(base, uid, u) {
  const r = await fetch(base + u, { headers: uid != null ? { cookie: cookie(uid) } : {} });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function client(uid) {
  const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: uid != null ? { cookie: cookie(uid) } : {} });
  c.events = [];
  for (const ev of ['secret_found', 'turn_start', 'game_over']) c.on(ev, () => c.events.push(ev));
  clients.push(c);
  return c;
}
function once(c, event, pred = () => true, ms = 9000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const connected = c => (c.connected ? Promise.resolve() : once(c, 'connect'));
const secretRows = async uid => (await db.query(`SELECT trophy_id, earned_at FROM trophies WHERE identity_key = $1 AND trophy_id LIKE 's__' ORDER BY trophy_id`, ['u:' + uid])).rows;
async function waitRows(uid, want, ms = 4000) {
  const end = Date.now() + ms;
  let got = [];
  while (Date.now() < end) { got = (await secretRows(uid)).map(r => r.trophy_id); if (want.every(id => got.includes(id))) return got; await sleep(60); }
  assert.fail('never earned ' + want.filter(id => !got.includes(id)).join(', ') + ' (got ' + got.join(', ') + ')');
}
function boot(port, features) {
  const env = { ...process.env, PORT: String(port), DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y',
    BP_GRACE_MS: '300', BP_SECRET_NOTICE_MS: '250', BP_FEATURES: features };
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(server);
  server.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => { server.log += d; if (server.log.includes('persistence: postgres')) { clearTimeout(t); resolve(); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
}

before(async () => {
  if (skip) return;
  await boot(PORT, 'secret_trophies=on');
  await boot(PORT + 1, 'secret_trophies=off');
  const { Client } = require('pg');
  db = new Client(DB); await db.connect();
  for (const name of ['ana', 'ben', 'cy', 'dee']) {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [RUN + '-' + name, 'S' + name]);
    ids[name] = Number(r.rows[0].id);
  }
});
after(async () => {
  for (const c of clients) c.close();
  if (db) {
    const all = Object.values(ids);
    for (const sql of [
      `DELETE FROM achievements_earned WHERE user_id = ANY($1)`, `DELETE FROM achievement_progress WHERE user_id = ANY($1)`,
      `DELETE FROM played_with WHERE user_id = ANY($1) OR other_id = ANY($1)`,
      `DELETE FROM word_events WHERE user_id = ANY($1)`,
      `DELETE FROM trophies WHERE identity_key = ANY(SELECT 'u:' || x FROM unnest($1::bigint[]) x)`,
    ]) await db.query(sql, [all]).catch(() => {});
    await db.query(`DELETE FROM word_events WHERE device_id LIKE $1`, ['sec-%-' + RUN]).catch(() => {});
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [RUN + '-%']).catch(() => {});
    await db.end();
  }
  for (const s of servers) s.kill();
});

// One two-seat Classic game, two lives each. Seat B tries A's word, lands one of
// its own, later types the answer into chat and lets the fuse run out, then
// times out again and says gg. Returns once the game is over.
async function playGame(Aa, Bb, tag, sameDevice = false) {
  Aa.emit('create_room', { name: 'Ana', isPublic: false, mode: 'classic', deviceId: 'sec-a' + tag + '-' + RUN });
  const { code } = await once(Aa, 'room_joined');
  Bb.emit('join_room', { code, name: 'Ben', deviceId: 'sec-' + (sameDevice ? 'a' : 'b') + tag + '-' + RUN });
  await once(Bb, 'room_joined');
  Aa.emit('update_settings', { timerDuration: 5, startingLives: 2, stringLength: 3, longWordBonus: true, overtime: false, overtimeStart: 20, stringPersistence: false, mode: 'classic' });
  Aa.emit('join_game'); Bb.emit('join_game');
  await once(Aa, 'room_updated', r => r.players.filter(p => p.inGame).length === 2 && r.settings.startingLives === 2);
  const used = new Set();
  let last = null, tried = false, chatted = false;
  const over = once(Aa, 'game_over', () => true, 40000);
  let next = once(Aa, 'turn_start');
  Aa.emit('start_game');
  let done = false; over.then(() => { done = true; });
  while (!done) {
    const t = await Promise.race([next, over.then(() => null)]);
    if (!t) break;
    next = once(Aa, 'turn_start', () => true, 20000).catch(() => null);
    const mineA = t.currentId === Aa.id;
    const w = wordFor(t.prompt, used);
    if (mineA) { used.add(w); last = w; const acc = once(Aa, 'word_accepted'); Aa.emit('submit_word', { word: w }); await acc; continue; }
    if (!tried) {
      if (last) { tried = true; const rej = once(Bb, 'word_rejected'); Bb.emit('submit_word', { word: last }); await rej; }
      used.add(w); const acc = once(Aa, 'word_accepted'); Bb.emit('submit_word', { word: w }); await acc; continue;
    }
    if (!chatted) { chatted = true; Bb.emit('chat_message', { text: w }); } // the right word, the wrong box; then the fuse runs out
  }
  await over;
  Bb.emit('chat_message', { text: 'gg' });
  Aa.emit('leave_room'); Bb.emit('leave_room');
}

test('database: real play lands secrets on the shelf, quietly, and only for the feature', { skip }, async () => {
  const { ana, ben } = ids;
  const Aa = client(ana), Bb = client(ben);
  await Promise.all([Aa, Bb].map(connected));
  const found = once(Bb, 'secret_found', () => true, 60000);
  await playGame(Aa, Bb, '1');
  const got = await waitRows(ben, [idOf('great_minds'), idOf('wrong_box'), idOf('good_sport')]);
  await found;
  assert.ok(Bb.events.indexOf('secret_found') > Bb.events.lastIndexOf('turn_start'), 'the line comes after the last turn');
  assert.ok(Bb.events.indexOf('secret_found') > Bb.events.indexOf('game_over'), 'and after the game is over');
  assert.equal(Bb.events.filter(e => e === 'secret_found').length, 1, 'once');
  await sleep(400);
  assert.equal(Aa.events.filter(e => e === 'secret_found').length, (await secretRows(ana)).length ? 1 : 0, 'only someone who found one is told');

  // Own shelf, feature on: earned secrets with their names and small print, nothing about the rest.
  const own = (await get(URL, ben, '/career/stats')).body;
  assert.equal(own.available, true);
  assert.equal(own.trophies.length, 12, 'the main shelf is unchanged');
  const gotNames = ST.DEFS.filter(d => got.includes(d.id)).map(d => d.name).sort();
  assert.deepEqual(own.secrets.map(s => s.name).sort(), gotNames);
  // No stored id anywhere: each card has an opaque key that says nothing about order or count.
  for (const c of own.secrets) { assert.equal(c.id, undefined); assert.match(c.key, /^[0-9a-f]{8}$/); }
  assert.equal(new Set(own.secrets.map(c => c.key)).size, own.secrets.length);
  assert.ok(!/"s\d\d"/.test(JSON.stringify(own)), 'an ordinal id leaked');
  const wb = own.secrets.find(s => s.name === 'Wrong Box');
  assert.equal(wb.note, 'Nice try, champ'); assert.ok(Array.isArray(wb.icon.r) && wb.icon.f); assert.ok(wb.earned_at);
  const text = JSON.stringify(own);
  for (const d of ST.DEFS) if (!got.includes(d.id)) assert.ok(!text.includes(d.name) && (!d.note || !text.includes(d.note)), d.id + ' leaked to someone who has not earned it');
  // Someone else looking at Ben: the same earned ones, nothing more.
  const pub = (await get(URL, ana, '/career/player/' + ben)).body;
  assert.deepEqual(pub.secrets.map(s => s.name).sort(), gotNames);
  assert.deepEqual(pub.secrets.map(s => s.key).sort(), own.secrets.map(s => s.key).sort(), 'keys are stable');
  assert.ok(!/"s\d\d"/.test(JSON.stringify(pub)));
  assert.deepEqual((await get(URL, null, '/career/player/' + ben)).body.secrets.map(s => s.name).sort(), gotNames);

  // Feature off (a second server on the same database): no trace in any payload.
  const offOwn = (await get(URL_OFF, ben, '/career/stats')).body;
  assert.equal(offOwn.available, true); assert.ok(!('secrets' in offOwn));
  assert.deepEqual(offOwn.trophies, own.trophies, 'the twelve are identical either way');
  const offPub = (await get(URL_OFF, ana, '/career/player/' + ben)).body;
  assert.ok(!('secrets' in offPub));
  for (const body of [offOwn, offPub]) { const t = JSON.stringify(body); for (const d of ST.DEFS) assert.ok(!d.note || !t.includes(d.note), d.id + ' in a feature-off payload'); }
  assert.equal((await get(URL_OFF, null, '/features')).body.features.secret_trophies, undefined);

  // The same things again: no second row, no new date, no second line.
  const before = await secretRows(ben);
  Bb.events.length = 0;
  await playGame(Aa, Bb, '2');
  await sleep(900);
  assert.deepEqual(await secretRows(ben), before);
  assert.equal(Bb.events.filter(e => e === 'secret_found').length, 0);
});

test('database: two accounts on one device earn nothing; neither do guests', { skip }, async () => {
  const { cy, dee } = ids;
  const C1 = client(cy), C2 = client(dee);
  await Promise.all([C1, C2].map(connected));
  await playGame(C1, C2, '3', true);
  const G1 = client(null), G2 = client(null);
  await Promise.all([G1, G2].map(connected));
  await playGame(G1, G2, '4');
  await sleep(900);
  assert.deepEqual(await secretRows(cy), []); assert.deepEqual(await secretRows(dee), []);
  const guests = await db.query(`SELECT COUNT(*)::int n FROM trophies WHERE trophy_id LIKE 's__' AND identity_key LIKE 'd:sec-%'`);
  assert.equal(guests.rows[0].n, 0);
  assert.equal([C1, C2, G1, G2].some(c => c.events.includes('secret_found')), false);
});
