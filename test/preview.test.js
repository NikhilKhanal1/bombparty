// Batch 82: link previews and the install manifest.
// Part 1 exercises site.js directly (no server, no database).
// Part 2 boots the real server on the memory backend and reads pages the way a
// crawler does: plain HTTP, no JS.
// Part 3 (profile names) needs Postgres and runs only with TEST_DATABASE_URL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { io } = require('socket.io-client');
const site = require('../site.js');

const ROOT = path.join(__dirname, '..');
const EVIL = `"><script>alert(1)</script><img src=x onerror='x'>`;
const meta = (html, key) => {
  const m = new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)">`).exec(html);
  return m ? m[1] : null;
};
const head = html => html.slice(0, html.indexOf('</head>'));

// ── Part 1: pure ─────────────────────────────────────────────────────────────
const TPL = site.compileTemplate('<html><head>\n  <title>Old</title>\n  <style>x{}</style></head><body>app</body></html>');

test('preview: user text is escaped everywhere it lands', () => {
  const html = site.renderPage(TPL, site.playerMeta('7', { displayName: EVIL }), 'https://example.test');
  assert.ok(!html.includes('<script>alert'), 'no raw script tag');
  assert.ok(!html.includes('<img'), 'no raw img tag');
  assert.ok(!/content="[^"]*"[^>]*onerror/.test(html), 'attribute not broken out of');
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'));
  // Exactly the tags we wrote: one <title>, and every meta still well formed.
  assert.equal((html.match(/<title>/g) || []).length, 1);
  assert.ok(html.includes(`<title>${site.SITE.name}</title>`), 'the tab keeps the plain site name');
  assert.ok(html.endsWith('<style>x{}</style></head><body>app</body></html>'), 'rest of the page untouched');
  assert.equal(site.escapeHtml(`&<>"'\``), '&amp;&lt;&gt;&quot;&#39;&#96;');
});

test('preview: names are trimmed, flattened and capped', () => {
  const m = site.playerMeta('7', { displayName: 'A\n\u202eB\u0000   C' + 'x'.repeat(200) });
  assert.ok(!/[\n\u202e\u0000]/.test(m.title));
  assert.ok(m.title.startsWith('A B C'));
  assert.ok(Array.from(m.title).length < 70);
  const html = site.headHtml({ title: 'T'.repeat(500), description: 'D'.repeat(900), path: '/' }, '');
  assert.ok(meta(html, 'og:title').length <= 110);
  assert.ok(meta(html, 'og:description').length <= 220);
});

test('preview: fallbacks', () => {
  const generic = site.playerMeta('7', null);
  assert.equal(generic.title, `Player profile on ${site.SITE.name}`);
  assert.deepEqual(site.playerMeta('7', { displayName: '   ' }), generic, 'blank name is the generic card');
  assert.equal(site.playerMeta('7<x>', null).path, '/', 'bad id never reaches og:url');

  const noRoom = site.roomMeta('ABCD', null);
  assert.equal(noRoom.title, `Join a room on ${site.SITE.name}`);
  assert.equal(noRoom.path, '/ABCD');
  assert.equal(site.roomMeta('"><x', null).path, '/');
  const live = site.roomMeta('ABCD', { mode: 'scramble', players: 3, playing: true });
  assert.equal(live.title, `Join my room on ${site.SITE.name}`);
  assert.ok(live.description.startsWith('Scramble room, 3 players, game in progress.'));
  assert.ok(site.roomMeta('ABCD', { mode: 'classic', players: 1 }).description.startsWith('Classic room, 1 player.'));
  assert.ok(site.roomMeta('ABCD', { mode: '<b>', players: 'x' }).description.startsWith('Room, 0 players.'), 'unknown mode and bad count');

  assert.ok(site.dailyMeta('2026-12-17').description.includes('December 17'));
  assert.ok(!site.dailyMeta('garbage').description.includes('undefined'));
  assert.ok(site.homeMeta().title.includes(site.SITE.name));
});

