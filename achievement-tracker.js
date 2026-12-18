// Batch 80: applies achievements.js to live server events.
//
// Rules this file keeps:
//   - Signed-in accounts only. A missing uid is ignored everywhere.
//   - Nothing here is awaited by gameplay and nothing here throws into it:
//     every entry point is fire-and-forget and logs its own failures.
//   - Database safety. At most ONE achievement database operation is in flight
//     at any time, across all accounts. Each has a time limit (opTimeoutMs);
//     one that runs over is abandoned and retried later, and the next one does
//     not start until the slow one has really ended. (storage.js additionally
//     runs these on their own single connection, never the game's pool.)
//   - Nothing is loaded on connect. An account is loaded on its first tracked
//     event or when it opens its achievements list, through the same queue, so
//     hundreds of players reconnecting after a deploy cost nothing up front.
//   - Counters live in memory once loaded, so events keep counting while the
//     database is slow; the next successful save writes the current values.
//     The server is a single process (rooms live in memory), which is what
//     makes the in-memory copy safe.
//   - Waiting work is bounded (queueMax). When full, the oldest waiting work
//     is dropped: a dropped save is covered by the next save of that account.
//   - With no database (memory backend) every call is a no-op.
const A = require('./achievements');

const INVITE_TTL_MS = 10 * 60 * 1000;
const INVITE_MAX = 5000;
const PER_ACCOUNT_PENDING_MAX = 300;
const REFRESH_MIN_MS = 60 * 1000;      // a claim can re-merge history at most this often per account
const CLOCK_TTL_MS = 60 * 60 * 1000;   // how long one reading of the database clock is trusted

