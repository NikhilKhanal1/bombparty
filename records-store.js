// Batch 97: storage for play history, Nemesis, First Footprint, the Contagious
// trophy and the money tree. Mixed into storage.js (see the bottom of that file).
//
// Everything here runs on connections of its own, never the game's pool:
//   - rec(): two connections for live writes and profile reads. Every
//     statement ends within 5 s and every lock wait within 2 s.
//   - bf():  one connection for the paced backfill jobs (30 s per statement).
// The tables are created by the MIGRATIONS list in storage.js.

const ROOM_MODE = `CASE MIN(mode) WHEN 'multiplayer' THEN 'classic' ELSE MIN(mode) END`;

function pg(url) {
  const { Pool } = require('pg');
  let recPool = null, bfPool = null;
  const mk = (max, ms) => {
    const p = new Pool({ connectionString: url, max, statement_timeout: ms, query_timeout: ms + 1000, connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30000, allowExitOnIdle: true, options: '-c lock_timeout=2000' });
    p.on('error', err => console.error('records pool error:', err.message));
    return p;
  };
  const rec = () => recPool || (recPool = mk(2, 5000));
  const bf = () => bfPool || (bfPool = mk(1, 30000));
  const iso = d => d ? new Date(d).toISOString() : null;
  const day = d => d ? new Date(d).toISOString().slice(0, 10) : null;

  return {
    // Ends this file's connections (called from storage close()).
    async recordsClose() {
      const a = recPool, b = bfPool; recPool = null; bfPool = null;
      if (a) await a.end().catch(() => {});
      if (b) await b.end().catch(() => {});
    },
    // ── Live writes (records.js batches these) ──
    // rows: [{ userId, gameId, mode, quickplay, place, players, words }]
    async recordGameResults(rows) {
      if (!rows || !rows.length) return 0;
      const r = await rec().query(
        `INSERT INTO game_results (user_id, game_id, mode, quickplay, place, players, words)
         SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::boolean[], $5::int[], $6::int[], $7::int[])
         ON CONFLICT (user_id, game_id) DO UPDATE SET mode = EXCLUDED.mode, quickplay = EXCLUDED.quickplay, place = EXCLUDED.place,
           players = EXCLUDED.players, words = EXCLUDED.words, legacy = false, ended_at = now()`,
        [rows.map(x => x.userId), rows.map(x => String(x.gameId)), rows.map(x => x.mode), rows.map(x => !!x.quickplay),
          rows.map(x => x.place ?? null), rows.map(x => x.players ?? null), rows.map(x => x.words | 0)]);
      return r.rowCount;
    },
    // items: [{ victim, killer, n }]
    async recordKnockouts(items) {
      if (!items || !items.length) return 0;
      const r = await rec().query(
        `INSERT INTO knockouts (victim, killer, n)
         SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::int[])
         ON CONFLICT (victim, killer) DO UPDATE SET n = knockouts.n + EXCLUDED.n, last_at = now()`,
        [items.map(x => x.victim), items.map(x => x.killer), items.map(x => x.n | 0)]);
      return r.rowCount;
    },
    // items: [{ word, userId, mode }]. The first claim stands; returns the words newly owned.
    async claimFirstWords(items) {
      if (!items || !items.length) return [];
      const r = await rec().query(
        `INSERT INTO word_firsts (word, user_id, mode)
         SELECT DISTINCT ON (w) w, u, m FROM unnest($1::text[], $2::bigint[], $3::text[]) AS t(w, u, m) ORDER BY w
         ON CONFLICT (word) DO NOTHING RETURNING word`,
        [items.map(x => x.word), items.map(x => x.userId), items.map(x => x.mode || null)]);
      return r.rows.map(x => x.word);
    },
    // items: [{ userId, day: 'YYYY-MM-DD', room, daily }]. Idempotent per (account, day).
    async markPlayDays(items) {
      if (!items || !items.length) return 0;
      const r = await rec().query(
        `INSERT INTO play_days (user_id, day, room, daily)
         SELECT * FROM unnest($1::bigint[], $2::date[], $3::boolean[], $4::boolean[])
         ON CONFLICT (user_id, day) DO UPDATE SET room = play_days.room OR EXCLUDED.room, daily = play_days.daily OR EXCLUDED.daily`,
        [items.map(x => x.userId), items.map(x => x.day), items.map(x => !!x.room), items.map(x => !!x.daily)]);
      return r.rowCount;
    },

    // ── History (Career tab) ──
    // Newest first, keyset paged by (ended_at, game_id). Each game carries the
    // account's own accepted words in play order.
    async historyGames(uid, before, limit = 20) {
      const n = Math.max(1, Math.min(50, limit | 0));
      const r = before && before.at
        ? await rec().query(
          `SELECT game_id, mode, quickplay, place, players, words, ended_at FROM game_results
           WHERE user_id = $1 AND (ended_at, game_id) < ($2::timestamptz, $3::text) ORDER BY ended_at DESC, game_id DESC LIMIT $4`,
          [uid, before.at, String(before.id || ''), n + 1])
        : await rec().query(
          `SELECT game_id, mode, quickplay, place, players, words, ended_at FROM game_results
           WHERE user_id = $1 ORDER BY ended_at DESC, game_id DESC LIMIT $2`, [uid, n + 1]);
      const more = r.rows.length > n;
      const rows = r.rows.slice(0, n);
      const ids = rows.map(x => x.game_id);
      const words = new Map(ids.map(id => [id, []]));
      if (ids.length) {
        const w = await rec().query(
          `SELECT game_id, word, tier FROM word_events WHERE user_id = $1 AND game_id = ANY($2::text[]) ORDER BY id`, [uid, ids]);
        for (const x of w.rows) { const list = words.get(x.game_id); if (list && list.length < 200) list.push({ word: x.word, tier: x.tier }); }
      }
      const games = rows.map(x => ({ mode: x.mode, quickplay: !!x.quickplay, place: x.place, players: x.players, at: iso(x.ended_at), words: words.get(x.game_id) || [] }));
      const last = rows[rows.length - 1];
      return { games, next: more && last ? { at: iso(last.ended_at), id: last.game_id } : null };
    },
    // Daily runs, newest first, paged by row id.
    async historyDaily(uid, beforeId, limit = 20) {
      const n = Math.max(1, Math.min(50, limit | 0));
      const r = await rec().query(
        `SELECT id, date_int, score, round_reached, words FROM daily_runs
         WHERE user_id = $1 AND id < COALESCE($2::bigint, 9223372036854775807) ORDER BY user_id, id DESC LIMIT $3`,
        [uid, beforeId || null, n + 1]);
      const more = r.rows.length > n;
      const rows = r.rows.slice(0, n);
      const di = d => { d = Number(d); return `${Math.floor(d / 10000)}-${String(Math.floor(d / 100) % 100).padStart(2, '0')}-${String(d % 100).padStart(2, '0')}`; };
      return {
        runs: rows.map(x => ({ date: di(x.date_int), score: x.score, round: x.round_reached, words: (x.words || []).map(w => ({ word: w.word, tier: w.tier })) })),
        next: more ? Number(rows[rows.length - 1].id) : null,
      };
    },
    // Every LEGENDARY word the account has played in a room game (never the
    // Daily, whose prompts are shared and easy), with first date and count.
    async historyLegendaries(uid) {
      const r = await rec().query(
        `SELECT word, MIN(played_at) AS first_at, COUNT(*)::int AS n FROM word_events
         WHERE user_id = $1 AND tier = 'LEGENDARY' AND mode <> 'daily'
         GROUP BY word ORDER BY first_at DESC, word LIMIT 2000`, [uid]);
      return r.rows.map(x => ({ word: x.word, first: day(x.first_at), n: x.n }));
    },

    // ── Nemesis ──
    // The account that has eliminated `uid` most (3 or more), skipping locked
    // accounts and anyone blocked either way by the profile owner or the viewer.
    async nemesisFor(uid, viewerUid) {
      const r = await rec().query(
        `SELECT k.killer, k.n, a.display_name, a.avatar_url, a.avatar_animal,
                COALESCE((SELECT b.n FROM knockouts b WHERE b.victim = k.killer AND b.killer = k.victim), 0)::int AS back
         FROM knockouts k JOIN accounts a ON a.id = k.killer
         WHERE k.victim = $1 AND k.n >= 3 AND NOT a.locked
           AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.user_id = k.victim AND x.blocked_id = k.killer) OR (x.user_id = k.killer AND x.blocked_id = k.victim)
             OR ($2::bigint IS NOT NULL AND ((x.user_id = $2 AND x.blocked_id = k.killer) OR (x.user_id = k.killer AND x.blocked_id = $2))))
         ORDER BY k.n DESC, k.last_at DESC, k.killer LIMIT 1`, [uid, viewerUid ?? null]);
      const x = r.rows[0];
      return x ? { id: Number(x.killer), name: x.display_name, avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null, them: x.n, you: x.back } : null;
    },

    // ── First Footprint ──
    async firstsCount(uid) {
      return (await rec().query(`SELECT COUNT(*)::int AS n FROM word_firsts WHERE user_id = $1`, [uid])).rows[0].n;
    },
    async wordFirst(word) {
      const r = await rec().query(
        `SELECT f.user_id, f.played_at, a.display_name, a.locked FROM word_firsts f LEFT JOIN accounts a ON a.id = f.user_id WHERE f.word = $1`, [word]);
      const x = r.rows[0];
      return x ? { userId: Number(x.user_id), name: x.display_name || null, locked: !!x.locked, date: day(x.played_at) } : null;
    },

    // ── Contagious ──
    async contagionCarriers() {
      return (await rec().query(`SELECT user_id FROM contagion`)).rows.map(x => Number(x.user_id));
    },
    async contagionSeed(uid) {
      const r = await rec().query(`INSERT INTO contagion (user_id, caught_from, depth) VALUES ($1, NULL, 0) ON CONFLICT (user_id) DO NOTHING RETURNING user_id`, [uid]);
      return r.rows.length > 0;
    },
    // true only when `uid` is newly infected (and `from` really carries it).
    async contagionCatch(uid, from, gameId) {
      const r = await rec().query(
        `INSERT INTO contagion (user_id, caught_from, depth, game_id)
         SELECT $1, c.user_id, c.depth + 1, $3 FROM contagion c WHERE c.user_id = $2
         ON CONFLICT (user_id) DO NOTHING RETURNING user_id`, [uid, from, gameId == null ? null : String(gameId)]);
      return r.rows.length > 0;
    },
    async contagionInfo(uid) {
      const r = await rec().query(
        `SELECT c.depth, c.caught_from, a.display_name, a.locked FROM contagion c LEFT JOIN accounts a ON a.id = c.caught_from WHERE c.user_id = $1`, [uid]);
      const x = r.rows[0];
      return x ? { depth: x.depth, fromId: x.caught_from == null ? null : Number(x.caught_from), fromName: x.display_name || null, fromLocked: !!x.locked } : null;
    },
    async isBlockedPair(a, b) {
      const r = await rec().query(`SELECT 1 FROM blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1) LIMIT 1`, [a, b]);
      return r.rows.length > 0;
    },

    // ── Money tree ──
    // The finished runs of one Daily, one per identity (their first finished
    // run, as the board shows it), ranked by score then round.
    async dailyRanks(dateInt) {
      const r = await bf().query(
        `WITH firsts AS (
           SELECT DISTINCT ON (COALESCE('u:' || user_id::text, 'd:' || device_id, 's:' || session_id))
                  user_id, score, round_reached
           FROM daily_runs WHERE date_int = $1
           ORDER BY COALESCE('u:' || user_id::text, 'd:' || device_id, 's:' || session_id), id)
         SELECT user_id, RANK() OVER (ORDER BY score DESC, round_reached DESC)::int AS rk FROM firsts`, [dateInt]);
      return r.rows.map(x => ({ userId: x.user_id == null ? null : Number(x.user_id), rank: x.rk }));
    },
    async dailyDateRange() {
      const r = await bf().query(`SELECT MIN(date_int)::int AS lo, MAX(date_int)::int AS hi FROM daily_runs`);
      return r.rows[0] || { lo: null, hi: null };
    },
    async markGold(uids, dayIso, kind) {
      if (!uids || !uids.length) return 0;
      const r = await bf().query(
        `INSERT INTO play_days (user_id, day, daily, gold) SELECT u, $2::date, true, $3 FROM unnest($1::bigint[]) u
         ON CONFLICT (user_id, day) DO UPDATE SET daily = true, gold = EXCLUDED.gold`, [uids, dayIso, kind]);
      return r.rowCount;
    },
    async adminMoneyTree(uid) {
      const r = await rec().query(
        `SELECT day, room, daily, gold FROM play_days WHERE user_id = $1 ORDER BY day DESC LIMIT 400`, [uid]);
      const t = (await rec().query(
        `SELECT COUNT(*)::int AS days, COUNT(*) FILTER (WHERE gold IS NOT NULL)::int AS gold, MIN(day) AS first FROM play_days WHERE user_id = $1`, [uid])).rows[0];
      return { days: t.days, gold: t.gold, first: day(t.first), recent: r.rows.map(x => ({ day: day(x.day), room: x.room, daily: x.daily, gold: x.gold })) };
    },
    async adminMoneyTreeTotals() {
      return (await rec().query(`SELECT COUNT(*)::int AS rows, COUNT(DISTINCT user_id)::int AS accounts, COUNT(*) FILTER (WHERE gold IS NOT NULL)::int AS gold FROM play_days`)).rows[0];
    },

    // ── Backfill steps (paced by records.js, one statement at a time) ──
    async recordsMetaGet(key) {
      const r = await bf().query(`SELECT value FROM snapshot_meta WHERE key = $1`, [key]);
      return r.rows.length ? r.rows[0].value : null;
    },
    async recordsMetaSet(key, value) {
      await bf().query(`INSERT INTO snapshot_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);
    },
    // Earliest room-game play by an account for every word in [lo, hi). An
    // earlier play replaces a later live claim.
    async backfillFirsts(lo, hi) {
      const r = await bf().query(
        `INSERT INTO word_firsts (word, user_id, mode, played_at)
         SELECT DISTINCT ON (word) word, user_id, CASE mode WHEN 'multiplayer' THEN 'classic' ELSE mode END, played_at
         FROM word_events
         WHERE ($1::text IS NULL OR word >= $1) AND ($2::text IS NULL OR word < $2) AND user_id IS NOT NULL AND mode <> 'daily'
         ORDER BY word, played_at, id
         ON CONFLICT (word) DO UPDATE SET user_id = EXCLUDED.user_id, mode = EXCLUDED.mode, played_at = EXCLUDED.played_at
           WHERE EXCLUDED.played_at < word_firsts.played_at`, [lo || null, hi || null]);
      return r.rowCount;
    },
    async backfillAccountIds(afterId, n) {
      const r = await bf().query(`SELECT id FROM accounts WHERE id > $1 ORDER BY id LIMIT $2`, [afterId, n]);
      return r.rows.map(x => Number(x.id));
    },
    // Room games from before live recording, rebuilt from word history (no place).
    async backfillGameResults(uids) {
      const r = await bf().query(
        `INSERT INTO game_results (user_id, game_id, mode, words, legacy, ended_at)
         SELECT user_id, game_id, ${ROOM_MODE}, COUNT(*)::int, true, MAX(played_at)
         FROM word_events WHERE user_id = ANY($1::bigint[]) AND mode <> 'daily'
         GROUP BY user_id, game_id
         ON CONFLICT (user_id, game_id) DO NOTHING`, [uids]);
      return r.rowCount;
    },
    async backfillPlayDays(uids) {
      const r = await bf().query(
        `INSERT INTO play_days (user_id, day, room, daily)
         SELECT user_id, d, bool_or(room), bool_or(daily) FROM (
           SELECT user_id, (played_at AT TIME ZONE 'UTC')::date AS d, mode <> 'daily' AS room, mode = 'daily' AS daily
           FROM word_events WHERE user_id = ANY($1::bigint[])
           UNION ALL
           SELECT user_id, (created_at AT TIME ZONE 'UTC')::date, false, true FROM daily_runs WHERE user_id = ANY($1::bigint[])
         ) s GROUP BY user_id, d
         ON CONFLICT (user_id, day) DO UPDATE SET room = play_days.room OR EXCLUDED.room, daily = play_days.daily OR EXCLUDED.daily`, [uids]);
      return r.rowCount;
    },
  };
}

// No database: nothing is recorded and every read is empty.
function memory() {
  return {
    async recordsClose() {},
    async recordGameResults() { return 0; },
    async recordKnockouts() { return 0; },
    async claimFirstWords() { return []; },
    async markPlayDays() { return 0; },
    async historyGames() { return { games: [], next: null }; },
    async historyDaily() { return { runs: [], next: null }; },
    async historyLegendaries() { return []; },
    async nemesisFor() { return null; },
    async firstsCount() { return 0; },
    async wordFirst() { return null; },
    async contagionCarriers() { return []; },
    async contagionSeed() { return false; },
    async contagionCatch() { return false; },
    async contagionInfo() { return null; },
    async isBlockedPair() { return false; },
    async dailyRanks() { return []; },
    async dailyDateRange() { return { lo: null, hi: null }; },
    async markGold() { return 0; },
    async adminMoneyTree() { return null; },
    async adminMoneyTreeTotals() { return null; },
    async recordsMetaGet() { return null; },
    async recordsMetaSet() {},
    async backfillFirsts() { return 0; },
    async backfillAccountIds() { return []; },
    async backfillGameResults() { return 0; },
    async backfillPlayDays() { return 0; },
  };
}

module.exports = { pg, memory };
