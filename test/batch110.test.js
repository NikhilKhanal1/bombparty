// Batch 110: every picked Honk Words family plays its recording, and two
// secret trophies collect them: Old MacDonald (every animal sound) and Foley
// Artist (every sound the game has a recording for).
// Part 1 always runs (files, credits, the tracker with a fake store). Part 2
// needs Postgres (skipped without TEST_DATABASE_URL): the real storage method.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOUNDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'honk-sounds.json'), 'utf8'));
const { HONK_LEVEL, HONK_ANIMALS } = require(path.join(ROOT, 'public', 'honk-sounds.js'));
const honkMod = require(path.join(ROOT, 'honk.js'));
const ST = require(path.join(ROOT, 'secret-trophies.js'));
const NEW = ['boing', 'splash', 'pop', 'zap', 'bang', 'boom', 'ding', 'gong', 'click', 'clang', 'thud', 'beep', 'drip', 'crunch',
  'drum', 'bell', 'horn', 'pluck', 'flute', 'kazoo', 'piano'];

const PORT = 9700 + Math.floor(Math.random() * 200);
const URL = 'http://localhost:' + PORT;
let server;
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', SESSION_SECRET: 'testsecret', BP_FEATURES: '' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

// ── Files and the shared list ────────────────────────────────────────────────

test('one list: recorded families = clips on disk = credits data, all real server families', () => {
  const disk = fs.readdirSync(path.join(ROOT, 'public', 'sfx', 'honk')).filter(f => f.endsWith('.ogg')).map(f => f.slice(0, -4)).sort();
  assert.deepEqual(Object.keys(HONK_LEVEL).sort(), disk);
  assert.deepEqual(Object.keys(SOUNDS).sort(), disk);
  assert.equal(disk.length, 35);
  for (const f of NEW) assert.ok(HONK_LEVEL[f] > 0 && HONK_LEVEL[f] <= 1, f);
  for (const f of disk) {
    assert.ok(honkMod.FAMILIES[f] && honkMod.FAMILIES[f].length, f + ' has words on the server');
    assert.ok(fs.existsSync(path.join(ROOT, 'public', 'sfx', 'honk', f + '.mp3')), f + '.mp3');
  }
  for (const f of ['crash', 'whoosh', 'roar']) assert.equal(HONK_LEVEL[f], undefined, f + ' stays silent');
  assert.deepEqual(ST.HONK_RECORDED.sort(), disk);
  assert.equal(HONK_ANIMALS.length, 14);
  for (const f of HONK_ANIMALS) assert.ok(HONK_LEVEL[f], f);
});

test('the client loads the shared list before the app and fetches every family from it', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const tag = html.indexOf('<script src="/honk-sounds.js"></script>');
  assert.ok(tag > 0 && tag < html.indexOf('const HONK_LEVEL = window.BP_HONK_LEVEL'));
  assert.ok(!/const HONK_LEVEL = \{/.test(html), 'no second copy of the list');
});

for (const fam of NEW) {
  test('GET /sfx/honk/' + fam + ' serves audio (ogg and mp3)', async () => {
    for (const ext of ['ogg', 'mp3']) {
      const r = await fetch(URL + '/sfx/honk/' + fam + '.' + ext);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /^audio\//);
      const n = (await r.arrayBuffer()).byteLength;
      assert.ok(n > 1000 && n < 100000, fam + '.' + ext + ' is ' + n + ' bytes');
    }
  });
}

test('GET /honk-sounds.js serves the list as a script', async () => {
  const r = await fetch(URL + '/honk-sounds.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /javascript/);
  const win = {};
  new Function('window', (await r.text()).replace(/\}\)\(this\);\s*$/, '})(window);'))(win);
  assert.deepEqual(Object.keys(win.BP_HONK_LEVEL).sort(), Object.keys(HONK_LEVEL).sort());
});

test('/credits lists every CC BY and CC BY-SA clip with title, author, licence link and source', async () => {
  const body = await (await fetch(URL + '/credits')).text();
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
  const attributed = Object.entries(SOUNDS).filter(([, v]) => /^CC BY/.test(v.license));
  assert.equal(attributed.length, 13);
  for (const [fam, v] of attributed) {
    assert.ok(v.license_url, fam + ' has a licence link');
    for (const s of [v.name, v.title, v.author]) assert.ok(body.includes(esc(s)), fam + ': ' + s);
    assert.ok(body.includes('href="' + v.license_url + '"'), fam + ' licence link');
    assert.ok(body.includes('href="' + esc(v.source_url) + '"'), fam + ' source');
  }
  for (const f of ['boing', 'kazoo', 'piano', 'splash', 'clang', 'crunch']) assert.ok(attributed.some(([k]) => k === f), f);
  assert.equal((body.match(/<tr>/g) || []).length, attributed.length + 1, 'one row per attributed clip');
  assert.ok(!/[\u2013\u2014]/.test(body));
});

