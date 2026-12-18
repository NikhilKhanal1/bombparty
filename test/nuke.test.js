// Batch 91: Distant Thunder (Nuke words). Three layers:
//  1. the rules in nuke.js, with a fake clock and fake sockets (no server);
//  2. the real server on the memory backend (trigger, room timing, solo and Daily exclusion);
//  3. admin and preview gating, which need sign-in and so TEST_DATABASE_URL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { validWords, baseWordTier, generateDailyPrompts } = require('../dictionary.js');
const { createNuke, SEED_CANDIDATES, LINE_MS } = require('../nuke.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── 1. Rules ─────────────────────────────────────────────────────────────────
// uid 1 and 2 have the feature; uid 3 and guests (null) do not.
function rig({ cooldownMs = 600000, wordList = ['crenellation', 'pettifoggery'] } = {}) {
  const clock = { t: Date.UTC(2026, 11, 18, 10, 0, 0) };
  const events = [];
  const sockets = new Map(), roomSets = new Map();
  const sock = (id, uid, room) => {
    const s = { id, data: { uid }, got: [], emit(ev, p) { this.got.push([ev, p]); } };
    sockets.set(id, s);
    if (room) { if (!roomSets.has(room)) roomSets.set(room, new Set()); roomSets.get(room).add(id); }
    return s;
  };
  let list = [...wordList];
  const storage = {
    async getNukeWords() { return list.map(w => ({ word: w, added_at: null })); },
    async seedNukeWords() { return 0; },
    async addNukeWord(w) { list.push(w); return true; },
    async removeNukeWord(w) { const had = list.includes(w); list = list.filter(x => x !== w); return had; },
    async wordsEverPlayed() { return []; },
    async recordNukeEvent(e) { events.push(e); },
    async nukeEventsRecent() { return events.slice(-20); },
    async nukeBootState() { return null; },
  };
  const dict = new Set(validWords);
  const nuke = createNuke({
    storage, io: { sockets: { sockets, adapter: { rooms: roomSets } } },
    featureOn: (name, uid) => name === 'nuke' && (uid === 1 || uid === 2),
    validWords: dict, baseWordTier, now: () => clock.t, cooldownMs,
  });
  return { nuke, clock, events, sock, dict, storage };
}
const seat = (id, userId, deviceId, name) => ({ id, userId, deviceId, name: name || id });
const names = s => s.got.map(g => g[0]);

test('nuke rules: a Nuke word in a real game marks the room and rumbles for everyone with the feature, and nobody else', async () => {
  const { nuke, events, sock } = rig();
  await nuke.init();
  const a = sock('a', 1, 'ROOM'), b = sock('b', 3, 'ROOM'), spectator = sock('sp', 2, 'ROOM');
  const elsewhere = sock('e', 2, 'OTHER'), home = sock('h', 1, null), guestHome = sock('g', null, null);
  const game = { gameId: 'g1', players: [seat('a', 1, 'dev-a', 'Ann'), seat('b', 3, 'dev-b', 'Ben')] };
  assert.equal(nuke.onAccepted({ code: 'ROOM', game, player: game.players[0], word: 'house', roomMode: 'classic' }), false);
  assert.equal(a.got.length + b.got.length + home.got.length, 0);
  assert.equal(nuke.onAccepted({ code: 'ROOM', game, player: game.players[1], word: 'Crenellation', roomMode: 'classic' }), true);
  assert.deepEqual(names(a), ['nuke_rumble', 'nuke_room']);
  assert.deepEqual(names(spectator), ['nuke_rumble', 'nuke_room']); // spectators in the room see it too
  assert.deepEqual(names(elsewhere), ['nuke_rumble']); // other rooms: the rumble only
  assert.deepEqual(names(home), ['nuke_rumble']);
  assert.deepEqual(b.got, []);          // feature off: nothing, even for the player who landed it
  assert.deepEqual(guestHome.got, []);
  assert.deepEqual(a.got[1][1], { word: 'crenellation' });
  assert.deepEqual(Object.keys(a.got[0][1]), ['at']); // the rumble never says which word or who
  await sleep(5);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0] }, { word: 'crenellation', userId: 3, deviceId: 'dev-b', name: 'Ben', roomMode: 'classic', gameId: 'g1', sitewide: true });
  assert.deepEqual(nuke.stateFor(game), { words: ['crenellation'] });
});

