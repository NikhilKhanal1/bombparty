// Batch 108: Honk Words plays recorded clips. Every picked family has its
// ogg and mp3 served, the client plays exactly the recorded families (no synth),
// and /credits lists every clip that needs attribution.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOUNDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'honk-sounds.json'), 'utf8'));
const honkMod = require(path.join(ROOT, 'honk.js'));
const PORT = 9400 + Math.floor(Math.random() * 300);
const URL = 'http://localhost:' + PORT;
let server;
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL || '', SESSION_SECRET: 'testsecret', BP_FEATURES: '' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

const attributed = Object.entries(SOUNDS).filter(([, v]) => !/^(Public domain|CC0)$/.test(v.license));

test('the picked families are real honk families', () => {
  assert.ok(Object.keys(SOUNDS).length >= 14);
  for (const fam of Object.keys(SOUNDS)) assert.ok(honkMod.FAMILIES[fam], fam);
});

for (const fam of Object.keys(SOUNDS)) {
  test('GET /sfx/honk/' + fam + '.ogg and .mp3 serve audio', async () => {
    for (const ext of ['ogg', 'mp3']) {
      const r = await fetch(URL + '/sfx/honk/' + fam + '.' + ext);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /^audio\//);
      const n = (await r.arrayBuffer()).byteLength;
      assert.ok(n > 1000 && n < 100000, fam + '.' + ext + ' is ' + n + ' bytes');
    }
  });
}

test('the client plays exactly the recorded families and has no honk synth left', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // Batch 110: the list lives in public/honk-sounds.js, shared with the server.
  assert.ok(html.includes('const HONK_LEVEL = window.BP_HONK_LEVEL'));
  const fams = Object.keys(require(path.join(ROOT, 'public', 'honk-sounds.js')).HONK_LEVEL).sort();
  assert.deepEqual(fams, Object.keys(SOUNDS).sort());
  assert.ok(!html.includes('const HONK = {'), 'old synth recipes removed');
  const on = html.slice(html.indexOf("socket.on('honk'"), html.indexOf('BP.honkFamilies'));
  assert.match(on, /BP\.feature\('honk_words'\)/);
  assert.match(on, /fuseBurning\(\)/);
  assert.match(on, /HONK_LEVEL\[p\.family\]/); // families without a recording play nothing
});

test('/credits serves the attribution page with every attributed author, licence and source', async () => {
  const r = await fetch(URL + '/credits');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /text\/html/);
  const body = await r.text();
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
  assert.ok(attributed.length > 0);
  for (const [fam, v] of attributed) {
    assert.ok(body.includes(esc(v.author)), fam + ' author ' + v.author);
    assert.ok(body.includes(v.license_url), fam + ' licence link');
    assert.ok(body.includes(esc(v.source_url)), fam + ' source link');
  }
  assert.match(body, /Kenney/);
  assert.match(body, /CC0/);
  assert.ok(!/[\u2013\u2014]/.test(body), 'no em or en dashes');
});

test('the Sound credits link shows only with honk_words or real_sounds', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const at = html.indexOf("cr.textContent = 'Sound credits'");
  assert.ok(at > 0);
  const guard = html.slice(html.lastIndexOf('if (', at), at);
  assert.match(guard, /BP\.feature\('honk_words'\) \|\| BP\.feature\('real_sounds'\)/);
  assert.match(html.slice(at - 400, at), /href = '\/credits'/);
});