// ── The tracker ──────────────────────────────────────────────────────────────

function fakeStore() {
  return {
    name: 'postgres', rows: new Map(), fams: new Map(), writes: 0,
    async secretAward(uid, id) { const k = uid + ':' + id; if (this.rows.has(k)) return false; this.rows.set(k, new Date()); return true; },
    async secretWordIsNew() { return false; },
    async secretAccountName() { return null; },
    async honkFamilyAdd(uid, fam) { this.writes += 1; const s = this.fams.get(uid) || new Set(); this.fams.set(uid, s.add(fam)); return [...s]; },
  };
}
const idOf = key => ST.DEFS.find(d => d.key === key).id;
function setup() {
  const store = fakeStore();
  const S = ST.createSecrets({ storage: store, log: () => {}, retryMs: 5 });
  return { S, store, has: (uid, key) => store.rows.has(uid + ':' + idOf(key)) };
}
function mkGame(mode = 'classic') {
  const seats = [{ u: 1, d: 'a' }, { u: 2, d: 'b' }, { u: null, d: 'c' }];
  const players = seats.map((s, i) => ({ id: 'sock' + i, name: 'P' + i, userId: s.u, deviceId: s.d, lives: 3, stats: { words: [], livesLost: 0 } }));
  return { mode, gameId: 'g' + Math.random(), players, seatIds: players.map(p => ({ u: p.userId, d: p.deviceId })),
    usedWords: new Set(), round: 0, currentIndex: 0, turnAttempts: 0, prompt: 'o', effTimer: 10, phase: 'round', roundSubs: new Map() };
}
const firstWord = fam => honkMod.FAMILIES[fam][0];
function land(S, game, p, word) { game.usedWords.add(word); p.stats.words.push({ word }); if (game.mode === 'scramble') game.roundSubs.set(p.id, { word }); S.accepted(game, p, word, 3000); }

test('Old MacDonald: a word for each of the 14 animal sounds, across games and modes', async () => {
  const { S, store, has } = setup();
  const g1 = mkGame('classic'); S.gameStart(g1);
  HONK_ANIMALS.slice(0, 7).forEach(f => land(S, g1, g1.players[0], firstWord(f)));
  land(S, g1, g1.players[0], 'moos'); // same family again
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), false);
  const g2 = mkGame('scramble'); S.gameStart(g2);
  HONK_ANIMALS.slice(7, 13).forEach(f => land(S, g2, g2.players[0], firstWord(f)));
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), false, '13 of 14');
  land(S, g2, g2.players[1], firstWord(HONK_ANIMALS[13])); // someone else's word does not count for account 1
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), false);
  land(S, g2, g2.players[0], honkMod.FAMILIES[HONK_ANIMALS[13]].slice(-1)[0]);
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), true);
  assert.equal(has(1, 'foley_artist'), false);
  assert.equal(store.writes, 15, 'one write per new family per account, nothing for a repeat');
  assert.deepEqual([...store.fams.get(1)].sort(), [...HONK_ANIMALS].sort());
});

test('Foley Artist: a word for every recorded family; silent families are not needed', async () => {
  const { S, store, has } = setup();
  const g = mkGame(); S.gameStart(g);
  for (const f of ['crash', 'whoosh', 'roar']) land(S, g, g.players[0], firstWord(f));
  const all = Object.keys(HONK_LEVEL);
  all.slice(0, -1).forEach(f => land(S, g, g.players[0], firstWord(f)));
  await S._idle();
  assert.equal(has(1, 'foley_artist'), false);
  assert.equal(has(1, 'old_macdonald'), true);
  land(S, g, g.players[0], firstWord(all[all.length - 1]));
  await S._idle();
  assert.equal(has(1, 'foley_artist'), true);
  assert.ok(store.fams.get(1).has('roar'), 'silent families are stored too, they just are not asked for');
});

test('families stored before (another process, an earlier boot) count toward the set', async () => {
  const { S, store, has } = setup();
  store.fams.set(1, new Set(HONK_ANIMALS.slice(1)));
  const g = mkGame(); S.gameStart(g);
  land(S, g, g.players[0], 'moo');
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), true);
});

