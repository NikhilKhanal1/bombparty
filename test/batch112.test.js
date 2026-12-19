// Batch 112: the last three Honk Words families (crash, whoosh, roar) get
// recordings, so Foley Artist now asks for all 38. An account that earned it
// before keeps it; an account that had the old 35 needs the three new ones.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOUNDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'honk-sounds.json'), 'utf8'));
const { HONK_LEVEL } = require(path.join(ROOT, 'public', 'honk-sounds.js'));
const honkMod = require(path.join(ROOT, 'honk.js'));
const ST = require(path.join(ROOT, 'secret-trophies.js'));
const LAST = ['crash', 'whoosh', 'roar'];

const PORT = 9900 + Math.floor(Math.random() * 90);
const URL = 'http://localhost:' + PORT;
let server;
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', SESSION_SECRET: 'testsecret', BP_FEATURES: '' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

test('the last three families have words, a level and credits data', () => {
  for (const f of LAST) {
    assert.ok(honkMod.FAMILIES[f] && honkMod.FAMILIES[f].length, f + ' words');
    assert.ok(HONK_LEVEL[f] > 0 && HONK_LEVEL[f] <= 1, f + ' level');
    assert.equal(SOUNDS[f].license, 'CC0');
    assert.match(SOUNDS[f].source_url, /^https:\/\/opengameart\.org\/content\//);
  }
  assert.ok(SOUNDS.crash.edit, 'the layered crash says how it was built');
  assert.equal(Object.keys(HONK_LEVEL).length, 38);
  assert.deepEqual(ST.HONK_RECORDED.slice().sort(), Object.keys(honkMod.FAMILIES).sort());
});

for (const fam of LAST) {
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

test('/credits names the OpenGameArt sources for the new clips', async () => {
  const body = await (await fetch(URL + '/credits')).text();
  for (const f of LAST) {
    assert.ok(body.includes('href="' + SOUNDS[f].source_url + '"'), f + ' source');
    assert.ok(body.includes(SOUNDS[f].author), f + ' author');
  }
  assert.ok(!/[\u2013\u2014]/.test(body));
});

function fakeStore() {
  return {
    name: 'postgres', rows: new Map(), fams: new Map(), writes: 0,
    async secretAward(uid, id) { const k = uid + ':' + id; if (this.rows.has(k)) return false; this.rows.set(k, new Date()); return true; },
    async secretWordIsNew() { return false; },
    async secretAccountName() { return null; },
    async honkFamilyAdd(uid, fam) { this.writes += 1; const s = this.fams.get(uid) || new Set(); this.fams.set(uid, s.add(fam)); return [...s]; },
  };
}
const FOLEY = ST.DEFS.find(d => d.key === 'foley_artist').id;
function mkGame() {
  const seats = [{ u: 1, d: 'a' }, { u: 2, d: 'b' }];
  const players = seats.map((s, i) => ({ id: 'sock' + i, name: 'P' + i, userId: s.u, deviceId: s.d, lives: 3, stats: { words: [], livesLost: 0 } }));
  return { mode: 'classic', gameId: 'g' + Math.random(), players, seatIds: players.map(p => ({ u: p.userId, d: p.deviceId })),
    usedWords: new Set(), round: 0, currentIndex: 0, turnAttempts: 0, prompt: 'o', effTimer: 10, phase: 'round', roundSubs: new Map() };
}
function land(S, game, p, word) { game.usedWords.add(word); p.stats.words.push({ word }); S.accepted(game, p, word, 3000); }
const OLD35 = Object.keys(HONK_LEVEL).filter(f => !LAST.includes(f));

test('Foley Artist: the old 35 are no longer enough; the three new ones finish it', async () => {
  const store = fakeStore();
  const S = ST.createSecrets({ storage: store, log: () => {}, retryMs: 5 });
  store.fams.set(1, new Set(OLD35.slice(1))); // stored by an earlier boot
  const g = mkGame(); S.gameStart(g);
  land(S, g, g.players[0], honkMod.FAMILIES[OLD35[0]][0]);
  await S._idle();
  assert.equal(store.fams.get(1).size, 35);
  assert.equal(store.rows.has('1:' + FOLEY), false, '35 of 38');
  for (const f of LAST) land(S, g, g.players[0], honkMod.FAMILIES[f][0]);
  await S._idle();
  assert.equal(store.rows.has('1:' + FOLEY), true);
});

test('Foley Artist earned under the old set stays earned', async () => {
  const store = fakeStore();
  store.rows.set('2:' + FOLEY, new Date('2026-12-17'));
  store.fams.set(2, new Set(OLD35));
  const S = ST.createSecrets({ storage: store, log: () => {}, retryMs: 5 });
  const g = mkGame(); S.gameStart(g);
  land(S, g, g.players[1], 'moo');
  await S._idle();
  assert.equal(store.rows.has('2:' + FOLEY), true);
  assert.equal(store.rows.get('2:' + FOLEY).toISOString().slice(0, 10), '2026-12-17', 'the original award is untouched');
  const src = fs.readFileSync(path.join(ROOT, 'storage.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'secret-trophies.js'), 'utf8');
  assert.ok(!/DELETE\s+FROM\s+trophies/i.test(src), 'nothing removes an earned trophy');
});
