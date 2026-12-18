// Batch 105: Recorded sounds. The real_sounds switch exists and starts off, and the
// recorded files are served with audio content types.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = 9100 + Math.floor(Math.random() * 300);
const URL = 'http://localhost:' + PORT;
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }
const skip = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
let server;
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL || '', SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_FEATURES: '' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

test('real_sounds is registered in FEATURE_DEFS as a normal preview switch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const line = src.split('\n').find(l => /name: 'real_sounds'/.test(l));
  assert.ok(line, 'real_sounds entry missing');
  assert.match(line, /label: 'Recorded sounds'/);
  assert.doesNotMatch(line, /day: true/); // off/preview/on like the others, not a day switch
});

test('real_sounds is off by default: guests do not get it', async () => {
  const r = await fetch(URL + '/features');
  const body = await r.json();
  assert.equal(body.features.real_sounds, undefined);
});

test('real_sounds starts off in the admin list', { skip }, async () => {
  const r = await fetch(URL + '/admin/api/features', { headers: { cookie: cookie(1) } });
  assert.equal(r.status, 200);
  const f = (await r.json()).features.find(x => x.name === 'real_sounds');
  assert.ok(f);
  assert.equal(f.state, 'off');
});

for (const name of ['button', 'word-ok', 'word-bad']) {
  test('GET /sfx/' + name + '.ogg and .mp3 serve audio', async () => {
    for (const ext of ['ogg', 'mp3']) {
      const r = await fetch(URL + '/sfx/' + name + '.' + ext);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /^audio\//);
      assert.ok((await r.arrayBuffer()).byteLength > 500);
    }
  });
}