test('a family counts when the room rate limit kept its honk quiet', async () => {
  const { S, store, has } = setup();
  const sent = [];
  const sock = { id: 's1', data: { uid: 9 }, emit: (ev, p) => sent.push(p.family) };
  const io = { sockets: { adapter: { rooms: new Map([['ROOM', new Set(['s1'])]]) }, sockets: new Map([['s1', sock]]) } };
  const H = honkMod.createHonk({ io, featureOn: () => true, now: () => 1000 }); // the clock never moves: one honk, then the gap holds
  const room = {};
  const g = mkGame(); S.gameStart(g);
  for (const f of HONK_ANIMALS) {
    const w = firstWord(f);
    land(S, g, g.players[0], w);
    H.onTurnPassed({ code: 'ROOM', room, word: w, currentId: 'other' });
  }
  assert.deepEqual(sent, ['moo'], 'only the first honk played');
  await S._idle();
  assert.equal(store.fams.get(1).size, 14);
  assert.equal(has(1, 'old_macdonald'), true);
});

test('guests get nothing, and nothing is written for them', async () => {
  const { S, store } = setup();
  const g = mkGame(); S.gameStart(g);
  for (const f of Object.keys(HONK_LEVEL)) land(S, g, g.players[2], firstWord(f));
  await S._idle();
  assert.equal(store.writes, 0);
  assert.equal(store.rows.size, 0);
});

test('a failed write is retried, then forgotten so a later word tries again', async () => {
  const { S, store, has } = setup();
  let fail = true;
  const real = store.honkFamilyAdd.bind(store);
  store.honkFamilyAdd = async (u, f) => { if (fail) throw new Error('db down'); return real(u, f); };
  const g = mkGame(); S.gameStart(g);
  land(S, g, g.players[0], 'moo');
  await S._idle(); await new Promise(r => setTimeout(r, 60)); await S._idle();
  assert.equal(store.fams.size, 0);
  fail = false;
  HONK_ANIMALS.forEach(f => land(S, g, g.players[0], firstWord(f)));
  await S._idle();
  assert.equal(has(1, 'old_macdonald'), true);
});

test('the two new trophies: copy and icons', () => {
  const om = ST.DEFS.find(d => d.key === 'old_macdonald'), fa = ST.DEFS.find(d => d.key === 'foley_artist');
  assert.deepEqual([om.id, om.name, om.note, om.how], ['s24', 'Old MacDonald', 'E-I-E-I-O', 'Played a word for every animal sound.']);
  assert.deepEqual([fa.id, fa.name, fa.note, fa.how], ['s25', 'Foley Artist', 'Sound check.', 'Played a word for every sound in the game.']);
});

test('memory backend keeps honk families', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  delete require.cache[require.resolve('../storage')];
  const storage = require('../storage');
  try {
    assert.equal(storage.name, 'memory');
    await storage.honkFamilyAdd(5, 'moo');
    assert.deepEqual((await storage.honkFamilyAdd(5, 'oink')).sort(), ['moo', 'oink']);
    assert.deepEqual(await storage.honkFamilyAdd(5, 'moo'), ['moo', 'oink']);
  } finally {
    delete require.cache[require.resolve('../storage')];
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});

// ── Part 2: Postgres ─────────────────────────────────────────────────────────
const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the database tests';

test('postgres: honkFamilyAdd is idempotent, returns the full set, and drives the awards', { skip }, async () => {
  process.env.DATABASE_URL = DB;
  delete require.cache[require.resolve('../storage')];
  const storage = require('../storage');
  await storage.init();
  const { Pool } = require('pg');
  const db = new Pool({ connectionString: DB, max: 1 });
  try {
    const r = await db.query(`INSERT INTO accounts (provider, provider_id, display_name) VALUES ('test', $1, 'Honk') RETURNING id`, ['b110-' + Date.now()]);
    const uid = Number(r.rows[0].id);
    assert.deepEqual(await storage.honkFamilyAdd(uid, 'moo'), ['moo']);
    assert.deepEqual((await storage.honkFamilyAdd(uid, 'oink')).sort(), ['moo', 'oink']);
    assert.deepEqual((await storage.honkFamilyAdd(uid, 'moo')).sort(), ['moo', 'oink']);
    const S = ST.createSecrets({ storage, log: () => {} });
    const g = mkGame(); g.players[0].userId = uid; g.seatIds[0].u = uid; S.gameStart(g);
    for (const f of Object.keys(HONK_LEVEL)) land(S, g, g.players[0], firstWord(f));
    await S._idle();
    const t = (await db.query(`SELECT trophy_id FROM trophies WHERE identity_key = $1 ORDER BY trophy_id`, ['u:' + uid])).rows.map(x => x.trophy_id);
    assert.ok(t.includes('s24') && t.includes('s25'), JSON.stringify(t));
    const n = (await db.query(`SELECT COUNT(*)::int AS n FROM honk_families WHERE user_id = $1`, [uid])).rows[0].n;
    assert.equal(n, 35);
  } finally {
    await db.end();
    await storage.close();
    delete require.cache[require.resolve('../storage')];
  }
});