test('nuke rules: a room where every seat is the same person or device never triggers', async () => {
  const { nuke, events, sock } = rig();
  await nuke.init();
  const home = sock('h', 1, null);
  const same = [
    [seat('a', null, 'dev-1'), seat('b', null, 'dev-1')],                 // two tabs, one device
    [seat('a', 7, 'dev-1'), seat('b', 7, 'dev-2')],                       // one account on two devices
    [seat('a', 7, 'dev-1'), seat('b', null, 'dev-1'), seat('c', 7, 'dev-9')], // all linked to one person
    [seat('a', null, null), seat('b', null, 'dev-2')],                    // a seat that cannot be identified
    [seat('a', 7, 'dev-1')],                                              // alone
  ];
  for (const players of same) {
    const game = { gameId: 'x', players };
    assert.equal(nuke.onAccepted({ code: 'R', game, player: players[0], word: 'crenellation', roomMode: 'classic' }), false);
    assert.equal(game.nukes, undefined);
  }
  await sleep(5);
  assert.equal(events.length, 0);
  assert.deepEqual(home.got, []);
  const real = { gameId: 'y', players: [seat('a', 7, 'dev-1'), seat('b', 7, 'dev-2'), seat('c', null, 'dev-3')] };
  assert.equal(nuke.onAccepted({ code: 'R', game: real, player: real.players[0], word: 'crenellation', roomMode: 'classic' }), true);
});

test('nuke rules: ten minute sitewide cooldown; inside it the room still gets its moment', async () => {
  const { nuke, clock, events, sock } = rig();
  await nuke.init();
  const inRoom = sock('a', 1, 'R'), home = sock('h', 2, null);
  const game = { gameId: 'g', players: [seat('a', 1, 'd1'), seat('b', 5, 'd2')] };
  nuke.onAccepted({ code: 'R', game, player: game.players[0], word: 'crenellation', roomMode: 'classic' });
  clock.t += 9 * 60 * 1000 + 59000;
  assert.equal(nuke.onAccepted({ code: 'R', game, player: game.players[1], word: 'pettifoggery', roomMode: 'classic' }), true);
  assert.deepEqual(names(home), ['nuke_rumble']);
  assert.deepEqual(names(inRoom), ['nuke_rumble', 'nuke_room', 'nuke_room']);
  clock.t += 2000; // past ten minutes since the first rumble
  const game2 = { gameId: 'g2', players: game.players };
  nuke.onAccepted({ code: 'R', game: game2, player: game.players[1], word: 'pettifoggery', roomMode: 'classic' });
  assert.deepEqual(names(home), ['nuke_rumble', 'nuke_rumble']);
  await sleep(5);
  assert.deepEqual(events.map(e => e.sitewide), [true, false, true]);
});

test('nuke rules: one sitewide rumble per word per player per UTC day', async () => {
  const { nuke, clock, events, sock } = rig({ cooldownMs: 1000 });
  await nuke.init();
  const home = sock('h', 1, null);
  const players = [seat('a', 4, 'd1'), seat('b', null, 'd2')];
  const play = (p, w) => nuke.onAccepted({ code: 'R', game: { gameId: 'g' + clock.t, players }, player: p, word: w, roomMode: 'scramble' });
  play(players[0], 'crenellation'); clock.t += 5000;
  play(players[0], 'crenellation'); clock.t += 5000;      // same player, same word, same day: no
  assert.equal(home.got.length, 1);
  play(players[0], 'pettifoggery'); clock.t += 5000;      // another word: yes
  assert.equal(home.got.length, 2);
  play(players[1], 'crenellation'); clock.t += 5000;      // another player (a guest, by device): yes
  assert.equal(home.got.length, 3);
  play(players[1], 'crenellation'); clock.t += 5000;
  assert.equal(home.got.length, 3);
  clock.t = Date.UTC(2026, 11, 19, 0, 0, 1);              // next UTC day
  play(players[0], 'crenellation');
  assert.equal(home.got.length, 4);
  await sleep(5);
  assert.deepEqual(events.map(e => e.sitewide), [true, false, true, true, false, true]);
});

