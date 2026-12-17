// Batch 83: first-game tutorial endpoints. The word check and the event
// counter work with or without a database; the "rows are stored" test needs
// Postgres and only runs when TEST_DATABASE_URL is set (never the live one).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

const DB = process.env.TEST_DATABASE_URL;
const skipDb = DB ? false : 'set TEST_DATABASE_URL to run the stored-events test';
const ROOT = path.join(__dirname, '..');
const PORT = 5400 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
const RUN = crypto.randomBytes(6).toString('hex');
let server, db;

before(async () => {
  const env = { ...process.env, PORT: String(PORT), SESSION_SECRET: 'tutorial-test-secret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y' };
  if (DB) env.DATABASE_URL = DB; else delete env.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 30000);
    const on = d => { server.log += d; if (server.log.includes('persistence:')) { clearTimeout(t); resolve(); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
  if (DB) { const { Client } = require('pg'); db = new Client(DB); await db.connect(); }
});
after(async () => {
  if (db) {
    await db.query(`DELETE FROM tutorial_events WHERE device_id LIKE $1`, ['tut-' + RUN + '%']).catch(() => {});
    await db.end();
  }
  if (server) server.kill();
});

async function post(u, body) {
  const r = await fetch(URL + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const dev = n => 'tut-' + RUN + '-' + n;

test('tutorial check: real words pass with a tier and points, everything else explains itself', async () => {
  const good = await post('/tutorial/check', { step: 0, word: '  Water ', deviceId: dev('a') });
  assert.equal(good.status, 200);
  assert.equal(good.body.valid, true);
  assert.equal(good.body.word, 'water');
  assert.ok(['COMMON', 'UNCOMMON', 'RARE', 'EPIC', 'LEGENDARY'].includes(good.body.tier));
  assert.ok(Number.isInteger(good.body.points) && good.body.points > 0);

  const noPrompt = await post('/tutorial/check', { step: 0, word: 'dog', deviceId: dev('a') });
  assert.equal(noPrompt.body.valid, false);
  assert.match(noPrompt.body.reason, /must contain "at"/);
  const notWord = await post('/tutorial/check', { step: 0, word: 'xqzat', deviceId: dev('a') });
  assert.equal(notWord.body.valid, false);
  assert.match(notWord.body.reason, /not in the dictionary/);
  assert.equal((await post('/tutorial/check', { step: 0, word: 'c@t', deviceId: dev('a') })).body.valid, false);

  // Step 1 uses its own fixed prompt; the client cannot choose a prompt.
  assert.equal((await post('/tutorial/check', { step: 1, word: 'water', deviceId: dev('a') })).body.valid, false);
  assert.equal((await post('/tutorial/check', { step: 1, word: 'singing', prompt: 'zz', deviceId: dev('a') })).body.valid, true);
});

test('tutorial check: bad input is refused', async () => {
  assert.equal((await post('/tutorial/check', { step: 2, word: 'cat' })).status, 400);
  assert.equal((await post('/tutorial/check', { step: -1, word: 'cat' })).status, 400);
  assert.equal((await post('/tutorial/check', { step: '0; drop', word: 'cat' })).status, 400);
  assert.equal((await post('/tutorial/check', { step: '0', word: 'cat' })).status, 400); // a number, not a numeric string
  assert.equal((await post('/tutorial/check', { step: [0], word: 'cat' })).status, 400);
  assert.equal((await post('/tutorial/check', { step: 0.5, word: 'cat' })).status, 400);
  assert.equal((await post('/tutorial/check', { step: 0, word: { a: 1 } })).status, 400);
  assert.equal((await post('/tutorial/check', { step: 0, word: 'a'.repeat(46) })).status, 400);
  assert.equal((await post('/tutorial/check', {})).status, 400);
});

test('tutorial check: one device cannot hammer the dictionary', async () => {
  let limited = 0;
  for (let i = 0; i < 45; i++) if ((await post('/tutorial/check', { step: 0, word: 'cat', deviceId: dev('spam') })).status === 429) limited++;
  assert.equal(limited, 5);
  // Another device is not affected.
  assert.equal((await post('/tutorial/check', { step: 0, word: 'cat', deviceId: dev('other') })).status, 200);
});

test('tutorial events: only known events, capped per device', async () => {
  assert.equal((await post('/tutorial/event', { event: 'started', source: 'first', step: 0, deviceId: dev('e') })).body.ok, true);
  assert.equal((await post('/tutorial/event', { event: 'completed', source: 'first', step: 2, deviceId: dev('e') })).body.ok, true);
  assert.equal((await post('/tutorial/event', { event: 'hacked', deviceId: dev('e') })).status, 400);
  assert.equal((await post('/tutorial/event', {})).status, 400);
  assert.equal((await post('/tutorial/event', { event: 'started', step: '1', deviceId: dev('e') })).status, 400);
  assert.equal((await post('/tutorial/event', { event: 'started', step: [1], deviceId: dev('e') })).status, 400);
  let limited = 0;
  for (let i = 0; i < 14; i++) if ((await post('/tutorial/event', { event: 'skipped', source: 'replay', step: 1, deviceId: dev('flood') })).status === 429) limited++;
  assert.equal(limited, 2);
});

test('tutorial events: stored with event, step and source', { skip: skipDb }, async () => {
  const d = dev('stored');
  await post('/tutorial/event', { event: 'started', source: 'first', step: 0, deviceId: d });
  await post('/tutorial/event', { event: 'skipped', source: 'nonsense', step: 99, deviceId: d });
  await post('/tutorial/event', { event: 'completed', source: 'replay', step: 2, deviceId: d });
  let rows = [];
  for (let i = 0; i < 20 && rows.length < 3; i++) { // the write is fire-and-forget
    await new Promise(r => setTimeout(r, 100));
    rows = (await db.query(`SELECT event, step, source, user_id FROM tutorial_events WHERE device_id = $1 ORDER BY id`, [d])).rows;
  }
  assert.deepEqual(rows, [
    { event: 'started', step: 0, source: 'first', user_id: null },
    { event: 'skipped', step: null, source: 'first', user_id: null },
    { event: 'completed', step: 2, source: 'replay', user_id: null },
  ]);
});
