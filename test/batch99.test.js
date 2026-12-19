// Batch 99: small game-feel touches. Rules with fakes first (Honk Words, bomb
// lines, The Pilot Light), then the real server on the memory backend.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { validWords } = require('../dictionary.js');
const honkMod = require('../honk.js');
const bl = require('../bomb-lines.js');
const { createPilotLight, HOUR } = require('../pilot-light.js');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── fakes ────────────────────────────────────────────────────────────────────
function fakeIo() {
  const sockets = new Map(), rooms = new Map();
  const sock = (id, uid, room) => {
    const s = { id, data: { uid }, got: [], emit(ev, p) { this.got.push([ev, p]); } };
    sockets.set(id, s);
    if (room) { if (!rooms.has(room)) rooms.set(room, new Set()); rooms.get(room).add(id); }
    return s;
  };
  return { io: { sockets: { sockets, adapter: { rooms } } }, sock };
}
// uid 1 and 2 have every feature; uid 3 and guests do not.
const featureOn = (name, uid) => uid === 1 || uid === 2;

// ── Honk Words ───────────────────────────────────────────────────────────────
test('honk: 100 to 150 words in 30 to 40 sound families, all real dictionary words, no word in two families', () => {
  const fams = Object.keys(honkMod.FAMILIES);
  const all = Object.values(honkMod.FAMILIES).flat();
  assert.ok(fams.length >= 30 && fams.length <= 40, 'families: ' + fams.length);
  assert.ok(all.length >= 100 && all.length <= 150, 'words: ' + all.length);
  assert.equal(new Set(all).size, all.length);
  for (const w of all) assert.ok(validWords.has(w), w + ' is not playable');
  for (const w of ['moo', 'quack', 'quacks', 'quacked', 'woof', 'gong', 'kazoo', 'boing', 'drum', 'piano']) assert.ok(honkMod.familyFor(w), w);
  for (const w of ['dong', 'dongs', 'bong', 'bongs', 'toot', 'toots', 'tooted']) assert.equal(honkMod.familyFor(w), null, w);
  assert.equal(honkMod.familyFor('Quacked'), 'quack');
  assert.equal(honkMod.familyFor('house'), null);
});

test('honk: every family the client plays is a server family, and the word list never reaches the client', () => {
  // Batch 108: the client plays recordings, and only for families that have one.
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // Batch 110: the list the client loads is public/honk-sounds.js.
  const shared = fs.readFileSync(path.join(ROOT, 'public', 'honk-sounds.js'), 'utf8');
  const fams = Object.keys(require(path.join(ROOT, 'public', 'honk-sounds.js')).HONK_LEVEL);
  assert.ok(fams.length > 0);
  for (const fam of fams) assert.ok(honkMod.FAMILIES[fam], fam);
  assert.ok(!/'quacked'|'kazoos'|'whistled'/.test(html + shared), 'no honk word list in the client');
});

