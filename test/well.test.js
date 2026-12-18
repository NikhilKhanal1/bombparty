// Batch 94: The Well. A Classic room setting: the prompt stays until someone
// misses. Memory backend over sockets; the "host loses the feature" case needs
// sign-in, so it runs only with TEST_DATABASE_URL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const dict = require('../dictionary.js');

const ROOT = path.join(__dirname, '..');
const BASE = 9400 + Math.floor(Math.random() * 40);
const skipDb = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }

// A three-letter prompt with exactly three answers, so a test can empty it.
const allWords = [...dict.validWords];
const answers = p => allWords.filter(w => w.length >= 3 && w.includes(p));
const TINY = [...dict.substringCounts[3]].filter(([s, n]) => n === 3 && answers(s).length === 3)[0][0];
const DEEP = 'ing';

const servers = [];
const clients = [];
function boot(port, extra) {
  const env = { ...process.env, PORT: '0', SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y',
    BP_GRACE_MS: '4000', BP_QP_COUNTDOWN_MS: '500', BP_QP_EXTEND_MS: '300', BP_QP_REMATCH_MS: '600', ...extra };
  if (!extra.DATABASE_URL) delete env.DATABASE_URL;
  delete env.BP_WELL_FORCE_PROMPTS;
  if (extra.BP_WELL_FORCE_PROMPTS) env.BP_WELL_FORCE_PROMPTS = extra.BP_WELL_FORCE_PROMPTS;
  const s = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(s);
  s.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + s.log)), 30000);
    // Batch 97: booted on PORT=0; the server logs the port it really got.
    const on = d => { s.log += d; const m = s.log.match(/Server running at http:\/\/localhost:(\d+)/); if (m) { clearTimeout(t); resolve('http://localhost:' + m[1]); } };
    s.stdout.on('data', on); s.stderr.on('data', on);
    s.on('exit', c => reject(new Error('server exited ' + c + '\n' + s.log.slice(-1500))));
  });
}
let ON, FORCED, PREVIEW, DB;
before(async () => {
  [ON, FORCED, PREVIEW] = await Promise.all([
    boot(BASE, { BP_FEATURES: 'the_well=on' }),
    boot(BASE + 1, { BP_FEATURES: 'the_well=on', BP_WELL_FORCE_PROMPTS: DEEP + ',' + TINY }),
    boot(BASE + 2, { BP_FEATURES: 'the_well=preview' }), // no accounts on the memory backend: nobody has it
  ]);
  if (!skipDb) DB = await boot(BASE + 3, { DATABASE_URL: process.env.TEST_DATABASE_URL });
});
after(() => { for (const c of clients) c.close(); for (const s of servers) s.kill(); });

