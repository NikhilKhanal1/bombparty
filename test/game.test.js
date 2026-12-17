// Batch 61: end-to-end tests. Each suite boots the real server (memory storage,
// no DATABASE_URL) on a free port and drives it with socket.io clients and fetch.
// Timers are shortened through env overrides so the whole file runs in seconds.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { io } = require('socket.io-client');
const { validWords } = require('../dictionary.js');

const ROOT = path.join(__dirname, '..');
const PORT = 4300 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
let server;
let serverDied = null; // set if the server process dies, so later failures say why
const clients = [];

before(async () => {
  const env = { ...process.env, PORT: String(PORT), BP_GRACE_MS: '800',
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
  return c;
}
// Resolve with the first payload of `event` matching `pred`, or fail after `ms`.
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
  return words.find(w => w.length >= 3 && w.includes(p) && !avoid.has(w)); // words under 3 letters are never valid
}
async function json(u, opts) { const r = await fetch(URL + u, opts); return { status: r.status, body: await r.json().catch(() => null) }; }
const post = (u, b) => json(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

const slur = fs.readFileSync(path.join(ROOT, 'data/blocklist.txt'), 'utf8').split('\n')
  .find(l => l.length >= 6 && !l.startsWith('#') && !l.startsWith('+'));

test('create and join: names are capped and slurs refused', async () => {
  const A = client(), B = client(), C = client();
  A.emit('create_room', { name: 'A'.repeat(50), deviceId: 't-a' });
  const { code } = await once(A, 'room_joined');
  assert.match(code, /^[A-Z]{4}$/);
  const upd = once(A, 'room_updated', r => r.players.length === 2);
  B.emit('join_room', { code, name: '  Bob  ', deviceId: 't-b' });
  const r = await upd;
  assert.equal(r.players.find(p => p.name.startsWith('A')).name.length, 20);
  assert.ok(r.players.some(p => p.name === 'Bob'));
  C.emit('join_room', { code, name: `xx_${slur}_xx`, deviceId: 't-c' });
  assert.equal(await once(C, 'join_error'), 'Pick a different name.');
  C.emit('join_room', { code: 'ZZZZ', name: 'Cat', deviceId: 't-c' });
  assert.match(await once(C, 'join_error'), /not found/i);
  A.emit('leave_room'); B.emit('leave_room');
});

test('chat: 300-char cap, burst limit, sender id, profanity allowed', async () => {
  const A = client(), B = client();
  A.emit('create_room', { name: 'Ann', deviceId: 't-ca' });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Ben', deviceId: 't-cb' });
  await once(B, 'room_joined');
  const got = [];
  B.on('chat_message', m => got.push(m));
  A.emit('chat_message', { text: 'x'.repeat(500) });
  for (let i = 0; i < 9; i++) A.emit('chat_message', { text: 'spam ' + i });
  await sleep(500);
  assert.equal(got[0].text.length, 300);
  assert.ok(got[0].playerId);
  assert.equal(got.length, 6, 'six messages per window');
  await sleep(5200);
  A.emit('chat_message', { text: 'well shit, that word was hard' });
  await sleep(300);
  assert.ok(got.some(m => m.text === 'well shit, that word was hard'));
  A.emit('leave_room'); B.emit('leave_room');
});

test('classic game: host start, valid word accepted, wrong word rejected', async () => {
  const A = client(), B = client();
  A.emit('create_room', { name: 'Hana', deviceId: 't-ga' });
  const { code } = await once(A, 'room_joined');
  B.emit('join_room', { code, name: 'Ivo', deviceId: 't-gb' });
  await once(B, 'room_joined');
  A.emit('join_game'); B.emit('join_game');
  await once(A, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const turn = once(A, 'turn_start');
  A.emit('start_game');
  const t = await turn;
  const cur = t.currentId === A.id ? A : B;
  const rej = once(cur, 'word_rejected');
  cur.emit('submit_word', { word: 'qqqqzz' });
  await rej;
  const acc = once(A, 'word_accepted');
  cur.emit('submit_word', { word: wordFor(t.prompt) });
  await acc;
  A.emit('leave_room'); B.emit('leave_room');
});

test('quick play: players share a room, countdown starts the game', async () => {
  const P = [client(), client(), client()];
  const codes = [];
  const cdP = once(P[0], 'qp_countdown', e => e.endsAt);
  const startP = once(P[0], 'game_start', undefined, 4000);
  for (const [i, c] of P.entries()) {
    c.on('room_joined', ({ quickplay }) => { if (quickplay) c.emit('join_game'); });
    c.emit('quick_play', { name: 'Q' + i, deviceId: 't-q' + i, mode: 'classic' });
    codes.push((await once(c, 'room_joined')).code);
  }
  assert.equal(new Set(codes).size, 1, 'all three in one room');
  const cd = await cdP;
  assert.ok(cd.endsAt > 0);
  await startP;
  for (const c of P) c.emit('leave_room');
});

test('quick play: a dropped player does not linger as a ghost', async () => {
  const A = client(), B = client();
  for (const c of [A, B]) c.on('room_joined', ({ quickplay }) => { if (quickplay) c.emit('join_game'); });
  A.emit('quick_play', { name: 'Gia', deviceId: 't-ha', mode: 'classic' });
  const { code } = await once(A, 'room_joined');
  B.emit('quick_play', { name: 'Gus', deviceId: 't-hb', mode: 'classic' });
  const started = once(A, 'game_start', undefined, 3000);
  await once(B, 'room_joined');
  await started;
  B.disconnect();
  await sleep(100);
  A.emit('leave_room');
  await sleep(300);
  const D = client();
  D.emit('quick_play', { name: 'Dee', deviceId: 't-hd', mode: 'classic' });
  const j = await once(D, 'room_joined');
  assert.notEqual(j.code, code, 'D must not be routed into the ghost room');
  D.emit('leave_room');
});

test('daily: start, answer, finish; board and run are readable', async () => {
  const s = await post('/daily/start', { name: 'Tess', deviceId: 't-daily' });
  assert.equal(s.status, 200);
  const w = wordFor(s.body.prompt);
  const r1 = await post('/daily/submit', { sessionId: s.body.sessionId, promptIndex: 0, word: w });
  assert.equal(r1.body.valid, true, JSON.stringify({ w, prompt: s.body.prompt, r: r1.body }));
  const bad = await post('/daily/submit', { sessionId: s.body.sessionId, promptIndex: 1, word: 'qqqqzz' });
  assert.equal(bad.body.valid, false);
  const end = await post('/daily/submit', { sessionId: s.body.sessionId, promptIndex: 1, timeout: true });
  assert.equal(end.body.gameOver, true);
  assert.ok(end.body.finalScore > 0);
  assert.ok(end.body.shareText.includes('Bombparty Daily'));
  await sleep(200);
  const board = await json('/daily/leaderboard');
  assert.equal(board.status, 200);
  const run = await json('/daily/run?id=' + encodeURIComponent(s.body.sessionId));
  assert.equal(run.status, 200);
});

test('landing pulse responds', async () => {
  const r = await json('/landing/pulse');
  assert.equal(r.status, 200);
});

test('room state never exposes device ids, and guests keep an avatar', async () => {
  const a = client(), b = client();
  const first = once(a, 'room_joined');
  a.emit('create_room', { name: 'Ann', isPublic: false, deviceId: 'secret-device-a', mode: 'classic' });
  const { code } = await first;
  const seen = once(b, 'room_updated', s => s.players.length === 2);
  b.emit('join_room', { code, name: 'Ben', deviceId: 'secret-device-b' });
  const state = await seen;
  assert.equal(JSON.stringify(state).includes('secret-device'), false);
  for (const p of state.players) { assert.equal('deviceId' in p, false); assert.ok(p.avatarAnimal, 'guest has an animal'); }
});

test('malformed socket payloads never take the server down', async () => {
  const c = client();
  const joined = once(c, 'room_joined');
  c.emit('create_room', { name: 'Fuzz', deviceId: 't-fuzz' });
  await joined;
  const events = ['sabotage_queue_join', 'create_room', 'join_room', 'quick_play', 'update_settings', 'submit_word', 'typing', 'words:vote', 'chat_message', 'invite'];
  for (const e of events) { c.emit(e); c.emit(e, null); c.emit(e, 7); c.emit(e, 'x'); c.emit(e, []); c.emit(e, () => {}); }
  c.emit('submit_word', { word: 'x'.repeat(200000) });
  c.emit('typing', { text: 'y'.repeat(200000) });
  // The server must still be up and answering a brand new client.
  const d = client();
  const again = once(d, 'room_joined');
  d.emit('create_room', { name: 'Still here', deviceId: 't-fuzz-2' });
  assert.match((await again).code, /^[A-Z]{4}$/);
});