test('preview: origin comes from BASE_URL or a sane Host, never from junk', () => {
  assert.equal(site.originFor('https://bombparty.app/', 'http', 'evil.test'), 'https://bombparty.app');
  assert.equal(site.originFor('', 'https', 'play.example.com'), 'https://play.example.com');
  assert.equal(site.originFor('', 'http', 'localhost:3000'), 'http://localhost:3000');
  assert.equal(site.originFor('', 'http', 'a.test"><script>'), '');
  assert.equal(site.originFor('', 'http', 'a.test/evil'), '');
  assert.equal(site.originFor('javascript:alert(1)', 'http', undefined), '');
});

test('preview: a page with no <title> is served unchanged', () => {
  const t = site.compileTemplate('<html><body>x</body></html>');
  assert.equal(site.renderPage(t, site.homeMeta(), ''), '<html><body>x</body></html>');
});

test('preview: no em or en dashes in any generated copy', () => {
  const all = [site.homeMeta(), site.roomMeta('ABCD', null), site.roomMeta('ABCD', { mode: 'classic', players: 2, playing: true }),
    site.playerMeta('1', null), site.playerMeta('1', { displayName: 'Ann' }), site.dailyMeta('2026-01-05'), site.careerMeta()];
  for (const m of all) assert.ok(!/[\u2013\u2014]/.test(m.title + m.description), m.title);
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(site.manifest())));
});

// PNG width/height sit at bytes 16..23 of the IHDR chunk.
function pngSize(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.subarray(1, 4).toString(), 'PNG', file + ' is a PNG');
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
}
test('manifest: installable fields, and every icon file exists at its declared size', () => {
  const m = site.manifest();
  assert.equal(m.name, site.SITE.name);
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/');
  assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(m.background_color, /^#[0-9a-f]{6}$/i);
  assert.ok(m.short_name.length <= 12);
  assert.ok(m.icons.some(i => i.sizes === '192x192' && i.purpose === 'any'));
  assert.ok(m.icons.some(i => i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(m.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'));
  for (const i of m.icons) assert.equal(pngSize(path.join(ROOT, 'public', i.src.split('?')[0])), i.sizes, i.src);
  assert.equal(pngSize(path.join(ROOT, 'public', site.SITE.icons.appleTouch)), '180x180');
  assert.equal(pngSize(path.join(ROOT, 'public', site.SITE.ogImage)), '1200x630');
});

test('the real index.html has exactly one <title> for the head block to replace', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.equal((html.match(/<title>[^<]*<\/title>/gi) || []).length, 1);
  assert.ok(site.compileTemplate(html).hasSlot);
});

// ── Shared server boot ───────────────────────────────────────────────────────
function boot(port, extraEnv) {
  const env = { ...process.env, PORT: String(port), ...extraEnv };
  if (!extraEnv.DATABASE_URL) delete env.DATABASE_URL;
  delete env.BASE_URL;
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + server.log)), 20000);
    const on = d => { server.log += d; if (server.log.includes('Server running')) { clearTimeout(t); resolve(server); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
    server.on('exit', c => reject(new Error('server exited ' + c + '\n' + server.log.slice(-2000))));
  });
}
function once(c, event, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    c.once(event, a => { clearTimeout(t); resolve(a); });
  });
}

// ── Part 2: memory backend ───────────────────────────────────────────────────
const PORT = 5500 + Math.floor(Math.random() * 400);
const URL = `http://localhost:${PORT}`;
let server;
const clients = [];
before(async () => { server = await boot(PORT, {}); });
after(() => { for (const c of clients) c.close(); if (server) server.kill(); });
const get = async (u, headers) => { const r = await fetch(URL + u, { headers }); return { r, html: await r.text() }; };

