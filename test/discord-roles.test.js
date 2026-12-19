const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createDiscordRoles } = require('../discord-roles');

function fakeStorage({ accounts = {}, days = {} } = {}) {
  const links = new Map();
  return {
    name: 'postgres', links, days,
    async findAccountByProvider(p, id) { return p === 'discord' && accounts[id] ? accounts[id] : null; },
    async daysPlayedFor(aid) { return days[aid] || 0; },
    async saveDiscordRoleLink(l) { links.set(l.discordId, { ...l }); },
    async listDiscordRoleLinks() { return [...links.values()]; },
    async deleteDiscordRoleLink(id) { links.delete(id); },
  };
}

function fakeDiscord() {
  const calls = [];
  let roleStatus = 200;
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith('/oauth2/token')) {
      const p = new URLSearchParams(opts.body);
      return ok({ access_token: p.get('grant_type') === 'refresh_token' ? 'acc2' : 'acc1', refresh_token: 'ref', expires_in: 604800 });
    }
    if (url.endsWith('/users/@me')) return ok({ id: '123456789012' });
    if (url.includes('/role-connection')) return roleStatus === 200 ? ok({}) : { ok: false, status: roleStatus, json: async () => ({}) };
    if (url.includes('/role-connections/metadata')) return ok([]);
    throw new Error('unexpected ' + url);
  };
  return { fn, calls, setRoleStatus: s => { roleStatus = s; } };
}

async function serve(roles) {
  const app = express();
  roles.mount(app);
  const srv = app.listen(0);
  await new Promise(r => srv.once('listening', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

const opts = (storage, d) => ({ storage, clientId: 'cid', clientSecret: 'cs', botToken: 'bt', sessionSecret: 's3cret', baseUrl: 'https://bombparty.app', secureCookies: true, fetchImpl: d.fn, log: () => {} });

test('seal and open round-trip, and tampering fails', () => {
  const r = createDiscordRoles(opts(fakeStorage(), fakeDiscord()));
  const s = r._seal({ access: 'a', refresh: 'b', exp: 1 });
  assert.deepStrictEqual(r._open(s), { access: 'a', refresh: 'b', exp: 1 });
  assert.strictEqual(r._open(s.slice(0, -2) + 'xx'), null);
  assert.ok(!s.includes('refresh'));
});

test('link flow reports days played and stores the link', async () => {
  const st = fakeStorage({ accounts: { '123456789012': { id: 7, displayName: 'Zilla' } }, days: { 7: 12 } });
  const d = fakeDiscord();
  const roles = createDiscordRoles(opts(st, d));
  const { base, close } = await serve(roles);
  try {
    const start = await fetch(`${base}/discord/linked-roles`, { redirect: 'manual' });
    assert.strictEqual(start.status, 302);
    const loc = new URL(start.headers.get('location'));
    assert.strictEqual(loc.searchParams.get('scope'), 'identify role_connections.write');
    const state = loc.searchParams.get('state');
    const cookie = start.headers.get('set-cookie').split(';')[0];

    const bad = await fetch(`${base}/discord/linked-roles/callback?code=x&state=nope`, { headers: { cookie } });
    assert.strictEqual(bad.status, 400);

    const cb = await fetch(`${base}/discord/linked-roles/callback?code=x&state=${state}`, { headers: { cookie } });
    assert.strictEqual(cb.status, 200);
    assert.match(await cb.text(), /12 days/);
    const put = d.calls.find(c => c.url.includes('/role-connection'));
    assert.deepStrictEqual(JSON.parse(put.opts.body).metadata, { days_played: '12' });
    assert.strictEqual(JSON.parse(put.opts.body).platform_username, 'Zilla');
    assert.strictEqual(st.links.get('123456789012').lastDays, 12);
  } finally { close(); }
});

test('sync pushes only when days change, and drops revoked links', async () => {
  const st = fakeStorage({ accounts: { '123456789012': { id: 7, displayName: 'Zilla' } }, days: { 7: 12 } });
  const d = fakeDiscord();
  const roles = createDiscordRoles(opts(st, d));
  await st.saveDiscordRoleLink({ discordId: '123456789012', tokenEnc: roles._seal({ access: 'a', refresh: 'r', exp: Date.now() + 1e9 }), lastDays: 12 });
  assert.deepStrictEqual(await roles.syncAll(), { checked: 1, pushed: 0, dropped: 0 });
  st.days[7] = 13;
  assert.deepStrictEqual(await roles.syncAll(), { checked: 1, pushed: 1, dropped: 0 });
  assert.strictEqual(st.links.get('123456789012').lastDays, 13);
  st.days[7] = 14;
  d.setRoleStatus(401);
  assert.deepStrictEqual(await roles.syncAll(), { checked: 1, pushed: 0, dropped: 1 });
  assert.strictEqual(st.links.size, 0);
});

test('expired tokens refresh before pushing', async () => {
  const st = fakeStorage({ accounts: { '123456789012': { id: 7, displayName: 'Z' } }, days: { 7: 2 } });
  const d = fakeDiscord();
  const roles = createDiscordRoles(opts(st, d));
  await st.saveDiscordRoleLink({ discordId: '123456789012', tokenEnc: roles._seal({ access: 'old', refresh: 'r', exp: Date.now() - 1 }), lastDays: 1 });
  await roles.syncAll();
  const put = d.calls.find(c => c.url.includes('/role-connection'));
  assert.strictEqual(put.opts.headers.Authorization, 'Bearer acc2');
  assert.strictEqual(roles._open(st.links.get('123456789012').tokenEnc).access, 'acc2');
});

test('metadata registers with the bot token; off without postgres', async () => {
  const d = fakeDiscord();
  const roles = createDiscordRoles(opts(fakeStorage(), d));
  assert.strictEqual(await roles.registerMetadata(), true);
  const call = d.calls.find(c => c.url.endsWith('/applications/cid/role-connections/metadata'));
  assert.strictEqual(call.opts.headers.Authorization, 'Bot bt');
  assert.strictEqual(JSON.parse(call.opts.body)[0].key, 'days_played');

  const mem = { ...fakeStorage(), name: 'memory' };
  const off = createDiscordRoles(opts(mem, fakeDiscord()));
  const { base, close } = await serve(off);
  try { assert.strictEqual((await fetch(`${base}/discord/linked-roles`, { redirect: 'manual' })).status, 503); }
  finally { close(); }
});
