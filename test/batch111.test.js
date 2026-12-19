// Batch 111: between games the host is someone in the playing section.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const ROOT = path.join(__dirname, '..');

let URL, srv;
const clients = [];
before(async () => {
  const env = { ...process.env, PORT: '0', SESSION_SECRET: 'testsecret' };
  delete env.DATABASE_URL;
  srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.log = '';
  URL = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no boot\n' + srv.log)), 30000);
    const on = d => { srv.log += d; const m = srv.log.match(/Server running at http:\/\/localhost:(\d+)/); if (m) { clearTimeout(t); resolve('http://localhost:' + m[1]); } };
    srv.stdout.on('data', on); srv.stderr.on('data', on);
  });
});
after(() => { for (const c of clients) c.close(); if (srv) srv.kill(); });

function client() {
  const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(c); c.devId = 'b111-' + crypto.randomUUID(); return c;
}
function once(c, ev, pred = () => true, ms = 8000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => { c.off(ev, h); rej(new Error('timeout ' + ev)); }, ms);
    const h = (p) => { if (pred(p)) { clearTimeout(t); c.off(ev, h); res(p); } };
    c.on(ev, h);
  });
}
async function twoSeated() {
  const a = client(), b = client();
  a.emit('create_room', { name: 'Ana', deviceId: a.devId });
  const code = (await once(a, 'room_joined')).code;
  a.emit('join_game');
  await once(a, 'room_updated', r => r.players.some(p => p.name === 'Ana' && p.inGame));
  b.emit('join_room', { code, name: 'Bo', deviceId: b.devId });
  await once(b, 'room_joined');
  b.emit('join_game');
  const r = await once(a, 'room_updated', r => r.players.filter(p => p.inGame).length === 2);
  return { a, b, r };
}
const idOf = (r, name) => r.players.find(p => p.name === name).id;

test('a host who leaves the playing section hands the room to the player still seated', async () => {
  const { a, b, r } = await twoSeated();
  assert.equal(r.hostId, idOf(r, 'Ana'));
  const upd = once(b, 'room_updated', r => !r.players.find(p => p.name === 'Ana').inGame);
  a.emit('leave_game');
  const r2 = await upd;
  assert.equal(r2.hostId, idOf(r2, 'Bo'));
});

test('a seated host keeps the room when someone else sits down', async () => {
  const { r } = await twoSeated();
  assert.equal(r.hostId, idOf(r, 'Ana'));
});
