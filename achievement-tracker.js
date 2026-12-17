// Batch 80: applies achievements.js to live server events.
//
// Rules this file keeps:
//   - Signed-in accounts only. A missing uid is ignored everywhere.
//   - Nothing here is awaited by gameplay and nothing here throws into it:
//     every entry point is fire-and-forget and logs its own failures.
//   - Work for one account runs in order (a small promise chain per account),
//     against an in-memory copy of that account's counters, so a typical event
//     costs one small write and no read. The server is a single process (rooms
//     live in memory), which is what makes the in-memory copy safe.
//   - With no database (memory backend) every call is a no-op.
const A = require('./achievements');

const CACHE_MAX = 3000;          // accounts kept in memory; oldest dropped first
const INVITE_TTL_MS = 10 * 60 * 1000;
const INVITE_MAX = 5000;

function createTracker({ storage, emit, now = () => Date.now(), log = (...x) => console.error(...x) }) {
  const enabled = !!storage && storage.name === 'postgres' && typeof storage.achLoad === 'function';
  const cache = new Map();   // uid -> { counters, earned: Map(id -> earned_at) }
  const chains = new Map();  // uid -> tail promise of that account's queue
  const invites = new Map(); // "to:CODE" -> { from, at }

  const okUid = uid => Number.isSafeInteger(uid) && uid > 0;

  async function load(uid) {
    const hit = cache.get(uid);
    if (hit) { cache.delete(uid); cache.set(uid, hit); return hit; } // refresh recency
    const row = await storage.achLoad(uid);
    if (!row) return null;
    const st = { counters: { ...(row.counters || {}) }, earned: new Map((row.earned || []).map(e => [e.id, e.earned_at])) };
    cache.set(uid, st);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return st;
  }

  // Apply ops, save what changed, and return the definitions newly unlocked.
  async function commit(uid, st, ops) {
    const changed = A.applyOps(st.counters, ops);
    const fresh = A.newlyEarned(st.counters, st.earned);
    if (!changed.size && !fresh.length) return [];
    const values = {};
    for (const k of changed) values[k] = st.counters[k];
    let inserted;
    try {
      inserted = await storage.achSave(uid, values, fresh);
    } catch (err) {
      cache.delete(uid); // memory and database may now disagree: reload next time
      throw err;
    }
    const out = [];
    for (const r of inserted || []) { st.earned.set(r.id, r.earned_at); const d = A.BY_ID.get(r.id); if (d) out.push(d); }
    // Earned elsewhere already (should not happen in one process): stop retrying.
    for (const id of fresh) if (!st.earned.has(id)) st.earned.set(id, new Date());
    return out;
  }

  // Fold the account's history in once per BACKFILL_VERSION. Silent: nobody
  // gets a burst of toasts for things they did months ago.
  // `before` is when the triggering event arrived: rows after it are tracked
  // live, so the merge can never swallow (or double count) that event.
  async function ensureHistory(uid, st, force, before) {
    if (!force && Number(st.counters[A.BF_STAT] || 0) >= A.BACKFILL_VERSION) return 0;
    const h = await storage.achHistory(uid, before);
    const ops = A.historyOps(st.counters, h);
    ops.push({ stat: A.BF_STAT, set: A.BACKFILL_VERSION });
    return (await commit(uid, st, ops)).length;
  }

  // Queue `job(state)` behind anything already running for this account.
  function enqueue(uid, job, lazyHistory = true) {
    const prev = chains.get(uid) || Promise.resolve();
    const at = new Date(now());
    const next = prev.then(async () => {
      const st = await load(uid);
      if (!st) return undefined;
      if (lazyHistory) await ensureHistory(uid, st, false, at);
      return job(st, at);
    });
    const tail = next.catch(err => { log('achievements failed:', err && err.message); });
    chains.set(uid, tail);
    tail.then(() => { if (chains.get(uid) === tail) chains.delete(uid); });
    return next;
  }

  function announce(uid, defs) {
    if (!defs || !defs.length || typeof emit !== 'function') return;
    try { emit(uid, { unlocked: defs.map(A.publicDef) }); } catch (err) { log('achievement emit failed:', err && err.message); }
  }

  // The common path: build ops from the current counters, save, tell the player.
  // `played` marks real play (a word, a game, a Daily, Practice), which is what
  // counts as playing on a day; a friend accepting you does not.
  function track(uid, buildOps, played = true) {
    if (!enabled) return;
    uid = Number(uid);
    if (!okUid(uid)) return;
    enqueue(uid, async (st) => {
      const day = played ? A.dayOps(st.counters, A.dayNumber(now())) : [];
      announce(uid, await commit(uid, st, [...day, ...(await buildOps(st.counters) || [])]));
    }).catch(() => { /* logged in enqueue */ });
  }
  const safe = fn => (...args) => { try { fn(...args); } catch (err) { log('achievements failed:', err && err.message); } };

  const onWord = safe((ev) => {
    if (!ev || ev.userId == null) return;
    const ops = A.wordOps(ev); // computed now: the event object is not kept
    track(ev.userId, () => ops);
  });

  // g: { mode, quickplay, seats, real, seatUids, players: [{ uid, won, lives, livesLost, extraLives, longestStreak, words }] }
  const onGameEnd = safe((g) => {
    if (!enabled || !g || !g.real || !Array.isArray(g.players)) return;
    const seen = new Map(); // one result per account, the winning seat first
    for (const p of g.players) {
      const uid = Number(p && p.uid);
      if (!okUid(uid)) continue;
      if (!seen.has(uid) || (p.won && !seen.get(uid).won)) seen.set(uid, p);
    }
    const uids = [...new Set([...seen.keys(), ...(Array.isArray(g.seatUids) ? g.seatUids.map(Number).filter(okUid) : [])])];
    for (const [uid, p] of seen) {
      const others = uids.filter(u => u !== uid);
      track(uid, async (counters) => {
        const ops = A.gameOps(counters, g, p);
        if (others.length) {
          try { ops.push(...A.socialOps(await storage.achSocial(uid, others))); }
          catch (err) { log('achievement social read failed:', err && err.message); }
        }
        return ops;
      });
    }
  });

  const onDaily = safe((uid, run) => { if (uid != null) track(uid, counters => A.dailyOps(counters, run)); });
  const onPractice = safe((uid, run) => { if (uid != null) track(uid, () => A.practiceOps(run)); });
  const onFriends = safe((uid) => {
    if (uid == null) return;
    track(uid, async () => A.socialOps({ friends: (await storage.achSocial(Number(uid), [])).friends }), false);
  });
  // A signed-in socket connected: load the account now, so its first event
  // costs no read, and fold in its history before it plays rather than during
  // (history is merged silently, so merging mid-event could swallow a toast).
  const warm = safe((uid) => {
    if (!enabled || !okUid(Number(uid))) return;
    enqueue(Number(uid), async () => {}).catch(() => { /* logged in enqueue */ });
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
    track(inv.from, () => A.inviteOps(), false);
  });

  // The caller's own list (GET /me/achievements). Runs behind the account's
  // queue so it reflects everything already tracked. null with no database.
  async function view(uid) {
    if (!enabled || !okUid(Number(uid))) return null;
    return enqueue(Number(uid), async (st) => A.ownView(st.counters, st.earned));
  }

  // Re-merge one account's history now. Safe to repeat. Returns how many
  // achievements it newly awarded. Silent (no socket event).
  async function backfillUser(uid) {
    if (!enabled || !okUid(Number(uid))) return 0;
    const n = await enqueue(Number(uid), async (st, at) => ensureHistory(Number(uid), st, true, at), false);
    return n || 0;
  }
  // Every account, one at a time with a short pause so the game's connection
  // pool is never crowded. Safe to repeat.
  async function backfillAll({ pauseMs = 25 } = {}) {
    if (!enabled) return { accounts: 0, awarded: 0, failed: 0 };
    const ids = await storage.achAccountIds();
    let awarded = 0, failed = 0;
    for (const id of ids) {
      try { awarded += await backfillUser(Number(id)); } catch (err) { failed += 1; }
      if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
    }
    return { accounts: ids.length, awarded, failed };
  }
  // Fire-and-forget single-account refresh (after a device claim).
  const refresh = safe((uid) => { backfillUser(uid).catch(() => { /* logged in enqueue */ }); });

  return { enabled, warm, onWord, onGameEnd, onDaily, onPractice, onFriends, noteInvite, onJoin, view, backfillUser, backfillAll, refresh, _idle: uid => chains.get(Number(uid)) || Promise.resolve() };
}

module.exports = { createTracker };
