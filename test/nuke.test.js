// Batch 91: Distant Thunder (Nuke words). Three layers:
//  1. the rules in nuke.js, with a fake clock and fake sockets (no server);
//  2. the real server on the memory backend (no accounts there, so nothing can trigger);
//  3. real games, admin and preview gating, which need sign-in and so TEST_DATABASE_URL.
// The words used here are ordinary stand-ins. The real list is only in the database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { validWords, generateDailyPrompts } = require('../dictionary.js');
const { createNuke, LINE_MS } = require('../nuke.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── 1. Rules ─────────────────────────────────────────────────────────────────
// uid 1 and 2 have the feature; uid 3, 4 and guests (null) do not.
function rig({ cooldownMs = 600000, wordList = ['thunderstorm', 'lighthouse'] } = {}) {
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
    async addNukeWord(w) { list.push(w); return true; },
    async removeNukeWord(w) { const had = list.includes(w); list = list.filter(x => x !== w); return had; },
    async recordNukeEvent(e) { events.push(e); },
    async nukeEventsRecent() { return events.slice(-20); },
    async nukeBootState() { return null; },
  };
  const dict = new Set(validWords);
  const nuke = createNuke({
    storage, io: { sockets: { sockets, adapter: { rooms: roomSets } } },
    featureOn: (name, uid) => name === 'nuke' && (uid === 1 || uid === 2),
    validWords: dict, now: () => clock.t, cooldownMs,
  });
  return { nuke, clock, events, sock, dict, storage };
}
const seat = (id, userId, deviceId, name) => ({ id, userId, deviceId, name: name || id });
const names = s => s.got.map(g => g[0]);

test('nuke rules: the stand-in words are ordinary dictionary words', () => {
  for (const w of ['thunderstorm', 'lighthouse', 'waterfall']) assert.ok(validWords.has(w) && w.length >= 8, w);
});

test('nuke rules: a Nuke word in a real game marks the room and rumbles for everyone with the feature, and nobody else', async () => {
  const { nuke, events, sock } = rig();
  await nuke.init();
  const a = sock('a', 1, 'ROOM'), b = sock('b', 3, 'ROOM'), spectator = sock('sp', 2, 'ROOM');
  const elsewhere = sock('e', 2, 'OTHER'), home = sock('h', 1, null), guestHome = sock('g', null, null);
  const game = { gameId: 'g1', players: [seat('a', 1, 'dev-a', 'Ann'), seat('b', 3, 'dev-b', 'Ben')] };
  assert.equal(nuke.onAccepted({ code: 'ROOM', game, player: game.players[0], word: 'house', roomMode: 'classic' }), false);
  assert.equal(a.got.length + b.got.length + home.got.length, 0);
  assert.equal(nuke.onAccepted({ code: 'ROOM', game, player: game.players[1], word: 'Thunderstorm', roomMode: 'classic' }), true);
  assert.deepEqual(names(a), ['nuke_rumble', 'nuke_room']);
  assert.deepEqual(names(spectator), ['nuke_rumble', 'nuke_room']); // spectators in the room see it too
  assert.deepEqual(names(elsewhere), ['nuke_rumble']); // other rooms: the rumble only
  assert.deepEqual(names(home), ['nuke_rumble']);
  assert.deepEqual(b.got, []);          // feature off: nothing, even for the player who landed it
  assert.deepEqual(guestHome.got, []);
  assert.deepEqual(a.got[1][1], { word: 'thunderstorm' });
  assert.deepEqual(Object.keys(a.got[0][1]), ['at']); // the rumble never says which word or who
  await sleep(5);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0] }, { word: 'thunderstorm', userId: 3, deviceId: 'dev-b', name: 'Ben', roomMode: 'classic', gameId: 'g1', sitewide: true });
  assert.deepEqual(nuke.stateFor(game), { words: ['thunderstorm'] });
});

