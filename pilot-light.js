'use strict';
// Batch 99: The Pilot Light. One small line on the home page: games have been
// played somewhere every hour for N days (or hours). The light stays lit while
// at least one room game has finished in every clock hour (UTC hours). State
// is two numbers: when the unbroken run began and the last hour a game ended.
// They are saved at most once per hour (fire and forget), so a restart keeps
// the run. With no saved state the server rebuilds it once at boot from word
// events, off every game path.

const HOUR = 60 * 60 * 1000;
const hourOf = t => Math.floor(t / HOUR);

function createPilotLight({ storage, now = Date.now }) {
  let since = null;    // ms: first game end of the current unbroken run
  let lastHour = null; // hour index of the most recent game end
  let saving = false, saveAgain = false;
  let ready = false;     // init has finished
  let earlyFirst = null, earlyLast = null; // game ends seen before init finished (ms)

  function save() {
    if (saving) { saveAgain = true; return; }
    saving = true;
    Promise.resolve().then(() => storage.setPilotLight({ since, lastHour }))
      .catch(err => console.error('pilot light save failed:', err && err.message))
      .then(() => { saving = false; if (saveAgain) { saveAgain = false; save(); } });
  }

  // Rebuild from a list of hour indexes that had games, newest first.
  function fromHours(hours) {
    if (!hours || !hours.length) return;
    const h0 = hours[0];
    let start = h0;
    for (let i = 1; i < hours.length; i++) { if (hours[i] === start - 1) start = hours[i]; else if (hours[i] < start - 1) break; }
    lastHour = h0;
    since = start * HOUR; // the start of the first hour of the run
  }

  async function init() {
    try {
      const row = await storage.getPilotLight();
      if (row && row.lastHour != null) {
        lastHour = Number(row.lastHour);
        since = row.since != null ? new Date(row.since).getTime() : lastHour * HOUR;
      } else {
        const hours = await storage.pilotLightHours(); // newest first; [] on the memory backend
        if (hours && hours.length) { fromHours(hours.map(Number)); save(); }
      }
    } catch (err) {
      console.error('pilot light not loaded:', err && err.message); // never blocks boot
    }
    ready = true;
    // Games that ended while loading: replayed in order on top of the saved run.
    if (earlyFirst != null) { const a = earlyFirst, b = earlyLast; earlyFirst = earlyLast = null; record(a); if (b !== a) record(b); }
  }

  function record(t) {
    const h = hourOf(t);
    if (lastHour === h) return;
    if (lastHour != null && h < lastHour) return;
    if (lastHour == null || h - lastHour > 1) since = t; // the run broke: a new one starts now
    lastHour = h;
    save();
  }

  // A room game finished. O(1); a save only when the hour changes. Before init
  // has read the saved run, only the time is noted, so a saved run is never
  // overwritten by a game that ended during boot.
  function onGameEnd() {
    const t = now();
    if (!ready) { if (earlyFirst == null) earlyFirst = t; earlyLast = t; return; }
    record(t);
  }

  // { lit, since, hours } for the home line. Lit while the previous hour or
  // this one had a game; the current hour still has time to get one.
  function status() {
    const t = now();
    if (!ready) return { lit: false }; // not loaded yet
    if (lastHour == null || since == null || hourOf(t) - lastHour > 1) return { lit: false };
    return { lit: true, since, hours: Math.floor((t - since) / HOUR) };
  }

  return { init, onGameEnd, status, _fromHours: fromHours };
}

module.exports = { createPilotLight, HOUR };
