// Discord Linked Roles (batch 113). Players link Bombparty to Discord from the
// server's "Linked Roles" menu; Discord then grants day-based roles (Lit, Regular,
// Veteran, Century Club, Year of the Bomb) from one number we report: days_played,
// the count of distinct UTC dates the account has played a word on.
//
// Flow: Discord sends the player to /discord/linked-roles (the app's "Linked Roles
// Verification URL"). We redirect to Discord OAuth with role_connections.write,
// get the player's Discord id, find their Bombparty account (same Discord sign-in),
// and PUT their role connection. The player's tokens are kept encrypted so a
// background sync can raise the number as they keep playing.
//
// Needs: postgres, SESSION_SECRET, DISCORD_CLIENT_ID/SECRET. DISCORD_BOT_TOKEN is
// only used once at boot to register the metadata field with Discord.

const { randomBytes, createHash, createCipheriv, createDecipheriv } = require('crypto');

const API = 'https://discord.com/api/v10';
const METADATA = [{
  type: 2, // INTEGER_GREATER_THAN_OR_EQUAL
  key: 'days_played',
  name: 'Days played',
  description: 'Different days you have played on Bombparty',
}];
const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;
const STATE_COOKIE = 'bp_lr_state';

function createDiscordRoles({ storage, clientId, clientSecret, botToken, sessionSecret, baseUrl, secureCookies, fetchImpl, log }) {
  const fetchFn = fetchImpl || fetch;
  const say = log || ((...a) => console.log('[discord-roles]', ...a));
  const redirectUri = `${baseUrl}/discord/linked-roles/callback`;
  const enabled = () => storage.name === 'postgres' && !!(clientId && clientSecret && sessionSecret);
  const key = createHash('sha256').update('discord-roles:' + (sessionSecret || '')).digest();

  function seal(obj) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), body].map(b => b.toString('base64url')).join('.');
  }
  function open(str) {
    try {
      const [iv, tag, body] = String(str).split('.').map(s => Buffer.from(s, 'base64url'));
      const d = createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString('utf8'));
    } catch { return null; }
  }

  async function tokenRequest(params) {
    const r = await fetchFn(`${API}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }).toString(),
    });
    if (!r.ok) { const e = new Error(`token ${r.status}`); e.status = r.status; throw e; }
    const t = await r.json();
    return { access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (Number(t.expires_in) || 0) * 1000 };
  }

  // Fresh access token for a stored link; refreshes (and re-saves) when close to expiry.
  async function liveTokens(tokens) {
    if (tokens.exp - Date.now() > 60 * 1000) return { tokens, changed: false };
    return { tokens: await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh }), changed: true };
  }

  async function push(access, { username, days }) {
    const r = await fetchFn(`${API}/users/@me/applications/${clientId}/role-connection`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform_name: 'Bombparty',
        ...(username ? { platform_username: String(username).slice(0, 100) } : {}),
        metadata: { days_played: String(days) },
      }),
    });
    if (!r.ok) { const e = new Error(`role-connection ${r.status}`); e.status = r.status; throw e; }
  }

  async function playerFor(discordId) {
    const acct = await storage.findAccountByProvider('discord', discordId);
    if (!acct) return { accountId: null, username: null, days: 0 };
    return { accountId: acct.id, username: acct.displayName, days: await storage.daysPlayedFor(acct.id) };
  }

  async function registerMetadata() {
    if (!enabled() || !botToken) return false;
    try {
      const r = await fetchFn(`${API}/applications/${clientId}/role-connections/metadata`, {
        method: 'PUT',
        headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(METADATA),
      });
      if (!r.ok) { say(`metadata registration failed (${r.status})`); return false; }
      say('metadata registered');
      return true;
    } catch (err) { say('metadata registration error:', err.message); return false; }
  }

  // One pass over every link: report anyone whose day count moved.
  async function syncAll() {
    if (!enabled()) return { checked: 0, pushed: 0, dropped: 0 };
    const out = { checked: 0, pushed: 0, dropped: 0 };
    for (const link of await storage.listDiscordRoleLinks()) {
      out.checked++;
      try {
        const p = await playerFor(link.discordId);
        if (p.days === link.lastDays) continue;
        const sealed = open(link.tokenEnc);
        if (!sealed) { await storage.deleteDiscordRoleLink(link.discordId); out.dropped++; continue; }
        const { tokens, changed } = await liveTokens(sealed);
        await push(tokens.access, p);
        await storage.saveDiscordRoleLink({ discordId: link.discordId, tokenEnc: changed ? seal(tokens) : link.tokenEnc, lastDays: p.days });
        out.pushed++;
      } catch (err) {
        // 400/401 from Discord: the player unlinked or revoked us. Forget them.
        if (err.status === 400 || err.status === 401) { await storage.deleteDiscordRoleLink(link.discordId).catch(() => {}); out.dropped++; }
        else say(`sync ${link.discordId} failed: ${err.message}`);
      }
    }
    return out;
  }

  function readState(req) {
    const raw = (req.headers.cookie || '').split('; ').find(c => c.startsWith(STATE_COOKIE + '='));
    return raw ? raw.slice(STATE_COOKIE.length + 1) : null;
  }
  const secure = () => (secureCookies ? '; Secure' : '');

  function page(res, status, title, body) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    res.status(status).type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#ece9df;color:#1e2129;font:16px/1.5 system-ui,sans-serif}main{max-width:420px;padding:28px;background:#fff;border:3px solid #1e2129;box-shadow:6px 6px 0 #1e2129}h1{margin:0 0 8px;font-size:22px}a{color:#c46a00}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(body)}</p><p><a href="/">Back to Bombparty</a></p></main></body></html>`);
  }

  function mount(app) {
    app.get('/discord/linked-roles', (req, res) => {
      if (!enabled()) return page(res, 503, 'Not available', 'Discord roles are not switched on right now.');
      const state = randomBytes(24).toString('hex');
      res.append('Set-Cookie', `${STATE_COOKIE}=${state}; HttpOnly; SameSite=Lax; Path=/discord; Max-Age=600${secure()}`);
      const q = new URLSearchParams({
        client_id: clientId, response_type: 'code', redirect_uri: redirectUri,
        scope: 'identify role_connections.write', state, prompt: 'consent',
      });
      res.redirect(302, `https://discord.com/oauth2/authorize?${q}`);
    });

    app.get('/discord/linked-roles/callback', async (req, res) => {
      if (!enabled()) return page(res, 503, 'Not available', 'Discord roles are not switched on right now.');
      const cookieState = readState(req);
      res.append('Set-Cookie', `${STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/discord; Max-Age=0${secure()}`);
      const { code, state } = req.query;
      if (!code || !state || !cookieState || String(state) !== cookieState) {
        return page(res, 400, 'That link expired', 'Go back to Discord and try linking again.');
      }
      try {
        const tokens = await tokenRequest({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri });
        const me = await fetchFn(`${API}/users/@me`, { headers: { Authorization: `Bearer ${tokens.access}` } });
        if (!me.ok) throw new Error(`users/@me ${me.status}`);
        const discordId = String((await me.json()).id || '');
        if (!/^\d{5,25}$/.test(discordId)) throw new Error('bad discord id');
        const p = await playerFor(discordId);
        await push(tokens.access, p);
        await storage.saveDiscordRoleLink({ discordId, tokenEnc: seal(tokens), lastDays: p.days });
        if (!p.accountId) {
          return page(res, 200, 'Linked, almost', 'Sign in to Bombparty with this same Discord account and play a game. Your roles will catch up within a few hours.');
        }
        const n = p.days === 1 ? '1 day' : `${p.days} days`;
        return page(res, 200, 'Linked!', `You've played on ${n}. Head back to Discord; your roles will update as you keep playing.`);
      } catch (err) {
        say('callback error:', err.message);
        return page(res, 502, 'Something went wrong', 'Discord did not answer the way we expected. Try again in a minute.');
      }
    });
  }

  let timer = null;
  function start() {
    if (!enabled()) return;
    registerMetadata();
    timer = setInterval(() => { syncAll().catch(err => say('sync error:', err.message)); }, SYNC_EVERY_MS);
    if (timer.unref) timer.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { mount, start, stop, syncAll, registerMetadata, enabled, _seal: seal, _open: open };
}

module.exports = { createDiscordRoles, METADATA };