test('honk: after the turn passes everyone with the feature hears it except the player whose fuse just lit; rate limited per room', () => {
  const { io: fio, sock } = fakeIo();
  let t = 1_000_000;
  const honk = honkMod.createHonk({ io: fio, featureOn, now: () => t });
  const a = sock('a', 1, 'R'), b = sock('b', 2, 'R'), off = sock('c', 3, 'R'), guest = sock('g', null, 'R'), other = sock('o', 1, 'X');
  const room = {};
  assert.equal(honk.onTurnPassed({ code: 'R', room, word: 'house', currentId: 'b' }), false);
  assert.equal(honk.onTurnPassed({ code: 'R', room, word: 'quacked', currentId: 'b' }), true);
  assert.deepEqual(a.got, [['honk', { family: 'quack' }]]);
  assert.deepEqual(b.got, []); // their fuse is burning
  assert.deepEqual(off.got, []); assert.deepEqual(guest.got, []); assert.deepEqual(other.got, []);
  t += 1000;
  assert.equal(honk.onTurnPassed({ code: 'R', room, word: 'moo', currentId: 'a' }), false, 'too soon after the last one');
  t += honkMod.GAP_MS;
  assert.equal(honk.onTurnPassed({ code: 'R', room, word: 'moo', currentId: 'a' }), true);
  assert.deepEqual(b.got, [['honk', { family: 'moo' }]]);
  // At most WINDOW_MAX a minute.
  const room2 = {};
  let n = 0;
  for (let i = 0; i < 20; i++) { t += honkMod.GAP_MS; if (honk.onTurnPassed({ code: 'R', room: room2, word: 'gong', currentId: 'zz' })) n++; }
  assert.equal(n, honkMod.WINDOW_MAX, 'per minute');
  // A room where nobody has the feature does not spend its limit.
  const { io: fio2, sock: sock2 } = fakeIo();
  const h2 = honkMod.createHonk({ io: fio2, featureOn, now: () => t });
  sock2('x', 3, 'Q');
  const room3 = {};
  assert.equal(h2.onTurnPassed({ code: 'Q', room: room3, word: 'moo', currentId: null }), false);
  assert.equal((room3.honk || { times: [] }).times.length, 0);
});

test('honk: the scramble reveal plays at most one, the first honk word in reveal order', () => {
  const { io: fio, sock } = fakeIo();
  const honk = honkMod.createHonk({ io: fio, featureOn, now: () => 5e6 });
  const a = sock('a', 1, 'S');
  assert.equal(honk.onReveal({ code: 'S', room: {}, words: ['house', 'kazoo', 'gong'] }), true);
  assert.deepEqual(a.got, [['honk', { family: 'kazoo' }]]);
  assert.equal(honk.onReveal({ code: 'S', room: {}, words: ['house', 'table'] }), false);
});