test('nuke rules: only a signed-in player in a game with two different accounts can trigger; otherwise nothing happens and nothing is recorded', async () => {
  const { nuke, events, sock } = rig();
  await nuke.init();
  const home = sock('h', 1, null), inRoom = sock('r', 2, 'R');
  const no = [
    [[seat('a', null, 'dev-1'), seat('b', null, 'dev-2')], 0],                      // guests only, any device ids
    [[seat('a', null, 'x' + Math.random()), seat('b', null, 'y' + Math.random())], 1], // made-up device ids buy nothing
    [[seat('a', 7, 'dev-1'), seat('b', null, 'dev-2')], 0],                         // one account and a guest: the account lands it
    [[seat('a', 7, 'dev-1'), seat('b', null, 'dev-2')], 1],                         // ... or the guest does
    [[seat('a', 7, 'dev-1'), seat('b', 7, 'dev-2')], 0],                            // one account in two seats
    [[seat('a', 7, 'dev-1'), seat('b', 8, 'dev-2'), seat('c', null, 'dev-3')], 2],  // two accounts seated, but a guest landed it
    [[seat('a', 7, 'dev-1')], 0],                                                   // alone
  ];
  for (const [players, who] of no) {
    const game = { gameId: 'x', players };
    assert.equal(nuke.onAccepted({ code: 'R', game, player: players[who], word: 'thunderstorm', roomMode: 'classic' }), false);
    assert.equal(game.nukes, undefined);
    assert.deepEqual(nuke.stateFor(game), { words: [] });
  }
  await sleep(5);
  assert.equal(events.length, 0);
  assert.deepEqual(home.got, []);
  assert.deepEqual(inRoom.got, []);
  assert.deepEqual(nuke.last(1), {});
  const real = { gameId: 'y', players: [seat('a', 7, 'dev-1'), seat('b', 8, 'dev-1'), seat('c', null, 'dev-3')] }; // devices do not matter
  assert.equal(nuke.onAccepted({ code: 'R', game: real, player: real.players[0], word: 'thunderstorm', roomMode: 'classic' }), true);
  assert.deepEqual(names(home), ['nuke_rumble']);
});

test('nuke rules: ten minute sitewide cooldown; inside it the room still gets its moment', async () => {
  const { nuke, clock, events, sock } = rig();
  await nuke.init();
  const inRoom = sock('a', 1, 'R'), home = sock('h', 2, null);
  const game = { gameId: 'g', players: [seat('a', 1, 'd1'), seat('b', 5, 'd2')] };
  nuke.onAccepted({ code: 'R', game, player: game.players[0], word: 'thunderstorm', roomMode: 'classic' });
  clock.t += 9 * 60 * 1000 + 59000;
  assert.equal(nuke.onAccepted({ code: 'R', game, player: game.players[1], word: 'lighthouse', roomMode: 'classic' }), true);
  assert.deepEqual(names(home), ['nuke_rumble']);
  assert.deepEqual(names(inRoom), ['nuke_rumble', 'nuke_room', 'nuke_room']);
  clock.t += 2000; // past ten minutes since the first rumble
  const game2 = { gameId: 'g2', players: game.players };
  nuke.onAccepted({ code: 'R', game: game2, player: game.players[1], word: 'lighthouse', roomMode: 'classic' });
  assert.deepEqual(names(home), ['nuke_rumble', 'nuke_rumble']);
  await sleep(5);
  assert.deepEqual(events.map(e => e.sitewide), [true, false, true]);
});

test('nuke rules: one sitewide rumble per word per account per UTC day', async () => {
  const { nuke, clock, events, sock } = rig({ cooldownMs: 1000 });
  await nuke.init();
  const home = sock('h', 1, null);
  const players = [seat('a', 4, 'd1'), seat('b', 9, 'd2')];
  const play = (p, w, dev) => nuke.onAccepted({ code: 'R', game: { gameId: 'g' + clock.t, players }, player: dev ? { ...p, deviceId: dev } : p, word: w, roomMode: 'scramble' });
  play(players[0], 'thunderstorm'); clock.t += 5000;
  play(players[0], 'thunderstorm'); clock.t += 5000;            // same account, same word, same day: no
  play(players[0], 'thunderstorm', 'another-device'); clock.t += 5000; // a new device id does not reset it
  assert.equal(home.got.length, 1);
  play(players[0], 'lighthouse'); clock.t += 5000;              // another word: yes
  assert.equal(home.got.length, 2);
  play(players[1], 'thunderstorm'); clock.t += 5000;            // another account: yes
  assert.equal(home.got.length, 3);
  play(players[1], 'thunderstorm'); clock.t += 5000;
  assert.equal(home.got.length, 3);
  clock.t = Date.UTC(2026, 11, 19, 0, 0, 1);                    // next UTC day
  play(players[0], 'thunderstorm');
  assert.equal(home.got.length, 4);
  await sleep(5);
  assert.deepEqual(events.map(e => e.sitewide), [true, false, false, true, true, false, true]);
});