test('nuke rules: scramble holds the room moment until the word is revealed', async () => {
  const { nuke, sock } = rig();
  await nuke.init();
  const a = sock('a', 1, 'R');
  const game = { gameId: 'g', players: [seat('a', 1, 'd1'), seat('b', 5, 'd2')] };
  nuke.onAccepted({ code: 'R', game, player: game.players[1], word: 'crenellation', roomMode: 'scramble', defer: true });
  assert.deepEqual(names(a), ['nuke_rumble']);
  assert.deepEqual(nuke.stateFor(game), { words: [] }); // a reconnect before the reveal learns nothing
  nuke.showInRoom('R', game, ['someword']);
  assert.deepEqual(names(a), ['nuke_rumble']);
  nuke.showInRoom('R', game, ['crenellation', 'someword']);
  assert.deepEqual(names(a), ['nuke_rumble', 'nuke_room']);
  nuke.showInRoom('R', game, ['crenellation']); // never twice
  assert.equal(a.got.length, 2);
  assert.deepEqual(nuke.stateFor(game), { words: ['crenellation'] });
});

test('nuke rules: admin add and remove are validated; a word that leaves the list or the dictionary stops triggering', async () => {
  const { nuke, sock, dict } = rig();
  await nuke.init();
  sock('h', 1, null);
  assert.match((await nuke.adminAdd('thunder')).error, /8 or more/);           // 7 letters
  assert.match((await nuke.adminAdd('zzzzqqqqxx')).error, /dictionary/);
  assert.match((await nuke.adminAdd('thunder storm')).error, /8 or more/);
  assert.match((await nuke.adminAdd('crenellation')).error, /Already/);
  assert.deepEqual(await nuke.adminAdd('  Thunderstruck '), { ok: true, word: 'thunderstruck' });
  assert.equal(nuke.isNuke('thunderstruck'), true);
  assert.match((await nuke.adminRemove('nothere')).error, /Not on the list/);
  assert.deepEqual(await nuke.adminRemove('thunderstruck'), { ok: true, word: 'thunderstruck' });
  assert.equal(nuke.isNuke('thunderstruck'), false);
  const players = [seat('a', 1, 'd1'), seat('b', 5, 'd2')];
  assert.equal(nuke.onAccepted({ code: 'R', game: { players }, player: players[0], word: 'thunderstruck', roomMode: 'classic' }), false);
  dict.delete('crenellation'); // a word override removed it from the dictionary
  assert.equal(nuke.isNuke('crenellation'), false);
  assert.equal((await nuke.adminList()).words.find(w => w.word === 'crenellation').playable, false);
});

test('nuke rules: the home line lasts an hour and only for players with the feature; a test rumble records nothing', async () => {
  const { nuke, clock, events, sock } = rig();
  await nuke.init();
  const home = sock('h', 1, null), off = sock('o', 3, null);
  assert.deepEqual(nuke.last(1), {});
  assert.equal(nuke.testRumble(), 1);
  assert.deepEqual(home.got[0], ['nuke_rumble', { at: clock.t, test: true }]);
  assert.deepEqual(off.got, []);
  assert.deepEqual(nuke.last(1), {}); // a test never starts the hour or the cooldown
  const players = [seat('a', 1, 'd1'), seat('b', 5, 'd2')];
  nuke.onAccepted({ code: 'R', game: { players }, player: players[0], word: 'crenellation', roomMode: 'classic' });
  assert.equal(home.got.length, 2); // the test did not use up the cooldown
  const at = clock.t;
  clock.t += 30 * 60 * 1000;
  assert.deepEqual(nuke.last(1), { at, until: at + LINE_MS, now: clock.t });
  assert.deepEqual(nuke.last(3), {});
  assert.deepEqual(nuke.last(null), {});
  clock.t += 30 * 60 * 1000;
  assert.deepEqual(nuke.last(1), {});
  await sleep(5);
  assert.equal(events.length, 1);
});

test('nuke list: nothing is seeded from the code; an empty list means nothing triggers', async () => {
  const { nuke } = rig();
  assert.deepEqual(SEED_CANDIDATES, []);
  assert.deepEqual(await nuke.qualifyingSeeds(), []);
});