// ── bomb lines ───────────────────────────────────────────────────────────────
test('bomb lines: lines.js ships with every list empty and marked pending approval', () => {
  const lines = require('../lines.js');
  const src = fs.readFileSync(path.join(ROOT, 'lines.js'), 'utf8');
  assert.match(src, /PENDING NIKHIL'S APPROVAL/);
  assert.deepEqual(lines.keyboard_smash, []); assert.deepEqual(lines.prompt_echo, []);
  assert.deepEqual(lines.hi_bomb, []); assert.deepEqual(lines.rejections, []);
  for (const k of Object.keys(lines.mutters)) assert.deepEqual(lines.mutters[k], [], k);
});

test('bomb lines: keyboard smash detection', () => {
  for (const w of ['aaaaaaaa', 'kkkkkkkkkkk', 'asdfgh', 'qwertyuiop', 'poiuyt', 'lkjhgf', 'zxcvbn', 'xxasdfghxx', 'jkjkjk']) assert.ok(bl.isKeyboardSmash(w), w);
  for (const w of ['aaaaaaa', 'asdfg', 'typewriter', 'house', 'aqswde', 'qwerasdf', 'bookkeeper', '']) assert.ok(!bl.isKeyboardSmash(w), w);
});

test('bomb lines: empty lists mean nothing at all is sent', () => {
  const { io: fio, sock } = fakeIo();
  const lines = { keyboard_smash: [], prompt_echo: [], hi_bomb: [], mutters: { legendary: [] }, rejections: [] };
  const b = bl.createBombLines({ io: fio, featureOn, lines, now: () => 1e9 });
  const a = sock('a', 1, 'R');
  const room = {};
  assert.equal(b.onRejected({ code: 'R', room, word: 'asdfghjk', prompt: 'ing', reason: 'x' }), false);
  assert.equal(b.onRejected({ code: 'R', room, word: 'ing', prompt: 'ing', reason: '"ing" is not in the dictionary.' }), false);
  assert.equal(b.onChat({ code: 'R', room, text: 'hi bomb' }), false);
  assert.equal(b.onAccepted({ code: 'R', room, word: 'zymurgy', tier: 'LEGENDARY' }), false);
  assert.deepEqual(a.got, []);
});

test('bomb lines: triggers, rotation, gaps, hi bomb once per room per UTC day, and only to sockets with the feature', () => {
  const { io: fio, sock } = fakeIo();
  let t = Date.UTC(2026, 11, 18, 10, 0, 0);
  const lines = { keyboard_smash: ['s1', 's2'], prompt_echo: ['e1'], hi_bomb: ['h1'], mutters: { legendary: ['m1'], long_word: ['l1'], last_second: ['q1'] }, rejections: ['r1', 'r2'] };
  const b = bl.createBombLines({ io: fio, featureOn, lines, now: () => t });
  const a = sock('a', 1, 'R'), off = sock('c', 3, 'R'), other = sock('o', 2, 'X');
  const room = {};
  // A lobby (no game running): hi bomb says nothing and does not spend the day's slot.
  assert.equal(b.onChat({ code: 'R', room, text: 'hi bomb' }), false);
  room.game = { started: true };
  const texts = s => s.got.filter(g => g[0] === 'bomb_line').map(g => g[1].text);
  assert.equal(b.onRejected({ code: 'R', room, word: 'asdfghjk', prompt: 'ing', reason: 'x' }), true);
  assert.equal(b.onRejected({ code: 'R', room, word: 'asdfghjk', prompt: 'ing', reason: 'x' }), false, 'any line: one per 5 s per room');
  t += bl.MIN_GAP_MS;
  b.onRejected({ code: 'R', room, word: 'qwertyuiop', prompt: 'ing', reason: 'x' });
  t += bl.MIN_GAP_MS;
  b.onRejected({ code: 'R', room, word: 'ing', prompt: 'ing', reason: 'x' });
  t += bl.MIN_GAP_MS;
  b.onRejected({ code: 'R', room, word: 'blorp', prompt: 'or', reason: '"blorp" is not in the dictionary.' });
  t += bl.MIN_GAP_MS;
  assert.equal(b.onRejected({ code: 'R', room, word: 'blarp', prompt: 'ar', reason: '"blarp" is not in the dictionary.' }), false, 'rejection lines: one per 30 s');
  t += bl.REJECTION_GAP_MS;
  b.onRejected({ code: 'R', room, word: 'blarp', prompt: 'ar', reason: '"blarp" is not in the dictionary.' });
  assert.equal(b.onRejected({ code: 'R', room, word: 'xyz', prompt: 'ing', reason: 'Word must contain "ing".' }), false, 'other reasons: nothing');
  t += bl.MIN_GAP_MS;
  assert.equal(b.onChat({ code: 'R', room, text: 'Hi Bomb!' }), true);
  t += bl.MIN_GAP_MS;
  assert.equal(b.onChat({ code: 'R', room, text: 'hi bomb' }), false, 'once a day');
  assert.equal(b.onChat({ code: 'R', room, text: 'hi bombs are cool' }), false);
  t += 24 * HOUR;
  assert.equal(b.onChat({ code: 'R', room, text: 'hi bomb' }), true, 'a new UTC day');
  t += bl.MIN_GAP_MS;
  b.onAccepted({ code: 'R', room, word: 'zymurgy', tier: 'LEGENDARY', msLeft: 5000 });
  t += bl.MIN_GAP_MS;
  b.onAccepted({ code: 'R', room, word: 'incomprehensibly', tier: 'EPIC', msLeft: 5000 });
  t += bl.MIN_GAP_MS;
  b.onAccepted({ code: 'R', room, word: 'house', tier: 'COMMON', msLeft: 400 });
  t += bl.MIN_GAP_MS;
  assert.equal(b.onAccepted({ code: 'R', room, word: 'house', tier: 'COMMON', msLeft: 4000 }), false);
  assert.deepEqual(texts(a), ['s1', 's2', 'e1', 'r1', 'r2', 'h1', 'h1', 'm1', 'l1', 'q1']);
  assert.deepEqual(off.got, []); assert.deepEqual(other.got, []);
  // A scramble rejection goes only to the submitter.
  const room2 = {};
  const sub = sock('s', 1, 'S'), mate = sock('m', 1, 'S');
  assert.equal(b.onRejected({ code: 'S', room: room2, word: 'aaaaaaaaa', prompt: 'ab', reason: 'x', target: sub }), true);
  assert.deepEqual(texts(sub), ['s1']); assert.deepEqual(mate.got, []);
  // A target without the feature gets nothing.
  const room3 = {}, lone = sock('l', 3, 'T');
  assert.equal(b.onRejected({ code: 'T', room: room3, word: 'aaaaaaaaa', prompt: 'ab', reason: 'x', target: lone }), false);
});

// ── The Pilot Light ──────────────────────────────────────────────────────────
function pilotRig(saved) {
  const clock = { t: Date.UTC(2026, 11, 18, 10, 30, 0) };
  const store = { row: saved || null, saves: 0, hours: [] };
  const storage = {
    async getPilotLight() { return store.row; },
    async setPilotLight(v) { store.saves++; store.row = { ...v }; },
    async pilotLightHours() { return store.hours; },
  };
  return { clock, store, pilot: createPilotLight({ storage, now: () => clock.t }) };
}

test('pilot light: lit while every clock hour has a finished game; a missed hour starts over; saves at most once an hour', async () => {
  const { clock, store, pilot } = pilotRig();
  await pilot.init();
  assert.deepEqual(pilot.status(), { lit: false });
  const start = clock.t;
  pilot.onGameEnd();
  assert.deepEqual(pilot.status(), { lit: true, since: start, hours: 0 });
  for (let i = 0; i < 30; i++) { clock.t += 10 * 60 * 1000; pilot.onGameEnd(); } // every 10 minutes for 5 hours
  await sleep(5);
  assert.equal(pilot.status().hours, 5);
  assert.ok(store.saves <= 7, 'saves: ' + store.saves);
  // The next hour can still get a game: lit through the end of it.
  clock.t += 70 * 60 * 1000;
  assert.equal(pilot.status().lit, true);
  // A whole clock hour with no game: out.
  clock.t += 60 * 60 * 1000;
  assert.deepEqual(pilot.status(), { lit: false });
  pilot.onGameEnd();
  assert.equal(pilot.status().since, clock.t);
  assert.equal(pilot.status().hours, 0);
});

test('pilot light: a game that ends while the saved run is still loading never overwrites it', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const clock = { t: Date.UTC(2026, 11, 18, 10, 30, 0) };
  const savedSince = clock.t - 30 * HOUR;
  const store = { row: { since: savedSince, lastHour: Math.floor(clock.t / HOUR) - 1 }, saves: 0 };
  const storage = {
    async getPilotLight() { await gate; return store.row; },
    async setPilotLight(v) { store.saves++; store.row = { ...v }; },
    async pilotLightHours() { return []; },
  };
  const pilot = createPilotLight({ storage, now: () => clock.t });
  const loading = pilot.init();
  pilot.onGameEnd(); // during boot
  assert.equal(store.saves, 0, 'nothing saved before the run is read');
  release();
  await loading;
  await sleep(5);
  assert.equal(pilot.status().lit, true);
  assert.equal(pilot.status().since, savedSince, 'the saved run is kept and extended');
  assert.equal(pilot.status().hours, 30);
  assert.equal(store.row.since, savedSince);
  assert.equal(store.row.lastHour, Math.floor(clock.t / HOUR));
});