test('nuke rules: scramble holds the room moment until the word is revealed', async () => {
  const { nuke, sock } = rig();
  await nuke.init();
  const a = sock('a', 1, 'R');
  const game = { gameId: 'g', players: [seat('a', 1, 'd1'), seat('b', 5, 'd2')] };
  nuke.onAccepted({ code: 'R', game, player: game.players[1], word: 'thunderstorm', roomMode: 'scramble', defer: true });
  assert.deepEqual(names(a), ['nuke_rumble']);
  assert.deepEqual(nuke.stateFor(game), { words: [] }); // a reconnect before the reveal learns nothing
  nuke.showInRoom('R', game, ['someword']);
  assert.deepEqual(names(a), ['nuke_rumble']);
  nuke.showInRoom('R', game, ['thunderstorm', 'someword']);
  assert.deepEqual(names(a), ['nuke_rumble', 'nuke_room']);
  nuke.showInRoom('R', game, ['thunderstorm']); // never twice
  assert.equal(a.got.length, 2);
  assert.deepEqual(nuke.stateFor(game), { words: ['thunderstorm'] });
});

test('nuke rules: admin add, bulk add and remove are validated; a word that leaves the list or the dictionary stops triggering', async () => {
  const { nuke, sock, dict } = rig();
  await nuke.init();
  sock('h', 1, null);
  assert.match((await nuke.adminAdd('thunder')).error, /8 or more/);           // 7 letters
  assert.match((await nuke.adminAdd('zzzzqqqqxx')).error, /dictionary/);
  assert.match((await nuke.adminAdd('thunder storm')).error, /8 or more/);
  assert.match((await nuke.adminAdd('thunderstorm')).error, /Already/);
  assert.deepEqual(await nuke.adminAdd('  Waterfall '), { ok: true, word: 'waterfall' });
  assert.equal(nuke.isNuke('waterfall'), true);
  assert.match((await nuke.adminRemove('nothere')).error, /Not on the list/);
  assert.deepEqual(await nuke.adminRemove('waterfall'), { ok: true, word: 'waterfall' });
  assert.equal(nuke.isNuke('waterfall'), false);
  const players = [seat('a', 1, 'd1'), seat('b', 5, 'd2')];
  assert.equal(nuke.onAccepted({ code: 'R', game: { players }, player: players[0], word: 'waterfall', roomMode: 'classic' }), false);
  // Bulk: spaces, commas and new lines all separate words; every refusal says why.
  const bulk = await nuke.adminAddMany('Waterfall, blackbird\nthunder  zzzzqqqqxx,lighthouse\n\nwaterfall mountains');
  assert.deepEqual(bulk.added, ['waterfall', 'blackbird', 'mountains']);
  assert.deepEqual(bulk.refused, [
    { word: 'thunder', why: 'Words need 8 or more letters, a to z only.' },
    { word: 'zzzzqqqqxx', why: 'That is not in the dictionary.' },
    { word: 'lighthouse', why: 'Already on the list.' },
    { word: 'waterfall', why: 'Given twice.' },
  ]);
  assert.ok(nuke.isNuke('blackbird') && nuke.isNuke('mountains'));
  assert.match((await nuke.adminAddMany('  ,, \n')).error, /No words/);
  assert.match((await nuke.adminAddMany(Array(101).fill('waterfall').join(' '))).error, /Too many/);
  dict.delete('thunderstorm'); // a word override removed it from the dictionary
  assert.equal(nuke.isNuke('thunderstorm'), false);
  assert.equal((await nuke.adminList()).words.find(w => w.word === 'thunderstorm').playable, false);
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
  nuke.onAccepted({ code: 'R', game: { players }, player: players[0], word: 'thunderstorm', roomMode: 'classic' });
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

test('nuke rules: a stuck or failing database write never reaches the game: one insert in flight, a short queue, the rest dropped', async () => {
  const { nuke, clock, sock, storage } = rig({ cooldownMs: 0 });
  await nuke.init();
  const inRoom = sock('a', 1, 'R');
  let calls = 0, release;
  storage.recordNukeEvent = () => { calls++; return new Promise((res) => { release = res; }); }; // never answers
  const players = [seat('a', 1, 'd1'), seat('b', 5, 'd2')];
  const errs = []; const realErr = console.error; console.error = (...a) => errs.push(a.join(' '));
  try {
    for (let i = 0; i < 70; i++) {
      clock.t += 1000;
      assert.equal(nuke.onAccepted({ code: 'R', game: { gameId: 'g' + i, players }, player: players[i % 2], word: i % 2 ? 'lighthouse' : 'thunderstorm', roomMode: 'classic' }), true);
    }
    await sleep(5);
    assert.equal(calls, 1);                       // one in flight
    assert.equal(nuke._queued(), 50);             // fifty waiting
    assert.equal(errs.filter(e => /dropped/.test(e)).length, 19); // the rest were dropped, each with a log line
    assert.equal(inRoom.got.filter(g => g[0] === 'nuke_room').length, 70); // the room never noticed
    // A write that throws is logged and the queue moves on.
    storage.recordNukeEvent = () => { calls++; throw new Error('boom'); };
    release();
    await sleep(20);
    assert.equal(nuke._queued(), 0);
    assert.equal(calls, 51);
    assert.equal(errs.filter(e => /insert failed: boom/.test(e)).length, 50);
  } finally { console.error = realErr; }
});

// ── 2 and 3. The real server ─────────────────────────────────────────────────
const ROOT = path.join(__dirname, '..');
const PORT = 9110 + Math.floor(Math.random() * 40);       // memory backend, feature on, big stand-in list
const PORT_DB = 9160 + Math.floor(Math.random() * 30);    // Postgres, feature in preview, stored list
const URL = 'http://localhost:' + PORT, URL_DB = 'http://localhost:' + PORT_DB;
const skip = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
// A wide stand-in list so some word fits almost any prompt.
const longWords = [...validWords].filter(w => w.length >= 12);
const TEST_LIST = longWords.filter((w, i) => i % Math.ceil(longWords.length / 2500) === 0);
const todayInt = Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
const dailyFirst = generateDailyPrompts(todayInt)[0];
const dailyWord = longWords.find(w => w.includes(String(dailyFirst).toLowerCase()));
if (dailyWord && !TEST_LIST.includes(dailyWord)) TEST_LIST.push(dailyWord);
const listWordFor = (prompt, used) => TEST_LIST.find(w => w.includes(String(prompt).toLowerCase()) && !used.has(w));
const plainWordFor = (prompt, used) => [...validWords].find(w => w.length >= 3 && w.length < 8 && w.includes(String(prompt).toLowerCase()) && !used.has(w))
  || [...validWords].find(w => w.length >= 3 && w.includes(String(prompt).toLowerCase()) && !used.has(w));

let server, serverDb, pg, U2, U3; // U2, U3: two ordinary accounts (never the admin, id 1)
const clients = [];
function boot(port, env) {
  return spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_GRACE_MS: '800', ...env }, stdio: 'ignore' });
}
async function up(url) {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(url + '/features')).ok) return; } catch (e) {} await sleep(150); }
  throw new Error('server did not start');
}
before(async () => {
  server = boot(PORT, { DATABASE_URL: '', BP_FEATURES: 'nuke=on', BP_NUKE_WORDS: TEST_LIST.join(',') });
  if (!skip) {
    // Rows from earlier runs would carry today's per-account limit into this one.
    pg = new (require('pg').Pool)({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    await pg.query(`DELETE FROM nuke_events`).catch(() => {}); // no table yet on a fresh database
  }
  if (!skip) serverDb = boot(PORT_DB, { DATABASE_URL: process.env.TEST_DATABASE_URL, BP_FEATURES: 'nuke=preview', BP_NUKE_WORDS: '', BP_NUKE_COOLDOWN_MS: '0' });
  await up(URL);
  if (!skip) {
    await up(URL_DB); await sleep(1500); // migrations, then the list loads
    const ids = [];
    for (const k of ['nk-u2', 'nk-u3']) {
      await pg.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) ON CONFLICT (provider, provider_id) DO NOTHING`, [k, k]);
      ids.push(Number((await pg.query(`SELECT id FROM accounts WHERE provider = 'test' AND provider_id = $1`, [k])).rows[0].id));
    }
    [U2, U3] = ids;
    assert.ok(U2 !== 1 && U3 !== 1 && U2 !== U3);
  }
});
after(async () => { for (const c of clients) c.close(); if (server) server.kill(); if (serverDb) serverDb.kill(); if (pg) await pg.end().catch(() => {}); });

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
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, body: json, text, type: r.headers.get('content-type') };
};
const got = (c, ev) => c.log.filter(l => l[0] === ev);
const uniq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const nukeRows = async (word) => (await pg.query(`SELECT word, user_id, room_mode, sitewide FROM nuke_events WHERE word = $1`, [word])).rows;
// The owner puts a word that fits this prompt on the list (Postgres server only).
const ownerAdds = () => { const st = { added: null }; st.pick = async (prompt, used) => {
  const w = [...validWords].find(x => x.length >= 8 && x.includes(String(prompt).toLowerCase()) && !used.has(x));
  if (!w) return null;
  await req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action: 'remove', word: w } }); // left over from an earlier run
  const r = await req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action: 'add', word: w } });
  if (r.status !== 200) return null;
  st.added = w; return w;
}; return st; };
const ownerRemoves = (w) => req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action: 'remove', word: w } });

// Seats A and B in a classic room and plays turns until `pick` returns a word
// to land (played by `lander` if given, else whoever is up). `extraTurns` more
// plain turns are played afterwards. Returns { word, code }.
async function playUntil(A, B, pick, { lander = null, spectators = [], extraTurns = 0 } = {}) {
  A.emit('create_room', { name: 'Ann', deviceId: 'nk-a-' + uniq() });
  const { code } = await once(A, 'room_joined');
  const two = once(A, 'room_updated', r => r.players.length === 2);
  B.emit('join_room', { code, name: 'Ben', deviceId: 'nk-b-' + uniq() });
  await two;
  for (const s of spectators) { const j = once(s, 'room_joined'); s.emit('join_room', { code, name: 'Watcher', deviceId: 'nk-s-' + uniq() }); await j; }
  const seated = once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  A.emit('join_game'); B.emit('join_game');
  await seated;
  let turn = once(A, 'turn_start');
  A.emit('start_game');
  const used = new Set();
  let landed = null, left = extraTurns;
  for (let i = 0; i < 60; i++) {
    const t = await turn;
    const who = t.currentId === A.id ? A : B;
    const special = (!landed && (!lander || lander === who)) ? await pick(t.prompt, used) : null;
    const word = special || plainWordFor(t.prompt, used);
    used.add(word);
    turn = once(A, 'turn_start');
    const ok = once(A, 'word_accepted', w => w.word === word);
    const t0 = Date.now();
    who.emit('submit_word', { word });
    await ok; await turn;
    assert.ok(Date.now() - t0 < 1500, 'the turn passed promptly');
    turn = Promise.resolve(A.log.filter(l => l[0] === 'turn_start').pop()[1]);
    if (special) landed = word;
    else if (landed) left--;
    if (landed && left <= 0) return { word: landed, code };
  }
  throw new Error('no prompt matched in 60 turns');
}

test('nuke server: guests can never trigger it, in a room or in the Daily', async () => {
  const A = client(URL), B = client(URL), home = client(URL);
  await once(home, 'features', f => f.nuke === true);
  const { word } = await playUntil(A, B, async (prompt, used) => listWordFor(prompt, used)); // a list word, accepted as an ordinary word
  assert.ok(TEST_LIST.includes(word));
  // The Daily: a list word that fits today's first prompt is an ordinary word too.
  assert.ok(dailyWord, 'a list word fits the first daily prompt');
  const s = await req(URL, '/daily/start', { body: { name: 'Solo', deviceId: 'nk-daily-' + uniq() } });
  const r = await req(URL, '/daily/submit', { body: { sessionId: s.body.sessionId, promptIndex: 0, word: dailyWord } });
  assert.equal(r.body.valid, true);
  assert.ok(!r.text.toLowerCase().includes('nuke'));
  await sleep(300);
  for (const c of [A, B, home]) { assert.equal(got(c, 'nuke_rumble').length, 0); assert.equal(got(c, 'nuke_room').length, 0); }
  assert.deepEqual((await req(URL, '/nuke/last')).body, {}); // feature on, nothing has happened
  const st = once(A, 'nuke_state');
  A.emit('nuke_sync');
  assert.deepEqual(await st, { words: [] });
  home.emit('nuke_sync'); // not in a room: no answer
  await sleep(200);
  assert.equal(got(home, 'nuke_state').length, 0);
  A.emit('leave_room'); B.emit('leave_room');
});

test('nuke server: nothing public ever carries the list', async () => {
  for (const u of ['/nuke/last', '/features', '/admin/api/nuke']) {
    const text = (await req(URL, u)).text;
    for (const w of TEST_LIST.slice(0, 40)) assert.ok(!text.includes(w), u + ' leaks ' + w);
  }
  assert.notEqual((await req(URL, '/admin/api/nuke')).status, 200);
  assert.notEqual((await req(URL, '/admin/api/nuke/word', { body: { action: 'add', word: 'waterfall' } })).status, 200);
  assert.notEqual((await req(URL, '/admin/api/nuke/bulk', { body: { words: 'waterfall' } })).status, 200);
  assert.notEqual((await req(URL, '/admin/api/nuke/test', { body: {} })).status, 200);
});

test('nuke admin: only the owner can read or change the list; single and bulk additions are validated and logged', { skip }, async () => {
  assert.equal((await req(URL_DB, '/admin/api/nuke')).status, 401);
  assert.equal((await req(URL_DB, '/admin/api/nuke', { uid: U2 })).status, 403);
  assert.equal((await req(URL_DB, '/admin/api/nuke/word', { uid: U2, body: { action: 'add', word: 'waterfall' } })).status, 403);
  assert.equal((await req(URL_DB, '/admin/api/nuke/bulk', { uid: U2, body: { words: 'waterfall' } })).status, 403);
  assert.equal((await req(URL_DB, '/admin/api/nuke/test', { uid: U2, body: {} })).status, 403);
  const one = async (word, action = 'add') => req(URL_DB, '/admin/api/nuke/word', { uid: 1, body: { action, word } });
  for (const w of ['waterfall', 'blackbird', 'mountains']) await one(w, 'remove'); // clean slate if an earlier run left them
  assert.equal((await one('thunder')).status, 400);
  assert.equal((await one('zzzzqqqqxx')).status, 400);
  assert.equal((await one(12345678)).status, 400);
  assert.equal((await one('x'.repeat(80))).status, 400);
  assert.equal((await one('waterfall', 'explode')).status, 400);
  assert.deepEqual((await one('Waterfall')).body, { ok: true, word: 'waterfall' });
  assert.equal((await one('waterfall')).status, 400); // already there
  const bulk = await req(URL_DB, '/admin/api/nuke/bulk', { uid: 1, body: { words: 'blackbird,  thunder\nwaterfall zzzzqqqqxx\nMountains' } });
  assert.equal(bulk.status, 200);
  assert.deepEqual(bulk.body.added, ['blackbird', 'mountains']);
  assert.deepEqual(bulk.body.refused.map(x => x.word + ': ' + x.why), [
    'thunder: Words need 8 or more letters, a to z only.', 'waterfall: Already on the list.', 'zzzzqqqqxx: That is not in the dictionary.']);
  assert.equal((await req(URL_DB, '/admin/api/nuke/bulk', { uid: 1, body: { words: 42 } })).status, 400);
  assert.equal((await req(URL_DB, '/admin/api/nuke/bulk', { uid: 1, body: { words: ' , ' } })).status, 400);
  const listed = (await req(URL_DB, '/admin/api/nuke', { uid: 1 })).body.words.map(w => w.word);
  for (const w of ['waterfall', 'blackbird', 'mountains']) assert.ok(listed.includes(w));
  for (const w of ['waterfall', 'blackbird', 'mountains']) assert.deepEqual((await one(w, 'remove')).body, { ok: true, word: w });
  assert.equal((await one('waterfall', 'remove')).status, 400);
  const log = JSON.stringify((await req(URL_DB, '/admin/api/log', { uid: 1 })).body);
  assert.ok(log.includes('nuke_add') && log.includes('nuke_remove') && log.includes('blackbird mountains'));
});

test('nuke preview: with the feature off for the caller, /nuke/last is not there at all', { skip }, async () => {
  const off = await req(URL_DB, '/nuke/last'), other = await req(URL_DB, '/nuke/nothing-here');
  assert.equal(off.status, other.status);
  assert.equal(off.type, other.type);
  assert.equal(off.text.length, other.text.length);
  const offUser = await req(URL_DB, '/nuke/last', { uid: U2 });
  assert.equal(offUser.status, other.status);
  assert.equal(offUser.type, other.type);
  const owner = await req(URL_DB, '/nuke/last', { uid: 1 });
  assert.equal(owner.status, 200);
  assert.match(owner.type, /json/);
});

test('nuke preview: a test rumble reaches only the owner and leaves no trace', { skip }, async () => {
  const admin = client(URL_DB, 1), guest = client(URL_DB), user = client(URL_DB, U2);
  await Promise.all([once(admin, 'features', f => f.nuke === true), once(guest, 'features'), once(user, 'features')]);
  const lastBefore = (await req(URL_DB, '/nuke/last', { uid: 1 })).body; // an earlier run on this database may have left one
  const t = await req(URL_DB, '/admin/api/nuke/test', { uid: 1, body: {} });
  assert.equal(t.body.sent, 1);
  await sleep(150);
  assert.equal(got(admin, 'nuke_rumble').length, 1);
  assert.equal(got(admin, 'nuke_rumble')[0][1].test, true);
  assert.equal(got(guest, 'nuke_rumble').length + got(user, 'nuke_rumble').length, 0);
  assert.equal((await req(URL_DB, '/nuke/last', { uid: 1 })).body.at, lastBefore.at);
  for (const c of [admin, guest, user]) c.close();
});

test('nuke server: an account playing with a guest triggers nothing, whoever lands the word', { skip }, async () => {
  for (const landerIsAccount of [true, false]) {
    const admin = client(URL_DB, 1), A = client(URL_DB, U2), B = client(URL_DB);
    await once(admin, 'features', f => f.nuke === true);
    const o = ownerAdds();
    const total = async () => (await pg.query(`SELECT count(*)::int AS n FROM nuke_events`)).rows[0].n;
    const before = await total(); // this database keeps rows from earlier runs
    const { word } = await playUntil(A, B, o.pick, { lander: landerIsAccount ? A : B, spectators: [admin] });
    await sleep(300);
    assert.equal(word, o.added);
    assert.equal(got(admin, 'nuke_rumble').length, 0);
    assert.equal(got(admin, 'nuke_room').length, 0);
    assert.equal(await total(), before); // nothing recorded
    const st = once(admin, 'nuke_state'); admin.emit('nuke_sync');
    assert.deepEqual(await st, { words: [] });
    await ownerRemoves(word);
    for (const c of [admin, A, B]) c.close();
  }
});

test('nuke server: two accounts in Classic trigger it; the room hears after the turn has passed, only the owner (preview) gets anything', { skip }, async () => {
  const admin = client(URL_DB, 1), home = client(URL_DB), A = client(URL_DB, U2), B = client(URL_DB, U3);
  await once(admin, 'features', f => f.nuke === true);
  const lastBefore = (await req(URL_DB, '/nuke/last', { uid: 1 })).body;
  const o = ownerAdds();
  const allBefore = (await pg.query(`SELECT word FROM nuke_events`)).rows.map(r => r.word);
  const { word } = await playUntil(A, B, o.pick, { spectators: [admin] });
  await sleep(300);
  assert.equal(word, o.added);
  const rowsBefore = allBefore.filter(w => w === word).length;
  // The owner, watching the room: word accepted, then the next turn, then the mark.
  const order = admin.log.map(l => l[0]);
  const acc = admin.log.findIndex(l => l[0] === 'word_accepted' && l[1].word === word);
  const nextTurn = order.indexOf('turn_start', acc), room = order.indexOf('nuke_room');
  assert.ok(acc >= 0 && nextTurn > acc && room > nextTurn, 'nuke_room comes after the next turn_start');
  assert.deepEqual(got(admin, 'nuke_room').map(l => l[1]), [{ word }]);
  assert.equal(got(admin, 'nuke_rumble').length, 1);
  assert.deepEqual(Object.keys(got(admin, 'nuke_rumble')[0][1]), ['at']);
  const accepted = admin.log[acc][1];
  assert.ok(!('nuke' in accepted) && accepted.tier !== 'NUKE'); // the shared event is unchanged
  for (const c of [A, B, home]) { assert.equal(got(c, 'nuke_rumble').length, 0); assert.equal(got(c, 'nuke_room').length, 0); }
  A.emit('nuke_sync'); await sleep(200);
  assert.equal(got(A, 'nuke_state').length, 0); // feature off: no answer
  const st = once(admin, 'nuke_state'); admin.emit('nuke_sync');
  assert.deepEqual(await st, { words: [word] });
  const lastAfter = (await req(URL_DB, '/nuke/last', { uid: 1 })).body;
  assert.ok(lastAfter.at && lastAfter.at !== lastBefore.at && lastAfter.until - lastAfter.at === LINE_MS);
  const rows = await nukeRows(word);
  assert.equal(rows.length, rowsBefore + 1);
  assert.ok(rows.every(r => [U2, U3].includes(Number(r.user_id)) && r.room_mode === 'classic'));
  assert.ok((await req(URL_DB, '/admin/api/nuke', { uid: 1 })).body.events.some(e => e.word === word));
  await ownerRemoves(word);
  for (const c of [admin, home, A, B]) c.close();
});

test('nuke server: in Scramble the room moment waits for the reveal', { skip }, async () => {
  const admin = client(URL_DB, 1), A = client(URL_DB, U2), B = client(URL_DB, U3);
  await once(admin, 'features', f => f.nuke === true);
  A.emit('create_room', { name: 'Ann', deviceId: 'nk-sa-' + uniq(), mode: 'scramble' });
  const { code } = await once(A, 'room_joined');
  const two = once(A, 'room_updated', r => r.players.length === 2);
  B.emit('join_room', { code, name: 'Ben', deviceId: 'nk-sb-' + uniq() });
  await two;
  const j = once(admin, 'room_joined'); admin.emit('join_room', { code, name: 'Watcher', deviceId: 'nk-sw-' + uniq() }); await j;
  const seated = once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  A.emit('join_game'); B.emit('join_game');
  await seated;
  let round = once(A, 'round_start');
  A.emit('start_game');
  const used = new Set(), o = ownerAdds();
  let word = null;
  for (let i = 0; i < 8 && !word; i++) {
    const r = await round;
    round = once(A, 'round_start', () => true, 20000);
    round.catch(() => {}); // the last one is never awaited
    const special = await o.pick(r.prompt, used);
    const mine = special || plainWordFor(r.prompt, used); used.add(mine);
    const theirs = plainWordFor(r.prompt, used); used.add(theirs);
    const reveal = once(admin, 'round_reveal', () => true, 15000);
    const locked = once(A, 'word_accepted', w => w.word === mine);
    A.emit('submit_word', { word: mine });
    await locked;
    if (special) {
      await sleep(250); // locked in, round still open: the rumble has gone out, the room knows nothing
      assert.equal(got(admin, 'nuke_rumble').length, 1);
      assert.equal(got(admin, 'nuke_room').length, 0);
      const st = once(admin, 'nuke_state'); admin.emit('nuke_sync');
      assert.deepEqual(await st, { words: [] });
      assert.ok(!admin.log.some(l => l[0] !== 'word_rejected' && JSON.stringify(l[1] || '').includes(mine)), 'the word is still secret');
    }
    B.emit('submit_word', { word: theirs });
    await reveal;
    if (special) word = special;
  }
  assert.ok(word, 'a prompt matched within 8 rounds');
  await sleep(200);
  const order = admin.log.map(l => l[0]);
  const revealIdx = admin.log.findIndex(l => l[0] === 'round_reveal' && l[1].submissions.some(x => x.word === word));
  assert.ok(revealIdx >= 0 && order.indexOf('nuke_room') > revealIdx, 'nuke_room comes after the reveal that shows the word');
  assert.deepEqual(got(admin, 'nuke_room').map(l => l[1]), [{ word }]);
  for (const c of [A, B]) { assert.equal(got(c, 'nuke_rumble').length, 0); assert.equal(got(c, 'nuke_room').length, 0); }
  const rows = await nukeRows(word);
  assert.ok(rows.length >= 1 && rows.some(r => r.room_mode === 'scramble'));
  await ownerRemoves(word);
  for (const c of [admin, A, B]) c.close();
});

test('nuke server: a locked nuke_events table does not slow a single turn', { skip }, async () => {
  const admin = client(URL_DB, 1), A = client(URL_DB, U2), B = client(URL_DB, U3);
  await once(admin, 'features', f => f.nuke === true);
  const rowsBefore = (await pg.query(`SELECT count(*)::int AS n FROM nuke_events`)).rows[0].n;
  const lock = await pg.connect();
  let word;
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE nuke_events IN ACCESS EXCLUSIVE MODE');
    const o = ownerAdds();
    ({ word } = await playUntil(A, B, o.pick, { spectators: [admin], extraTurns: 4 })); // playUntil asserts every turn passes promptly
    assert.equal(got(admin, 'nuke_room').length, 1); // the room moment did not wait for the database
    assert.equal(got(admin, 'nuke_rumble').length, 1);
    await sleep(2800); // keep the lock past the write's own lock timeout
  } finally {
    await lock.query('ROLLBACK').catch(() => {});
    lock.release();
  }
  await sleep(300);
  // The write gave up on its own instead of waiting for the lock with a connection in hand.
  assert.equal((await pg.query(`SELECT count(*)::int AS n FROM nuke_events`)).rows[0].n, rowsBefore);
  assert.equal((await req(URL_DB, '/features')).status, 200); // the server is fine
  await ownerRemoves(word);
  for (const c of [admin, A, B]) c.close();
});
