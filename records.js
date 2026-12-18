// Batch 97: records. Tracking (for everyone signed in, whatever the preview
// switches say) behind play history, the Nemesis card, First Footprint and the
// money tree. What players SEE is gated in server.js and the client.
//
// Rules this file keeps:
//   - Signed-in accounts only. Guests are never written.
//   - Nothing here is awaited by gameplay and nothing here throws into it. Hooks
//     do a few comparisons and push onto small in-memory batches; a timer writes
//     the batches one statement at a time on the records connections (never the
//     game's pool). When a batch is full, new items are dropped and counted.
//   - Practice never calls in here. The Daily only marks a play day.
//   - With no database (memory backend) every hook is a no-op.

const { countIdentities } = require('./secret-trophies');

const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const dateIntOf = (t) => { const d = new Date(t); return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); };
const isoOfDateInt = (n) => `${Math.floor(n / 10000)}-${String(Math.floor(n / 100) % 100).padStart(2, '0')}-${String(n % 100).padStart(2, '0')}`;
const nextDateInt = (n) => { const t = Date.UTC(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100) + DAY_MS; return dateIntOf(t); };

// Gold: the only gold moment is a top 1% finish in a Daily that at least 100
// players finished. Decided once the day is over, from stored runs.
const GOLD_MIN_FINISHERS = 100;
const GOLD_KIND = 'daily_top1';
function goldUids(ranks) {
  const n = (ranks || []).length;
  if (n < GOLD_MIN_FINISHERS) return [];
  const cut = Math.floor(n / 100);
  return [...new Set(ranks.filter(r => r.rank <= cut && r.userId != null).map(r => r.userId))];
}

// Finishing places for everyone seated at any point. Winner first; then anyone
// still standing; then the eliminated, last out placed highest (a Scramble
// round that takes several players out gives them the same place); then
// players who left, last to leave placed highest. Returns Map player -> place.
function placements(game, winner, outs) {
  const everyone = [...(game.players || []), ...(game.departed || [])];
  const placed = new Map();
  let next = 1;
  const put = (p, place) => { if (p && !placed.has(p)) placed.set(p, place); };
  if (winner) { put(winner, next); next = placed.size + 1; }
  for (const p of game.players || []) if (p.lives > 0 && !placed.has(p)) put(p, next);
  next = placed.size + 1;
  const out = (outs || []).slice().reverse();
  for (let i = 0; i < out.length;) {
    const key = out[i].key;
    let j = i;
    const group = [];
    while (j < out.length && out[j].key === key) { if (!placed.has(out[j].p)) group.push(out[j].p); j++; }
    for (const p of group) put(p, next);
    next = placed.size + 1;
    i = j;
  }
  const gone = (game.departed || []).slice().reverse();
  for (const p of gone) if (!placed.has(p)) { put(p, next); next = placed.size + 1; }
  for (const p of everyone) if (!placed.has(p)) { put(p, next); next = placed.size + 1; }
  return placed;
}

