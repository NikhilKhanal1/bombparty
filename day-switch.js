// ── Day switches (batch 96) ──────────────────────────────────────────────────
// On/off switches for scoring rules that must be the same for everyone on a UTC
// day: family tiers and living rarity. A change made in the admin Features tab
// is stored as pending and takes effect at the next 00:00 UTC, so the Daily and
// live games never mix grades within one UTC day.
//
// Stored per switch: its list of transitions (history), plus state, prev_state
// and effective_date of the newest one for reading by hand.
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

// Each switch keeps its transitions: [{ from, state }] sorted by from (the first
// is { from: 0, state: 'off' }). The state for day D is the last transition with
// from <= D, so a Daily run of day D that finishes after midnight still reads
// day D's state even if the switch changed again since (review fix: one stored
// transition was not enough when a change was made just after midnight).
const MAX_TRANSITIONS = 20;
const base = () => [{ from: 0, state: 'off' }];
const rows = new Map(NAMES.map(n => [n, base()]));
const forced = new Map(); // name -> 'on' | 'off'
let loadError = null; // the last boot read error, shown in admin

function isName(name) { return rows.has(name); }
function setOverride(name, state) {
  if (!rows.has(name)) return;
  if (state === 'on' || state === 'off') forced.set(name, state); else forced.delete(name);
}
function forcedState(name) { return forced.get(name) || null; }
function stateIn(list, d) {
  let st = 'off';
  for (const t of list) { if (t.from <= d) st = t.state; else break; }
  return st;
}
// The state in force on a UTC day (dateInt YYYYMMDD; null or undefined = today).
function stateOn(name, dateInt) {
  const f = forced.get(name);
  if (f) return f;
  const list = rows.get(name);
  if (!list) return 'off';
  return stateIn(list, dateInt == null ? todayInt() : dateInt);
}
function isOn(name, dateInt) { return stateOn(name, dateInt) === 'on'; }
function anyOn(dateInt) { for (const n of NAMES) if (isOn(n, dateInt)) return true; return false; }

// What the admin sees: the state today, and a pending change if there is one.
function view(name) {
  const today = todayInt();
  const list = rows.get(name) || base();
  const now = stateOn(name, today);
  const next = list.find(t => t.from > today);
  const pending = next && !forced.has(name) && next.state !== now ? { state: next.state, from: next.from } : null;
  return { name, state: now, pending, forced: forced.get(name) || null, today, loadError };
}

function normalize(list) {
  const out = [];
  for (const t of list.slice().sort((a, b) => a.from - b.from)) {
    const prev = out.length ? out[out.length - 1].state : 'off';
    if (t.state !== prev || !out.length) out.push({ from: t.from | 0, state: t.state === 'on' ? 'on' : 'off' });
  }
  if (!out.length || out[0].from !== 0) out.unshift({ from: 0, state: 'off' });
  return out.slice(-MAX_TRANSITIONS);
}
async function persist(storage, name, list) {
  if (!storage || typeof storage.setDaySwitch !== 'function') return;
  const last = list[list.length - 1];
  const prev = list.length > 1 ? list[list.length - 2].state : 'off';
  await storage.setDaySwitch(name, last.state, prev, last.from, list);
}
// Admin choice. Never changes today or any day already begun: past transitions
// are kept, a pending one is replaced, and the new state applies from tomorrow.
// Choosing the state in force today cancels a pending change.
async function set(storage, name, state) {
  if (!rows.has(name) || (state !== 'on' && state !== 'off')) throw new Error('bad switch');
  const build = (today) => {
    const kept = (rows.get(name) || base()).filter(t => t.from <= today);
    const cur = stateIn(kept, today);
    return normalize(state === cur ? kept : kept.concat([{ from: addDays(today, 1), state }]));
  };
  const today = todayInt();
  let next = build(today);
  await persist(storage, name, next);
  if (todayInt() !== today) { // midnight passed while saving: rebuild for the new day
    next = build(todayInt());
    await persist(storage, name, next);
  }
  rows.set(name, next);
  return view(name);
}

// Boot: read the stored rows. A failure is logged loudly and kept for the admin view.
async function load(storage, opts) {
  if (!storage || typeof storage.getDaySwitches !== 'function') return false;
  const tries = opts && opts.tries != null ? opts.tries : 5;
  const waitMs = opts && opts.waitMs != null ? opts.waitMs : 2000;
  for (let i = 0; i < tries; i++) {
    try {
      for (const r of await storage.getDaySwitches()) {
        if (!rows.has(r.name)) continue;
        let list = Array.isArray(r.history) ? r.history : null;
        if (!list) { // a row from before history was kept
          const ok = (x) => (x === 'on' ? 'on' : 'off');
          list = [{ from: 0, state: ok(r.prev_state) }, { from: Number(r.effective_date) || 0, state: ok(r.state) }];
        }
        rows.set(r.name, normalize(list.filter(t => t && Number.isFinite(Number(t.from))).map(t => ({ from: Number(t.from), state: t.state }))));
      }
      loadError = null;
      return true;
    } catch (err) {
      loadError = err.message || String(err);
      console.error('DAY SWITCHES NOT LOADED (family tiers and living rarity read as off):', loadError);
      if (i < tries - 1) await new Promise(res => setTimeout(res, waitMs));
    }
  }
  return false;
}
function resetForTests() { for (const n of NAMES) rows.set(n, base()); forced.clear(); loadError = null; }
function lastLoadError() { return loadError; }

module.exports = { NAMES, isName, isOn, anyOn, lastLoadError, stateOn, view, set, load, setOverride, forcedState, setClock, todayInt, addDays, resetForTests };
