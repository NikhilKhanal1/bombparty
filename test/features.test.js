// Batch 90: preview switch. The guest view runs with no database; admin views need TEST_DATABASE_URL (sign-in needs Postgres).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');

const PORT = 8600 + Math.floor(Math.random() * 300);
const URL = 'http://localhost:' + PORT;
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }
const get = async (u, uid) => { const r = await fetch(URL + u, { headers: uid ? { cookie: cookie(uid) } : {} }); return { status: r.status, body: await r.json().catch(() => null) }; };
const post = async (u, uid, body) => { const r = await fetch(URL + u, { method: 'POST', headers: { 'content-type': 'application/json', ...(uid ? { cookie: cookie(uid) } : {}) }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
let server;
const skip = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL || '', SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_FEATURES: 'nuke=preview,the_well=on,bogus=on,right_there=sideways' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

test('features: a guest sees only what is on for everyone', async () => {
  assert.deepEqual((await get('/features')).body.features, { the_well: true });
});

test('features: preview is for admins only', { skip }, async () => {
  assert.deepEqual((await get('/features', 2)).body.features, { the_well: true });
  assert.deepEqual((await get('/features', 1)).body.features, { nuke: true, the_well: true });
});

test('features: only an admin can read or change states; bad input is refused', { skip }, async () => {
  assert.equal((await get('/admin/api/features')).status, 401);
  assert.equal((await get('/admin/api/features', 2)).status, 403);
  assert.equal((await post('/admin/api/feature', 2, { name: 'nuke', state: 'on' })).status, 403);
  assert.equal((await post('/admin/api/feature', 1, { name: 'nope', state: 'on' })).status, 400);
  assert.equal((await post('/admin/api/feature', 1, { name: 'nuke', state: 'maybe' })).status, 400);
  const list = (await get('/admin/api/features', 1)).body.features;
  assert.equal(list.find(f => f.name === 'nuke').state, 'preview');
  assert.equal(list.find(f => f.name === 'right_there').state, 'off');
});

test('features: a change reaches connected players at once, each with their own view', { skip }, async () => {
  const guest = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  const admin = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { cookie: cookie(1) } });
  const first = s => new Promise(r => s.once('features', r));
  const [g0, a0] = await Promise.all([first(guest), first(admin)]);
  assert.deepEqual(g0, { the_well: true });
  assert.deepEqual(a0, { nuke: true, the_well: true });
  const gNext = first(guest), aNext = first(admin);
  assert.equal((await post('/admin/api/feature', 1, { name: 'right_there', state: 'preview' })).status, 200);
  assert.deepEqual(await gNext, { the_well: true });
  assert.deepEqual(await aNext, { nuke: true, the_well: true, right_there: true });
  const gOn = first(guest);
  await post('/admin/api/feature', 1, { name: 'right_there', state: 'on' });
  assert.deepEqual(await gOn, { the_well: true, right_there: true });
  await post('/admin/api/feature', 1, { name: 'right_there', state: 'off' });
  await post('/admin/api/feature', 1, { name: 'nuke', state: 'preview' });
  guest.close(); admin.close();
});
