// Batch 57: identity filter and history scrub. Run with `npm test`.
// Policy under test: slurs blocked (including leetspeak and glued spellings),
// everything else allowed, including profanity and words that contain short
// blocklist terms. The blocked cases build their inputs from the blocklist so
// this file spells out no slurs.
const test = require('node:test');
const assert = require('node:assert');
const { isAllowedIdentityText, scrubRemovedWords, BLOCKLIST } = require('./moderation');

const LONG = BLOCKLIST.filter(t => t.length >= 5);
const SHORT = BLOCKLIST.filter(t => t.length <= 4);
const leet = w => w.replace(/i/g, '1').replace(/o/g, '0').replace(/e/g, '3');

test('blocklist loaded with long and short terms', () => {
  assert.ok(LONG.length > 10, 'expected long terms');
  assert.ok(SHORT.length > 3, 'expected short terms');
});

test('blocks every blocklist term as a whole word', () => {
  for (const t of BLOCKLIST) assert.strictEqual(isAllowedIdentityText(t), false, `term #${BLOCKLIST.indexOf(t)}`);
});

test('blocks capitalised, padded and leetspeak forms', () => {
  const t = LONG[0], s = SHORT[0];
  assert.strictEqual(isAllowedIdentityText(t.toUpperCase()), false);
  assert.strictEqual(isAllowedIdentityText(`the ${t} guy`), false);
  assert.strictEqual(isAllowedIdentityText(leet(t)), false);
  assert.strictEqual(isAllowedIdentityText(`xX_${s}_Xx`), false);
});

test('blocks accented, fullwidth and Cyrillic lookalike spellings', () => {
  const t = LONG[0];
  const cyr = t.replace(/a/g, '\u0430').replace(/e/g, '\u0435').replace(/o/g, '\u043e');
  const accented = t.replace(/a/g, '\u00e1').replace(/e/g, '\u00e9').replace(/i/g, '\u00ed');
  const fullwidth = Array.from(t).map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');
  assert.strictEqual(isAllowedIdentityText(cyr), false, 'cyrillic');
  assert.strictEqual(isAllowedIdentityText(accented), false, 'accented');
  assert.strictEqual(isAllowedIdentityText(fullwidth), false, 'fullwidth');
  assert.strictEqual(isAllowedIdentityText('Zo\u00eb Bj\u00f6rk'), true, 'ordinary accented name');
});

test('blocks long terms glued into other text', () => {
  assert.strictEqual(isAllowedIdentityText(`super${LONG[0]}99`), false);
  assert.strictEqual(isAllowedIdentityText(`${leet(LONG[1])}lord`), false);
});

test('allows ordinary words, including ones containing short terms', () => {
  const ok = ['Scunthorpe', 'Essex', 'cocktail', 'assassin', 'niggardly', 'Japan', 'Japanese',
    'spice', 'dagoba', 'fagin', 'Yiddish', 'chink', 'dyke', 'retard', 'spade', 'coon', 'Player', 'birch log'];
  for (const w of ok) assert.strictEqual(isAllowedIdentityText(w), true, w);
});

test('allows profanity and edgy names (chill policy)', () => {
  for (const w of ['shit happens', 'fuck yeah', 'Elite balls knowledge', '1tchy Scr0tum', 'big daddy'])
    assert.strictEqual(isAllowedIdentityText(w), true, w);
});

test('scrubRemovedWords hides removed words everywhere in a payload', () => {
  const removed = new Set(['badword']);
  const payload = {
    signatureWord: 'badword',
    overview: {
      best: [{ word: 'badword', points: 70 }, { word: 'zyzzyva', points: 72 }],
      fastest: { word: 'BADWORD', ms: 900 },
      slowest: { word: 'happily', ms: 9000 },
    },
    legendaries: [{ word: 'badword' }],
    words: ['happily', 'badword'],
    turns: [{ prompt: 'BAD', word: 'badword' }, { prompt: 'HAP', word: 'happily' }],
  };
  const out = scrubRemovedWords(payload, removed);
  assert.strictEqual(out.signatureWord, null);
  assert.deepStrictEqual(out.overview.best.map(b => b.word), ['zyzzyva']);
  assert.strictEqual(out.overview.fastest, null);
  assert.strictEqual(out.overview.slowest.word, 'happily');
  assert.deepStrictEqual(out.legendaries, []);
  assert.deepStrictEqual(out.words, ['happily']);
  assert.deepStrictEqual(out.turns.map(t => t.word), ['happily']);
  assert.strictEqual(payload.overview.best.length, 2, 'input not mutated');
});

test('scrubRemovedWords passes Dates and other non-plain objects through', () => {
  const when = new Date('2026-07-22T10:00:00Z');
  const out = scrubRemovedWords({ trophies: [{ id: 'leg_1', earned_at: when }] }, new Set(['x']));
  assert.ok(out.trophies[0].earned_at instanceof Date);
  assert.strictEqual(out.trophies[0].earned_at.toISOString(), '2026-07-22T10:00:00.000Z');
});
