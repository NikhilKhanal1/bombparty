// Batch 94: It Was Right There. After your fuse runs out the server shows you,
// and only you, one word that would have worked. Memory backend over sockets.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const dict = require('../dictionary.js');
const rt = require('../right-there.js');

const ROOT = path.join(__dirname, '..');
const BASE = 9425 + Math.floor(Math.random() * 20); // 9425 to 9446
const servers = [], clients = [];
const TINY = [...dict.substringCounts[3]].filter(([s, n]) => n === 3 && dict.unplayedCountScan(s) === 3)[0][0];
function boot(port, features) {
  const env = { ...process.env, PORT: '0', BP_GRACE_MS: '4000', BP_QP_COUNTDOWN_MS: '500', BP_QP_EXTEND_MS: '300', BP_QP_REMATCH_MS: '60000', BP_FEATURES: features,
    BP_WELL_FORCE_PROMPTS: 'ing,' + TINY };
  delete env.DATABASE_URL;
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
let ON, OFF;
before(async () => { [ON, OFF] = await Promise.all([boot(BASE, 'right_there=on,the_well=on'), boot(BASE + 1, '')]); });
after(() => { for (const c of clients) c.close(); for (const s of servers) s.kill(); });

function client(url) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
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
// A prompt whose only answers are LEGENDARY has nothing the game will show.
const showable = prompt => rt.candidatesFor(prompt).any.length > 0;
const hasPlain = prompt => rt.candidatesFor(prompt).plain.length > 0;
// The line is sent just after the next turn starts. Events reach one socket in
// order, so once a socket has seen that turn_start and then had a later request
// answered, its log holds everything the miss produced.
async function seen(c, event, pred = () => true, ms = 6000) {
  const end = Date.now() + ms;
  while (!c.log.some(e => e[0] === event && pred(e[1]))) { if (Date.now() > end) throw new Error('timeout: ' + event + ' never reached a socket'); await sleep(20); }
  await new Promise(r => c.emit('chat_message', { text: '' }, r));
}
const OBVIOUS_TURNS = [1, 16, 21, 30, 41, 50, 56]; // FNV-1a of '5b0c1d9e-game:<turn>' mod 6 === 0
const got = c => c.log.filter(e => e[0] === 'right_there').map(e => e[1]);
const SETTINGS = { mode: 'classic', timerDuration: 5, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: false, overtimeStart: 20, stringPersistence: true };
async function room(url, n, settings) {
  const cs = [];
  const host = client(url);
  host.devId = 'r-' + crypto.randomUUID();
  host.emit('create_room', { name: 'P0', deviceId: host.devId });
  const { code } = await once(host, 'room_joined');
  host.emit('join_game');
  cs.push(host);
  for (let i = 1; i < n; i++) {
    const c = client(url);
    c.devId = 'r-' + crypto.randomUUID();
    c.emit('join_room', { code, name: 'P' + i, deviceId: c.devId });
    await once(c, 'room_joined');
    c.emit('join_game');
    cs.push(c);
  }
  await once(host, 'room_updated', r => r.players.filter(p => p.inGame).length === n);
  const upd = once(host, 'room_updated', r => r.settings.timerDuration === 5);
  host.emit('update_settings', { ...SETTINGS, ...settings });
  await upd;
  return { code, cs };
}

test('right there: nothing is picked until the index is built, and building it never needs a dictionary scan per prompt', () => {
  if (!rt.isReady()) assert.equal(rt.pick('ing', new Set(), 'g', 1), null);
  rt.buildNow();
  assert.equal(rt.isReady(), true);
  // First picks for the heaviest prompts: no cache to warm, so each is a map lookup.
  for (const p of ['er', 'es', 'ing', 'in', 'ti']) {
    const t0 = process.hrtime.bigint();
    const r = rt.pick(p, new Set(), 'cold-' + p, 1);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(r && r.word.includes(p));
    assert.ok(ms < 15, `first pick for ${p} took ${ms.toFixed(2)} ms`);
  }
});

test('right there: the pick is ordinary, unplayed and deterministic; one turn in six gets the long rare one', () => {
  rt.buildNow();
  const a = rt.pick('ing', new Set(), 'game-1', 3);
  assert.deepEqual(a, rt.pick('ing', new Set(), 'game-1', 3));
  // Fixed vectors: the choice depends only on the game id and the turn number.
  const turns = []; for (let t = 1; t <= 60; t++) if (rt.isObviousTurn('5b0c1d9e-game', t)) turns.push(t);
  assert.deepEqual(turns, OBVIOUS_TURNS);
  let n = 0; for (let t = 1; t <= 600; t++) if (rt.isObviousTurn('5b0c1d9e-game', t)) n++;
  assert.ok(n > 70 && n < 130, 'about one in six: ' + n);
  const other = []; for (let t = 1; t <= 60; t++) if (rt.isObviousTurn('another-game', t)) other.push(t);
  assert.notDeepEqual(other, OBVIOUS_TURNS, 'the game id matters too');
  let plainSeen = 0, oddSeen = 0;
  for (const prompt of ['ing', 'ab', 'tion', 'ght', 'qu', 'ou', 'str']) {
    for (let t = 1; t <= 40; t++) {
      const p = rt.pick(prompt, new Set(), 'g', t);
      assert.ok(dict.validWords.has(p.word) && p.word.includes(prompt));
      assert.notEqual(dict.baseWordTier(p.word), 'LEGENDARY');
      assert.equal(p.obvious, rt.isObviousTurn('g', t));
      if (p.obvious) { oddSeen++; assert.ok(p.word.length >= 9 && p.word.length <= 14); assert.equal(dict.baseWordTier(p.word), 'EPIC'); }
      else { plainSeen++; assert.ok(hasPlain(prompt)); assert.equal(dict.baseWordTier(p.word), 'COMMON'); assert.ok(p.word.length >= 4 && p.word.length <= 7); }
    }
  }
  assert.ok(plainSeen > oddSeen && oddSeen > 0);
  // The ordinary pick is the most used word, not an odd inflection.
  let turn = 1; while (rt.isObviousTurn('g', turn)) turn++;
  const plainPick = (p, used) => rt.pick(p, new Set(used), 'g', turn).word;
  assert.equal(plainPick('er'), 'were');
  assert.equal(plainPick('es'), 'these');
  assert.equal(plainPick('ing'), 'being');
  assert.equal(plainPick('ght'), 'right');
  assert.equal(plainPick('ough'), 'through');
  // Plurals of a shorter word wait behind every base form.
  const c = rt.candidatesFor('er');
  for (const w of c.plain) assert.ok(!(w.endsWith('s') && !w.endsWith('ss') && dict.validWords.has(w.slice(0, -1)) && w.length > 4), w);
  for (const w of c.plural) assert.ok(w.endsWith('s'));
  // Played words are skipped; a word answering the avoided prompt is skipped.
  assert.equal(plainPick('er', ['were']), 'there');
  assert.equal(rt.pick('er', new Set(), 'g', turn, 'wer').word, 'there');
  assert.equal(rt.pick('er', new Set(), 'g', turn, 'ere').word, 'other');
  // Nothing left: nothing shown.
  const tiny = [...dict.substringCounts[3]].find(([s, n]) => n === 3)[0];
  const all = new Set([...dict.validWords].filter(w => w.includes(tiny)));
  assert.equal(rt.pick(tiny, all, 'g', turn), null);
  assert.equal(rt.pick('', new Set(), 'g', 1), null);
});

test('right there: with string persistence on, only the player who missed gets it, after the next turn has started; opting out, back in, and the rate limit', async () => {
  rt.buildNow();
  const { code, cs } = await room(ON, 3); // SETTINGS has stringPersistence on
  const watcher = client(ON);
  watcher.emit('join_room', { code, name: 'Watcher', deviceId: 'r-watch' });
  await once(watcher, 'room_joined');
  let turn = once(cs[0], 'turn_start');
  cs[0].emit('start_game');
  turn = await turn;
  // The first player to miss has switched it off. They switch it back on before their second miss.
  const optedOut = cs.find(c => c.id === turn.currentId);
  optedOut.emit('right_there_pref', { on: false });
  // Another player changes it five times, then tries to switch it off: the sixth is ignored.
  const spammer = cs.find(c => c !== optedOut);
  for (let i = 0; i < 5; i++) spammer.emit('right_there_pref', { on: true });
  spammer.emit('right_there_pref', { on: false });
  const expected = new Map(cs.map(c => [c, 0]));
  // Four fuses: each seat misses once, then the first seat again.
  for (let i = 0; i < 4; i++) {
    const cur = cs.find(c => c.id === turn.currentId);
    const next = once(cs[0], 'turn_start', t => t.round === turn.round + 1, 8000);
    const lost = await once(cs[0], 'life_lost', () => true, 8000);
    assert.equal(lost.playerId, cur.id);
    const prompt = turn.prompt, missedRound = turn.round;
    turn = await next;
    if (i === 0) assert.equal(turn.prompt, prompt, 'the failed string passed on');
    for (const c of [...cs, watcher]) await seen(c, 'turn_start', t => t.round > missedRound);
    const before = expected.get(cur);
    const mine = got(cur);
    if (cur === optedOut && i === 0) {
      assert.equal(mine.length, 0, 'opted out');
      optedOut.emit('right_there_pref', { on: true });
    } else if (!showable(prompt)) {
      assert.equal(mine.length, before);
    } else {
      assert.equal(mine.length, before + 1, i === 3 ? 'switched back on' : 'sent to the player who missed');
      expected.set(cur, before + 1);
      const { word, obvious } = mine[mine.length - 1];
      assert.deepEqual(Object.keys(mine[mine.length - 1]).sort(), ['obvious', 'word']);
      assert.ok(dict.validWords.has(word) && word.includes(prompt), word + ' fits ' + prompt);
      if (!obvious && hasPlain(prompt)) { assert.equal(dict.baseWordTier(word), 'COMMON'); assert.ok(word.length >= 4 && word.length <= 7); }
      // The next turn was started before the line was sent.
      const at = ev => cur.log.findIndex(e => e[0] === ev[0] && ev[1](e[1]));
      const nextTurnAt = at(['turn_start', t => t.round === missedRound + 1]);
      const lineAt = cur.log.map(e => e[0]).lastIndexOf('right_there');
      assert.ok(nextTurnAt >= 0 && nextTurnAt < lineAt, 'turn_start comes before right_there');
    }
    for (const c of cs) assert.equal(got(c).length, expected.get(c), 'nobody gets another player\'s line');
  }
  assert.equal(cs.indexOf(cs.find(c => c.id === turn.currentId)) >= 0, true);
  assert.equal(got(watcher).length, 0, 'spectators never get it');
  // Rejoin: nothing about it in the state.
  const idle = cs.find(c => c.id !== turn.currentId && c !== cs[0]);
  idle.close();
  await sleep(200);
  const back = client(ON);
  const rs = once(back, 'rejoin_state');
  back.emit('join_room', { code, name: 'Px', deviceId: idle.devId });
  const state = await rs;
  assert.ok(!JSON.stringify(state).includes('right'), 'rejoin_state carries nothing of it');
  assert.equal(got(back).length, 0);
});

test('right there: in a Well game the word is for the prompt that just ended, never for the one now held', async () => {
  const { cs } = await room(ON, 2, { well: true });
  let turn = once(cs[0], 'turn_start');
  cs[0].emit('start_game');
  turn = await turn;
  assert.equal(turn.prompt, 'ing');
  assert.ok(turn.well);
  const misser = cs.find(c => c.id === turn.currentId), other = cs.find(c => c !== misser);
  const next = once(other, 'turn_start', t => t.round === turn.round + 1, 8000);
  const t2 = await next;
  assert.equal(t2.prompt, TINY, 'the missed well is over');
  for (const c of cs) await seen(c, 'turn_start', t => t.round > turn.round);
  assert.equal(got(misser).length, 1);
  assert.ok(got(misser)[0].word.includes('ing'));
  assert.ok(!got(misser)[0].word.includes(TINY));
  assert.equal(got(other).length, 0);
});

test('right there: nothing is sent when the feature is off', async () => {
  const { cs } = await room(OFF, 2);
  let turn = once(cs[0], 'turn_start');
  cs[0].emit('start_game');
  turn = await turn;
  const next = once(cs[0], 'turn_start', t => t.round === turn.round + 1, 8000);
  await once(cs[0], 'life_lost', () => true, 8000);
  await next;
  for (const c of cs) { await seen(c, 'turn_start', t => t.round > turn.round); assert.equal(got(c).length, 0); }
  const feats = cs[0].log.find(e => e[0] === 'features')[1];
  assert.equal(feats.right_there, undefined);
});

test('right there: Quick Play gets it, Scramble and duels do not', async () => {
  // Quick Play (classic).
  const Q1 = client(ON), Q2 = client(ON);
  for (const c of [Q1, Q2]) c.on('room_joined', ({ quickplay }) => { if (quickplay) c.emit('join_game'); });
  const first = once(Q1, 'turn_start', () => true, 8000);
  Q1.emit('quick_play', { name: 'Q1', deviceId: 'r-q1', mode: 'classic' });
  await once(Q1, 'room_joined');
  Q2.emit('quick_play', { name: 'Q2', deviceId: 'r-q2', mode: 'classic' });
  const turn = await first;
  const lost = await once(Q1, 'life_lost', () => true, 15000);
  for (const c of [Q1, Q2]) await seen(c, 'turn_start', t => t.round > turn.round);
  const misser = [Q1, Q2].find(c => c.id === lost.playerId), otherQ = [Q1, Q2].find(c => c.id !== lost.playerId);
  assert.equal(got(misser).length, showable(turn.prompt) ? 1 : 0);
  if (showable(turn.prompt)) assert.ok(got(misser)[0].word.includes(turn.prompt));
  assert.equal(got(otherQ).length, 0);
  Q1.emit('leave_room'); Q2.emit('leave_room');

  // Scramble: everyone misses the round, nobody gets a line.
  const sc = await room(ON, 2, { mode: 'scramble' });
  const reveal = once(sc.cs[0], 'round_reveal', () => true, 9000);
  sc.cs[0].emit('start_game');
  await reveal;
  for (const c of sc.cs) { await seen(c, 'round_reveal'); await seen(c, 'round_start', r => r.round > 1, 12000).catch(() => {}); assert.equal(got(c).length, 0); }

  // Duel (sabotage): the fuse runs out, no line.
  const D1 = client(ON), D2 = client(ON);
  const dTurn = once(D1, 'turn_start', t => t.mode === 'sabotage', 12000);
  for (const c of [D1, D2]) c.on('room_joined', () => c.emit('sabotage_ready'));
  D1.emit('sabotage_queue_join', { name: 'D1', deviceId: 'r-d1' });
  D2.emit('sabotage_queue_join', { name: 'D2', deviceId: 'r-d2' });
  const d0 = await dTurn;
  await once(D1, 'life_lost', () => true, 14000);
  for (const c of [D1, D2]) await seen(c, 'turn_start', t => t.round > d0.round);
  assert.equal(got(D1).length + got(D2).length, 0);
});