function createRecords({
  storage,
  now = () => Date.now(),
  log = (...x) => console.error(...x),
  flushMs = 2000,
  batchMax = 2000,         // items waiting per kind; when full, new ones are dropped
  ownedMax = 50000,        // words known to have a first owner already
  daysMax = 20000,         // (account, day) pairs already marked
  afkRetire = 3,           // consecutive silent turns after which the game retires a seat as away
} = {}) {
  const enabled = !!storage && storage.name === 'postgres' && typeof storage.recordGameResults === 'function';
  const results = [];               // game_results rows
  const knocks = new Map();         // 'victim:killer' -> count
  const firsts = new Map();         // word -> { word, userId, mode }
  const days = new Map();           // 'uid:day' -> { userId, day, room, daily }
  const owned = new Set();          // words already claimed (no write needed)
  const marked = new Set();         // 'uid:day:room|daily' already written
  let timer = null, flushing = false, dropped = 0;
  const stats = { flushes: 0, failed: 0, results: 0, knockouts: 0, firsts: 0, days: 0 };
  const okUid = u => u != null && Number.isSafeInteger(Number(u)) && Number(u) > 0;

  function schedule() {
    if (timer || !enabled) return;
    timer = setTimeout(flush, flushMs);
    if (timer.unref) timer.unref();
  }
  async function flush() {
    timer = null;
    if (flushing) { schedule(); return; }
    flushing = true;
    stats.flushes += 1;
    const r = results.splice(0);
    const k = [...knocks.entries()].map(([key, n]) => { const [victim, killer] = key.split(':').map(Number); return { victim, killer, n }; });
    knocks.clear();
    const f = [...firsts.values()]; firsts.clear();
    const d = [...days.values()]; days.clear();
    const step = async (label, fn, undo) => {
      try { await fn(); } catch (err) { stats.failed += 1; if (undo) undo(); log('records ' + label + ' write failed:', err && err.message); }
    };
    if (r.length) await step('game results', async () => { await storage.recordGameResults(r); stats.results += r.length; });
    if (k.length) await step('knockouts', async () => { await storage.recordKnockouts(k); stats.knockouts += k.length; });
    if (f.length) await step('first footprint', async () => {
      await storage.claimFirstWords(f); stats.firsts += f.length;
      for (const x of f) remember(owned, x.word, ownedMax);
    });
    if (d.length) await step('play days', async () => { await storage.markPlayDays(d); stats.days += d.length; },
      () => { for (const x of d) { marked.delete(x.userId + ':' + x.day + ':room'); marked.delete(x.userId + ':' + x.day + ':daily'); } });
    if (dropped) { log('records: dropped ' + dropped + ' waiting items (batch full)'); dropped = 0; }
    flushing = false;
    if (results.length || knocks.size || firsts.size || days.size) schedule();
  }
  function remember(set, key, max) { if (set.size >= max) set.clear(); set.add(key); }
  function markDay(uid, kind) {
    if (!okUid(uid)) return;
    uid = Number(uid);
    const dayIso = utcDay(now());
    const mk = uid + ':' + dayIso + ':' + kind;
    if (marked.has(mk)) return;
    const key = uid + ':' + dayIso;
    const cur = days.get(key);
    if (!cur && days.size >= batchMax) { dropped += 1; return; }
    remember(marked, mk, daysMax);
    days.set(key, { userId: uid, day: dayIso, room: (cur && cur.room) || kind === 'room', daily: (cur && cur.daily) || kind === 'daily' });
    schedule();
  }
  const safe = fn => (...args) => { if (!enabled) return; try { return fn(...args); } catch (err) { log('records failed:', err && err.message); } };

  // ── Room games (Classic, Scramble, Sabotage, Quick Play) ──
  const gameStart = safe((game) => {
    if (!game) return;
    game.r97 = { fair: countIdentities(game.seatIds) >= 2, outs: [], seq: 0, lastAcc: null };
  });
  const turnStart = safe((game) => {
    if (!game || !game.r97) return;
    game.r97.seq += 1;
  });
  const accepted = safe((game, p, word) => {
    if (!game || !game.r97 || !p) return;
    const r = game.r97;
    if (game.mode !== 'scramble') r.lastAcc = { p, seq: r.seq };
    // First Footprint: signed-in players only. One small batched write per word
    // this process has not already seen claimed.
    if (okUid(p.userId) && !owned.has(word) && !firsts.has(word)) {
      if (firsts.size >= batchMax) { dropped += 1; return; }
      firsts.set(word, { word, userId: Number(p.userId), mode: game.mode });
      schedule();
    }
  });
  // A life is gone. On elimination: remember the order, and credit the knockout.
  // Classic: the player who landed a word on the turn just before the fatal
  // one. Sabotage: the opponent. Scramble: nobody. A seat retired as away
  // (afk) credits nobody.
  const lifeLost = safe((room, game, p) => {
    if (!game || !game.r97 || !p || p.lives > 0) return;
    const r = game.r97;
    r.outs.push({ p, key: game.mode === 'scramble' ? 'r' + game.round : 's' + r.outs.length });
    if (!r.fair || !okUid(p.userId)) return;
    if (Number(p.afkTimeouts || 0) >= afkRetire) return;
    let killer = null;
    if (game.mode === 'classic' && r.lastAcc && r.lastAcc.seq === r.seq - 1 && r.lastAcc.p !== p) killer = r.lastAcc.p;
    else if (game.mode === 'sabotage') killer = (game.players || []).find(x => x !== p) || null;
    if (!killer || !okUid(killer.userId) || Number(killer.userId) === Number(p.userId)) return;
    const key = Number(p.userId) + ':' + Number(killer.userId);
    if (!knocks.has(key) && knocks.size >= batchMax) { dropped += 1; return; }
    knocks.set(key, (knocks.get(key) || 0) + 1);
    schedule();
  });
  const gameEnd = safe((room, game, winner) => {
    if (!game || !game.r97) return;
    if (!game.usedWords || game.usedWords.size === 0) return; // nobody played a word: not a game
    const everyone = [...(game.players || []), ...(game.departed || [])];
    const places = placements(game, winner, game.r97.outs);
    const seen = new Set();
    for (const p of everyone) {
      if (!okUid(p.userId) || seen.has(Number(p.userId))) continue;
      seen.add(Number(p.userId));
      if (results.length >= batchMax) { dropped += 1; continue; }
      results.push({ userId: Number(p.userId), gameId: game.gameId, mode: game.mode, quickplay: !!(room && room.quickplay),
        place: places.get(p) || null, players: everyone.length, words: (p.stats && p.stats.words ? p.stats.words.length : 0) });
      markDay(p.userId, 'room');
    }
    for (const u of game.seatUserIds || []) markDay(u, 'room');
    schedule();
  });
  // ── Daily ──
  const dailyEnd = safe((session) => { if (session) markDay(session.userId, 'daily'); });

  // ── Gold days and the one-off backfill (paced, resumable, off the request path) ──
  const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
  const backfill = { running: false, stage: null, done: false, progress: null, error: null };
  const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
  const PREFIXES = [];
  for (const a of LETTERS) for (const b of LETTERS) PREFIXES.push(a + b);
  async function runBackfill({ pauseMs = 150, usersPerStep = 10 } = {}) {
    if (!enabled || backfill.running) return backfill;
    backfill.running = true; backfill.error = null;
    try {
      const st = (await storage.recordsMetaGet('b97_backfill')) || { stage: 'firsts', cursor: 0 };
      const save = () => storage.recordsMetaSet('b97_backfill', st);
      if (st.stage === 'firsts') {
        for (let i = st.cursor | 0; i < PREFIXES.length; i++) {
          backfill.stage = 'firsts'; backfill.progress = { done: i, total: PREFIXES.length };
          await storage.backfillFirsts(i === 0 ? null : PREFIXES[i], i + 1 < PREFIXES.length ? PREFIXES[i + 1] : null);
          st.cursor = i + 1;
          if ((i + 1) % 26 === 0) { await save(); log('records backfill: first footprint ' + (i + 1) + '/' + PREFIXES.length); }
          await sleep(pauseMs);
        }
        st.stage = 'games'; st.cursor = 0; await save();
        log('records backfill: first footprint done');
      }
      for (const stage of ['games', 'days']) {
        if (st.stage !== stage) continue;
        let done = 0;
        for (;;) {
          const ids = await storage.backfillAccountIds(st.cursor | 0, usersPerStep);
          if (!ids.length) break;
          if (stage === 'games') await storage.backfillGameResults(ids); else await storage.backfillPlayDays(ids);
          st.cursor = ids[ids.length - 1]; done += ids.length;
          backfill.stage = stage; backfill.progress = { accountsDone: done, lastId: st.cursor };
          await save();
          if (done % 100 < usersPerStep) log('records backfill: ' + stage + ' ' + done + ' accounts');
          await sleep(pauseMs);
        }
        st.stage = stage === 'games' ? 'days' : 'done'; st.cursor = 0; await save();
        log('records backfill: ' + stage + ' done');
      }
      backfill.done = st.stage === 'done';
      backfill.stage = st.stage; backfill.progress = null;
    } catch (err) {
      backfill.error = err && err.message;
      log('records backfill stopped (will resume from its last step):', err && err.message);
    }
    backfill.running = false;
    return backfill;
  }
  // Every finished Daily day not yet judged, oldest first, one day per step.
  let goldRunning = false;
  async function runGold({ pauseMs = 150 } = {}) {
    if (!enabled || goldRunning) return null;
    goldRunning = true;
    let judged = 0, golds = 0;
    try {
      let through = await storage.recordsMetaGet('b97_gold_through');
      if (through == null) { const range = await storage.dailyDateRange(); if (range.lo == null) return { judged, golds }; through = range.lo - 1; }
      // date ints are not contiguous across months; walk real days.
      let d = nextDateInt(Number(through));
      // Only days before yesterday: every run that started before midnight
      // (and its grace) has long been stored by then.
      const yesterday = dateIntOf(now() - DAY_MS);
      for (let guard = 0; d < yesterday && guard < 4000; guard++) {
        const ranks = await storage.dailyRanks(d);
        const uids = goldUids(ranks);
        if (uids.length) golds += await storage.markGold(uids, isoOfDateInt(d), GOLD_KIND);
        await storage.recordsMetaSet('b97_gold_through', d);
        judged += 1;
        d = nextDateInt(d);
        await sleep(pauseMs);
      }
    } catch (err) { log('records gold job failed:', err && err.message); }
    finally { goldRunning = false; }
    return { judged, golds };
  }

  async function idle() {
    for (let i = 0; i < 5000; i++) {
      if (!timer && !flushing && !results.length && !knocks.size && !firsts.size && !days.size) return;
      if (timer) { clearTimeout(timer); timer = null; await flush(); continue; }
      await new Promise(r => setTimeout(r, 2));
    }
  }
  return { enabled, gameStart, turnStart, accepted, lifeLost, gameEnd, dailyEnd, runBackfill, runGold, backfill,
    _flush: idle, _stats: stats, _state: () => ({ results: results.length, knocks: knocks.size, firsts: firsts.size, days: days.size }) };
}

module.exports = { createRecords, placements, goldUids, GOLD_MIN_FINISHERS, dateIntOf, nextDateInt, isoOfDateInt };