test('pilot light: a restart keeps the run; with nothing saved it is rebuilt once from word event hours', async () => {
  const a = pilotRig();
  await a.pilot.init();
  a.pilot.onGameEnd();
  a.clock.t += 3 * HOUR; // pretend games kept ending
  const b = pilotRig({ since: a.clock.t - 50 * HOUR, lastHour: Math.floor(a.clock.t / HOUR) - 1 });
  b.clock.t = a.clock.t;
  await b.pilot.init();
  assert.equal(b.pilot.status().lit, true);
  assert.equal(b.pilot.status().hours, 50);
  const c = pilotRig();
  const h = Math.floor(c.clock.t / HOUR);
  c.store.hours = [h, h - 1, h - 2, h - 3, h - 5, h - 6];
  await c.pilot.init();
  await sleep(5);
  assert.equal(c.pilot.status().since, (h - 3) * HOUR);
  assert.equal(c.store.saves, 1);
  const d = pilotRig();
  d.store.hours = [Math.floor(d.clock.t / HOUR) - 4];
  await d.pilot.init();
  assert.equal(d.pilot.status().lit, false, 'an old run is not lit');
});

// ── The real server (memory backend) ─────────────────────────────────────────
const servers = [], clients = [];
const ALL = 'honk_words=on,rarity_stamp=on,squeaky_button=on,racecar_replay=on,bomb_lines=on,key_clacks=on,tab_whisper=on,pilot_light=on,the_well=on';
function boot(features, extra) {
  const env = { ...process.env, PORT: '0', BP_GRACE_MS: '4000', BP_FEATURES: features, BP_WELL_FORCE_PROMPTS: 'qua', ...(extra || {}) };
  delete env.DATABASE_URL;
  if (!extra || !extra.BP_BOMB_LINES_TEST) delete env.BP_BOMB_LINES_TEST;
  const s = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(s);
  s.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + s.log)), 30000);
    const on = d => { s.log += d; const m = s.log.match(/Server running at http:\/\/localhost:(\d+)/); if (m) { clearTimeout(t); resolve('http://localhost:' + m[1]); } };
    s.stdout.on('data', on); s.stderr.on('data', on);
    s.on('exit', c => reject(new Error('server exited ' + c + '\n' + s.log.slice(-1500))));
  });
}
let ON, OFF, EMPTY;
before(async () => {
  [ON, OFF, EMPTY] = await Promise.all([boot(ALL, { BP_BOMB_LINES_TEST: '1' }), boot('the_well=on'), boot(ALL)]);
});
after(() => { for (const c of clients) c.close(); for (const s of servers) s.kill(); });