// ── 2 and 3. The real server ─────────────────────────────────────────────────
const ROOT = path.join(__dirname, '..');
const PORT = 9110 + Math.floor(Math.random() * 40);       // memory backend, feature on, big test list
const PORT_DB = 9160 + Math.floor(Math.random() * 30);    // Postgres, feature in preview, stored list
const URL = 'http://localhost:' + PORT, URL_DB = 'http://localhost:' + PORT_DB;
const skip = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
// A wide stand-in list so some word fits almost any prompt. Never the real list.
const longWords = [...validWords].filter(w => w.length >= 12);
const TEST_LIST = longWords.filter((w, i) => i % Math.ceil(longWords.length / 2500) === 0);
const todayInt = Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
const dailyFirst = generateDailyPrompts(todayInt)[0];
const dailyWord = longWords.find(w => w.includes(String(dailyFirst).toLowerCase()));
if (dailyWord && !TEST_LIST.includes(dailyWord)) TEST_LIST.push(dailyWord);
const listWordFor = (prompt, used) => TEST_LIST.find(w => w.includes(String(prompt).toLowerCase()) && !used.has(w));
const plainWordFor = (prompt, used) => [...validWords].find(w => w.length >= 3 && w.length < 12 && w.includes(String(prompt).toLowerCase()) && !used.has(w));

let server, serverDb;
const clients = [];
function boot(port, env) {
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_GRACE_MS: '800', ...env }, stdio: 'ignore' });
  return p;
}
async function up(url) {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(url + '/features')).ok) return; } catch (e) {} await sleep(150); }
  throw new Error('server did not start');
}
before(async () => {
  server = boot(PORT, { DATABASE_URL: '', BP_FEATURES: 'nuke=on', BP_NUKE_WORDS: TEST_LIST.join(',') });
  if (!skip) serverDb = boot(PORT_DB, { DATABASE_URL: process.env.TEST_DATABASE_URL, BP_FEATURES: 'nuke=preview', BP_NUKE_WORDS: '', BP_NUKE_COOLDOWN_MS: '0' });
  await up(URL);
  if (!skip) { await up(URL_DB); await sleep(1500); } // let the Nuke list load after migrations
});
after(() => { for (const c of clients) c.close(); if (server) server.kill(); if (serverDb) serverDb.kill(); });

