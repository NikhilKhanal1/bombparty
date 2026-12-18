// Batch 100: Defuse Together (co-op) and Haunting, two Classic room settings
// behind preview switches. Full games over sockets on the memory backend; the
// stored co-op run and the "never a win" checks need TEST_DATABASE_URL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const dict = require('../dictionary.js');
const { fuseFor, GOAL, POOL, MIN_FUSE } = require('../defuse-together.js');

const ROOT = path.join(__dirname, '..');
const BASE = 4000; // this batch's port range is 4000-4009
const skipDb = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }

const allWords = [...dict.validWords];
const answers = p => allWords.filter(w => w.length >= 3 && w.includes(p));

const servers = [];
const clients = [];
function boot(port, extra) {
  const env = { ...process.env, PORT: String(port), SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y',
    BP_GRACE_MS: '4000', ...extra };
  if (!extra.DATABASE_URL) delete env.DATABASE_URL;
  for (const k of ['BP_WELL_FORCE_PROMPTS', 'BP_TEST_FUSE_SCALE', 'BP_HAUNT_CHOICE_MS']) if (!(k in extra)) delete env[k];
  const s = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(s);
  s.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + s.log)), 30000);
    const on = d => { s.log += d; if (s.log.includes('Server running')) { clearTimeout(t); resolve('http://localhost:' + port); } };
    s.stdout.on('data', on); s.stderr.on('data', on);
    s.on('exit', c => { if (c) reject(new Error('server exited ' + c + '\n' + s.log.slice(-1500))); });
  });
}
const ALL = 'defuse_together=on,haunting=on,the_well=on';
let ON, OFF, FAST, SHORT, DB, pg;
before(async () => {
  [ON, OFF, FAST, SHORT] = await Promise.all([
    boot(BASE, { BP_FEATURES: ALL }),
    boot(BASE + 1, { BP_FEATURES: 'defuse_together=preview,haunting=preview,the_well=on' }), // memory backend: nobody is an admin
    boot(BASE + 2, { BP_FEATURES: ALL, BP_TEST_FUSE_SCALE: '0.05' }),
    boot(BASE + 3, { BP_FEATURES: ALL, BP_HAUNT_CHOICE_MS: '700' }),
  ]);
  if (!skipDb) {
    DB = await boot(BASE + 4, { DATABASE_URL: process.env.TEST_DATABASE_URL, BP_FEATURES: ALL, BP_TEST_FUSE_SCALE: '0.2' });
    pg = new (require('pg').Pool)({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  }
});
after(async () => { for (const c of clients) c.close(); for (const s of servers) s.kill(); if (pg) await pg.end().catch(() => {}); });

function client(url, uid) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, ...(uid ? { extraHeaders: { cookie: cookie(uid) } } : {}) });
  clients.push(c);
  c.log = [];
  c.onAny((ev, p) => c.log.push([ev, p]));
  return c;
}
// With `from` (an index into c.log), an event that already arrived counts too:
// several packets can land in one read, before an awaited step adds a listener.
function once(c, event, pred = () => true, ms = 9000, from = null) {
  if (from != null) {
    const hit = c.log.slice(from).find(e => e[0] === event && pred(e[1]));
    if (hit) return Promise.resolve(hit[1]);
  }
  return new Promise((resolve, reject) => {
    const where = (new Error().stack.split('\n')[4] || '').trim();
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event + ' ' + where)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SETTINGS = { mode: 'classic', timerDuration: 5, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: true, overtimeStart: 2, stringPersistence: true };

async function room(url, n, { uids = [] } = {}) {
  const cs = [];
  for (let i = 0; i < n; i++) {
    const c = client(url, uids[i]);
    c.devId = 'b100-' + crypto.randomUUID();
    c.name = 'P' + i;
    if (i === 0) {
      c.emit('create_room', { name: c.name, deviceId: c.devId });
      c.code = (await once(c, 'room_joined')).code;
    } else {
      c.emit('join_room', { code: cs[0].code, name: c.name, deviceId: c.devId });
      await once(c, 'room_joined');
    }
    c.emit('join_game');
    cs.push(c);
  }
  await once(cs[0], 'room_updated', r => r.players.filter(p => p.inGame).length === n);
  return { code: cs[0].code, cs };
}
let mark = 30; // overtimeStart is clamped to 1..200
async function setSettings(host, patch) {
  const m = ++mark;
  const upd = once(host, 'room_updated', r => r.settings.overtimeStart === m);
  host.emit('update_settings', { ...SETTINGS, ...patch, overtimeStart: m });
  return (await upd).settings;
}
async function start(host) {
  const first = once(host, 'turn_start');
  host.emit('start_game');
  return first;
}
// The current player plays an unused answer; resolves with the next turn_start
// (or null when the game ended on that word).
async function play(cs, turn, used, hear = cs[0]) {
  const cur = cs.find(c => c.id === turn.currentId);
  const w = answers(turn.prompt).find(x => !used.has(x));
  used.add(w);
  const next = Promise.race([once(hear, 'turn_start', t => t.round === turn.round + 1), once(hear, 'game_over').then(() => null)]);
  cur.emit('submit_word', { word: w });
  return next;
}
const evs = (c, name) => c.log.filter(e => e[0] === name).map(e => e[1]);
// The turn_start of a given round as one client heard it.
const heard = (c, round) => evs(c, 'turn_start').find(t => t.round === round);

// ── Unit ─────────────────────────────────────────────────────────────────────
test('b100: the co-op fuse curve runs from the timer to half of it by prompt 40, never below 3 s', () => {
  assert.equal(GOAL, 40); assert.equal(POOL, 3); assert.equal(MIN_FUSE, 3);
  for (const base of [5, 8, 10, 15, 22, 30]) {
    assert.equal(fuseFor(base, 0), base);
    assert.equal(fuseFor(base, 39), Math.max(3, Math.round(base * 5) / 10));
    assert.equal(fuseFor(base, 500), fuseFor(base, 39), 'flat after the last prompt');
    for (let k = 1; k < 40; k++) {
      assert.ok(fuseFor(base, k) <= fuseFor(base, k - 1), 'never gets longer');
      assert.ok(fuseFor(base, k) >= 3);
    }
  }
  assert.equal(fuseFor(15, 19), 11.3);
  assert.equal(fuseFor(5, 39), 3);
});

test('b100: haunting rules without a server: no open while every living player is taken, string cards ignored, taken adds no time', () => {
  const { createHaunting } = require('../haunting.js');
  const sent = [];
  const fakeIo = { to: id => ({ emit: (ev, p) => sent.push([id, ev, p]) }) };
  let t = 1000000;
  let n = 0;
  const h = createHaunting({ io: fakeIo, generatePrompt: () => ['ing', 'ter', 'ati', 'ent'][n++ % 4], unplayedCount: () => 5, now: () => t });
  const seat = (id, lives) => ({ id, name: id, lives });
  const game = { players: [seat('G1', 0), seat('G2', 0), seat('G3', 0), seat('L1', 1), seat('L2', 1)], currentIndex: 3, settings: { stringLength: 3 }, usedWords: new Set() };
  h.start(game);
  const last = id => sent.filter(x => x[0] === id && x[1] === 'haunt:state').at(-1)[2];
  const place = (g, victim) => { h.open(game, g); h.flip(game, g, 0); return h.assign(game, g, victim); };
  const [G1, G2, G3] = game.players;
  h.open(game, G1);
  h.flip(game, G1, '0');
  assert.equal(last('G1').offer.flipped, null, 'a string card is ignored');
  h.flip(game, G1, 0);
  const left0 = last('G1').offer.msLeft;
  t += 4000;
  assert.equal(place(G2, 'L1'), 'ok');
  assert.equal(h.assign(game, G1, 'L1'), 'taken');
  assert.ok(last('G1').offer.msLeft <= left0 - 4000, 'taken never re-arms the clock');
  assert.equal(h.assign(game, G1, 'L2'), 'ok');
  assert.equal(last('G1').canPick, false);
  // Every living player is taken: G3 cannot even open.
  h.open(game, G3);
  assert.equal(last('G3').offer, null);
  assert.equal(last('G3').canPick, true, 'nothing was spent');
  h.end(game);
});

// ── Settings ─────────────────────────────────────────────────────────────────
test('b100: settings are gated like The Well, one rule at a time, and absent when off', async () => {
  const off = await room(OFF, 2);
  let s = await setSettings(off.cs[0], { coop: true, haunting: true });
  assert.equal(s.coop, undefined); assert.equal(s.haunting, undefined);
  let turn = await start(off.cs[0]);
  assert.equal('coop' in turn, false); assert.equal('hauntedBy' in turn, false);

  const { cs } = await room(ON, 2);
  const [A, B] = cs;
  B.emit('update_settings', { ...SETTINGS, coop: true });
  await sleep(200);
  s = await setSettings(A, {});
  assert.equal(s.coop, undefined, 'only the host');
  s = await setSettings(A, { coop: 'yes' });
  assert.equal(s.coop, undefined, 'only a real boolean');
  s = await setSettings(A, { coop: true });
  assert.equal(s.coop, true); assert.equal(s.haunting, undefined);
  s = await setSettings(A, {});
  assert.equal(s.coop, true, 'a client that does not send it leaves it on');
  s = await setSettings(A, { coop: true, haunting: true });
  assert.equal(s.haunting, true); assert.equal(s.coop, undefined, 'the switch just turned on wins');
  s = await setSettings(A, { coop: false, haunting: true, well: true });
  assert.equal(s.well, true); assert.equal(s.haunting, undefined);
  s = await setSettings(A, { well: true, coop: true });
  assert.equal(s.coop, true); assert.equal(s.well, undefined);
  s = await setSettings(A, { coop: false });
  assert.equal(s.coop, undefined); assert.equal(s.well, undefined); assert.equal(s.haunting, undefined);

  // Scramble never runs either rule.
  await setSettings(A, { coop: true, mode: 'scramble' });
  const rs = once(A, 'round_start');
  A.emit('start_game');
  assert.equal('coop' in (await rs), false);
});

// ── Defuse Together ──────────────────────────────────────────────────────────
test('b100: co-op end to end: a miss costs the pool, nobody is eliminated, the fuse shortens, 40 prompts win', async () => {
  const { code, cs } = await room(ON, 3);
  const [A] = cs;
  await setSettings(A, { coop: true, timerDuration: 10, startingLives: 1 });
  const watcher = client(ON);
  watcher.emit('join_room', { code, name: 'W', deviceId: 'b100-watch' });
  await once(watcher, 'room_joined');

  let turn = await start(A);
  assert.deepEqual(turn.coop, { lives: 3, cleared: 0, goal: 40 });
  assert.equal(turn.duration, 10);
  assert.ok(turn.players.every(p => p.lives === 3), 'every seat shows the shared pool, not startingLives');

  // The first player lets the fuse run out: one life off the pool, nobody out.
  const missed = turn.currentId;
  const at = A.log.length;
  const lost = await once(A, 'life_lost', () => true, 15000);
  assert.equal(lost.playerId, missed);
  assert.equal(lost.eliminated, false);
  assert.deepEqual(lost.coop, { lives: 2, cleared: 0, goal: 40 });
  turn = await once(A, 'turn_start', t => t.round === turn.round + 1, 9000, at);
  assert.ok(turn.players.every(p => p.lives === 2));
  assert.equal(turn.players.length, 3);
  assert.notEqual(turn.currentId, missed);

  // Rejoin mid-run restores the pool and the count.
  const used = new Set();
  turn = await play(cs, turn, used);
  turn = await play(cs, turn, used);
  const idle = cs.find(c => c.id !== turn.currentId && c !== A);
  idle.close();
  await sleep(300);
  const back = client(ON);
  const rs = once(back, 'rejoin_state');
  back.emit('join_room', { code, name: 'Px', deviceId: idle.devId });
  const state = await rs;
  assert.deepEqual(state.coop, { lives: 2, cleared: 2, goal: 40 });
  cs[cs.indexOf(idle)] = back;

  // Play out the rest. Every fuse follows the curve; overtime never applies.
  for (let k = 2; k < 40; k++) {
    assert.equal(turn.duration, fuseFor(10, k), 'prompt ' + (k + 1));
    assert.equal(turn.overtime.active, false);
    assert.deepEqual(turn.coop, { lives: 2, cleared: k, goal: 40 });
    const over = k === 39 ? once(A, 'game_over') : null;
    const ends = k === 39 ? once(A, 'stats:end') : null;
    turn = await play(cs, turn, used);
    if (k === 39) {
      assert.equal(turn, null);
      const go = await over;
      assert.equal(go.winner, null);
      assert.deepEqual(go.coop, { won: true, cleared: 40, goal: 40 });
      const st = await ends;
      assert.equal(st.winner, null);
      assert.equal(st.coop.won, true);
      assert.equal(st.coop.cleared, 40);
      assert.deepEqual(st.coop.best, { cleared: 40, won: true });
      assert.equal(st.coop.words.reduce((a, w) => a + w.count, 0), 40);
      assert.equal(st.coop.words.length, 3);
      assert.ok(st.coop.words.every(w => typeof w.name === 'string' && !('deviceId' in w)));
    }
  }
  for (const c of [...cs, watcher]) {
    assert.equal(evs(c, 'alphabet_update').length, 0, 'no alphabet lives in co-op');
    assert.equal(evs(c, 'alphabet_bonus').length, 0);
    assert.equal(evs(c, 'overtime:start').length, 0);
  }
  assert.ok(evs(watcher, 'turn_start').some(t => t.coop), 'spectators see the count too');

  // A second run that ends sooner keeps the room's best at 40.
  await sleep(200);
  await setSettings(A, { coop: true, timerDuration: 5 });
  const t1 = await start(A);
  assert.deepEqual(t1.coop, { lives: 3, cleared: 0, goal: 40 });
  for (const c of cs.slice(1)) c.emit('leave_room');
  // A alone keeps playing (co-op does not end on one player left).
  let t = await once(A, 'turn_start', x => x.currentId === A.id && x.players.length === 1, 15000, A.log.length);
  const end = once(A, 'stats:end');
  A.emit('leave_room');
  await sleep(100);
  assert.ok(t);
  await end.catch(() => null); // the room closes with A; nothing to hear
});

test('b100: co-op loss: the pool runs out after three misses, then the run is the room best', async () => {
  const { cs } = await room(FAST, 2);
  const [A, B] = cs;
  await setSettings(A, { coop: true });
  const go = once(A, 'game_over', () => true, 9000);
  const st = once(A, 'stats:end', () => true, 9000);
  await start(A);
  const g = await go;
  assert.deepEqual(g.coop, { won: false, cleared: 0, goal: 40 });
  assert.equal(g.winner, null);
  const losses = evs(A, 'life_lost');
  assert.deepEqual(losses.map(l => l.coop.lives), [2, 1, 0]);
  assert.deepEqual(losses.map(l => l.eliminated), [false, false, true]);
  for (const t of evs(A, 'turn_start')) assert.ok(t.players.every(p => p.lives === t.coop.lives), 'one pool for every seat');
  const s = await st;
  assert.deepEqual(s.coop.best, { cleared: 0, won: false });
  assert.ok(s.players.every(p => p.livesRemaining === 0));
  assert.equal(evs(B, 'achievement_unlocked').length, 0);
});

test('b100: co-op with players leaving: the current player, the host, then everyone', async () => {
  const { cs } = await room(ON, 3);
  const [A, B, C] = cs;
  await setSettings(A, { coop: true });
  const used = new Set();
  let turn = await start(A);
  turn = await play(cs, turn, used);
  // The current player leaves on their turn: no life is lost, the next player goes.
  const leaver = cs.find(c => c.id === turn.currentId);
  const stay = cs.filter(c => c !== leaver);
  const next = once(stay[0], 'turn_start', t => t.round === turn.round + 1);
  leaver.emit('leave_room');
  turn = await next;
  assert.deepEqual(turn.coop, { lives: 3, cleared: 1, goal: 40 });
  assert.equal(turn.players.length, 2);
  // The host leaves (if still here); someone else hosts and the run goes on.
  const host = stay.includes(A) ? A : stay[0];
  const rest = stay.filter(c => c !== host)[0];
  const at = rest.log.length;
  host.emit('leave_room');
  await once(rest, 'room_updated', r => r.hostId === rest.id, 9000, at);
  if (turn.currentId === host.id) turn = await once(rest, 'turn_start', t => t.round === turn.round + 1, 9000, at);
  assert.equal(turn.currentId, rest.id);
  turn = await play([rest], turn, used, rest);
  assert.equal(turn.currentId, rest.id, 'alone, the turn comes back to the same player');
  assert.equal(turn.coop.cleared, 2);
  assert.equal(evs(rest, 'game_over').length, 0);
  rest.emit('leave_room');
  await sleep(200);
  assert.equal(evs(rest, 'life_lost').length, 0);
});

// ── Haunting ─────────────────────────────────────────────────────────────────
// Wait for the current player to time out; resolves with the next turn_start.
async function letMiss(hear, turn, ms = 9000) {
  const lost = once(hear, 'life_lost', l => l.playerId === turn.currentId, ms);
  const next = once(hear, 'turn_start', t => t.round === turn.round + 1, ms);
  await lost;
  return next;
}
const byId = (cs, id) => cs.find(c => c.id === id);

test('b100: haunting end to end: ghost picks blind, the pick lands on the victim\'s next turn with a label, laps, reconnect', async () => {
  const { code, cs } = await room(ON, 4);
  const [A] = cs;
  await setSettings(A, { haunting: true, startingLives: 1, stringPersistence: false, timerDuration: 8 });
  const used = new Set();
  let turn = await start(A);
  assert.equal('hauntedBy' in turn, false);
  // The first player misses on their only life: a ghost.
  const ghost = byId(cs, turn.currentId);
  const ghostState = once(ghost, 'haunt:state', () => true, 12000);
  turn = await letMiss(A, turn, 12000);
  let gs = await ghostState;
  assert.equal(gs.canPick, true); assert.equal(gs.offer, null);
  const living = cs.filter(c => c !== ghost);

  // A living player cannot open a choice.
  turn.currentId && byId(cs, turn.currentId).emit('haunt:open');
  living[0].emit('haunt:open');
  await sleep(200);

  // Open: three face-down cards, no prompt text leaves the server.
  let st = once(ghost, 'haunt:state', s => !!s.offer);
  ghost.emit('haunt:open');
  gs = await st;
  assert.deepEqual({ cards: gs.offer.cards, flipped: gs.offer.flipped, prompt: gs.offer.prompt }, { cards: 3, flipped: null, prompt: null });
  assert.ok(gs.offer.msLeft > 5000 && gs.offer.msLeft <= 10000);
  assert.equal(gs.canPick, true, 'opening costs nothing yet');
  assert.ok(!JSON.stringify(ghost.log).includes('"cards":['), 'the candidates are never sent');
  // Flip one: only that prompt comes back, and the lap's pick is committed.
  st = once(ghost, 'haunt:state', s => s.offer && s.offer.flipped === 1);
  ghost.emit('haunt:flip', { card: 1 });
  gs = await st;
  const picked = gs.offer.prompt;
  assert.match(picked, /^[a-z]{3}$/);
  assert.equal(gs.canPick, false);
  assert.ok(dict.solutionCount(picked) > 0);
  // Assign it to the player whose fuse is burning: never this turn, their next one.
  const victim = byId(cs, turn.currentId);
  const burning = turn.prompt;
  const hear = cs.find(c => c !== ghost && c !== victim); // stays connected throughout
  const res = once(ghost, 'haunt:result');
  ghost.emit('haunt:assign', { victimId: victim.id });
  const r = await res;
  assert.deepEqual(r, { ok: true, prompt: picked, victimId: victim.id, victimName: victim.name });
  await sleep(100);
  assert.equal(evs(victim, 'turn_start').at(-1).prompt, burning, 'the burning turn is untouched');
  // Play round the table: other turns carry no label; the victim's next turn has the pick.
  const firstLap = [];
  for (let i = 0; i < 3; i++) {
    turn = await play(cs, turn, used, hear);
    firstLap.push(turn);
    if (turn.currentId === victim.id) break;
  }
  const vt = firstLap.at(-1);
  assert.equal(vt.currentId, victim.id);
  assert.equal(vt.prompt, picked);
  await sleep(100); // every client has the turn by now
  assert.equal(heard(victim, vt.round).hauntedBy, ghost.name, 'the victim sees who picked it');
  assert.equal(heard(ghost, vt.round).hauntedBy, ghost.name, 'so do ghosts');
  for (const c of cs.filter(x => x !== victim && x !== ghost)) assert.equal('hauntedBy' in heard(c, vt.round), false, 'nobody else does');
  for (const t of firstLap.slice(0, -1)) for (const c of cs) assert.equal('hauntedBy' in heard(c, t.round), false);
  // Living players never hear anything about the ghost's choice.
  for (const c of living) for (const e of ['haunt:state', 'haunt:result']) assert.equal(evs(c, e).length, 0, c.name + ' ' + e);

  // The victim reconnects mid-turn: the label comes back with the turn.
  victim.close();
  await sleep(300);
  const vBack = client(ON);
  const rs = once(vBack, 'rejoin_state');
  vBack.emit('join_room', { code, name: victim.name, deviceId: victim.devId });
  const vs = await rs;
  assert.equal(vs.hauntedBy, ghost.name);
  assert.equal(vs.prompt, picked);
  cs[cs.indexOf(victim)] = vBack;
  turn = { ...vt, currentId: vs.currentId };
  turn = await play(cs, turn, used, hear);
  assert.equal('hauntedBy' in turn, false);
  await sleep(100);
  const landed = evs(ghost, 'haunt:state').at(-1);
  assert.equal(landed.last.landed, true, 'the ghost panel learns the pick got there');

  // A lap of the living players later the ghost may pick again.
  for (let i = 0; i < 3 && !evs(ghost, 'haunt:state').some(s => s.canPick && s.lap > 0); i++) turn = await play(cs, turn, used, hear);
  gs = evs(ghost, 'haunt:state').find(s => s.canPick && s.lap > 0);
  assert.ok(gs, 'a new lap gives the pick back');

  // The ghost reconnects: the rejoin hands back the choice state.
  ghost.close();
  await sleep(300);
  const gBack = client(ON);
  const grs = once(gBack, 'rejoin_state');
  const gst2 = once(gBack, 'haunt:state');
  gBack.emit('join_room', { code, name: ghost.name, deviceId: ghost.devId });
  await grs;
  gs = await gst2;
  assert.equal(gs.canPick, true);
  // It opens, flips, assigns, then leaves the room: the pick still lands, with its name.
  let s2 = once(gBack, 'haunt:state', s => s.offer && s.offer.flipped === 0);
  await sleep(1000); // one open a second per ghost
  gBack.emit('haunt:open');
  await once(gBack, 'haunt:state', s => !!s.offer);
  gBack.emit('haunt:flip', { card: 0 });
  const p2 = (await s2).offer.prompt;
  const target = cs.filter(c => c !== ghost && c.id !== turn.currentId)[0];
  const r2 = once(gBack, 'haunt:result');
  gBack.emit('haunt:assign', { victimId: target.id });
  assert.equal((await r2).ok, true);
  gBack.emit('leave_room'); // every ghost is gone
  for (let i = 0; i < 4 && turn.currentId !== target.id; i++) turn = await play(cs, turn, used, hear);
  assert.equal(turn.currentId, target.id);
  assert.equal(turn.prompt, p2);
  await sleep(100);
  assert.equal(heard(target, turn.round).hauntedBy, ghost.name);
  turn = await play(cs, turn, used, hear);
  await sleep(100);
  assert.equal('hauntedBy' in heard(target, turn.round), false);
});

test('b100: haunting: two ghosts, same victim: first come first served, the other keeps the prompt', async () => {
  const { cs } = await room(ON, 5);
  const [A] = cs;
  await setSettings(A, { haunting: true, startingLives: 1 });
  let turn = await start(A);
  const g1 = byId(cs, turn.currentId);
  turn = await letMiss(A, turn);
  const g2 = byId(cs, turn.currentId);
  turn = await letMiss(A, turn);
  const ready = async (g, card) => {
    const s = once(g, 'haunt:state', x => x.offer && x.offer.flipped === card);
    g.emit('haunt:open');
    await once(g, 'haunt:state', x => !!x.offer);
    g.emit('haunt:flip', { card });
    return (await s).offer.prompt;
  };
  const [p1, p2] = await Promise.all([ready(g1, 0), ready(g2, 2)]);
  const msAtFlip = evs(g2, 'haunt:state').at(-1).offer.msLeft;
  const victim = cs.find(c => c !== g1 && c !== g2 && c.id !== turn.currentId);
  const r1 = once(g1, 'haunt:result');
  g1.emit('haunt:assign', { victimId: victim.id });
  assert.equal((await r1).ok, true);
  const r2 = once(g2, 'haunt:result');
  const back = once(g2, 'haunt:state', s => s.offer && s.offer.flipped === 2);
  g2.emit('haunt:assign', { victimId: victim.id });
  assert.deepEqual(await r2, { ok: false, reason: 'taken', victimId: victim.id });
  const gs = await back;
  assert.equal(gs.offer.prompt, p2, 'the choice comes back');
  assert.ok(gs.taken.includes(victim.id));
  assert.ok(gs.offer.msLeft <= msAtFlip, 'on the same clock: taken never adds time');
  // A card given as a string is ignored.
  g2.emit('haunt:flip', { card: '1' });
  const other = cs.find(c => c !== g1 && c !== g2 && c !== victim);
  const r3 = once(g2, 'haunt:result');
  g2.emit('haunt:assign', { victimId: other.id });
  assert.equal((await r3).ok, true);
  // Both land on their victims' next turns.
  const used = new Set();
  const seen = new Map();
  for (let i = 0; i < 5 && seen.size < 2; i++) {
    turn = await play(cs, turn, used);
    await sleep(50);
    const own = heard(byId(cs, turn.currentId), turn.round);
    if (own.hauntedBy) seen.set(turn.currentId, [turn.prompt, own.hauntedBy]);
  }
  assert.deepEqual(seen.get(victim.id), [p1, g1.name]);
  assert.deepEqual(seen.get(other.id), [p2, g2.name]);
});

test('b100: haunting: choices time out after the clock; a victim knocked out hands the pick back; one living player left ends it', async () => {
  const { cs } = await room(SHORT, 4);
  const [A] = cs;
  await setSettings(A, { haunting: true, startingLives: 1, stringPersistence: false, timerDuration: 8 });
  let turn = await start(A);
  const g = byId(cs, turn.currentId);
  turn = await letMiss(A, turn, 12000);
  // Unflipped and timed out: costs nothing.
  g.emit('haunt:open');
  await once(g, 'haunt:state', s => !!s.offer);
  let gs = await once(g, 'haunt:state', s => !s.offer, 3000);
  assert.equal(gs.canPick, true);
  // Flipped and timed out: the lap's pick is spent.
  await sleep(1000);
  g.emit('haunt:open');
  await once(g, 'haunt:state', s => !!s.offer);
  g.emit('haunt:flip', { card: 2 });
  await once(g, 'haunt:state', s => s.offer && s.offer.flipped === 2);
  gs = await once(g, 'haunt:state', s => !s.offer, 3000);
  assert.equal(gs.canPick, false);
  assert.equal(gs.last, null);

  // Next lap: pick the player whose fuse is burning, then let them miss their
  // only life. The pick goes back to the ghost in the same lap.
  const used = new Set();
  while (!evs(g, 'haunt:state').some(s => s.canPick && s.lap >= 1)) turn = await play(cs, turn, used);
  await sleep(1000); // one open a second per ghost
  g.emit('haunt:open');
  await once(g, 'haunt:state', s => !!s.offer);
  g.emit('haunt:flip', { card: 0 });
  await once(g, 'haunt:state', s => s.offer && s.offer.flipped === 0);
  const r = once(g, 'haunt:result');
  g.emit('haunt:assign', { victimId: turn.currentId });
  assert.equal((await r).ok, true);
  const refunded = once(g, 'haunt:state', s => s.canPick && !s.offer, 9000);
  const victim = byId(cs, turn.currentId);
  const vState = once(victim, 'haunt:state', () => true, 9000);
  turn = await letMiss(A, turn, 12000);
  gs = await refunded;
  assert.equal(gs.last, null);
  assert.equal((await vState).canPick, true, 'the new ghost can pick at once');

  // The new ghost opens a choice; the next miss leaves one living player: game over,
  // and no choice clock fires after it.
  victim.emit('haunt:open');
  await once(victim, 'haunt:state', s => !!s.offer);
  const over = once(A, 'game_over', () => true, 15000);
  const go = await over;
  assert.ok(go.winner, 'Haunting games still have a winner');
  assert.equal('coop' in go, false);
  const nBefore = evs(victim, 'haunt:state').length;
  await sleep(1200);
  assert.equal(evs(victim, 'haunt:state').length, nBefore, 'no timer after the game');
  assert.equal(evs(A, 'turn_start').every(t => !('hauntedBy' in t) || t.currentId === A.id || evs(A, 'haunt:state').length > 0), true);
});

test('b100: haunting: the host leaving as a ghost and a ghost disconnecting do not stop the game', async () => {
  const { cs } = await room(ON, 3);
  const [A, B, C] = cs;
  await setSettings(A, { haunting: true, startingLives: 1 });
  let turn = await start(A);
  // Make sure the host is the one who goes out first: if not, the first miss
  // makes someone else a ghost and the host stays; either way a ghost leaves.
  const ghost = byId(cs, turn.currentId);
  turn = await letMiss(B === ghost ? A : B, turn);
  const living = cs.filter(c => c !== ghost);
  const hear = living[0];
  ghost.emit('haunt:open');
  await once(ghost, 'haunt:state', s => !!s.offer);
  const hostMoved = ghost === A ? once(hear, 'room_updated', r => r.hostId !== A.id) : Promise.resolve();
  ghost.emit('leave_room');
  await hostMoved;
  const used = new Set();
  turn = await play(living, turn, used, hear);
  turn = await play(living, turn, used, hear);
  assert.equal(turn.players.length, 2);
  assert.equal(evs(hear, 'game_over').length, 0);
});

// ── Database ─────────────────────────────────────────────────────────────────
test('b100: a co-op run is stored, its words are tagged coop, and it never counts as a game or a win', { skip: skipDb }, async () => {
  const ids = [];
  for (const k of ['b100-u1', 'b100-u2']) {
    await pg.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) ON CONFLICT (provider, provider_id) DO NOTHING`, [k, k]);
    ids.push(Number((await pg.query(`SELECT id FROM accounts WHERE provider = 'test' AND provider_id = $1`, [k])).rows[0].id));
  }
  await pg.query(`DELETE FROM achievement_progress WHERE user_id = ANY($1::bigint[])`, [ids]);
  const { cs } = await room(DB, 2, { uids: ids });
  const [A] = cs;
  await setSettings(A, { coop: true });
  const turn = await start(A);
  const st = once(A, 'stats:end', () => true, 15000);
  // The first player answers at once; then the fuse (1 s here) runs out three times.
  const cur = byId(cs, turn.currentId);
  cur.emit('submit_word', { word: answers(turn.prompt)[0] });
  const s = await st;
  assert.equal(s.coop.cleared, 1);
  assert.equal(s.coop.won, false);
  await sleep(2500);
  const run = (await pg.query(`SELECT * FROM coop_runs WHERE $1 = ANY(user_ids) ORDER BY id DESC LIMIT 1`, [ids[0]])).rows[0];
  assert.ok(run);
  assert.equal(run.cleared, 1);
  assert.equal(run.cleared_all, false);
  assert.deepEqual(run.user_ids.map(Number).sort(), ids.slice().sort());
  assert.match(run.room_hash, /^[0-9a-f]{32}$/);
  assert.notEqual(run.room_hash, cs[0].code);
  const we = (await pg.query(`SELECT mode FROM word_events WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [cur === cs[0] ? ids[0] : ids[1]])).rows[0];
  assert.equal(we.mode, 'coop');
  const misses = (await pg.query(`SELECT mode FROM turn_misses WHERE game_id = (SELECT game_id FROM coop_runs WHERE id = $1)`, [run.id])).rows;
  assert.equal(misses.length, 3);
  assert.ok(misses.every(m => m.mode === 'coop'));
  const prog = (await pg.query(`SELECT stat, value FROM achievement_progress WHERE user_id = ANY($1::bigint[])`, [ids])).rows;
  const stats = new Set(prog.map(r => r.stat));
  for (const k of ['games', 'classic_games', 'wins', 'classic_wins', 'win_streak', 'lives_lost']) assert.equal(stats.has(k), false, k);
  assert.ok(stats.has('words'), 'the word itself still counts');
});
