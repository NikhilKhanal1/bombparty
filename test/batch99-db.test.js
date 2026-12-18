// Batch 99: The Pilot Light on Postgres. The run survives a restart.
// Skipped without TEST_DATABASE_URL.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { io } = require('socket.io-client');

const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the database tests';
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [], clients = [];
after(() => { for (const c of clients) c.close(); for (const p of procs) p.kill(); });

function boot(port) {
  const env = { ...process.env, PORT: String(port), DATABASE_URL: DB, BP_FEATURES: 'pilot_light=on' };
  const s = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(s);
  s.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + s.log)), 30000);
    const on = d => { s.log += d; if (s.log.includes('Server running')) { clearTimeout(t); resolve(s); } };
    s.stdout.on('data', on); s.stderr.on('data', on);
  });
}
function once(c, event, pred = () => true, ms = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    const h = (...args) => { if (pred(...args)) { clearTimeout(t); c.off(event, h); resolve(args[0]); } };
    c.on(event, h);
  });
}
const client = url => { const c = io(url, { transports: ['websocket'], forceNew: true, reconnection: false }); clients.push(c); return c; };

test('pilot light storage: one row, saved and read back; the boot rebuild query runs', { skip }, async () => {
  process.env.DATABASE_URL = DB;
  const storage = require('../storage');
  await storage.init();
  const since = Date.UTC(2026, 11, 1, 3, 15);
  await storage.setPilotLight({ since, lastHour: 123456 });
  await storage.setPilotLight({ since, lastHour: 123457 });
  const row = await storage.getPilotLight();
  assert.equal(new Date(row.since).getTime(), since);
  assert.equal(row.lastHour, 123457);
  assert.ok(Array.isArray(await storage.pilotLightHours()));
});

test('pilot light: a finished game lights it, and a restart keeps the run', { skip }, async () => {
  const port = 3996;
  let srv = await boot(port);
  const url = 'http://localhost:' + port;
  // Start from a clean slate for this test.
  const a = client(url);
  a.emit('create_room', { name: 'A', deviceId: 'b99db-a' });
  const { code } = await once(a, 'room_joined');
  a.emit('join_game');
  const b = client(url);
  b.emit('join_room', { code, name: 'B', deviceId: 'b99db-b' });
  await once(b, 'room_joined');
  b.emit('join_game');
  await once(a, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  a.emit('start_game');
  await once(a, 'turn_start');
  const over = once(a, 'game_over');
  b.emit('leave_room');
  await over;
  const j1 = await (await fetch(url + '/pilot-light')).json();
  assert.equal(j1.lit, true);
  await sleep(300); // the save is fire and forget
  srv.kill();
  await new Promise(r => srv.on('exit', r));
  srv = await boot(port);
  await sleep(300);
  const j2 = await (await fetch(url + '/pilot-light')).json();
  assert.equal(j2.lit, true);
  assert.equal(j2.since, j1.since);
});
