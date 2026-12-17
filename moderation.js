// ── Moderation (batch 57) ────────────────────────────────────────────────────
// Policy: keep it chill. The ONLY content blocked anywhere is slurs. Profanity,
// crude names and sexual words are fine; players mute and report the rest, and
// the admin page handles what slips through.
//
// isAllowedIdentityText guards public identity text (display names, bios, guest
// and daily names). data/blocklist.txt is matched two ways:
//   - terms of 5+ letters as SUBSTRINGS of the normalized text, which catches
//     glued and leetspeak spellings ("xX_n1gg3r_Xx");
//   - shorter terms only as WHOLE WORDS, because as substrings they would hit
//     ordinary words (the Scunthorpe problem).
// Known, accepted gap: a short term spelled with separators ("f a g") passes.
// Do not widen the matching to close it; reports cover that case.
//
// scrubRemovedWords hides words removed from the dictionary (data/removals.txt)
// on every historic surface: removal stops new plays, but past plays still sit
// in word_events.
const fs = require('fs');
const path = require('path');

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
// Cyrillic and Greek letters that look identical to Latin ones. NFKD (below)
// already folds accents and fullwidth forms; it does not touch these.
const HOMOGLYPH = {
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y',
  '\u0456': 'i', '\u043a': 'k', '\u0455': 's', '\u0501': 'd', '\u0261': 'g', '\u0131': 'i', '\u0458': 'j',
  '\u03bf': 'o', '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v', '\u03c1': 'p',
};

// blocklist.txt lines: a plain term is blocked; a `+word` line is an ALLOWED
// CONTAINER, a real dictionary word that happens to contain a long term
// ("snigger", "squawk"). Containers are blanked out before the substring scan,
// so the real word passes while the term glued to anything else is still caught.
function loadBlocklist() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'data', 'blocklist.txt'), 'utf8');
    return raw.split('\n').map(l => l.trim().toLowerCase()).filter(l => l && !l.startsWith('#'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}
const LINES = loadBlocklist();
const BLOCKLIST = LINES.filter(l => !l.startsWith('+'));
const CONTAINERS = LINES.filter(l => l.startsWith('+')).map(l => l.slice(1)).sort((a, b) => b.length - a.length);
const LONG_TERMS = BLOCKLIST.filter(t => t.length >= 5);
const SHORT_TERMS = new Set(BLOCKLIST.filter(t => t.length <= 4));

function deLeet(text) {
  const folded = String(text == null ? '' : text).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return Array.from(folded).map(c => LEET[c] || HOMOGLYPH[c] || c).join('');
}
function normalize(text) {
  return deLeet(text).replace(/[^a-z]/g, '').replace(/(.)\1{2,}/g, '$1$1');
}

function isAllowedIdentityText(text) {
  let flat = normalize(text);
  for (const c of CONTAINERS) if (flat.includes(c)) flat = flat.split(c).join('#');
  if (LONG_TERMS.some(t => flat.includes(t))) return false;
  const tokens = deLeet(text).split(/[^a-z]+/).filter(Boolean);
  if (tokens.some(t => SHORT_TERMS.has(t))) return false;
  return true;
}

// Deep-scrub a JSON payload: drop array items that are a removed word (string)
// or an object whose `word` is a removed word; null any object-valued field
// whose `word` is removed (career fastest/slowest); null a removed
// signatureWord. Returns a new value; the input is not mutated.
function scrubRemovedWords(value, removed) {
  if (!removed || removed.size === 0) return value;
  const isRemoved = w => typeof w === 'string' && removed.has(w.toLowerCase());
  const walk = (v) => {
    if (Array.isArray(v)) {
      return v
        .filter(item => !isRemoved(item) && !(item && typeof item === 'object' && isRemoved(item.word)))
        .map(walk);
    }
    // Only plain objects are rebuilt. Anything else (a Date from a TIMESTAMPTZ
    // column, a Buffer) passes through untouched: Object.entries on a Date is
    // empty, and rebuilding it would turn it into {}.
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (val && typeof val === 'object' && !Array.isArray(val) && isRemoved(val.word)) out[k] = null;
        else if (k === 'signatureWord' && isRemoved(val)) out[k] = null;
        else out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}

module.exports = { isAllowedIdentityText, scrubRemovedWords, normalize, BLOCKLIST };
