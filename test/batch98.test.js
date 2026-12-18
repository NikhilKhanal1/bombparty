// Batch 98: Daily review and sharing. Red Pen, Dare Notes, link preview facts,
// Half Burnt Slip and the word map. Unit parts run anywhere; the server parts
// use the memory backend; the database parts need TEST_DATABASE_URL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { io } = require('socket.io-client');
const dict = require('../dictionary.js');
const site = require('../site.js');
const { createDares } = require('../dares.js');
const { createWordMap } = require('../word-map.js');

const ROOT = path.join(__dirname, '..');
const ALL = 'red_pen=on,day_card=on,dare_notes=on,link_facts=on,burnt_slip=on,word_map=on';
const servers = [], clients = [];
function boot(port, features, extra = {}) {
  const env = { ...process.env, PORT: String(port), BP_FEATURES: features, BP_WORDMAP_REBUILD_MS: '0', BP_WORDMAP_DELAY_MS: '50', BP_WORDMAP_PAGE_MS: '1', BP_BURNT_FLUSH_MS: '100', ...extra };
  if (!extra.DATABASE_URL) delete env.DATABASE_URL;
  const s = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(s);
  s.log = '';
  const ready = extra.DATABASE_URL ? 'persistence: postgres' : 'Server running';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + s.log)), 30000);
    const on = d => { s.log += d; if (s.log.includes(ready) && s.log.includes('Server running')) { clearTimeout(t); resolve('http://localhost:' + port); } };
    s.stdout.on('data', on); s.stderr.on('data', on);
    s.on('exit', c => reject(new Error('server exited ' + c + '\n' + s.log.slice(-1500))));
  });
}
let ON, OFF;
before(async () => { [ON, OFF] = await Promise.all([boot(3980, ALL), boot(3981, '')]); });
after(() => { for (const c of clients) c.close(); for (const s of servers) s.kill(); });