test('served pages: home, daily, career and profile carry their own tags (no JS needed)', async () => {
  const home = await get('/');
  assert.equal(home.r.status, 200);
  assert.match(home.r.headers.get('content-type'), /text\/html/);
  assert.equal(home.r.headers.get('cache-control'), 'no-cache');
  assert.ok(home.r.headers.get('etag'));
  assert.equal(meta(home.html, 'og:title'), `${site.SITE.name}: ${site.SITE.tagline}`);
  assert.equal(meta(home.html, 'og:url'), URL + '/');
  assert.equal(meta(home.html, 'og:image'), URL + '/og.png?v=' + site.SITE.assetVersion);
  assert.equal(meta(home.html, 'twitter:card'), 'summary_large_image');
  assert.ok(head(home.html).includes('<link rel="manifest" href="/manifest.webmanifest">'));
  assert.ok(head(home.html).includes('rel="apple-touch-icon"'));
  assert.equal(meta(home.html, 'apple-mobile-web-app-capable'), 'yes');
  assert.equal(meta(home.html, 'theme-color'), site.SITE.themeColor);
  assert.equal((home.html.match(/<title>/g) || []).length, 1);
  assert.ok(home.html.includes('id="quickplay-btn"'), 'the app itself is still in the page');
  assert.equal((await get('/index.html')).html, home.html);

  // Revalidation works, so the injection costs returning visitors nothing.
  // (http.get, not fetch: fetch adds Cache-Control: no-cache to conditional requests.)
  const status = await new Promise((resolve, reject) => require('node:http')
    .get(URL + '/', { headers: { 'if-none-match': home.r.headers.get('etag') } }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject));
  assert.equal(status, 304);

  const daily = await get('/daily');
  assert.equal(meta(daily.html, 'og:title'), site.escapeHtml(`Today's Daily on ${site.SITE.name}`));
  assert.equal(meta(daily.html, 'og:url'), URL + '/daily');
  assert.ok(daily.html.includes(`<title>${site.SITE.name}</title>`));
  assert.ok(home.html.includes(`<title>${site.SITE.name}: `));
  assert.equal(meta((await get('/career')).html, 'og:url'), URL + '/career');

  // No database here, so a profile is always the generic card.
  const prof = await get('/player/1');
  assert.equal(prof.r.status, 200);
  assert.equal(meta(prof.html, 'og:title'), `Player profile on ${site.SITE.name}`);
  assert.equal((await get('/player/99999999999999999999999')).r.status, 200);
});

test('served pages: a room link shows mode and count, never a player name or privacy', async () => {
  const none = await get('/ZZZZ');
  assert.equal(meta(none.html, 'og:title'), `Join a room on ${site.SITE.name}`);

  const seen = [];
  for (const isPublic of [true, false]) {
    const c = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
    clients.push(c);
    c.emit('create_room', { name: 'SecretName' + (isPublic ? 'Pub' : 'Priv'), deviceId: 'pv-' + isPublic, isPublic, mode: 'scramble' });
    const { code } = await once(c, 'room_joined');
    const page = await get('/' + code);
    assert.equal(meta(page.html, 'og:title'), `Join my room on ${site.SITE.name}`);
    assert.ok(meta(page.html, 'og:description').startsWith('Scramble room, 1 player.'), meta(page.html, 'og:description'));
    assert.equal(meta(page.html, 'og:url'), `${URL}/${code}`);
    assert.ok(!head(page.html).includes('SecretName'), 'no player name in the head');
    seen.push(head(page.html).replaceAll(code, 'CODE'));
  }
  assert.equal(seen[0], seen[1], 'public and private rooms preview identically');
});

