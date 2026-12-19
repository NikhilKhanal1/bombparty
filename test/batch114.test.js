// Batch 114: Rarity contrast. The rarity_contrast switch exists and starts off.
// When on (html.rc-on) UNCOMMON uses its own green (#6fa61d since batch 115) instead of the
// --success lime, and LEGENDARY gets a slow sheen sweep everywhere it shows.
// With the switch off every rarity color resolves exactly as before.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const PORT = 9400 + Math.floor(Math.random() * 300);
const URL = 'http://localhost:' + PORT;
const b64 = b => Buffer.from(b).toString('base64url');
function cookie(uid) { const p = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) }); return 'bp_session=' + b64(p) + '.' + crypto.createHmac('sha256', 'testsecret').update(p).digest('base64url'); }
const skip = process.env.TEST_DATABASE_URL ? false : 'needs TEST_DATABASE_URL';
let server;
before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL || '', SESSION_SECRET: 'testsecret', DISCORD_CLIENT_ID: 'x', DISCORD_CLIENT_SECRET: 'y', BP_FEATURES: '' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(URL + '/features')).ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 150)); }
  throw new Error('server did not start');
});
after(() => { if (server) server.kill(); });

test('rarity_contrast is registered in FEATURE_DEFS as a normal preview switch', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const line = src.split('\n').find(l => /name: 'rarity_contrast'/.test(l));
  assert.ok(line, 'rarity_contrast entry missing');
  assert.match(line, /label: 'Rarity contrast'/);
  assert.doesNotMatch(line, /day: true/);
  assert.ok(!/[\u2013\u2014]/.test(line));
});

test('rarity_contrast is off by default: guests do not get it', async () => {
  const body = await (await fetch(URL + '/features')).json();
  assert.equal(body.features.rarity_contrast, undefined);
});

test('rarity_contrast starts off in the admin list', { skip }, async () => {
  const r = await fetch(URL + '/admin/api/features', { headers: { cookie: cookie(1) } });
  assert.equal(r.status, 200);
  const f = (await r.json()).features.find(x => x.name === 'rarity_contrast');
  assert.ok(f);
  assert.equal(f.state, 'off');
});

test('the uncommon tier color defaults to --success and is #6fa61d only under html.rc-on', () => {
  assert.match(HTML, /--tier-uncommon: var\(--success\);/);
  assert.match(HTML, /html\.rc-on \{ --tier-uncommon: #6fa61d; \}/);
  assert.match(HTML, /classList\.toggle\('rc-on', BP\.feature\('rarity_contrast'\)\)/);
});

test('every rarity expression of uncommon uses --tier-uncommon, not --success', () => {
  for (const sel of ['.po-seg.t-uncommon', '.tier-pip.t-uncommon .tier-dot', '.daily-tier-badge.tier-uncommon', '.dsq.tier-uncommon', '.drd-dot.tier-uncommon']) {
    const i = HTML.indexOf(sel + ' {');
    assert.ok(i > 0, sel);
    const rule = HTML.slice(i, HTML.indexOf('}', i));
    assert.match(rule, /var\(--tier-uncommon\)/, sel);
  }
  assert.doesNotMatch(HTML, /UNCOMMON: 'var\(--success\)'/);
  assert.equal((HTML.match(/UNCOMMON: 'var\(--tier-uncommon\)'/g) || []).length, 3);
  assert.match(HTML, /UNCOMMON: \['--tier-uncommon', '#8ac926'\]/);
  // Real success states keep the lime.
  assert.match(HTML, /--success: #8ac926;/);
  assert.match(HTML, /\.inv-dot \{[^}]*background: var\(--success\)/);
});

test('legendary sheen: gated by rc-on, staggered, slow, and off for reduced motion', () => {
  assert.match(HTML, /html\.rc-on \.rc-leg:not\(\.flash\):not\(\.b99-racecar\),[^{]*\{[^}]*background-clip: text[^}]*animation: rcSheen 5s linear infinite/);
  assert.match(HTML, /@keyframes rcSheen/);
  for (const sel of ['.po-seg.t-legendary', '.tier-pip.t-legendary .tier-dot', '.dsq.tier-legendary', '.drd-dot.tier-legendary', '.rc-leg-fill']) {
    assert.ok(HTML.includes('html.rc-on ' + sel), sel);
  }
  const rm = HTML.indexOf('@media (prefers-reduced-motion: reduce) {\n      html.rc-on .rc-leg');
  assert.ok(rm > 0, 'reduced-motion block');
  assert.match(HTML.slice(rm, HTML.indexOf('}', rm)), /animation: none/);
  assert.match(HTML, /function rcLeg\(node, tier, fill\) \{\s*if \(!node \|\| tier !== 'LEGENDARY'\) return node;/);
  assert.match(HTML, /setProperty\('--rc-d'/);
});

test('the sheen never touches the prompt or word input area', () => {
  const css = HTML.slice(HTML.indexOf('/* ── Batch 114'), HTML.indexOf('@keyframes rcSheen'));
  assert.doesNotMatch(css, /#word-input|#prompt-display|flair-word|tier-badge\.legendary/);
  for (const call of HTML.match(/rcLeg\([^;]*\)/g) || []) assert.doesNotMatch(call, /wordInput|prompt/i, call);
});

test('rcLeg marks the career, landing demo and dare surfaces', () => {
  for (const re of [/rcLeg\(w, 'LEGENDARY'\)/, /rcLeg\(wEl, data\.signatureTier\)/, /rcLeg\(seg, t, true\)/, /rcLeg\(c, t\)/, /rcLeg\(w, b\.tier\)/, /rcLeg\(tiles\.lastChild/, /rcLeg\(vgBubbleEl, tier\)/, /rcLeg\(s, d\.tier, true\)/]) {
    assert.match(HTML, re);
  }
});