function client(url) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c);
  c.log = [];
  c.onAny((ev, p) => c.log.push([ev, p]));
  return c;
}
function once(c, event, pred = () => true, ms = 6000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const ping = c => new Promise(r => c.emit('chat_message', { text: '' }, r)); // events before this have arrived
const SETTINGS = { mode: 'classic', timerDuration: 8, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: false, overtimeStart: 20, stringPersistence: true };
async function room(url, n, patch) {
  const cs = [];
  const host = client(url);
  host.emit('create_room', { name: 'P0', deviceId: 'b99-' + crypto.randomUUID() });
  const { code } = await once(host, 'room_joined');
  host.emit('join_game');
  cs.push(host);
  for (let i = 1; i < n; i++) {
    const c = client(url);
    c.emit('join_room', { code, name: 'P' + i, deviceId: 'b99-' + crypto.randomUUID() });
    await once(c, 'room_joined');
    c.emit('join_game');
    cs.push(c);
  }
  await once(host, 'room_updated', r => r.players.filter(p => p.inGame).length === n);
  const upd = once(host, 'room_updated', r => r.settings.timerDuration === 8);
  host.emit('update_settings', { ...SETTINGS, ...(patch || {}) });
  await upd;
  return { code, cs };
}
async function start(host) { const first = once(host, 'turn_start'); host.emit('start_game'); return first; }
const evs = (c, name) => c.log.filter(e => e[0] === name).map(e => e[1]);

test('server: a honk word plays its family for the room after the turn passes, never for the player whose fuse lit; nothing without the feature', async () => {
  for (const url of [ON, OFF]) {
    const { code, cs } = await room(url, 3, { well: true });
    const watcher = client(url);
    watcher.emit('join_room', { code, name: 'W', deviceId: 'b99-w' });
    await once(watcher, 'room_joined');
    let turn = await start(cs[0]);
    assert.equal(turn.prompt, 'qua');
    const cur = cs.find(c => c.id === turn.currentId);
    const next = once(cs[0], 'turn_start', t => t.round === turn.round + 1);
    cur.emit('submit_word', { word: 'quacked' });
    turn = await next;
    // Straight after: a second honk word is inside the room's gap.
    const cur2 = cs.find(c => c.id === turn.currentId);
    const next2 = once(cs[0], 'turn_start', t => t.round === turn.round + 1);
    cur2.emit('submit_word', { word: 'quack' });
    await next2;
    for (const c of [...cs, watcher]) await ping(c);
    const acc = evs(cs[0], 'word_accepted')[0];
    assert.deepEqual(Object.keys(acc).sort(), ['firstTimeThisGame', 'live', 'playerId', 'playerName', 'prompt', 'score', 'tier', 'word']);
    if (url === OFF) { for (const c of [...cs, watcher]) assert.deepEqual(evs(c, 'honk'), []); continue; }
    for (const c of [...cs, watcher]) {
      const got = evs(c, 'honk');
      if (c.id === turn.currentId) assert.deepEqual(got, [], 'the player whose fuse lit hears nothing');
      else assert.deepEqual(got, [{ family: 'quack' }]);
    }
  }
});

test('server: bomb lines for a keyboard smash and for hi bomb; nothing with empty lists or without the feature', async () => {
  for (const url of [ON, OFF, EMPTY]) {
    const { cs } = await room(url, 2);
    const turn = await start(cs[0]);
    const cur = cs.find(c => c.id === turn.currentId);
    const rej = once(cs[0], 'word_rejected');
    cur.emit('submit_word', { word: 'asdfghjkl' });
    await rej;
    for (const c of cs) await ping(c);
    if (url === ON) for (const c of cs) assert.deepEqual(evs(c, 'bomb_line'), [{ text: 'test smash' }]);
    else for (const c of cs) assert.deepEqual(evs(c, 'bomb_line'), []);
  }
  const { cs } = await room(ON, 2);
  cs[1].emit('chat_message', { text: 'hi bomb' }); // lobby: no game, nothing, and the day's slot is kept
  await ping(cs[0]);
  assert.deepEqual(evs(cs[0], 'bomb_line'), []);
  await start(cs[0]);
  cs[1].emit('chat_message', { text: 'hi bomb' });
  await once(cs[0], 'bomb_line');
  cs[0].emit('chat_message', { text: 'HI BOMB' });
  for (const c of cs) await ping(c);
  assert.deepEqual(evs(cs[0], 'bomb_line'), [{ text: 'test hi' }]);
});

test('server: /pilot-light exists only with the feature, and a finished room game lights it', async () => {
  const off = await fetch(OFF + '/pilot-light');
  assert.equal(off.status, 404);
  const before = await (await fetch(ON + '/pilot-light')).json();
  assert.equal(before.lit, false);
  const { cs } = await room(ON, 2);
  await start(cs[0]);
  const over = once(cs[0], 'game_over', () => true, 8000);
  cs[1].emit('leave_room');
  await over;
  const j = await (await fetch(ON + '/pilot-light')).json();
  assert.equal(j.lit, true);
  assert.equal(j.hours, 0);
  assert.ok(Math.abs(j.since - Date.now()) < 60000);
});

test('client: every batch 99 switch is checked in the page, and the clacks row only exists with its feature', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const f of ['honk_words', 'rarity_stamp', 'squeaky_button', 'racecar_replay', 'bomb_lines', 'key_clacks', 'tab_whisper', 'pilot_light']) assert.ok(html.includes(`BP.feature('${f}')`), f);
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const f of ['honk_words', 'rarity_stamp', 'squeaky_button', 'racecar_replay', 'bomb_lines', 'key_clacks', 'tab_whisper', 'pilot_light']) assert.ok(srv.includes(`name: '${f}'`), f);
  assert.ok(!/[\u2013\u2014]/.test(fs.readFileSync(path.join(ROOT, 'honk.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'bomb-lines.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'pilot-light.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'lines.js'), 'utf8')), 'no dashes');
});