test('served pages: a forged Host header cannot inject markup', async () => {
  // fetch refuses to send a custom Host, so speak HTTP by hand.
  const net = require('node:net');
  const raw = await new Promise((resolve, reject) => {
    let buf = '';
    const s = net.connect(PORT, 'localhost', () => s.write('GET /daily HTTP/1.1\r\nHost: x"><script>alert(1)</script>\r\nConnection: close\r\n\r\n'));
    s.on('data', d => { buf += d; if (buf.includes('</head>')) s.destroy(); });
    s.on('close', () => resolve(buf)); s.on('error', reject);
  });
  if (!raw.startsWith('HTTP/1.1 400')) { // node may reject the header outright; either way nothing is reflected
    assert.ok(!raw.includes('<script>alert(1)'));
    assert.equal(meta(raw, 'og:url'), '/daily');
  }
});

test('served assets: manifest, icons and preview image', async () => {
  const r = await fetch(URL + '/manifest.webmanifest');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/manifest\+json/);
  const m = await r.json();
  assert.deepEqual(m, site.manifest());
  for (const u of [...m.icons.map(i => i.src), site.SITE.icons.appleTouch, site.SITE.icons.favicon, site.SITE.ogImage + '?v=1']) {
    const ir = await fetch(URL + u);
    assert.equal(ir.status, 200, u);
    assert.equal(ir.headers.get('content-type'), 'image/png', u);
    assert.match(ir.headers.get('cache-control'), /max-age=604800/, u);
  }
  assert.equal((await fetch(URL + '/sw.js')).status, 404, 'no service worker is shipped');
});

// ── Part 3: profile names (Postgres) ─────────────────────────────────────────
const DB = process.env.TEST_DATABASE_URL;
const skip = DB ? false : 'set TEST_DATABASE_URL to run the profile preview test';
test('served pages: profile preview names the player, escapes it, hides locked accounts', { skip }, async () => {
  const { Client } = require('pg');
  const run = crypto.randomBytes(4).toString('hex');
  const port = PORT + 400;
  const srv = await boot(port, { DATABASE_URL: DB, SESSION_SECRET: 'preview-test' });
  const db = new Client({ connectionString: DB });
  await db.connect();
  const mkAcct = async (tag, name, locked) => Number((await db.query(
    `INSERT INTO accounts (provider, provider_id, display_name, locked) VALUES ('test', $1, $2, $3) RETURNING id`,
    [`pv-${run}-${tag}`, name, locked])).rows[0].id);
  try {
    // On a brand new database the server may still be creating its tables.
    for (let i = 0; i < 50; i++) {
      if ((await db.query(`SELECT to_regclass('accounts') AS t`)).rows[0].t) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const ok = await mkAcct('ok', 'Preview Pat', false);
    const evil = await mkAcct('evil', EVIL, false);
    const locked = await mkAcct('locked', 'Locked Lou', true);
    const page = async id => (await fetch(`http://localhost:${port}/player/${id}`)).text();

    assert.equal(meta(await page(ok), 'og:title'), `Preview Pat on ${site.SITE.name}`);

    const e = await page(evil);
    assert.ok(!head(e).includes('<script>alert(1)'), 'script tag escaped');
    assert.ok(!head(e).includes('<img src=x'), 'img tag escaped');
    assert.ok(meta(e, 'og:title').startsWith('&quot;&gt;&lt;script&gt;'));
    assert.equal((head(e).match(/<script/g) || []).length, (head(await page(ok)).match(/<script/g) || []).length, 'no extra script element');

    const l = await page(locked);
    assert.equal(meta(l, 'og:title'), `Player profile on ${site.SITE.name}`);
    assert.ok(!l.slice(0, l.indexOf('</head>')).includes('Locked Lou'));
    assert.equal(meta(await page(2000000000), 'og:title'), `Player profile on ${site.SITE.name}`, 'missing account');
  } finally {
    srv.kill(); // first, and unconditionally: a failed cleanup must not leave the run hanging
    await db.query(`DELETE FROM accounts WHERE provider = 'test' AND provider_id LIKE $1`, [`pv-${run}-%`]).catch(() => {});
    await db.end().catch(() => {});
  }
});
