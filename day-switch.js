// ── Day switches (batch 96) ──────────────────────────────────────────────────
// On/off switches for scoring rules that must be the same for everyone on a UTC
// day: family tiers and living rarity. A change made in the admin Features tab
// is stored as pending and takes effect at the next 00:00 UTC, so the Daily and
// live games never mix grades within one UTC day.
//
// Stored per switch: state (the newest choice), prev_state (what applies before
// effective_date) and effective_date (YYYYMMDD, the first UTC day of `state`).
// The state for day D is: D >= effective_date ? state : prev_state.
//
// BP_FEATURES="family_tiers=on" (and for living rarity also BP_LIVE_RARITY)
// force a state for tests and local runs, for every day, and win over the
// stored one; the server passes those in as overrides.
const NAMES = ['family_tiers', 'living_rarity'];

function dateIntOf(d) { return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); }
function addDays(dateInt, k) {
  const d = new Date(Date.UTC(Math.floor(dateInt / 10000), Math.floor(dateInt / 100) % 100 - 1, dateInt % 100));
  return dateIntOf(new Date(d.getTime() + k * 86400000));
}
let clock = () => Date.now();
function setClock(fn) { clock = typeof fn === 'function' ? fn : () => Date.now(); } // tests only
let _dayNo = -1, _dayInt = 0;
function todayInt() {
  const now = clock();
  const dn = Math.floor(now / 86400000);
  if (dn !== _dayNo) { _dayNo = dn; _dayInt = dateIntOf(new Date(now)); }
  return _dayInt;
}

const rows = new Map(NAMES.map(n => [n, { state: 'off', prev: 'off', from: 0 }]));
const forced = new Map(); // name -> 'on' | 'off'

function isName(name) { return rows.has(name); }
function setOverride(name, state) {
  if (!rows.has(name)) return;
  if (state === 'on' || state === 'off') forced.set(name, state); else forced.delete(name);
}
function forcedState(name) { return forced.get(name) || null; }
// The state in force on a UTC day (dateInt YYYYMMDD; null or undefined = today).
function stateOn(name, dateInt) {
  const f = forced.get(name);
  if (f) return f;
  const r = rows.get(name);
  if (!r) return 'off';
  const d = dateInt == null ? todayInt() : dateInt;
  return d >= r.from ? r.state : r.prev;
}
function isOn(name, dateInt) { return stateOn(name, dateInt) === 'on'; }

// What the admin sees: the state today, and a pending change if there is one.
function view(name) {
  const today = todayInt();
  const r = rows.get(name);
  const now = stateOn(name, today);
  const pending = r && !forced.has(name) && r.from > today && r.state !== r.prev ? { state: r.state, from: r.from } : null;
  return { name, state: now, pending, forced: forced.get(name) || null, today };
}

// Admin choice. Never changes today: the new state applies from tomorrow. Choosing
// the state already in force today cancels a pending change.
async function set(storage, name, state) {
  if (!rows.has(name) || (state !== 'on' && state !== 'off')) throw new Error('bad switch');
  const today = todayInt();
  const cur = stateOn(name, today);
  const next = state === cur ? { state, prev: cur, from: today } : { state, prev: cur, from: addDays(today, 1) };
  if (storage && typeof storage.setDaySwitch === 'function') await storage.setDaySwitch(name, next.state, next.prev, next.from);
  // Midnight passed while saving: the new day already began on the old state, so
  // the change moves to the midnight after it.
  if (todayInt() !== today && next.from > today) {
    next.from = addDays(todayInt(), 1);
    if (storage && typeof storage.setDaySwitch === 'function') await storage.setDaySwitch(name, next.state, next.prev, next.from);
  }
  rows.set(name, next);
  return view(name);
}

// Boot: read the stored rows. Retried for a few seconds: a switch that is on must
// not be read as off for the first games of the day.
async function load(storage, opts) {
  if (!storage || typeof storage.getDaySwitches !== 'function') return false;
  const tries = opts && opts.tries != null ? opts.tries : 5;
  const waitMs = opts && opts.waitMs != null ? opts.waitMs : 2000;
  for (let i = 0; i < tries; i++) {
    try {
      for (const r of await storage.getDaySwitches()) {
        if (!rows.has(r.name)) continue;
        const ok = (s) => (s === 'on' ? 'on' : 'off');
        rows.set(r.name, { state: ok(r.state), prev: ok(r.prev_state), from: Number(r.effective_date) || 0 });
      }
      return true;
    } catch (err) {
      console.error('day switches load failed:', err.message);
      if (i < tries - 1) await new Promise(res => setTimeout(res, waitMs));
    }
  }
  return false;
}
function resetForTests() { for (const n of NAMES) rows.set(n, { state: 'off', prev: 'off', from: 0 }); forced.clear(); }

module.exports = { NAMES, isName, isOn, stateOn, view, set, load, setOverride, forcedState, setClock, todayInt, addDays, resetForTests };