function createTracker({
  storage, emit,
  now = () => Date.now(),
  log = (...x) => console.error(...x),
  opTimeoutMs = 5000,          // one database operation may take this long
  queueMax = 5000,             // accounts waiting for the database, and buffered events
  cacheMax = 3000,             // accounts kept in memory; idle ones dropped first
  historyRetryMs = 10 * 60 * 1000, // a failed history merge waits this long; live counting carries on
  saveRetryMs = 30 * 1000,     // a failed load or save waits this long
  viewTimeoutMs = 4000,        // GET /me/achievements gives up after this
  tickMs = 10 * 1000,          // how often waiting retries are looked at (0 = no timer, tests)
} = {}) {
  const enabled = !!storage && storage.name === 'postgres' && typeof storage.achLoad === 'function';
  const accounts = new Map(); // uid -> account record (see account())
  const queue = [];           // uids waiting for the worker, oldest first, each at most once
  const invites = new Map();  // "to:CODE" -> { from, at }
  let pendingTotal = 0;       // buffered events across all accounts
  let working = false;
  let dropped = 0;
  let clock = null;           // { offset, err, at }: database clock minus this process's clock
  const stats = { ops: 0, maxInFlight: 0, inFlight: 0, timeouts: 0 };

  const okUid = uid => Number.isSafeInteger(uid) && uid > 0;

  function account(uid) {
    let acc = accounts.get(uid);
    if (!acc) {
      acc = {
        uid, st: null,          // st = { counters, earned: Map(id -> earned_at) } once loaded
        pending: [],            // events not applied yet: { build, played, at }
        dirty: new Set(),       // counters changed in memory and not yet saved
        silent: new Set(),      // ids earned from old history: saved, never announced
        queued: false, retryAt: 0,
        histRetryAt: 0, forceHistory: false, firstAt: null,
        waiters: [],            // callbacks run after the next completed pass: fn(err, passResult)
        daily: null,            // { day, gameId }: the Daily run that counts today
        lastRefresh: 0,
        legWords: null,         // batch 101: Set of different Legendary words, loaded with st
      };
      accounts.set(uid, acc);
    }
    return acc;
  }
  const histNeeded = acc => acc.forceHistory || !acc.st || Number(acc.st.counters[A.BF_STAT] || 0) < A.BACKFILL_VERSION;

  // ── One database operation at a time, each with a time limit ──
  let gate = Promise.resolve();
  function op(fn) {
    const run = gate.then(async () => {
      stats.ops += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      let timer, timedOut = false;
      const real = Promise.resolve().then(fn);
      const limit = new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error('achievement database operation timed out')); }, opTimeoutMs); });
      try {
        return await Promise.race([real, limit]);
      } catch (err) {
        if (timedOut) {
          stats.timeouts += 1;
          // Hold the slot until the slow operation has really ended (bounded,
          // in case it never does), so a second one cannot pile up behind it.
          let t2;
          await Promise.race([real.catch(() => {}), new Promise(r => { t2 = setTimeout(r, opTimeoutMs * 2); })]);
          clearTimeout(t2);
        }
        throw err;
      } finally {
        clearTimeout(timer);
        stats.inFlight -= 1;
      }
    });
    gate = run.catch(() => {});
    return run;
  }

  // The database's clock, as an offset from ours. History is cut off at a
  // database time, so a row written by the very event that triggered the merge
  // is never read as history and then counted live as well.
  async function dbTime(appMs) {
    if (!clock || now() - clock.at > CLOCK_TTL_MS) {
      const t0 = now();
      const db = new Date(await op(() => storage.achDbNow())).getTime();
      const t1 = now();
      if (!Number.isFinite(db)) throw new Error('no database clock');
      clock = { offset: db - (t0 + t1) / 2, err: (t1 - t0) / 2, at: t1 };
    }
    return new Date(Math.floor(appMs + clock.offset - clock.err - 5));
  }

  function dropPending(acc) {
    pendingTotal -= acc.pending.length;
    dropped += acc.pending.length;
    acc.pending = [];
  }
  function schedule(acc) {
    if (acc.queued || now() < acc.retryAt) return;
    acc.queued = true;
    queue.push(acc.uid);
    while (queue.length > queueMax) { // full: the oldest waiting account gives way
      const old = accounts.get(queue.shift());
      if (old) { old.queued = false; dropPending(old); dropped += 1; }
    }
    kick();
  }
  function kick() {
    if (working) return;
    working = true;
    (async () => {
      while (queue.length) {
        const acc = accounts.get(queue.shift());
        if (!acc) continue;
        acc.queued = false;
        let result = null, error = null;
        try { result = await service(acc); }
        catch (err) { error = err; log('achievements failed:', err && err.message); }
        const waiters = acc.waiters; acc.waiters = [];
        for (const w of waiters) { try { w(error, result); } catch (e) { /* a waiter never breaks the worker */ } }
        if (!error && (acc.pending.length || acc.dirty.size || acc.forceHistory)) schedule(acc);
      }
      working = false;
      trim();
    })().catch((err) => { working = false; log('achievements worker failed:', err && err.message); });
  }
  // Forget idle accounts beyond the cap (nothing unsaved, nothing waiting).
  function trim() {
    if (accounts.size <= cacheMax) return;
    for (const [uid, acc] of accounts) {
      if (accounts.size <= cacheMax) break;
      if (!acc.queued && !acc.pending.length && !acc.dirty.size && !acc.waiters.length && !acc.forceHistory) accounts.delete(uid);
    }
  }
  // Retries whose wait is over. Called on a timer, and by tests.
  function tick() {
    for (const acc of accounts.values()) {
      if (!acc.queued && now() >= acc.retryAt && (acc.pending.length || acc.dirty.size || acc.forceHistory)) schedule(acc);
    }
    if (dropped) { log('achievements: dropped ' + dropped + ' waiting items (queue full)'); dropped = 0; }
  }
  if (enabled && tickMs > 0) { const t = setInterval(tick, tickMs); if (t.unref) t.unref(); }

  function applyTo(acc, ops) {
    for (const k of A.applyOps(acc.st.counters, ops)) acc.dirty.add(k);
  }
  function applyEvent(acc, item, ops) {
    const day = item.played ? A.dayOps(acc.st.counters, A.dayNumber(item.at)) : [];
    applyTo(acc, [...day, ...(ops || [])]);
  }

  // Everything one account needs from the database right now: load, history
  // (once), buffered events, save. Each step is one queued operation.
  async function service(acc) {
    const uid = acc.uid;
    const started = now();
    if (!acc.st) {
      let row;
      try { row = await op(() => storage.achLoad(uid)); }
      catch (err) { acc.retryAt = now() + saveRetryMs; throw err; }
      if (!row) { dropPending(acc); accounts.delete(uid); return null; } // no such account
      // Batch 101: the account's different Legendary words come with the load,
      // so a loaded account always has its set.
      acc.legWords = new Set((row.legendaryWords || []).map(w => String(w).toLowerCase()));
      acc.st = { counters: { ...(row.counters || {}) }, earned: new Map((row.earned || []).map(e => [e.id, e.earned_at])) };
      // A set read from word_events can only be at least what was saved, apart
      // from Daily replays; max keeps whichever is larger.
      applyTo(acc, [{ stat: A.LEGENDARY_DISTINCT, max: acc.legWords.size }]);
    }
    const result = { awarded: 0, historyOk: null };

    // History, once per account (or when asked again). A failure waits ten
    // minutes; live counting carries on meanwhile.
    if (histNeeded(acc) && now() >= acc.histRetryAt) {
      try {
        const firstTime = Number(acc.st.counters[A.BF_STAT] || 0) < A.BACKFILL_VERSION;
        // Cut history at the oldest event not applied yet, so a word that is both
        // already saved in word_events and still waiting here is never counted twice.
        const oldestPending = acc.pending.length ? acc.pending[0].at : Infinity;
        const cutApp = Math.min(started, oldestPending, firstTime && acc.firstAt != null ? acc.firstAt : Infinity);
        const before = await dbTime(cutApp);
        const h = await op(() => storage.achHistory(uid, before));
        // Batch 101: a history merge (first time, a claim, an admin backfill)
        // also brings the Legendary words, so claimed guest words join the set.
        for (const w of (h && h.legendaryWords) || []) acc.legWords.add(String(w).toLowerCase());
        applyTo(acc, [...A.historyOps(acc.st.counters, h), { stat: A.LEGENDARY_DISTINCT, max: acc.legWords.size }, { stat: A.BF_STAT, set: A.BACKFILL_VERSION }]);
        acc.forceHistory = false;
        result.historyOk = true;
        // Whatever is earned at this point came from old history: award it quietly.
        for (const id of A.newlyEarned(acc.st.counters, acc.st.earned)) acc.silent.add(id);
      } catch (err) {
        acc.histRetryAt = now() + historyRetryMs;
        acc.forceHistory = false;
        result.historyOk = false;
        log('achievements history failed (will retry later):', err && err.message);
      }
    }
    // From here on events count live from whatever is loaded, so a later
    // history attempt cuts off at its own start, not at the first event.
    acc.firstAt = null;
    // While history is still missing we cannot tell old from new (a veteran's
    // "first word" would look new), so anything earned meanwhile is quiet too.
    const historyMissing = Number(acc.st.counters[A.BF_STAT] || 0) < A.BACKFILL_VERSION;

    while (acc.pending.length) {
      const item = acc.pending.shift(); pendingTotal -= 1;
      try { applyEvent(acc, item, await item.build(acc.st.counters)); }
      catch (err) { log('achievements event failed:', err && err.message); }
    }
    if (historyMissing) for (const id of A.newlyEarned(acc.st.counters, acc.st.earned)) acc.silent.add(id);

    const fresh = A.newlyEarned(acc.st.counters, acc.st.earned);
    if (acc.dirty.size || fresh.length) {
      const values = {};
      for (const k of acc.dirty) values[k] = acc.st.counters[k];
      let inserted;
      try { inserted = await op(() => storage.achSave(uid, values, fresh)); }
      catch (err) { acc.retryAt = now() + saveRetryMs; throw err; }
      // Counters may have moved again while the save was in flight.
      for (const k of Object.keys(values)) if (acc.st.counters[k] === values[k]) acc.dirty.delete(k);
      const announceList = [];
      for (const r of inserted || []) {
        acc.st.earned.set(r.id, r.earned_at);
        result.awarded += 1;
        const d = A.BY_ID.get(r.id);
        if (d && !acc.silent.has(r.id)) announceList.push(d);
      }
      for (const id of fresh) { if (!acc.st.earned.has(id)) acc.st.earned.set(id, new Date()); acc.silent.delete(id); }
      announce(uid, announceList);
    }
    return result;
  }

  function announce(uid, defs) {
    if (!defs || !defs.length || typeof emit !== 'function') return;
    try { emit(uid, { unlocked: defs.map(A.publicDef) }); } catch (err) { log('achievement emit failed:', err && err.message); }
  }

  // The common path. `build(counters)` returns ops (or a promise of ops, when
  // it needs a read). `played` marks real play (a word, a game, a Daily), which
  // is what counts as playing on a day. `sync` builds need no database, so on a
  // loaded account they are applied at once and only the save is queued.
  function track(uid, build, { played = true, sync = true } = {}) {
    if (!enabled) return;
    uid = Number(uid);
    if (!okUid(uid)) return;
    const acc = account(uid);
    const item = { build, played, at: now() };
    if (acc.firstAt == null && !acc.st) acc.firstAt = item.at; // history is cut off just before the first event of a cold account
    if (sync && acc.st && !acc.pending.length && !(histNeeded(acc) && now() >= acc.histRetryAt)) {
      try { applyEvent(acc, item, build(acc.st.counters)); }
      catch (err) { log('achievements event failed:', err && err.message); }
      if (!acc.dirty.size && !A.newlyEarned(acc.st.counters, acc.st.earned).length) return; // nothing to write
    } else {
      acc.pending.push(item); pendingTotal += 1;
      if (acc.pending.length > PER_ACCOUNT_PENDING_MAX) { acc.pending.shift(); pendingTotal -= 1; dropped += 1; }
      while (pendingTotal > queueMax) { // too much buffered: the account waiting longest gives way
        let victim = queue.length ? accounts.get(queue[0]) : null;
        if (!victim || !victim.pending.length) victim = [...accounts.values()].find(x => x.pending.length);
        if (!victim) break;
        dropPending(victim);
      }
    }
    schedule(acc);
  }
  const safe = fn => (...args) => { try { fn(...args); } catch (err) { log('achievements failed:', err && err.message); } };

  // One accepted word. Uses the tier stored on the event (what the player was
  // shown), never a recomputed one. A Daily replay feeds nothing: only the
  // first scoring run of a date counts, for words as well as for the run.
  // Batch 101: a Legendary word joins the account's set of different words;
  // the counter is the set's size, so playing one word again adds nothing.
  // Runs inside a build, where the account (and its set) is always loaded.
  const legendaryOps = (uid, word) => {
    const acc = accounts.get(uid);
    if (!word || !acc || !acc.legWords) return [];
    acc.legWords.add(word);
    return [{ stat: A.LEGENDARY_DISTINCT, max: acc.legWords.size }];
  };
  const onWord = safe((ev) => {
    if (!enabled || !ev || ev.userId == null) return;
    const uid = Number(ev.userId);
    if (!okUid(uid)) return;
    const ops = A.wordOps(ev); // computed now: the event object is not kept
    const legWord = ev.tier === 'LEGENDARY' ? String(ev.word || '').toLowerCase() : null;
    if (ev.mode !== 'daily') { track(uid, () => legWord ? [...ops, ...legendaryOps(uid, legWord)] : ops); return; }
    const day = A.dayNumber(now());
    const gameId = ev.gameId == null ? null : String(ev.gameId);
    track(uid, (counters) => {
      const acc = accounts.get(uid);
      if (Number(counters.daily_last_day || 0) >= day) return []; // today's run is already in
      if (acc && acc.daily && acc.daily.day === day && acc.daily.gameId !== gameId) return []; // a second run
      if (acc) acc.daily = { day, gameId };
      return legWord ? [...ops, ...legendaryOps(uid, legWord)] : ops;
    });
  });

  // g: { mode, quickplay, seatIds, seatUids, players: [{ uid, won, lives, livesLost, extraLives, longestStreak, words }] }
  //    seatIds  = one { u, d, s } per seat at the start (account id, device id, socket id)
  //    seatUids = the signed-in accounts seated at the start
  //    players  = the signed-in seats still in the game at the end
  const onGameEnd = safe((g) => {
    if (!enabled || !g || !Array.isArray(g.players)) return;
    const identities = A.countIdentities(g.seatIds);
    const present = new Map(); // one result per account, the winning seat first
    for (const p of g.players) {
      const uid = Number(p && p.uid);
      if (!okUid(uid)) continue;
      if (!present.has(uid) || (p.won && !present.get(uid).won)) present.set(uid, p);
    }
    const starters = new Set((Array.isArray(g.seatUids) ? g.seatUids : []).map(Number).filter(okUid));
    const game = { mode: g.mode, quickplay: !!g.quickplay, identities };
    for (const uid of starters) {
      // Seated at the start but gone by the end: played, and lost.
      const p = present.get(uid) || { left: true, won: false, words: 0, lives: 0 };
      const others = [...starters].filter(u => u !== uid);
      if (!others.length) { track(uid, counters => A.gameOps(counters, game, p)); continue; }
      track(uid, async (counters) => {
        const ops = A.gameOps(counters, game, p);
        try { ops.push(...A.socialOps(await op(() => storage.achSocial(uid, others)))); }
        catch (err) { log('achievement social read failed:', err && err.message); }
        return ops;
      }, { sync: false });
    }
  });

  // run: { sessionId, dateInt, score, round, completed, maxStreak, alphabetClears, total }
  const onDaily = safe((uid, run) => {
    if (uid == null || !run) return;
    uid = Number(uid);
    track(uid, (counters) => {
      const acc = accounts.get(uid);
      const day = A.dateIntToDay(run.dateInt);
      // Only the first run STARTED that day counts, so a second tab cannot replay known prompts for credit.
      // (Once the server resumes a Daily instead of restarting it, an abandoned start can no longer block the real run.)
      if (acc && acc.daily && acc.daily.day === day && run.sessionId != null && acc.daily.gameId !== String(run.sessionId)) return []; // not the run that counts
      return A.dailyOps(counters, run);
    });
  });
  const onPractice = safe((uid, run) => { if (uid != null) track(uid, () => A.practiceOps(run), { played: false }); });
  const onFriends = safe((uid) => {
    if (uid == null) return;
    track(uid, async () => A.socialOps({ friends: (await op(() => storage.achSocial(Number(uid), []))).friends }), { played: false, sync: false });
  });

  // Room invites: remember a delivered invite briefly; if the invited account
  // then joins that room, the inviter is credited once.
  const noteInvite = safe((from, to, code) => {
    if (!enabled || !okUid(Number(from)) || !okUid(Number(to)) || !code) return;
    const t = now();
    if (invites.size >= INVITE_MAX) { for (const [k, v] of invites) if (t - v.at > INVITE_TTL_MS) invites.delete(k); }
    if (invites.size >= INVITE_MAX) return;
    invites.set(Number(to) + ':' + code, { from: Number(from), at: t });
  });
  const onJoin = safe((uid, code) => {
    if (!enabled || uid == null || !code) return;
    const key = Number(uid) + ':' + code;
    const inv = invites.get(key);
    if (!inv) return;
    invites.delete(key);
    if (now() - inv.at > INVITE_TTL_MS || inv.from === Number(uid)) return;
    track(inv.from, () => A.inviteOps(), { played: false });
  });

  // Wait for this account's next completed pass through the worker.
  function pass(acc, timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false, timer = null;
      const finish = (err, r) => { if (done) return; done = true; if (timer) clearTimeout(timer); if (err) reject(err); else resolve(r); };
      if (timeoutMs) timer = setTimeout(() => finish(new Error('timed out')), timeoutMs);
      acc.waiters.push(finish);
      if (now() < acc.retryAt) acc.retryAt = 0; // someone is waiting: try now
      schedule(acc);
    });
  }

  // The caller's own list (GET /me/achievements). Answers from memory when the
  // account is loaded; otherwise loads it through the queue. null when there
  // is no database, no such account, or the database is too slow right now.
  async function view(uid) {
    uid = Number(uid);
    if (!enabled || !okUid(uid)) return null;
    const acc = account(uid);
    const ready = acc.st && !(histNeeded(acc) && now() >= acc.histRetryAt);
    if (!ready) {
      if (acc.firstAt == null && !acc.st) acc.firstAt = now();
      try { await pass(acc, viewTimeoutMs); } catch (err) { /* fall through with whatever is loaded */ }
    }
    const cur = accounts.get(uid);
    return cur && cur.st ? A.ownView(cur.st.counters, cur.st.earned) : null;
  }

  // Re-merge one account's history now. Safe to repeat. Resolves with how many
  // achievements it newly awarded; rejects if the history could not be read.
  // Silent (no socket event).
  async function backfillUser(uid) {
    uid = Number(uid);
    if (!enabled || !okUid(uid)) return 0;
    const acc = account(uid);
    acc.forceHistory = true; acc.histRetryAt = 0;
    const r = await pass(acc, opTimeoutMs * 6);
    if (!r) return 0;
    if (r.historyOk === false) throw new Error('history unavailable');
    return r.awarded || 0;
  }
  // Every account, one at a time through the same queue, with a short pause.
  // Safe to repeat. onProgress({ done, total, awarded, failed }) after each.
  async function backfillAll({ pauseMs = 25, onProgress } = {}) {
    if (!enabled) return { accounts: 0, awarded: 0, failed: 0 };
    const ids = await op(() => storage.achAccountIds());
    let awarded = 0, failed = 0, done = 0;
    for (const id of ids) {
      try { awarded += await backfillUser(Number(id)); } catch (err) { failed += 1; }
      done += 1;
      if (onProgress) { try { onProgress({ done, total: ids.length, awarded, failed }); } catch (e) { /* display only */ } }
      if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
    }
    return { accounts: ids.length, awarded, failed };
  }
  // Fire-and-forget single-account refresh (after a device claim), rate limited.
  const refresh = safe((uid) => {
    uid = Number(uid);
    if (!enabled || !okUid(uid)) return;
    const acc = account(uid);
    if (now() - acc.lastRefresh < REFRESH_MIN_MS) return;
    acc.lastRefresh = now();
    acc.forceHistory = true; acc.histRetryAt = 0;
    schedule(acc);
  });

  // Resolves once nothing is queued or running (tests).
  async function idle() {
    for (let i = 0; i < 10000; i++) {
      if (!working && !queue.length) { await gate; if (!working && !queue.length) return; }
      await new Promise(r => setTimeout(r, 2));
    }
  }

  return { enabled, onWord, onGameEnd, onDaily, onPractice, onFriends, noteInvite, onJoin, view, backfillUser, backfillAll, refresh,
    _idle: idle, _tick: tick, _stats: stats, _state: () => ({ accounts: accounts.size, queued: queue.length, pending: pendingTotal }) };
}

module.exports = { createTracker };