function client(url, uid) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, ...(uid ? { extraHeaders: { cookie: cookie(uid) } } : {}) });
  clients.push(c);
  c.log = [];
  c.onAny((ev, p) => c.log.push([ev, p]));
  return c;
}
function once(c, event, pred = () => true, ms = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SETTINGS = { mode: 'classic', timerDuration: 5, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: false, overtimeStart: 20, stringPersistence: true };

// A room of n seated players. Returns { code, cs } with cs[0] the host.
async function room(url, n, { uid, mode } = {}) {
  const cs = [];
  const host = client(url, uid);
  host.devId = 'w-' + crypto.randomUUID();
  host.emit('create_room', { name: 'P0', deviceId: host.devId, mode });
  const { code } = await once(host, 'room_joined');
  host.emit('join_game');
  cs.push(host);
  for (let i = 1; i < n; i++) {
    const c = client(url);
    c.devId = 'w-' + crypto.randomUUID();
    c.emit('join_room', { code, name: 'P' + i, deviceId: c.devId });
    await once(c, 'room_joined');
    c.emit('join_game');
    cs.push(c);
  }
  await once(host, 'room_updated', r => r.players.filter(p => p.inGame).length === n);
  return { code, cs };
}
// Each call carries its own overtimeStart so the reply can be told apart from
// any other room_updated in flight (a game ending, a player leaving).
let settingsCall = 20;
async function setSettings(host, patch) {
  const mark = ++settingsCall;
  const upd = once(host, 'room_updated', r => r.settings.overtimeStart === mark);
  host.emit('update_settings', { ...SETTINGS, ...patch, overtimeStart: mark });
  return (await upd).settings;
}
// Start and return the first turn_start (heard by the host).
async function start(host) {
  const first = once(host, 'turn_start');
  host.emit('start_game');
  return first;
}
// The current player plays an unused answer; resolves with the next turn_start.
async function play(cs, turn, used) {
  const cur = cs.find(c => c.id === turn.currentId);
  const w = answers(turn.prompt).find(x => !used.has(x));
  used.add(w);
  const next = once(cs[0], 'turn_start', t => t.round === turn.round + 1);
  cur.emit('submit_word', { word: w });
  return next;
}

test('well: generateWellPrompt only returns prompts with enough answers, and generatePrompt is untouched', () => {
  for (const [min, len] of [[60, 2], [60, 3], [120, 3], [240, 4], [90, 4]]) {
    for (let i = 0; i < 150; i++) {
      const p = dict.generateWellPrompt(min, len);
      assert.equal(p.length, len);
      assert.ok(dict.solutionCount(p) >= min, `${p} has ${dict.solutionCount(p)} < ${min}`);
    }
  }
  assert.equal(dict.unplayedCount(TINY, new Set()), 3);
  assert.equal(dict.unplayedCount(TINY, new Set([answers(TINY)[0]])), 2);
  let shallow = 0;
  for (let i = 0; i < 400; i++) if (dict.solutionCount(dict.generatePrompt(3)) < 60) shallow++;
  assert.ok(shallow > 0, 'ordinary prompts still include shallow ones');
});

test('well: the rule end to end (held prompt, miss, dry by exhaustion, leaving on your turn, rejoin, spectator, results)', async () => {
  const { code, cs } = await room(FORCED, 3);
  const [A, B, C] = cs;
  const s = await setSettings(A, { well: true });
  assert.equal(s.well, true);
  const watcher = client(FORCED);
  watcher.emit('join_room', { code, name: 'Watcher', deviceId: 'w-watch' });
  await once(watcher, 'room_joined');

  const used = new Set();
  let turn = await start(A);
  assert.equal(turn.prompt, DEEP);
  assert.deepEqual(turn.well, { depth: 0 });
  // Four accepted words: the prompt never changes and the depth counts up.
  for (let i = 1; i <= 4; i++) {
    turn = await play(cs, turn, used);
    assert.equal(turn.prompt, DEEP);
    assert.deepEqual(turn.well, { depth: i });
  }
  // A word already played on this prompt is still refused.
  const cur = cs.find(c => c.id === turn.currentId);
  const rej = once(cur, 'word_rejected');
  cur.emit('submit_word', { word: [...used][0] });
  assert.match((await rej).reason, /already been used/);

  // Rejoin mid-well: the depth and the Well flag come back.
  const other = cs.find(c => c !== cur && c !== A);
  const gone = once(A, 'player_connection', () => true, 3000).catch(() => null);
  other.close();
  await gone;
  const back = client(FORCED);
  const rs = once(back, 'rejoin_state');
  back.emit('join_room', { code, name: 'Px', deviceId: other.devId });
  const state = await rs;
  assert.deepEqual(state.well, { depth: 4 });
  assert.equal(state.prompt, DEEP);
  cs[cs.indexOf(other)] = back;

  // The current player misses: a life goes, the well runs dry, a new prompt is drawn.
  const lost = once(A, 'life_lost', () => true, 8000);
  const dry = once(watcher, 'well:dry', () => true, 8000);
  const after = once(A, 'turn_start', t => t.round === turn.round + 1, 8000);
  const l = await lost;
  assert.equal(l.playerId, turn.currentId);
  assert.equal(l.lives, 2);
  assert.ok(l.exampleWord, 'the dead prompt shows everyone an answer');
  const d = await dry;
  assert.equal(d.depth, 4); assert.equal(d.prompt, DEEP); assert.equal(d.name, l.playerName);
  turn = await after;
  assert.equal(turn.prompt, TINY);
  assert.deepEqual(turn.well, { depth: 0 });
  assert.notEqual(turn.currentId, l.playerId);

  // The current player leaves on their turn: that is not a miss, the well holds.
  turn = await play(cs, turn, used); // TINY is 1 deep
  assert.deepEqual(turn.well, { depth: 1 });
  const leaver = cs.find(c => c.id === turn.currentId);
  const stay = cs.filter(c => c !== leaver);
  const next = once(stay[0], 'turn_start', t => t.currentId !== turn.currentId);
  leaver.emit('leave_room');
  let t2 = await next;
  assert.equal(t2.prompt, TINY);
  assert.deepEqual(t2.well, { depth: 1 });
  assert.equal(stay[0].log.filter(e => e[0] === 'well:dry').length, 1, 'no dry line for a player leaving');

  // Two more words empty the prompt: it runs dry with no life lost.
  const hear = stay[0];
  const play2 = async (t) => {
    const c = stay.find(x => x.id === t.currentId);
    const w = answers(t.prompt).find(x => !used.has(x)); used.add(w);
    const n = once(hear, 'turn_start', x => x.round === t.round + 1);
    c.emit('submit_word', { word: w });
    return n;
  };
  t2 = await play2(t2);
  assert.equal(t2.prompt, TINY); assert.deepEqual(t2.well, { depth: 2 });
  const livesBefore = t2.players.map(p => p.lives).join();
  const dry2 = once(hear, 'well:dry');
  t2 = await play2(t2);
  const d2 = await dry2;
  assert.equal(d2.depth, 3); assert.equal(d2.prompt, TINY); assert.equal(d2.name, null);
  assert.equal(t2.prompt, DEEP, 'a new prompt is drawn');
  assert.deepEqual(t2.well, { depth: 0, dry: 3 }, 'the counter says the last well ran dry, in place of a flash');
  assert.equal(t2.players.map(p => p.lives).join(), livesBefore, 'nobody lost a life');
  assert.equal(hear.log.filter(e => e[0] === 'life_lost').length, 1);
  t2 = await play2(t2);
  assert.deepEqual(t2.well, { depth: 1 }, 'the dry note clears once a word lands on the new prompt');

  // Results carry the room's deepest well; the rejoin log replays the well lines in place.
  const end = once(hear, 'stats:end');
  stay.find(c => c !== hear).emit('leave_room');
  const st = await end;
  assert.deepEqual(st.well, { deepest: { depth: 4, prompt: DEEP } });
  assert.ok(watcher.log.some(e => e[0] === 'turn_start' && e[1].well), 'a spectator gets the depth too');
});

test('well: rejoin_state replays the dry lines in the word log', async () => {
  const { code, cs } = await room(FORCED, 2);
  await setSettings(cs[0], { well: true, startingLives: 2 });
  const used = new Set();
  let turn = await start(cs[0]);
  turn = await play(cs, turn, used);
  const next = once(cs[0], 'turn_start', t => t.round === turn.round + 1, 8000);
  await once(cs[0], 'well:dry', () => true, 8000);
  turn = await next;
  const idle = cs.find(c => c.id !== turn.currentId);
  idle.close();
  await sleep(300);
  const back = client(FORCED);
  const rs = once(back, 'rejoin_state');
  back.emit('join_room', { code, name: 'P', deviceId: idle.devId });
  const state = await rs;
  assert.deepEqual(state.well, { depth: 0 });
  assert.equal(state.words.length, 2);
  assert.ok(state.words[0].word);
  assert.equal(state.words[1].well.depth, 1);
  assert.equal(state.words[1].well.prompt, DEEP);
  assert.ok(state.words[1].well.name);
});

test('well: prompts are drawn from deep ones, scaled by seats', async () => {
  for (const n of [2, 5]) {
    const { cs } = await room(ON, n);
    await setSettings(cs[0], { well: true });
    const turn = await start(cs[0]);
    assert.ok(turn.well);
    assert.ok(dict.solutionCount(turn.prompt) >= Math.max(60, 15 * n), `${turn.prompt}: ${dict.solutionCount(turn.prompt)} for ${n} seats`);
    for (const c of cs) c.close();
  }
});

test('well: a host without the feature cannot turn it on', async () => {
  const { cs } = await room(PREVIEW, 2);
  const s = await setSettings(cs[0], { well: true });
  assert.equal(s.well, undefined);
  const used = new Set();
  let turn = await start(cs[0]);
  assert.equal('well' in turn, false);
  const seen = new Set([turn.prompt]);
  for (let i = 0; i < 6; i++) { turn = await play(cs, turn, used); assert.equal('well' in turn, false); seen.add(turn.prompt); }
  assert.ok(seen.size > 1, 'prompts change as usual');
});

test('well: only the host can set it, and it can be switched between games', async () => {
  const { cs } = await room(FORCED, 2);
  const [A, B] = cs;
  B.emit('update_settings', { ...SETTINGS, well: true });
  await sleep(200);
  let s = await setSettings(A, {}); // no well field: nothing changes
  assert.equal(s.well, undefined);
  s = await setSettings(A, { well: 'yes' }); // only a real boolean counts
  assert.equal(s.well, undefined);
  s = await setSettings(A, { well: true, startingLives: 1 });
  assert.equal(s.well, true);
  s = await setSettings(A, { startingLives: 1 }); // a client that does not know the field leaves it on
  assert.equal(s.well, true);
  let turn = await start(A);
  assert.deepEqual(turn.well, { depth: 0 });
  let over = once(A, 'stats:end', () => true, 9000);
  const st = await over; // first player misses with one life: game over
  assert.deepEqual(st.well, { deepest: null });
  // Off for the next game.
  s = await setSettings(A, { well: false, startingLives: 1 });
  assert.equal(s.well, undefined);
  turn = await start(A);
  assert.equal('well' in turn, false);
  over = once(A, 'stats:end', () => true, 9000);
  assert.equal('well' in (await over), false);
});

test('well: Scramble and Quick Play never use it', async () => {
  const { cs } = await room(FORCED, 2);
  await setSettings(cs[0], { well: true, mode: 'scramble' });
  const rs = once(cs[0], 'round_start');
  cs[0].emit('start_game');
  assert.equal('well' in (await rs), false);
  assert.ok(!cs[0].log.some(e => e[0] === 'turn_start'));

  const Q1 = client(FORCED), Q2 = client(FORCED);
  const first = once(Q1, 'turn_start', () => true, 8000);
  for (const c of [Q1, Q2]) c.on('room_joined', ({ quickplay }) => { if (quickplay) c.emit('join_game'); });
  Q1.emit('quick_play', { name: 'Q1', deviceId: 'w-q1', mode: 'classic' });
  await once(Q1, 'room_joined');
  Q2.emit('quick_play', { name: 'Q2', deviceId: 'w-q2', mode: 'classic' });
  await once(Q2, 'room_joined');
  Q1.emit('update_settings', { ...SETTINGS, well: true });
  Q2.emit('update_settings', { ...SETTINGS, well: true });
  const turn = await first;
  assert.equal('well' in turn, false);
  const state = Q1.log.filter(e => e[0] === 'room_updated').pop()[1];
  assert.equal(state.settings.well, undefined);
});

test('well: a room keeps the setting when its host loses the feature', { skip: skipDb }, async () => {
  const admin = { cookie: cookie(1), 'content-type': 'application/json' };
  const flag = state => fetch(DB + '/admin/api/feature', { method: 'POST', headers: admin, body: JSON.stringify({ name: 'the_well', state }) });
  assert.equal((await flag('preview')).status, 200);
  try {
    // A signed-in player who is not an admin cannot turn it on in preview.
    const other = await room(DB, 2, { uid: 2 });
    assert.equal((await setSettings(other.cs[0], { well: true })).well, undefined);
    // The admin can.
    const { cs } = await room(DB, 2, { uid: 1 });
    assert.equal((await setSettings(cs[0], { well: true })).well, true);
    assert.equal((await flag('off')).status, 200);
    assert.equal((await setSettings(cs[0], {})).well, true, 'stays on until changed');
    const turn = await start(cs[0]);
    assert.deepEqual(turn.well, { depth: 0 });
    cs[1].emit('leave_room');
    await once(cs[0], 'stats:end');
    assert.equal((await setSettings(cs[0], { well: false })).well, undefined);
    assert.equal((await setSettings(cs[0], { well: true })).well, undefined, 'and cannot come back on');
  } finally { await flag('off'); }
});