const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }
function client(url, uid) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, ...(uid ? { extraHeaders: { cookie: cookie(uid) } } : {}) });
  c.log = [];
  c.onAny((ev, p) => c.log.push([ev, p]));
  clients.push(c);
  return c;
}
function once(c, event, pred = () => true, ms = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const req = async (url, u, { uid, body } = {}) => {
  const r = await fetch(url + u, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(uid ? { cookie: cookie(uid) } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null), text: null };
};
const got = (c, ev) => c.log.filter(l => l[0] === ev);

// Seats A and B in a classic room and plays turns until `pick` returns a word
// to land. Returns { word, code } after that word was accepted.
async function playUntil(url, A, B, devA, devB, pick) {
  A.emit('create_room', { name: 'Ann', deviceId: devA });
  const { code } = await once(A, 'room_joined');
  const two = once(A, 'room_updated', r => r.players.length === 2);
  B.emit('join_room', { code, name: 'Ben', deviceId: devB });
  await two;
  const seated = once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  A.emit('join_game'); B.emit('join_game');
  await seated;
  let turn = once(A, 'turn_start');
  A.emit('start_game');
  const used = new Set();
  for (let i = 0; i < 40; i++) {
    const t = await turn;
    const who = t.currentId === A.id ? A : B;
    const special = await pick(t.prompt, used);
    const word = special || plainWordFor(t.prompt, used);
    used.add(word);
    turn = once(A, 'turn_start');
    const ok = once(A, 'word_accepted', w => w.word === word);
    who.emit('submit_word', { word });
    await ok;
    if (special) { await turn; return { word, code, player: who }; }
  }
  throw new Error('no prompt matched the test list in 40 turns');
}

test('nuke server: a Nuke word in Classic reaches the room after the turn has passed and the whole site once', async () => {
  const A = client(URL), B = client(URL), home = client(URL);
  await once(home, 'features', f => f.nuke === true);
  assert.deepEqual((await req(URL, '/nuke/last')).body, {});
  const { word } = await playUntil(URL, A, B, 'nk-a', 'nk-b', async (prompt, used) => listWordFor(prompt, used));
  await sleep(150);
  for (const c of [A, B]) {
    const order = c.log.map(l => l[0]);
    const acc = c.log.findIndex(l => l[0] === 'word_accepted' && l[1].word === word);
    const nextTurn = order.indexOf('turn_start', acc);
    const room = order.indexOf('nuke_room');
    assert.ok(acc >= 0 && nextTurn > acc && room > nextTurn, 'nuke_room comes after the next turn_start');
    assert.deepEqual(got(c, 'nuke_room').map(l => l[1]), [{ word }]);
    assert.equal(got(c, 'nuke_rumble').length, 1);
    const accepted = c.log[acc][1];
    assert.ok(!('nuke' in accepted) && accepted.tier !== 'NUKE'); // the shared event is unchanged
  }
  assert.equal(got(home, 'nuke_rumble').length, 1);
  assert.deepEqual(Object.keys(got(home, 'nuke_rumble')[0][1]), ['at']);
  assert.equal(got(home, 'nuke_room').length, 0);
  const last = (await req(URL, '/nuke/last')).body;
  assert.ok(last.at && last.until - last.at === LINE_MS && last.now >= last.at);
  // A reconnecting or late player can ask for the marks; the answer is only this game's words.
  const st = once(A, 'nuke_state');
  A.emit('nuke_sync');
  assert.deepEqual(await st, { words: [word] });
  home.emit('nuke_sync'); // not in a room: no answer
  await sleep(200);
  assert.equal(got(home, 'nuke_state').length, 0);
  A.emit('leave_room'); B.emit('leave_room');
});

// (One device cannot hold two seats in a room at all: the second join takes over
// the first seat. The same-person rule is covered in the rules tests above.)
test('nuke server: the Daily never triggers', async () => {
  const A = client(URL), B = client(URL), home = client(URL);
  await once(home, 'features');
  // The Daily: a list word that fits today's first prompt is accepted as an ordinary word.
  assert.ok(dailyWord, 'a list word fits the first daily prompt');
  const s = await req(URL, '/daily/start', { body: { name: 'Solo', deviceId: 'nk-daily' } });
  const r = await req(URL, '/daily/submit', { body: { sessionId: s.body.sessionId, promptIndex: 0, word: dailyWord } });
  assert.equal(r.body.valid, true);
  assert.ok(!JSON.stringify(r.body).toLowerCase().includes('nuke'));
  await sleep(300);
  for (const c of [A, B, home]) { assert.equal(got(c, 'nuke_rumble').length, 0); assert.equal(got(c, 'nuke_room').length, 0); }
});

test('nuke server: nothing public ever carries the list', async () => {
  for (const u of ['/nuke/last', '/features', '/admin/api/nuke']) {
    const r = await fetch(URL + u);
    const text = await r.text();
    for (const w of [...SEED_CANDIDATES, TEST_LIST[0], TEST_LIST[1]]) assert.ok(!text.includes(w), u + ' leaks ' + w);
  }
  assert.notEqual((await fetch(URL + '/admin/api/nuke')).status, 200);
  assert.notEqual((await req(URL, '/admin/api/nuke/word', { body: { action: 'add', word: 'thunderstruck' } })).status, 200);
  assert.notEqual((await req(URL, '/admin/api/nuke/test', { body: {} })).status, 200);
});

test('nuke admin: only the owner can read or change the list; additions are validated and logged', { skip }, async () => {
  assert.equal((await req(URL_DB, '/admin/api/nuke')).status, 401);
  assert.equal((await req(URL_DB, '/admin/api/nuke', { uid: 2 })).status, 403);
  assert.equal((await req(URL_DB, '/admin/api/nuke/word', { uid: 2, body: { action: 'add', word: 'thunderstruck' } })).status, 403);
  assert.equal((await req(URL_DB, '/admin/api/nuke/test', { uid: 2, body: {} })).status, 403);
  const list = (await req(URL_DB, '/admin/api/nuke', { uid: 1 })).body;
  assert.ok(Array.isArray(list.words) && list.words.every(w => w.playable)); // nothing is seeded from code
  const bad = async (word, action = 'add') => (await req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action, word } }));
  assert.equal((await bad('thunder')).status, 400);
  assert.equal((await bad('zzzzqqqqxx')).status, 400);
  assert.equal((await bad(12345678)).status, 400);
  assert.equal((await bad('x'.repeat(80))).status, 400);
  assert.equal((await bad('thunderstruck', 'explode')).status, 400);
  await bad('thunderstruck', 'remove'); // clean slate if an earlier run left it
  assert.deepEqual((await bad('Thunderstruck')).body, { ok: true, word: 'thunderstruck' });
  assert.equal((await bad('thunderstruck')).status, 400); // already there
  assert.ok((await req(URL_DB, '/admin/api/nuke', { uid: 1 })).body.words.some(w => w.word === 'thunderstruck'));
  assert.deepEqual((await bad('thunderstruck', 'remove')).body, { ok: true, word: 'thunderstruck' });
  assert.equal((await bad('thunderstruck', 'remove')).status, 400);
  const log = (await req(URL_DB, '/admin/api/log', { uid: 1 })).body;
  const rows = (log.rows || log.log || log);
  assert.ok(JSON.stringify(rows).includes('nuke_add') && JSON.stringify(rows).includes('nuke_remove'));
});

