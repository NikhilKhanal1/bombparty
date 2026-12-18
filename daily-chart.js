// ── Daily score chart v2 (batch 96) ──────────────────────────────────────────
// The Daily results chart behind the 'daily_chart_v2' preview switch: bars on a
// fixed axis for the whole UTC day. The axis max is the highest Daily top score
// of the previous 14 days, rounded up to the next 100 (at least 100), read once
// per day and cached; scores above it go in the last bar ("+"). The chart is
// hidden (only the line shows) until MIN_PLAYERS runs have finished that day.
const BARS = 20;
const MIN_PLAYERS = 20;
const LOOKBACK_DAYS = 14;

function dateIntOf(d) { return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); }
function addDays(dateInt, k) {
  const d = new Date(Date.UTC(Math.floor(dateInt / 10000), Math.floor(dateInt / 100) % 100 - 1, dateInt % 100));
  return dateIntOf(new Date(d.getTime() + k * 86400000));
}

// Highest top score, rounded up to the next 100 (an exact 300 stays 300), at least 100.
function axisMaxFrom(tops) {
  let m = 0;
  for (const t of tops || []) { const v = Number(t); if (Number.isFinite(v) && v > m) m = v; }
  return Math.max(100, Math.ceil(m / 100) * 100);
}

// scores: every finished run's score today (any order). Returns the payload the
// client draws. bins is null until there are enough players.
function buildChart(scores, myScore, axisMax, opts) {
  const bars = (opts && opts.bars) || BARS;
  const minPlayers = (opts && opts.minPlayers) || MIN_PLAYERS;
  const max = Math.max(100, axisMax | 0);
  const width = max / bars;
  const binOf = (sc) => Math.max(0, Math.min(bars - 1, Math.floor(Math.max(0, sc) / width)));
  const counts = new Array(bars).fill(0);
  for (const sc of scores) if (Number.isFinite(sc)) counts[binOf(sc)]++;
  const players = counts.reduce((a, b) => a + b, 0);
  // "Most players scored under X": the lowest bar edge with more than half the runs below it.
  let under = null, cum = 0;
  for (let k = 0; k < bars - 1; k++) {
    cum += counts[k];
    if (cum * 2 > players) { under = Math.round((k + 1) * width); break; }
  }
  return {
    players,
    score: myScore,
    max,
    width,
    bins: players >= minPlayers ? counts : null,
    you: binOf(myScore),
    under,                                  // null when at least half scored in the top bar
    over: under == null ? Math.round((bars - 1) * width) : null, // then: at least half scored this or more
    minPlayers,
  };
}

// One read per UTC day, shared by concurrent requests. A failed read is not
// cached (the chart is left out until a read works), so the axis can never
// change within a day once it has been shown.
function createAxis(storage, opts) {
  const lookback = (opts && opts.lookbackDays) || LOOKBACK_DAYS;
  const timeoutMs = (opts && opts.timeoutMs) || 1500;
  let cache = null; // { dateInt, promise }
  return function axisFor(dateInt) {
    if (cache && cache.dateInt === dateInt) return cache.promise;
    const entry = { dateInt, promise: null };
    let t;
    entry.promise = Promise.race([
      Promise.resolve().then(() => storage.getDailyTopScores(addDays(dateInt, -lookback), dateInt)),
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), timeoutMs); }),
    ]).then(rows => axisMaxFrom((rows || []).map(r => r.top)))
      .finally(() => clearTimeout(t));
    entry.promise.catch(() => { if (cache === entry) cache = null; });
    cache = entry;
    return entry.promise;
  };
}

module.exports = { BARS, MIN_PLAYERS, LOOKBACK_DAYS, axisMaxFrom, buildChart, createAxis, addDays };