function client(url, headers) {
  const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: headers || {} });
  clients.push(c);
  c.log = [];
  c.onAny((ev, p) => c.log.push([ev, p]));
  return c;
}
function once(c, event, pred = () => true, ms = 9000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function get(url, headers = {}) {
  const r = await fetch(url, { headers });
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}
// A two-seat Classic room, 1 life each, 5 s fuse. Returns once the game is on.
async function duel(url, headers) {
  const a = client(url, headers && headers[0]), b = client(url, headers && headers[1]);
  a.emit('create_room', { name: 'Mango', deviceId: 'b98-' + crypto.randomUUID(), isPublic: true });
  const { code } = await once(a, 'room_joined');
  a.emit('join_game');
  b.emit('join_room', { code, name: 'Kiwi', deviceId: 'b98-' + crypto.randomUUID() });
  await once(b, 'room_joined');
  b.emit('join_game');
  await once(a, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  const upd = once(a, 'room_updated', r => r.settings.timerDuration === 5 && r.settings.startingLives === 1);
  a.emit('update_settings', { mode: 'classic', timerDuration: 5, startingLives: 1, stringLength: 2, longWordBonus: false, overtime: false, overtimeStart: 20, stringPersistence: false });
  await upd;
  const turn = once(a, 'turn_start');
  a.emit('start_game');
  return { a, b, code, turn: await turn };
}
const answerFor = (prompt, used) => dict.exampleWordFor(prompt, used || new Set());

// ── Unit: previews ──
test('batch 98: dare and room previews are plain facts, never the word', () => {
  const m = site.dareMeta('abcdEFGH', { prompt: 'ab', length: 9, tier: 'EPIC' });
  assert.equal(m.title, 'Dare: prompt AB, a 9-letter Epic word');
  assert.equal(m.path, '/dare/abcdEFGH');
  assert.equal(site.dareMeta('abcdEFGH', { prompt: 'ing', length: 8, tier: 'RARE' }).title, 'Dare: prompt ING, an 8-letter Rare word');
  assert.equal(site.dareMeta('abcdEFGH', { prompt: 'ing', length: 11, tier: 'LEGENDARY' }).title, 'Dare: prompt ING, an 11-letter Legendary word');
  assert.match(site.dareMeta('bad', null).title, /^A dare on /);
  assert.equal(site.dareMeta('../etc/x', null).path, '/');
  const plain = site.roomMeta('ABCD', { mode: 'classic', players: 3, playing: false });
  assert.match(plain.description, /^Classic room, 3 players\./);
  const f = site.roomMeta('ABCD', { mode: 'classic', players: 3, playing: true }, { seats: 3, max: 16, streak: { name: 'Mango', count: 4 } });
  assert.equal(f.description, 'Classic room, 3 of 16 seats taken, game in progress. Mango has won 4 in a row.');
  const nostreak = site.roomMeta('ABCD', { mode: 'scramble', players: 2, playing: false }, { seats: 2, max: 16, streak: null });
  assert.equal(nostreak.description, 'Scramble room, 2 of 16 seats taken.');
  const html = site.headHtml(site.roomMeta('ABCD', { mode: 'classic', players: 1 }, { seats: 1, max: 16, streak: { name: '<b>x</b>', count: 3 } }), 'http://h');
  assert.ok(!html.includes('<b>'));
});

// ── Unit: dares ──
function fakeStore() {
  const dares = new Map(), plays = new Map();
  return {
    dares, plays,
    async createDare(d) { dares.set(d.id, { ...d }); return true; },
    async getDare(id) { return dares.get(id) || null; },
    async startDarePlay(id, key) { const k = id + '|' + key; if (plays.has(k)) return { ...plays.get(k), created: false }; const r = { startedAt: clock.t, finished: false }; plays.set(k, r); return { ...r, created: true }; },
    async getDarePlay(id, key) { const r = plays.get(id + '|' + key); return r ? { ...r } : null; },
    async finishDarePlay(id, key, res) { const r = plays.get(id + '|' + key); if (r && !r.finished) Object.assign(r, { finished: true, ...res }); },
  };
}
const clock = { t: 1e12 };
function makeDares(store, nameAllowed) {
  return createDares({ storage: store, isValidWord: dict.isValidWord, getWordTier: dict.getWordTier, getWordScore: dict.getWordScore, isAllowedIdentityText: () => true, nameAllowed, now: () => clock.t });
}
const PLAYER = { name: 'Mango', stats: { words: [
  { word: 'absorbable', prompt: 'ab', tier: 'EPIC', points: 30, fuseMs: 8000 },
  { word: 'cabin', prompt: 'ab', tier: 'COMMON', points: 5, fuseMs: 0 }, // no fuse recorded: not offered
] } };

test('batch 98: a dare hides its word until the one attempt ends, times on the server, and plays once per device', async () => {
  const store = fakeStore();
  const d = makeDares(store);
  const o = d.offer(PLAYER, null);
  assert.equal(o.words.length, 1);
  assert.equal(d.offer({ name: 'x', stats: { words: [] } }), null);
  const made = await d.create({ token: o.token, index: 0, uid: null, ip: '1.1.1.1' });
  assert.ok(/^[A-Za-z0-9_-]{8}$/.test(made.id));
  assert.deepEqual(await d.create({ token: o.token, index: 0, uid: null, ip: '1.1.1.1' }), { id: made.id }, 'one dare per offer');
  assert.deepEqual(await d.create({ token: 'nope', index: 0 }), { error: 'expired' });
  const info = await d.info(made.id, 'devA');
  assert.equal(info.state, 'new');
  assert.equal(info.length, 10);
  assert.equal(info.tier, 'EPIC');
  assert.equal(info.fuseMs, 8000);
  assert.ok(!JSON.stringify(info).includes('absorbable'), 'no word before the attempt');
  const st = await d.start(made.id, 'devA', null, 'ip');
  assert.equal(st.state, 'live');
  assert.ok(!JSON.stringify(st).includes('absorbable'));
  const bad = await d.answer(made.id, 'devA', 'zzqq', false);
  assert.equal(bad.valid, false);
  assert.ok(!JSON.stringify(bad).includes('absorbable'));
  clock.t += 3000;
  const ok = await d.answer(made.id, 'devA', 'about', false);
  assert.equal(ok.state, 'done');
  assert.equal(ok.dare.word, 'absorbable');
  assert.equal(ok.you.word, 'about');
  assert.equal(ok.you.points, dict.getWordScore('about'));
  // Again from the same device: the stored result, never a second attempt.
  const again = await d.start(made.id, 'devA', null, 'ip');
  assert.equal(again.state, 'done');
  assert.equal(again.you.word, 'about');
  // A fresh process (cache empty) still knows this device has played.
  const d2 = makeDares(store);
  assert.equal((await d2.info(made.id, 'devA')).state, 'done');
  // Another device: answers after the fuse plus grace are explosions.
  await d.start(made.id, 'devB', null, 'ip');
  clock.t += 8000 + 2001;
  const late = await d.answer(made.id, 'devB', 'about', false);
  assert.equal(late.state, 'done');
  assert.deepEqual(late.you, { exploded: true });
  // A device that walked away comes back to an explosion.
  await d.start(made.id, 'devC', null, 'ip');
  clock.t += 20000;
  assert.deepEqual((await d.info(made.id, 'devC')).you, { exploded: true });
  // The device id is never stored as is.
  for (const k of store.plays.keys()) assert.ok(!k.includes('devA') && !k.includes('devB'));
  // Answering without starting is refused.
  assert.deepEqual(await d.answer(made.id, 'devD', 'about', false), { error: 'not_started' });
  assert.equal(await d.info('missing1', 'x'), null);
  // A fourth device from the same address gets no attempt at this dare.
  assert.deepEqual(await d.start(made.id, 'devE', null, 'ip'), { error: 'rate' });
  assert.equal((await d.start(made.id, 'devE', null, 'other-ip')).state, 'live');
});

test('batch 98: signed in, one attempt per account across devices, and the device is marked too; locked creators are not named', async () => {
  const store = fakeStore();
  const d = makeDares(store, async (uid) => uid !== 13);
  const o = d.offer(PLAYER, 12);
  const { id } = await d.create({ token: o.token, index: 0, uid: 12, ip: 'a' });
  assert.equal((await d.info(id, 'x')).by, 'Mango');
  const o2 = d.offer(PLAYER, 13);
  const locked = await d.create({ token: o2.token, index: 0, uid: 13, ip: 'a' });
  assert.equal((await d.info(locked.id, 'x')).by, 'Player');
  assert.equal(store.dares.get(locked.id).creatorName, 'Player');
  await d.start(id, 'phone', 50, 'ip1');
  const done = await d.answer(id, 'phone', 'about', false, 50);
  assert.equal(done.state, 'done');
  assert.equal((await d.start(id, 'laptop', 50, 'ip2')).you.word, 'about', 'same account, other device: the stored result');
  assert.equal((await d.start(id, 'phone', null, 'ip3')).you.word, 'about', 'same device signed out: the stored result');
  const fresh = makeDares(store);
  assert.equal((await fresh.info(id, 'laptop', 50)).state, 'done', 'after a restart too');
  assert.equal((await fresh.info(id, 'phone', null)).state, 'done');
  assert.equal((await fresh.info(id, 'tablet', null)).state, 'new');
});

test('batch 98: dare creation is rate limited per creator', async () => {
  const d = makeDares(fakeStore());
  const results = [];
  for (let i = 0; i < 7; i++) { const o = d.offer(PLAYER, 77); results.push(await d.create({ token: o.token, index: 0, uid: 77, ip: 'x' })); }
  assert.equal(results.filter(r => r.id).length, 5);
  assert.deepEqual(results[6], { error: 'rate' });
  const o = d.offer(PLAYER, 77);
  assert.deepEqual(await d.create({ token: o.token, index: 0, uid: 78, ip: 'x' }), { error: 'expired' }, 'another account cannot use the offer');
});

// ── Unit: word map ──
function decodeBits(buf) {
  assert.equal(buf.slice(0, 4).toString('ascii'), 'BPM1');
  const total = buf.readUInt32LE(4), lit = buf.readUInt32LE(8), version = buf.readUInt32LE(12), complete = buf[16] === 1;
  const bitsAt = 17, tiersAt = bitsAt + ((total + 7) >> 3);
  const litIdx = [], tiers = [];
  let k = 0;
  for (let i = 0; i < total; i++) if (buf[bitsAt + (i >> 3)] & (1 << (i & 7))) { litIdx.push(i); const b = buf[tiersAt + (k >> 1)]; tiers.push((k & 1) ? b >> 4 : b & 15); k++; }
  return { total, lit, version, complete, litIdx, tiers };
}
test('batch 98: the word map is a bitset in dictionary order, built from word events in pages and kept current from accepted words', async () => {
  const events = [];
  for (let i = 1; i <= 12; i++) events.push({ id: i, word: ['about', 'zebra', 'about', 'notaword'][i % 4] });
  let pages = 0;
  const storage = {
    async maxWordEventId() { return 10; },
    async wordEventsPage(after, limit) { pages++; return events.filter(e => e.id > after).slice(0, Math.min(limit, 3)); },
  };
  const wm = createWordMap({ storage, validWords: dict.validWords, baseWordTier: dict.baseWordTier, pageDelayMs: 1, rebuildMs: 0 });
  await wm.boot();
  assert.ok(pages >= 4, 'paged');
  let b = decodeBits((await wm.getBits()).raw);
  assert.equal(b.total, dict.validWords.size);
  assert.equal(b.lit, 2);
  assert.equal(b.complete, true);
  const order = [...dict.validWords].sort();
  assert.deepEqual(b.litIdx.map(i => order[i]), ['about', 'zebra']);
  assert.deepEqual(b.tiers, ['about', 'zebra'].map(w => ['COMMON', 'UNCOMMON', 'RARE', 'EPIC', 'LEGENDARY'].indexOf(dict.baseWordTier(w))));
  wm.onWord({ mode: 'practice', word: 'cabin' });
  wm.onWord({ mode: 'daily', word: 'cabin' });
  assert.equal(decodeBits((await wm.getBits()).raw).lit, 2, 'a word from today\'s Daily stays dark');
  wm.onWord({ mode: 'multiplayer', word: 'cabin' });
  b = decodeBits((await wm.getBits()).raw);
  assert.equal(b.lit, 3);
  const i = wm.indexOf('cabin');
  assert.deepEqual(await wm.lookup(i), { i, word: 'cabin', count: 1 });
  wm.onWord({ mode: 'daily', word: 'quietly' });
  assert.equal((await wm.lookup(wm.indexOf('quietly'))).count, 0);
  wm.dailyRollover();
  assert.equal((await wm.lookup(wm.indexOf('quietly'))).count, 1, 'lit once the day rolled over');
  assert.equal((await wm.lookup(i)).count, 2, 'held Daily plays are counted at rollover');
  assert.equal(decodeBits((await wm.getBits()).raw).lit, 4);
  assert.equal((await wm.lookup(wm.indexOf('about'))).count, events.filter(e => e.id <= 10 && e.word === 'about').length);
  assert.equal(await wm.lookup(-1), null);
  const words = zlib.gunzipSync((await wm.getWords()).gz).toString('utf8').split('\n');
  assert.equal(words[0], 'v' + b.version);
  assert.equal(words[i + 1], 'cabin');
  const bits = await wm.getBits();
  assert.ok(bits.gz.length < 60000, 'small: ' + bits.gz.length);
  // Speed: adds are O(log n), and a rebuild keeps the main thread free (gzip runs in the pool).
  let t0 = Date.now();
  for (let n = 0; n < 30000; n++) wm.add(order[(n * 9) % order.length]);
  assert.ok(Date.now() - t0 < 300, '30k adds took ' + (Date.now() - t0) + ' ms');
  t0 = Date.now();
  const p = wm.getBits(); // the scan is short; the gzip runs off the main thread
  const sync = Date.now() - t0;
  assert.ok(sync < 60, 'main thread held ' + sync + ' ms');
  await p;
  await sleep(50);
  assert.ok(decodeBits((await wm.getBits()).raw).lit > 4);
});

test('batch 98: at boot, Daily events from today are held back and older ones light', async () => {
  const today = Date.UTC(2026, 11, 18), now = today + 3600 * 1000;
  const events = [
    { id: 1, word: 'about', mode: 'daily', at: today - 1000 },
    { id: 2, word: 'zebra', mode: 'daily', at: today + 1000 },
    { id: 3, word: 'cabin', mode: 'multiplayer', at: today + 1000 },
  ];
  const storage = { async maxWordEventId() { return 3; }, async wordEventsPage(after) { return events.filter(e => e.id > after); } };
  const wm = createWordMap({ storage, validWords: dict.validWords, baseWordTier: dict.baseWordTier, pageDelayMs: 1, rebuildMs: 0, now: () => now });
  await wm.boot();
  const order = [...dict.validWords].sort();
  assert.deepEqual(decodeBits((await wm.getBits()).raw).litIdx.map(i => order[i]), ['about', 'cabin']);
  wm.dailyRollover();
  assert.deepEqual(decodeBits((await wm.getBits()).raw).litIdx.map(i => order[i]), ['about', 'cabin', 'zebra']);
});

// ── Server: switches off ──
test('batch 98: with every switch off, nothing new answers and old payloads are unchanged', async () => {
  for (const u of ['/daily/redpen?id=x&dev=y', '/wordmap/bits', '/wordmap/words', '/wordmap/word?i=1', '/dare/abcdefgh/info', '/me/burnt-slip']) {
    assert.equal((await get(OFF + u, { accept: 'application/json' })).status, 404, u);
  }
  assert.equal((await post(OFF + '/dare/create', { token: 'x', i: 0 })).status, 404);
  const page = await get(OFF + '/dare/abcdefgh');
  assert.equal(page.status, 404);
  assert.ok(!/Dare/.test(String(page.body).match(/<title>[^<]*/)[0]));
  // A room game: no dare offer, and the preview has no seat count.
  const { a, b, code, turn } = await duel(OFF);
  const cur = turn.currentId === a.id ? a : b;
  const over = once(a, 'stats:end', () => true, 15000);
  cur.emit('submit_word', { word: answerFor(turn.prompt) });
  await over;
  await sleep(300);
  for (const c of [a, b]) assert.ok(!c.log.some(e => e[0] === 'dare_offer'));
  const prev = await get(OFF + '/' + code);
  assert.ok(!/seats taken/.test(prev.body));
});

// ── Server: switches on ──
test('batch 98: red pen covers only the rounds a finished run reached, for the device that played it', async () => {
  const dev = 'b98-daily-' + crypto.randomUUID();
  const s = await post(ON + '/daily/start', { name: 'Pen', deviceId: dev });
  assert.ok(s.body.sessionId);
  // Before the run is finished: nothing.
  assert.equal((await get(ON + `/daily/redpen?id=${s.body.sessionId}&dev=${dev}`)).body.rows, null);
  const used = new Set();
  let prompt = s.body.prompt, idx = 0;
  const mine = [];
  for (let k = 0; k < 2; k++) {
    const w = answerFor(prompt, used); used.add(w); mine.push(w);
    const r = await post(ON + '/daily/submit', { sessionId: s.body.sessionId, promptIndex: idx, word: w });
    assert.equal(r.body.valid, true);
    prompt = r.body.prompt; idx = r.body.promptIndex;
  }
  const end = await post(ON + '/daily/submit', { sessionId: s.body.sessionId, promptIndex: idx, timeout: true });
  assert.equal(end.body.gameOver, true);
  const pen = await get(ON + `/daily/redpen?id=${s.body.sessionId}&dev=${dev}`);
  assert.equal(pen.status, 200);
  assert.equal(pen.body.rows.length, 3, 'two answered, one exploded, nothing past it');
  assert.equal(pen.body.rows[0].mine.word, mine[0]);
  assert.equal(pen.body.rows[2].mine, null);
  assert.equal(pen.body.rows[2].exploded, true);
  assert.ok(pen.body.rows[2].explodedHere >= 1);
  assert.ok(pen.body.rows[0].common && pen.body.rows[0].rarest);
  assert.equal(pen.body.rows[0].star, pen.body.rows[0].rarest.word === mine[0]);
  // The word map does not show today's Daily answers.
  const bm = decodeBits(Buffer.from(await (await fetch(ON + '/wordmap/bits')).arrayBuffer()));
  const order = [...dict.validWords].sort();
  for (const w of mine) assert.ok(!bm.litIdx.includes(order.indexOf(w)), w + ' stays dark today');
  // Leaderboard ids are public: another device gets nothing.
  assert.equal((await get(ON + `/daily/redpen?id=${s.body.sessionId}&dev=other`)).body.rows, null);
  assert.equal((await get(ON + `/daily/redpen?id=${s.body.sessionId}`)).body.rows, null);
});

test('batch 98: after a room game the player gets a dare offer, the link plays once per device, and the word stays hidden until it ends', async () => {
  const { a, b, code, turn } = await duel(ON);
  const prev0 = await get(ON + '/' + code);
  assert.match(prev0.body, /2 of 16 seats taken/);
  const cur = turn.currentId === a.id ? a : b;
  const word = answerFor(turn.prompt);
  const offer = once(cur, 'dare_offer', () => true, 15000);
  cur.emit('submit_word', { word });
  const o = await offer;
  assert.equal(o.words.length, 1);
  assert.equal(o.words[0].word, word);
  await sleep(200);
  const other = cur === a ? b : a;
  assert.ok(!other.log.some(e => e[0] === 'dare_offer'), 'the player with no words gets none');
  const made = await post(ON + '/dare/create', { token: o.token, i: 0 });
  assert.equal(made.status, 200);
  const id = made.body.id;
  const page = await get(ON + '/dare/' + id);
  assert.match(page.body, new RegExp(`Dare: prompt ${turn.prompt.toUpperCase()}, an? ${word.length}-letter`));
  assert.ok(!page.body.toLowerCase().includes('"' + word + '"'));
  const info = await get(ON + `/dare/${id}/info?dev=d1`);
  assert.equal(info.body.state, 'new');
  assert.equal(info.body.fuseMs, 5000);
  assert.ok(!JSON.stringify(info.body).includes(word));
  const st = await post(ON + `/dare/${id}/start`, { dev: 'd1' });
  assert.equal(st.body.state, 'live');
  const mineWord = answerFor(turn.prompt, new Set([word]));
  const ans = await post(ON + `/dare/${id}/answer`, { dev: 'd1', word: mineWord });
  assert.equal(ans.body.state, 'done');
  assert.equal(ans.body.dare.word, word);
  assert.equal(ans.body.you.word, mineWord);
  assert.equal((await post(ON + `/dare/${id}/start`, { dev: 'd1' })).body.you.word, mineWord, 'one attempt per device');
  // A timeout is an explosion.
  await post(ON + `/dare/${id}/start`, { dev: 'd2' });
  assert.deepEqual((await post(ON + `/dare/${id}/answer`, { dev: 'd2', timeout: true })).body.you, { exploded: true });
  assert.equal((await post(ON + `/dare/${id}/start`, {})).status, 400, 'a device id is required');
  // The word map lit the accepted word (memory backend, live updates only).
  const bitsR = await fetch(ON + '/wordmap/bits');
  const etag = bitsR.headers.get('etag');
  const bm = decodeBits(Buffer.from(await bitsR.arrayBuffer()));
  const order = [...dict.validWords].sort();
  assert.ok(bm.litIdx.map(i => order[i]).includes(word));
  assert.equal((await fetch(ON + '/wordmap/bits', { headers: { 'if-none-match': etag } })).status, 304);
  const look = await get(ON + '/wordmap/word?i=' + order.indexOf(word));
  assert.equal(look.body.word, word);
  assert.ok(look.body.count >= 1);
  const wl = await fetch(ON + '/wordmap/words');
  assert.equal(wl.headers.get('content-encoding'), 'gzip');
  assert.equal((await get(ON + '/wordmap')).status, 200);
});

// ── Database: burnt slips, dare storage, word map boot ──
const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the batch 98 database tests';
const SECRET = 'b98-secret';
const b64 = x => Buffer.from(x).toString('base64url');
function cookie(uid) {
  const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return 'bp_session=' + b64(p) + '.' + b64(crypto.createHmac('sha256', SECRET).update(p).digest());
}
test('batch 98 (db): the last unfinished word is kept per account, only for its owner; dares and the word map survive a restart', { skip }, async () => {
  const { Client } = require('pg');
  const db = new Client(DB); await db.connect();
  try {
    const url = await boot(3982, ALL, { DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' });
    await db.query(`INSERT INTO accounts (id, provider, provider_id, display_name) VALUES (1, 'test', 'b98-admin', 'Admin') ON CONFLICT (id) DO NOTHING`);
    await db.query(`SELECT setval(pg_get_serial_sequence('accounts', 'id'), GREATEST((SELECT MAX(id) FROM accounts), 1))`);
    const ids = [];
    for (const n of ['b98a', 'b98b']) ids.push(Number((await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, $2) RETURNING id`, [n + crypto.randomUUID(), n])).rows[0].id));
    const { a, b, turn } = await duel(url, [{ cookie: cookie(ids[0]) }, { cookie: cookie(ids[1]) }]);
    const first = turn.currentId === a.id ? a : b;
    const cur = first === a ? b : a; // answers nothing: its fuse runs out mid-word
    const curUid = cur === a ? ids[0] : ids[1];
    const next = once(a, 'turn_start', t => t.currentId === cur.id);
    first.emit('submit_word', { word: answerFor(turn.prompt) });
    const t2 = await next;
    cur.emit('typing', { text: 'qu1xo!' });
    await once(a, 'stats:end', () => true, 15000);
    let slip = null;
    for (let i = 0; i < 30 && !slip; i++) { await sleep(100); slip = (await db.query(`SELECT * FROM burnt_slips WHERE user_id = $1`, [curUid])).rows[0]; }
    assert.ok(slip, 'saved');
    assert.equal(slip.text, 'quxo');
    assert.equal(slip.prompt, t2.prompt);
    const mine = await get(url + '/me/burnt-slip', { cookie: cookie(curUid) });
    assert.equal(mine.body.slip.text, 'quxo');
    const otherUid = cur === a ? ids[1] : ids[0];
    assert.equal((await get(url + '/me/burnt-slip', { cookie: cookie(otherUid) })).body.slip, null, 'only your own');
    assert.equal((await get(url + '/me/burnt-slip', { accept: 'application/json' })).status, 404, 'signed out');
    await db.query(`DELETE FROM burnt_slips WHERE user_id = ANY($1)`, [ids]);

    // Dare rows round trip through postgres.
    process.env.DATABASE_URL = DB;
    delete require.cache[require.resolve('../storage.js')];
    const pg = require('../storage.js');
    delete process.env.DATABASE_URL;
    await pg.init();
    const did = 'b98' + crypto.randomBytes(3).toString('hex').slice(0, 5);
    await pg.createDare({ id: did, prompt: 'ab', word: 'absorbable', tier: 'EPIC', points: 30, fuseMs: 8000, creatorId: null, creatorName: 'Mango' });
    assert.equal((await pg.getDare(did)).word, 'absorbable');
    const s1 = await pg.startDarePlay(did, 'k1', null);
    assert.equal(s1.created, true);
    const s2 = await pg.startDarePlay(did, 'k1', null);
    assert.equal(s2.created, false);
    assert.equal(s2.finished, false);
    await pg.finishDarePlay(did, 'k1', { word: 'about', tier: 'COMMON', points: 5, exploded: false });
    await pg.finishDarePlay(did, 'k1', { exploded: true }); // a second finish never overwrites
    const done = await pg.getDarePlay(did, 'k1');
    assert.equal(done.finished, true);
    assert.equal(done.word, 'about');
    await pg.saveBurntSlip(ids[0], { text: 'abc', prompt: 'ab', at: Date.now() });
    await pg.saveBurntSlip(ids[0], { text: 'xyz', prompt: 'yz', at: Date.now() });
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM burnt_slips WHERE user_id = $1`, [ids[0]])).rows[0].n, 1);
    assert.equal((await pg.getBurntSlip(ids[0])).text, 'xyz');
    const maxId = await pg.maxWordEventId();
    assert.ok(maxId >= 1, 'the game wrote word events');
    const page = await pg.wordEventsPage(0, 5);
    assert.ok(page.length >= 1 && page[0].id > 0 && typeof page[0].word === 'string' && page[0].mode && page[0].at > 0);
    await db.query(`DELETE FROM burnt_slips WHERE user_id = ANY($1)`, [ids]);
    // With the switch off for the player, unsent typing is not kept at all.
    {
      const url3 = await boot(3984, ALL.replace('burnt_slip=on', 'burnt_slip=off'), { DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' });
      const g = await duel(url3, [{ cookie: cookie(ids[0]) }, { cookie: cookie(ids[1]) }]);
      const f = g.turn.currentId === g.a.id ? g.a : g.b;
      const typer = f === g.a ? g.b : g.a;
      const nx = once(g.a, 'turn_start', t => t.currentId === typer.id);
      f.emit('submit_word', { word: answerFor(g.turn.prompt) });
      await nx;
      typer.emit('typing', { text: 'secretword' });
      await once(g.a, 'stats:end', () => true, 15000);
      await sleep(600);
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM burnt_slips WHERE user_id = ANY($1)`, [ids])).rows[0].n, 0);
    }
    await db.query(`DELETE FROM dare_plays WHERE dare_id = $1`, [did]);
    await db.query(`DELETE FROM dares WHERE id = $1`, [did]);
    await db.query(`DELETE FROM burnt_slips WHERE user_id = ANY($1)`, [ids]);
    await pg.close();
    // A restarted server builds the map from word_events at boot.
    const url2 = await boot(3983, ALL, { DATABASE_URL: DB, SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' });
    let bm = null;
    for (let i = 0; i < 50; i++) { await sleep(100); bm = decodeBits(Buffer.from(await (await fetch(url2 + '/wordmap/bits')).arrayBuffer())); if (bm.complete) break; }
    assert.equal(bm.complete, true);
    assert.ok(bm.lit >= 1);
  } finally { await db.end(); }
});
