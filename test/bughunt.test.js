// Batch 85: tests for the bug-hunt fixes. Same shape as game.test.js: the real
// server on a free port with the memory backend, driven by sockets and fetch.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { io } = require('socket.io-client');
const { validWords } = require('../dictionary.js');

const ROOT = path.join(__dirname, '..');
const PORT = 7300 + Math.floor(Math.random() * 400);
const URL = `http://localhost:${PORT}`;
let server;
let serverDied = null;
const clients = [];

before(async () => {
  const env = { ...process.env, PORT: String(PORT), BP_GRACE_MS: '800', BP_LOBBY_GRACE_MS: '700',
    BP_QP_COUNTDOWN_MS: '700', BP_QP_EXTEND_MS: '400', BP_QP_REMATCH_MS: '600' };
  delete env.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 20000);
    const on = d => { server.log += d; if (server.log.includes('Server running')) { clearTimeout(t); resolve(); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => { serverDied = 'server exited ' + c + '\n' + server.log.slice(-2000); reject(new Error(serverDied)); });
  });
});
after(() => { for (const c of clients) c.close(); if (server) server.kill(); });

function client() {
  const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c);
  c.on('room_updated', r => { c.room = r; });
  return c;
}
function once(c, event, pred = () => true, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error(serverDied || `timeout waiting for ${event}`)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const words = [...validWords];
function wordFor(prompt, avoid = new Set()) {
  const p = String(prompt).toLowerCase();
  return words.find(w => w.length >= 3 && w.includes(p) && !avoid.has(w));
}
async function json(u, opts) { const r = await fetch(URL + u, opts); return { status: r.status, body: await r.json().catch(() => null), text: null }; }
const post = (u, b) => json(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
let seq = 0;
const dev = () => 'bh-' + process.pid + '-' + (++seq);

// A room with `n` seated players; returns { code, P } (P[0] is the host).
async function seatedRoom(n, names) {
  const P = [];
  for (let i = 0; i < n; i++) P.push(client());
  P[0].emit('create_room', { name: (names && names[0]) || 'P0', deviceId: dev() });
  const { code } = await once(P[0], 'room_joined');
  for (let i = 1; i < n; i++) {
    P[i].emit('join_room', { code, name: (names && names[i]) || 'P' + i, deviceId: dev() });
    await once(P[i], 'room_joined');
  }
  for (let i = 0; i < n; i++) {
    const seated = once(P[0], 'room_updated', r => r.players.filter(p => p.inGame).length === i + 1);
    P[i].emit('join_game');
    await seated;
  }
  return { code, P };
}
// Start the game and return the first turn.
async function start(P) {
  const turn = once(P[0], 'turn_start');
  P[0].emit('start_game');
  return turn;
}

test('host handoff skips a disconnected seat and prefers a connected seated player', async () => {
  const { P } = await seatedRoom(3, ['Hal', 'Ivy', 'Jon']);
  await start(P);
  // Ivy drops mid-game (held in grace), then the host leaves: Jon must be host, not Ivy's held seat.
  P[1].disconnect();
  await once(P[2], 'room_updated', r => r.players.some(p => p.disconnectedAt));
  const upd = once(P[2], 'room_updated', r => !r.players.some(p => p.name === 'Hal'));
  P[0].emit('leave_room');
  const r = await upd;
  assert.equal(r.hostId, P[2].id, 'the connected player is host');
  P[2].emit('leave_room');
});

test('after a game ends, a seat whose socket dropped is gone in a normal room too', async () => {
  const { P } = await seatedRoom(3, ['Ada', 'Bo', 'Cy']);
  await start(P);
  P[2].disconnect(); // held in grace while the game runs
  await once(P[0], 'room_updated', r => r.players.some(p => p.disconnectedAt));
  const over = once(P[0], 'game_over');
  const clean = once(P[0], 'room_updated', r => r.players.length === 1, 5000);
  P[1].emit('leave_room'); // one connected player left alive plus a ghost
  // The game goes on against the held seat until its grace runs out or it loses; either way it ends.
  await over;
  const r = await clean;
  assert.deepEqual(r.players.map(p => p.name), ['Ada']);
  assert.ok(!r.players.some(p => p.disconnectedAt), 'no ghost left behind');
  P[0].emit('leave_room');
});

test('lobby blip: a seated host keeps seat and host role when they rejoin within the grace', async () => {
  const A = client(), B = client();
  const devA = dev();
  A.emit('create_room', { name: 'Hosty', deviceId: devA });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Guesty', deviceId: dev() });
  await once(B, 'room_joined');
  A.emit('join_game');
  await once(B, 'room_updated', r => r.players.some(p => p.inGame));
  const held = once(B, 'room_updated', r => r.players.some(p => p.name === 'Hosty' && p.disconnectedAt));
  A.disconnect();
  const h = await held;
  assert.equal(h.players.length, 2, 'the seat is held, not removed');
  assert.ok(!JSON.stringify(h).includes('lobbyGraceTimer') && !JSON.stringify(h).includes(devA), 'no server-only fields leak');
  const A2 = client();
  const back = once(B, 'room_updated', r => r.players.length === 2 && !r.players.some(p => p.disconnectedAt));
  A2.emit('join_room', { code, name: 'Other', deviceId: devA });
  await once(A2, 'room_joined');
  const r = await back;
  const me = r.players.find(p => p.id === A2.id);
  assert.ok(me && me.inGame, 'seat kept');
  assert.equal(me.name, 'Hosty', 'the seat keeps its name');
  assert.equal(r.hostId, A2.id, 'host role kept');
  // A blip that never comes back: removed after the grace, host handed on.
  const gone = once(B, 'room_updated', r2 => r2.players.length === 1, 3000);
  A2.disconnect();
  const g = await gone;
  assert.equal(g.hostId, B.id);
  B.emit('leave_room');
});

test('a lobby seat held in grace is not seated when a game starts', async () => {
  const { P } = await seatedRoom(3, ['Uma', 'Vic', 'Wes']);
  P[2].disconnect();
  await once(P[0], 'room_updated', r => r.players.some(p => p.disconnectedAt));
  const turn = await start(P);
  assert.equal(turn.players.length, 2);
  assert.ok(!turn.players.some(p => p.name === 'Wes'));
  for (const c of P.slice(0, 2)) c.emit('leave_room');
});

test('a normal room holds 16 players and refuses the 17th', async () => {
  const host = client();
  host.emit('create_room', { name: 'Cap', deviceId: dev() });
  const { code } = await once(host, 'room_joined');
  for (let i = 1; i < 16; i++) {
    const c = client();
    c.emit('join_room', { code, name: 'N' + i, deviceId: dev() });
    await once(c, 'room_joined');
  }
  const X = client();
  X.emit('join_room', { code, name: 'Late', deviceId: dev() });
  assert.equal(await once(X, 'join_error'), 'This room is full.');
  assert.equal(host.room.players.length, 16);
  host.emit('leave_room');
  for (const c of clients.slice(-17)) c.emit('leave_room');
});

test('one seat per person: between games the newest tab takes the seat and host, mid-game it is refused', async () => {
  const A = client(), A2 = client(), B = client();
  const d = dev();
  A.emit('create_room', { name: 'Tab1', deviceId: d });
  const { code } = await once(A, 'room_joined');
  A2.emit('join_room', { code, name: 'Tab2', deviceId: d });
  await once(A2, 'room_joined');
  B.emit('join_room', { code, name: 'Bea', deviceId: dev() });
  await once(B, 'room_joined');
  A.emit('join_game');
  await once(B, 'room_updated', r => r.players.filter(p => p.inGame).length === 1);
  // The second tab sits: the first is unseated and told, and the host role follows.
  const told = once(A, 'seat_refused');
  const moved = once(B, 'room_updated', r => r.players.some(p => p.name === 'Tab2' && p.inGame));
  A2.emit('join_game');
  assert.match(await told, /from another tab/);
  const r1 = await moved;
  assert.deepEqual(r1.players.filter(p => p.inGame).map(p => p.name), ['Tab2']);
  assert.equal(r1.hostId, A2.id);
  const two = once(A2, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  B.emit('join_game');
  await two;
  // Mid-game the seat stays where it is.
  const started = once(A2, 'turn_start');
  A2.emit('start_game');
  await started;
  const refused = once(A, 'seat_refused');
  A.emit('join_game');
  assert.equal(await refused, 'You are already playing in this room from another tab.');
  for (const c of [A, A2, B]) c.emit('leave_room');
});

test('a newer connection from the same device inherits the game seat when the old one drops', async () => {
  const A = client(), B = client();
  const d = dev();
  A.emit('create_room', { name: 'Ann', deviceId: d });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Bea', deviceId: dev() });
  await once(B, 'room_joined');
  A.emit('join_game'); B.emit('join_game');
  await once(B, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const started = once(B, 'turn_start');
  A.emit('start_game');
  await started;
  // The phone reconnects on a new connection while the old one still looks alive: it is a watcher.
  const A2 = client();
  A2.emit('join_room', { code, name: 'Ann', deviceId: d });
  await once(A2, 'room_joined');
  // A stranger watching must never be handed the seat.
  const S = client();
  S.emit('join_room', { code, name: 'Sly', deviceId: dev() });
  await once(S, 'room_joined');
  const rebound = once(B, 'seat_rebound');
  const state = once(A2, 'rejoin_state');
  const oldId = A.id, newId = A2.id;
  const updated = once(B, 'room_updated', x => x.players.some(p => p.id === newId && p.inGame));
  A.close();
  const rb = await rebound;
  assert.equal(rb.oldId, oldId);
  assert.equal(rb.newId, A2.id);
  await state;
  const r = await updated;
  assert.equal(r.players.filter(p => p.name === 'Ann').length, 1, 'one entry for the player, not two');
  assert.equal(r.hostId, A2.id);
  assert.ok(!r.players.find(p => p.id === S.id).inGame);
  for (const c of [A2, B, S]) c.emit('leave_room');
});

test('a connection that stops answering loses its seat to the same device within seconds; a live tab keeps it', async () => {
  const A = client(), B = client();
  const d = dev();
  A.emit('bp_hello', { alive: 1 });
  let answer = true;
  A.on('bp_alive', (cb) => { if (answer) cb(); });
  A.emit('create_room', { name: 'Ann', deviceId: d });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Bea', deviceId: dev() });
  await once(B, 'room_joined');
  A.emit('join_game'); B.emit('join_game');
  await once(B, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const started = once(B, 'turn_start');
  A.emit('start_game');
  await started;
  // A live first tab answers: the second tab only watches.
  const T = client();
  let moved = false;
  B.on('seat_rebound', () => { moved = true; });
  T.emit('join_room', { code, name: 'Ann', deviceId: d });
  await once(T, 'room_joined');
  await sleep(3500);
  assert.equal(moved, false, 'a tab that answers keeps its seat');
  T.emit('leave_room');
  await sleep(100);
  // Now the first connection goes silent (a dead link the server has not noticed).
  answer = false;
  const oldId = A.id;
  const A2 = client();
  const rebound = once(B, 'seat_rebound', () => true, 6000);
  const state = once(A2, 'rejoin_state', () => true, 6000);
  A2.emit('join_room', { code, name: 'Ann', deviceId: d });
  const rb = await rebound;
  assert.equal(rb.oldId, oldId);
  assert.equal(rb.newId, A2.id);
  await state;
  for (const c of [A2, B]) c.emit('leave_room');
});

test('a full room still lets a dead connection\'s device back into its seat, and refuses a live duplicate', async () => {
  const d = dev();
  const A = client();
  A.emit('bp_hello', { alive: 1 });
  let answer = true;
  A.on('bp_alive', (cb) => { if (answer) cb(); });
  A.emit('create_room', { name: 'Ann', deviceId: d });
  const { code } = await once(A, 'room_joined');
  const rest = [];
  for (let i = 1; i < 16; i++) { const c = client(); rest.push(c); c.emit('join_room', { code, name: 'P' + i, deviceId: dev() }); await once(c, 'room_joined'); }
  A.emit('join_game'); rest[0].emit('join_game');
  await once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const started = once(rest[0], 'turn_start');
  A.emit('start_game');
  await started;
  const T = client();
  T.emit('join_room', { code, name: 'Ann', deviceId: d });
  assert.equal(await once(T, 'join_error', () => true, 6000), 'This room is full.');
  answer = false;
  const A2 = client();
  const rebound = once(rest[0], 'seat_rebound', () => true, 6000);
  let last = null;
  rest[0].on('room_updated', x => { last = x; });
  A2.emit('join_room', { code, name: 'Ann', deviceId: d });
  assert.equal((await rebound).newId, A2.id);
  await sleep(200);
  const r = last;
  assert.ok(r.players.some(p => p.id === A2.id && p.inGame));
  assert.equal(r.players.length, 16);
  for (const c of [A2, ...rest]) c.emit('leave_room');
});

test('quick play rooms ignore update_settings; the room says how many games it has played', async () => {
  const A = client(), B = client();
  for (const c of [A, B]) c.on('room_joined', ({ quickplay }) => { if (quickplay) c.emit('join_game'); });
  A.emit('quick_play', { name: 'Qa', deviceId: dev(), mode: 'scramble' });
  await once(A, 'room_joined');
  await once(A, 'room_updated', r => r.players.some(p => p.inGame));
  assert.equal(A.room.gamesPlayed, 0, 'no game yet: the pill says "Game starts in"');
  const before = JSON.stringify(A.room.settings);
  A.emit('update_settings', { timerDuration: 30, startingLives: 5, stringLength: 4, mode: 'classic' });
  await sleep(200);
  assert.equal(JSON.stringify(A.room.settings), before, 'settings unchanged');
  const started = once(A, 'game_start', undefined, 4000);
  B.emit('quick_play', { name: 'Qb', deviceId: dev(), mode: 'scramble' });
  await started;
  await sleep(50);
  A.emit('leave_room');
  await once(B, 'room_updated', r => r.players.length === 1);
  assert.equal(B.room.gamesPlayed, 1);
  B.emit('leave_room');
});

test('a player who leaves mid-game stays in the results, marked as left, with their words', async () => {
  const { P } = await seatedRoom(3, ['Lea', 'Max', 'Noa']);
  let turn = await start(P);
  const used = new Set();
  // Play until Noa (P[2]) has played a word.
  let noaWord = null;
  for (let i = 0; i < 6 && !noaWord; i++) {
    const cur = P.find(c => c.id === turn.currentId);
    const w = wordFor(turn.prompt, used); used.add(w);
    const next = once(P[0], 'turn_start');
    cur.emit('submit_word', { word: w });
    if (cur === P[2]) noaWord = w;
    turn = await next;
  }
  assert.ok(noaWord, 'Noa played a word');
  const stats = once(P[0], 'stats:end', undefined, 5000);
  P[2].emit('leave_room');
  await sleep(100);
  P[1].emit('leave_room'); // one player left: the game ends
  const s = await stats;
  const noa = s.players.find(p => p.name === 'Noa');
  assert.ok(noa, 'Noa is in the results');
  assert.equal(noa.left, true);
  assert.equal(noa.totalValid, 1);
  assert.equal(noa.bestWord.word, noaWord);
  assert.equal(s.players.find(p => p.name === 'Lea').left, false);
  assert.equal(s.players.length, 3);
  P[0].emit('leave_room');
});

test('rejoin_state carries the words played so far', async () => {
  const A = client(), B = client();
  const devB = dev();
  A.emit('create_room', { name: 'Rae', deviceId: dev() });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Sol', deviceId: devB });
  await once(B, 'room_joined');
  A.emit('join_game'); B.emit('join_game');
  await once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  let turn = await start([A, B]);
  const used = new Set(); const played = [];
  for (let i = 0; i < 3; i++) {
    const cur = turn.currentId === A.id ? A : B;
    const w = wordFor(turn.prompt, used); used.add(w);
    const next = once(A, 'turn_start');
    cur.emit('submit_word', { word: w });
    played.push({ w, by: cur === B ? 'B' : 'A' });
    turn = await next;
  }
  B.disconnect();
  await once(A, 'player_connection', e => e.connected === false);
  const B2 = client();
  const rs = once(B2, 'rejoin_state');
  B2.emit('join_room', { code, name: 'Sol', deviceId: devB });
  const state = await rs;
  assert.deepEqual(state.words.map(x => x.word), played.map(x => x.w), 'every word, oldest first');
  assert.deepEqual(state.words.map(x => x.own), played.map(x => x.by === 'B'), 'own words are flagged for the rejoining seat');
  assert.ok(state.words.every(x => x.tier && x.prompt && typeof x.score === 'number'));
  assert.equal(state.voted, false);
  A.emit('leave_room'); B2.emit('leave_room');
});

// ── Daily: one scoring run per identity per day ──
test('daily: a second start carries on the same run, and a finished run cannot be replayed', async () => {
  const d = dev();
  assert.deepEqual((await post('/daily/start', { name: 'Dana', deviceId: d, resumeOnly: true })).body, { none: true }, 'nothing to resume starts nothing');
  const s = await post('/daily/start', { name: 'Dana', deviceId: d });
  assert.equal(s.body.promptIndex, 0);
  assert.ok(!s.body.resumed);
  const w = wordFor(s.body.prompt);
  const r1 = await post('/daily/submit', { sessionId: s.body.sessionId, promptIndex: 0, word: w });
  assert.equal(r1.body.valid, true);
  // A refresh mid-run: same session, same round, same score, the fuse not reset.
  await sleep(300);
  const again = await post('/daily/start', { name: 'Someone else', deviceId: d });
  assert.equal(again.body.resumed, true);
  assert.equal(again.body.sessionId, s.body.sessionId);
  assert.equal(again.body.promptIndex, 1);
  assert.equal(again.body.prompt, r1.body.prompt);
  assert.equal(again.body.score, r1.body.score);
  assert.deepEqual(again.body.words.map(x => x.word), [w]);
  assert.ok(again.body.elapsedMs >= 250 && again.body.elapsedMs < 5000, 'the burnt fuse is reported: ' + again.body.elapsedMs);
  assert.equal((await post('/daily/start', { deviceId: d, resumeOnly: true })).body.sessionId, s.body.sessionId);
  // Another device is another player.
  const other = await post('/daily/start', { name: 'Eli', deviceId: dev() });
  assert.notEqual(other.body.sessionId, s.body.sessionId);
  assert.equal(other.body.promptIndex, 0);
  assert.equal(other.body.prompt, s.body.prompt, 'same prompts for everyone');
  // Finish, then read the board at once: the run is already there.
  const end = await post('/daily/submit', { sessionId: s.body.sessionId, promptIndex: 1, timeout: true });
  assert.equal(end.body.gameOver, true);
  const board = await json('/daily/leaderboard?id=' + encodeURIComponent(s.body.sessionId));
  assert.ok(board.body.me, 'own run is on the board right after finishing');
  assert.equal(board.body.me.score, end.body.finalScore);
  assert.equal(board.body.me.name, 'Dana', 'the name of the first start is kept');
  // A new start is refused with the finished result.
  const replay = await post('/daily/start', { name: 'Dana', deviceId: d });
  assert.equal(replay.body.finished, true);
  assert.equal(replay.body.sessionId, s.body.sessionId);
  assert.equal(replay.body.result.finalScore, end.body.finalScore);
  assert.deepEqual(replay.body.result.words.map(x => x.word), [w]);
  assert.ok(!replay.body.prompt, 'no prompt is handed out again');
  const rows = (await json('/daily/leaderboard')).body.entries.filter(e => e.id === s.body.sessionId);
  assert.equal(rows.length, 1, 'one row for this identity');
  assert.ok(!JSON.stringify(board.body).includes(d), 'device ids are not sent');
});

test('daily: two starts at the same moment make one run', async () => {
  const d = dev();
  const [a, b] = await Promise.all([post('/daily/start', { name: 'Twin', deviceId: d }), post('/daily/start', { name: 'Twin', deviceId: d })]);
  assert.equal(a.body.sessionId, b.body.sessionId);
});

test('daily and practice: a session the server no longer has answers session_not_found', async () => {
  const d = await post('/daily/submit', { sessionId: 'gone', promptIndex: 0, word: 'word' });
  assert.equal(d.status, 404);
  assert.equal(d.body.error, 'session_not_found');
  const p = await post('/practice/answer', { sessionId: 'gone', word: 'word' });
  assert.equal(p.status, 404);
  assert.equal(p.body.error, 'session_not_found');
});

// ── HTTP edges ──
test('errors and unknown paths answer cleanly: no stack traces, no "Cannot GET"', async () => {
  const raw = async (u, opts) => { const r = await fetch(URL + u, { redirect: 'manual', ...opts }); return { status: r.status, text: await r.text(), headers: r.headers }; };
  const jsonHdr = { 'content-type': 'application/json' };
  const bad = await raw('/feedback', { method: 'POST', headers: jsonHdr, body: '{not json' });
  assert.equal(bad.status, 400);
  assert.deepEqual(JSON.parse(bad.text), { error: 'invalid json' });
  const big = await raw('/feedback', { method: 'POST', headers: jsonHdr, body: JSON.stringify({ text: 'x'.repeat(20000) }) });
  assert.equal(big.status, 413);
  assert.deepEqual(JSON.parse(big.text), { error: 'request too large' });
  const url = await raw('/%E0%A4%A');
  assert.equal(url.status, 400);
  assert.deepEqual(JSON.parse(url.text), { error: 'bad request' });
  for (const r of [bad, big, url]) assert.ok(!/\bat \w|node_modules|\/home\/|Error:/.test(r.text), 'no stack or path: ' + r.text.slice(0, 80));
  // Unknown pages get the app (status 404), never Express's plain "Cannot GET".
  for (const p of ['/ABCDE', '/player/abc', '/nope/deeper']) {
    const r = await raw(p, { headers: { accept: 'text/html' } });
    assert.equal(r.status, 404, p);
    assert.ok(r.text.includes('<title>') && !r.text.includes('Cannot GET'), p + ' serves the app');
  }
  const post = await raw('/nope', { method: 'POST', headers: jsonHdr, body: '{}' });
  assert.equal(post.status, 404);
  assert.deepEqual(JSON.parse(post.text), { error: 'not found' });
  assert.equal((await raw('/missing.png')).status, 404);
  // Lowercase room links go to the uppercase address, query kept.
  const low = await raw('/abcd?x=1');
  assert.equal(low.status, 302);
  assert.equal(low.headers.get('location'), '/ABCD?x=1');
  assert.equal((await raw('/ABCD')).status, 200);
  // A player id no account could have is a clean 404.
  const huge = await raw('/career/player/' + '9'.repeat(30));
  assert.equal(huge.status, 404);
  assert.deepEqual(JSON.parse(huge.text), { error: 'not found' });
});
