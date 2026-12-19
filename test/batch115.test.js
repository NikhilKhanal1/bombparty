// Batch 115: Rarity contrast follow-up (still behind rarity_contrast). UNCOMMON
// is a slightly darker lime (#6fa61d) under html.rc-on, and LEGENDARY words in
// word lists, results, history, the leaderboard's expanded runs and the Vault
// turn reward gold and gleam, as does reward gold text. Never on the prompt or
// word input. Visual only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const CSS = HTML.slice(HTML.indexOf('/* ── Batch 114'), HTML.indexOf('/* ── Reduced motion: no shakes'));

test('uncommon is #6fa61d under rc-on, and the old #4cc35a is gone', () => {
  assert.match(CSS, /html\.rc-on \{ --tier-uncommon: #6fa61d; \}/);
  assert.ok(!HTML.includes('#4cc35a'));
  assert.match(HTML, /--tier-uncommon: var\(--success\);/);
});

test('rcLegWord marks only LEGENDARY and adds the gold word class', () => {
  assert.match(HTML, /function rcLegWord\(node, tier\) \{\s*if \(rcLeg\(node, tier\) && tier === 'LEGENDARY'\) node\.classList\.add\('rc-leg-word'\);/);
  assert.match(CSS, /html\.rc-on \.rc-leg-word \{ color: var\(--gold-text-1\); \}/);
  assert.match(CSS, /html\.rc-on \.rc-leg \.prompt-hl \{ -webkit-text-fill-color: currentColor; \}/);
});

test('legendary words gleam across lists, results, history and the Vault', () => {
  const calls = [
    /rcLegWord\(el\('span', null, upper\(w\.word\)\), w\.tier\)/, // Vault/history chips
    /rcLegWord\(w, tier\);\n      row\.append\(w, meta\)/, // daily log and leaderboard runs
    /rcLegWord\(label, tier\);/, // room word list
    /rcLegWord\(label, sub\.tier\)/, // scramble word list
    /rcLegWord\(wd, sub\.tier\)/, // scramble reveal slots
    /rcLegWord\(w, state\.bestWord\.tier\)/, // daily best word
    /rcLegWord\(w, sum\.bestWord\.tier\)/, /rcLegWord\(w, sum\.rarestWord\.tier\)/, /rcLegWord\(w, a\.tier\)/, // practice results
    /rcLegWord\(w, d\.winningWord\.tier\)/, /rcLegWord\(wd, tier\)/, // postgame
    /rcLegWord\(w, m\.tier\)/, /rcLegWord\(tw, t\.tier\)/, // daily round review
    /rcLegWord\(make\('span', 'rp-w'/, /rcLegWord\(make\('div', 'dc-word'/, // answer key, dare cards
  ];
  for (const re of calls) assert.match(HTML, re);
});

test('reward gold gleams under rc-on, including in reduced-motion off-switch', () => {
  for (const sel of ['.cr-title-pill', '.po-flair-pill', '.po-honor-label', '#winning-word .gold', '.rp-star', '.cr-badge']) {
    assert.ok(CSS.includes('html.rc-on ' + sel), sel);
  }
  const rm = CSS.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(rm > 0);
  const block = CSS.slice(rm);
  for (const sel of ['.cr-title-pill', '.rp-star', '.cr-badge', '.rc-leg:not(.flash):not(.b99-racecar)']) assert.ok(block.includes(sel), sel);
});

test('the sheen stays off the prompt and word input', () => {
  assert.doesNotMatch(CSS, /#word-input|#prompt-display|flair-word|sc-prompt|alpha-tile/);
  for (const call of HTML.match(/rcLeg(Word)?\([^;]*\)/g) || []) assert.doesNotMatch(call, /wordInput|prompt\b/i, call);
});