test('nuke preview: only the admin hears a test rumble or a real one; the room, with the feature off, gets nothing', { skip }, async () => {
  const admin = client(URL_DB, 1), guest = client(URL_DB);
  await Promise.all([once(admin, 'features', f => f.nuke === true), once(guest, 'features')]);
  assert.deepEqual((await req(URL_DB, '/nuke/last', { uid: 2 })).body, {});
  const lastBefore = (await req(URL_DB, '/nuke/last', { uid: 1 })).body; // an earlier run on this database may have left one
  const t = await req(URL_DB, '/admin/api/nuke/test', { uid: 1, body: {} });
  assert.equal(t.body.sent, 1);
  await sleep(150);
  assert.equal(got(admin, 'nuke_rumble').length, 1);
  assert.equal(got(admin, 'nuke_rumble')[0][1].test, true);
  assert.equal(got(guest, 'nuke_rumble').length, 0);
  assert.equal((await req(URL_DB, '/nuke/last', { uid: 1 })).body.at, lastBefore.at); // a test leaves no trace
  // A real one: the owner adds a word that fits the prompt on the table, then a guest lands it.
  const A = client(URL_DB), B = client(URL_DB);
  let added = null;
  const { word } = await playUntil(URL_DB, A, B, 'nkp-a-' + Date.now(), 'nkp-b-' + Date.now(), async (prompt, used) => {
    const w = longWords.find(x => x.includes(String(prompt).toLowerCase()) && !used.has(x));
    if (!w) return null;
    const r = await req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action: 'add', word: w } });
    if (r.status !== 200) return null;
    added = w;
    return w;
  });
  await sleep(200);
  assert.equal(word, added);
  assert.equal(got(admin, 'nuke_rumble').length, 2);
  assert.ok(!got(admin, 'nuke_rumble')[1][1].test);
  for (const c of [A, B, guest]) { assert.equal(got(c, 'nuke_rumble').length, 0); assert.equal(got(c, 'nuke_room').length, 0); }
  const lastAfter = (await req(URL_DB, '/nuke/last', { uid: 1 })).body;
  assert.ok(lastAfter.at && lastAfter.at !== lastBefore.at);
  assert.deepEqual((await req(URL_DB, '/nuke/last', { uid: 2 })).body, {});
  assert.deepEqual((await req(URL_DB, '/nuke/last')).body, {});
  const list = (await req(URL_DB, '/admin/api/nuke', { uid: 1 })).body;
  assert.ok(list.events.some(e => e.word === added && e.sitewide === true && e.room_mode === 'classic'));
  await req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action: 'remove', word: added } });
  A.emit('leave_room'); B.emit('leave_room');
});
