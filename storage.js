// Persistence spine. One interface, two backends, chosen exactly once at
// boot from DATABASE_URL:
//
//   - postgres: word events + durable daily runs (Railway PostgreSQL)
//   - memory:   word events are a no-op; the daily board is the same
//               in-memory per-day structure the game has always used
//
// Contract with the game (see server.js):
//   - recordWordEvent is fire-and-forget: callers never await it in a
//     gameplay path and always attach .catch
//   - saveDailyRun is idempotent per session (ON CONFLICT updates), matching
//     the old Map.set overwrite behavior
//   - getDailyBoard returns the day's runs sorted score desc then round
//     desc, each normalized to the shape the daily routes render:
//     { id, name, score, round, completed, bestWord, words, tiles }
//
// Practice writes NOTHING here, ever (standing rule).

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS word_events (
    id BIGSERIAL PRIMARY KEY,
    mode TEXT NOT NULL,
    device_id TEXT,
    user_id BIGINT,
    game_id TEXT NOT NULL,
    round INTEGER,
    word TEXT NOT NULL,
    tier TEXT NOT NULL,
    points INTEGER NOT NULL,
    ms INTEGER,
    played_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_we_device ON word_events (device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_we_mode_time ON word_events (mode, played_at)`,
  // Batch 73: time-window reads for the admin overview.
  `CREATE INDEX IF NOT EXISTS idx_we_played ON word_events (played_at)`,
  `CREATE INDEX IF NOT EXISTS idx_we_legendary ON word_events (device_id) WHERE tier = 'LEGENDARY'`,
  `CREATE TABLE IF NOT EXISTS daily_runs (
    id BIGSERIAL PRIMARY KEY,
    date_int INTEGER NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    device_id TEXT,
    name TEXT NOT NULL,
    score INTEGER NOT NULL,
    round_reached INTEGER NOT NULL,
    words JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dr_date ON daily_runs (date_int, score DESC)`,
  // Batch 41: optional accounts (Discord/Google OAuth). One row per provider
  // identity; display_name is app-owned after seeding (no email, no merging).
  `CREATE TABLE IF NOT EXISTS accounts (
    id BIGSERIAL PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, provider_id)
  )`,
  `CREATE TABLE IF NOT EXISTS feedback (
    id BIGSERIAL PRIMARY KEY,
    device_id TEXT,
    text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Claiming a device's history filters on user_id IS NULL by device_id.
  `CREATE INDEX IF NOT EXISTS idx_we_user ON word_events (user_id)`,
  // Batch 42: careers, public profiles, write-time identity, rejection log,
  // provider avatars. daily_runs gains user_id (stamped at write, backfilled on
  // claim); word_rejections is the new meter; supporting indexes for career reads.
  `ALTER TABLE daily_runs ADD COLUMN IF NOT EXISTS user_id BIGINT`,
  `CREATE TABLE IF NOT EXISTS word_rejections (
    id BIGSERIAL PRIMARY KEY,
    mode TEXT NOT NULL,
    device_id TEXT,
    user_id BIGINT,
    game_id TEXT,
    word TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_we_word ON word_events (word)`,
  `CREATE INDEX IF NOT EXISTS idx_dr_device ON daily_runs (device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dr_user ON daily_runs (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_wr_device ON word_rejections (device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_wr_user ON word_rejections (user_id)`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
  // Batch 43: the safety meter. A turn/round a living player failed to convert
  // (bomb explosion / scramble no-submit / daily run-ending timeout). Starts
  // empty at this deploy; the skill score cold-start path handles the ramp.
  `CREATE TABLE IF NOT EXISTS turn_misses (
    id BIGSERIAL PRIMARY KEY,
    mode TEXT NOT NULL,
    device_id TEXT,
    user_id BIGINT,
    game_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tm_device ON turn_misses (device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tm_user ON turn_misses (user_id)`,
  // Batch 43: nightly global percentile snapshots. identity_key is 'u:<id>' for
  // accounts, 'd:<deviceId>' for guest devices (device keys never leave the DB).
  `CREATE TABLE IF NOT EXISTS rank_snapshots (
    identity_key TEXT PRIMARY KEY,
    stats JSONB NOT NULL,
    computed_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS snapshot_meta (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL
  )`,
  // Batch 81: living rarity. One row per word whose grade is shifted on a UTC
  // day, plus one meta row per day (present even when nothing moved, so a day
  // is never rebuilt). Rows are written once per day and never updated.
  `CREATE TABLE IF NOT EXISTS live_rarity_days (
    date_int INTEGER PRIMARY KEY,
    meta JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_rarity_words (
    date_int INTEGER NOT NULL,
    word TEXT NOT NULL,
    delta SMALLINT NOT NULL,
    base_tier TEXT NOT NULL,
    live_tier TEXT NOT NULL,
    players INTEGER NOT NULL,
    plays INTEGER NOT NULL,
    share REAL,
    expected REAL,
    PRIMARY KEY (date_int, word)
  )`,
  // Batch 44: the prompt each accepted word answered (forward-only; older rows
  // keep NULL). Powers the legendary wall's "answering PROMPT" line.
  `ALTER TABLE word_events ADD COLUMN IF NOT EXISTS prompt TEXT`,
  // Batch 44: earned trophies per identity, one row per (identity, trophy).
  `CREATE TABLE IF NOT EXISTS trophies (
    identity_key TEXT NOT NULL,
    trophy_id TEXT NOT NULL,
    earned_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (identity_key, trophy_id)
  )`,
  // Batch 46: identity personalization (all optional, null when unset).
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS avatar_animal TEXT`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS flair_title TEXT`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS bio TEXT`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signature_word TEXT`,
  // Batch 57: player reports on public profiles (reviewed on the admin page).
  `CREATE TABLE IF NOT EXISTS reports (
    id BIGSERIAL PRIMARY KEY,
    reporter_key TEXT NOT NULL,
    target_user_id BIGINT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    handled_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reports_open ON reports (handled_at, created_at)`,
  // Batch 58: admin page. Feedback can be marked handled; profiles can be locked
  // (no custom name/bio/signature) and carry a last-edited time; every admin
  // action is logged; AFK-retired games are recorded so vault stats skip them.
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ`,
  // Batch 72: feedback types (word_add, word_remove, feature, bug, other), the word, and who sent it.
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS kind TEXT`,
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS word TEXT`,
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS user_id BIGINT`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT false`,
  // Batch 68: the player chose to appear offline to friends and co-players.
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS appear_offline BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS profile_updated_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS admin_log (
    id BIGSERIAL PRIMARY KEY,
    admin_id BIGINT NOT NULL,
    action TEXT NOT NULL,
    target_user_id BIGINT,
    detail JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Batch 90: preview switch. state is 'off' | 'preview' (admins only) | 'on' (everyone).
  `CREATE TABLE IF NOT EXISTS feature_flags (
    name TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Batch 91: Distant Thunder. The secret Nuke word list and every detonation.
  `CREATE TABLE IF NOT EXISTS nuke_words (
    word TEXT PRIMARY KEY,
    added_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS nuke_events (
    id BIGSERIAL PRIMARY KEY,
    word TEXT NOT NULL,
    user_id BIGINT,
    device_id TEXT,
    name TEXT,
    room_mode TEXT,
    game_id TEXT,
    sitewide BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nuke_events_time ON nuke_events (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_nuke_events_user ON nuke_events (user_id)`,
  // Batch 76: admin word decisions layered on top of the dictionary files.
  `CREATE TABLE IF NOT EXISTS word_overrides (
    word TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    admin_id BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS afk_games (
    game_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (game_id, identity_key)
  )`,
  // Batch 62: who signed-in players have shared a finished game with. The seed
  // for "recently played with" and, later, friends. One row per ordered pair.
  `CREATE TABLE IF NOT EXISTS played_with (
    user_id BIGINT NOT NULL,
    other_id BIGINT NOT NULL,
    games INTEGER NOT NULL DEFAULT 1,
    last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, other_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_played_with_recent ON played_with (user_id, last_at DESC)`,
  // Batch 65: friends. One row per pair, stored low id first; requester marks
  // who asked; status is 'pending' until the other side accepts.
  `CREATE TABLE IF NOT EXISTS friends (
    a BIGINT NOT NULL,
    b BIGINT NOT NULL,
    requester BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    accepted_at TIMESTAMPTZ,
    PRIMARY KEY (a, b),
    CHECK (a < b)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_friends_b ON friends (b)`,
  // Batch 66: direct messages between friends. pair_lo/pair_hi index a thread.
  `CREATE TABLE IF NOT EXISTS direct_messages (
    id BIGSERIAL PRIMARY KEY,
    from_id BIGINT NOT NULL,
    to_id BIGINT NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dm_thread ON direct_messages (LEAST(from_id, to_id), GREATEST(from_id, to_id), id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_dm_unread ON direct_messages (to_id) WHERE read_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_dm_created ON direct_messages (created_at)`,
  // Batch 84: when the recipient visibly read a message (never set while they appear offline).
  `ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`,
  // Batch 70: block list. A block is one-directional in storage but applies both ways.
  `CREATE TABLE IF NOT EXISTS blocks (
    user_id BIGINT NOT NULL,
    blocked_id BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, blocked_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks (blocked_id)`,
  // Batch 80: achievements (accounts only). One row per earned achievement, and
  // one row per progress counter. The catalogue itself lives in achievements.js.
  `CREATE TABLE IF NOT EXISTS achievements_earned (
    user_id BIGINT NOT NULL,
    achievement_id TEXT NOT NULL,
    earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, achievement_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ach_earned_id ON achievements_earned (achievement_id)`,
  `CREATE TABLE IF NOT EXISTS achievement_progress (
    user_id BIGINT NOT NULL,
    stat TEXT NOT NULL,
    value BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, stat)
  )`,
  // Batch 83: first-game tutorial funnel (started / completed / skipped). Counts only, no words.
  `CREATE TABLE IF NOT EXISTS tutorial_events (
    id BIGSERIAL PRIMARY KEY,
    event TEXT NOT NULL,
    step INTEGER,
    source TEXT NOT NULL DEFAULT 'first',
    device_id TEXT,
    user_id BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tut_created ON tutorial_events (created_at)`,
  // Batch 93: duel rating. One row per account that has finished a duel against
  // another account, and one row per such duel (rated or friendly). game_id makes
  // a result idempotent: the same game can never be counted twice.
  `CREATE TABLE IF NOT EXISTS duel_ratings (
    user_id BIGINT PRIMARY KEY,
    rating INTEGER NOT NULL DEFAULT 1000,
    games INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    peak INTEGER NOT NULL DEFAULT 1000,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_duel_ratings_rating ON duel_ratings (rating DESC)`,
  `CREATE TABLE IF NOT EXISTS duel_results (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL UNIQUE,
    winner_id BIGINT NOT NULL,
    loser_id BIGINT NOT NULL,
    winner_before INTEGER NOT NULL,
    loser_before INTEGER NOT NULL,
    delta_w INTEGER NOT NULL DEFAULT 0,
    delta_l INTEGER NOT NULL DEFAULT 0,
    rated BOOLEAN NOT NULL DEFAULT false,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_duel_results_created ON duel_results (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_duel_results_pair ON duel_results (LEAST(winner_id, loser_id), GREATEST(winner_id, loser_id), created_at DESC)`,
  // Batch 98: Dare Notes. One row per dare (a prompt and the word its creator
  // played on it), and one row per device that took the dare. device_key is a
  // hash of the device id, never the id itself.
  `CREATE TABLE IF NOT EXISTS dares (
    id TEXT PRIMARY KEY,
    prompt TEXT NOT NULL,
    word TEXT NOT NULL,
    tier TEXT NOT NULL,
    points INTEGER NOT NULL,
    fuse_ms INTEGER NOT NULL,
    creator_id BIGINT,
    creator_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS dare_plays (
    dare_id TEXT NOT NULL,
    device_key TEXT NOT NULL,
    user_id BIGINT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    word TEXT,
    tier TEXT,
    points INTEGER,
    exploded BOOLEAN,
    PRIMARY KEY (dare_id, device_key)
  )`,
  // Batch 98: Half Burnt Slip. Only the latest unfinished word per account.
  `CREATE TABLE IF NOT EXISTS burnt_slips (
    user_id BIGINT PRIMARY KEY,
    text TEXT NOT NULL,
    prompt TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Batch 96: an admin-added word keeps the tier the admin chose (prev_tier is
  // the tier before the last change, for undo). Day switches: scoring rules that
  // change only at a UTC midnight (state applies from effective_date, prev_state before).
  `ALTER TABLE word_overrides ADD COLUMN IF NOT EXISTS tier TEXT`,
  `ALTER TABLE word_overrides ADD COLUMN IF NOT EXISTS prev_tier TEXT`,
  `CREATE TABLE IF NOT EXISTS day_switches (
    name TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    prev_state TEXT NOT NULL,
    effective_date INTEGER NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE day_switches ADD COLUMN IF NOT EXISTS history JSONB`, // batch 96 review: every transition, not only the last
  // Batch 99: The Pilot Light. One row (id 1): when the unbroken run of hours
  // with a finished room game began, and the last such hour.
  `CREATE TABLE IF NOT EXISTS pilot_light (
    id INTEGER PRIMARY KEY,
    since TIMESTAMPTZ,
    last_hour BIGINT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Batch 97: play history, Nemesis, First Footprint, the Contagious trophy and
  // the money tree. All written off the game's pool (see records-store.js).
  // One row per signed-in seat per finished room game. place and players are
  // NULL on rows rebuilt from older word history (legacy = true).
  `CREATE TABLE IF NOT EXISTS game_results (
    user_id BIGINT NOT NULL,
    game_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    quickplay BOOLEAN NOT NULL DEFAULT false,
    place INTEGER,
    players INTEGER,
    words INTEGER NOT NULL DEFAULT 0,
    legacy BOOLEAN NOT NULL DEFAULT false,
    ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, game_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_gr_user_time ON game_results (user_id, ended_at DESC, game_id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_we_user_game ON word_events (user_id, game_id) WHERE user_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_we_user_legendary_room ON word_events (user_id, played_at) WHERE tier = 'LEGENDARY' AND mode <> 'daily'`,
  `CREATE INDEX IF NOT EXISTS idx_dr_user_id ON daily_runs (user_id, id DESC)`,
  // Who eliminated whom, signed-in accounts only. One row per (victim, killer).
  `CREATE TABLE IF NOT EXISTS knockouts (
    victim BIGINT NOT NULL,
    killer BIGINT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (victim, killer)
  )`,
  // The first account to play each word in a room game.
  `CREATE TABLE IF NOT EXISTS word_firsts (
    word TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    mode TEXT,
    played_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_wf_user ON word_firsts (user_id)`,
  // The Contagious trophy: who caught it from whom. depth 0 is patient zero.
  `CREATE TABLE IF NOT EXISTS contagion (
    user_id BIGINT PRIMARY KEY,
    caught_from BIGINT,
    depth INTEGER NOT NULL DEFAULT 0,
    game_id TEXT,
    caught_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  // Money tree (data only for now): one row per account per UTC day played.
  // gold names the day's gold moment, or NULL.
  `CREATE TABLE IF NOT EXISTS play_days (
    user_id BIGINT NOT NULL,
    day DATE NOT NULL,
    room BOOLEAN NOT NULL DEFAULT false,
    daily BOOLEAN NOT NULL DEFAULT false,
    gold TEXT,
    PRIMARY KEY (user_id, day)
  )`,
  // Batch 100: Defuse Together. One row per co-op run: a hash of the room (its
  // code plus a per-room salt, never the code itself), the day, the accounts at
  // the table, prompts cleared and whether they cleared them all. game_id makes
  // a run idempotent. Never read on a turn path.
  `CREATE TABLE IF NOT EXISTS coop_runs (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL UNIQUE,
    room_hash TEXT NOT NULL,
    played_on DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'UTC')::date),
    user_ids BIGINT[] NOT NULL DEFAULT '{}',
    cleared INTEGER NOT NULL,
    cleared_all BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_coop_runs_room ON coop_runs (room_hash, cleared DESC)`,
  // Batch 101: Legendary counts are different words, not plays. These serve the
  // per-identity COUNT(DISTINCT word) and first-play-per-word reads.
  `CREATE INDEX IF NOT EXISTS idx_we_user_legendary_word ON word_events (user_id, word, played_at) WHERE tier = 'LEGENDARY' AND user_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_we_dev_legendary_word ON word_events (device_id, word, played_at) WHERE tier = 'LEGENDARY' AND user_id IS NULL`,
  // Batch 110: each Honk Words family an account has landed a word for, once
  // (Old MacDonald and Foley Artist). Written and read off the turn only.
  `CREATE TABLE IF NOT EXISTS honk_families (
    user_id BIGINT NOT NULL,
    family TEXT NOT NULL,
    first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, family)
  )`,
  // Batch 113: Discord Linked Roles. One row per Discord user who linked from the
  // server; tokens are sealed (AES-GCM) by discord-roles.js before they land here.
  `CREATE TABLE IF NOT EXISTS discord_role_links (
    discord_id TEXT PRIMARY KEY,
    token_enc TEXT NOT NULL,
    last_days INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
];

// Display ranking only (mirrors the daily's DAILY_TIER_RANK); no scoring here.
const TIER_RANK = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };

// Rebuild the board-entry shape from a daily_runs row. tiles, bestWord, and
// completed are pure functions of the stored words array:
//   - bestWord: highest tier, ties to the longer word, first seen wins -
//     the same comparison the live session applies incrementally
//   - completed: every faced round was answered, so round == words.length
//     (a timeout always leaves one more round faced than words answered)
function runFromRow(row) {
  const words = row.words || [];
  let best = null;
  for (const w of words) {
    if (!best ||
        TIER_RANK[w.tier] > TIER_RANK[best.tier] ||
        (TIER_RANK[w.tier] === TIER_RANK[best.tier] && w.word.length > best.word.length)) {
      best = { word: w.word, tier: w.tier, points: w.points };
    }
  }
  return {
    id: row.session_id,
    name: row.name,
    score: row.score,
    round: row.round_reached,
    // Batch 60: present only when the SELECT projects date_int.
    dateInt: row.date_int != null ? Number(row.date_int) : undefined,
    // Batch 60: present only when the SELECT projects device_id (never sent to clients).
    deviceId: row.device_id !== undefined ? row.device_id : undefined,
    completed: words.length > 0 && row.round_reached === words.length,
    bestWord: best,
    words,
    tiles: words.map(w => w.tier),
    // Batch 42: present only when the SELECT projects user_id; null for guests.
    accountId: (row.user_id != null) ? Number(row.user_id) : null,
    // Batch 47: joined account avatar (present only when the SELECT joins accounts).
    avatarUrl: row.avatar_url || null,
    avatarAnimal: row.avatar_animal || null,
  };
}

// Batch 98: a dare_plays row in the shape the dare routes use.
function darePlayRow(r) {
  return { created: false, startedAt: new Date(r.started_at).getTime(), finished: r.finished_at != null,
    word: r.word || null, tier: r.tier || null, points: r.points != null ? r.points : null, exploded: !!r.exploded };
}
const duelRating = require('./duelRating'); // batch 93
function createPgBackend(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 5 });
  // Batch 80: achievements read and write on ONE connection of their own, made
  // on first use. They can never take a slot in the game's pool above, and the
  // server ends any statement that runs past 5 s (a lock wait included).
  let achPool = null;
  const ach = () => {
    if (!achPool) {
      achPool = new Pool({ connectionString: url, max: 1, statement_timeout: 5000, query_timeout: 6000, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, allowExitOnIdle: true });
      achPool.on('error', err => console.error('achievements pool error:', err.message));
    }
    return achPool;
  };
  // Batch 93: duel rating reads and writes get two connections of their own, so
  // a slow or locked duel table can never hold any of the game's pool. A third
  // caller waits up to 2 s for one of the two, then fails. Every statement ends
  // within 4 s and every lock wait within 2 s.
  let duelPool = null;
  const duel = () => {
    if (!duelPool) {
      duelPool = new Pool({ connectionString: url, max: 2, statement_timeout: 4000, query_timeout: 5000, connectionTimeoutMillis: 2000, idleTimeoutMillis: 30000, allowExitOnIdle: true, options: '-c lock_timeout=2000' });
      duelPool.on('error', err => console.error('duel rating pool error:', err.message));
    }
    return duelPool;
  };
  // Mandatory: idle clients emit 'error' when the server drops connections;
  // unhandled, that crashes the whole process. Log and keep playing.
  pool.on('error', (err) => {
    console.error('pg pool error (continuing):', err.message);
  });

  return {
    name: 'postgres',
    async init() {
      for (const sql of MIGRATIONS) await pool.query(sql);
      // Batch 101: one-time grandfather pass before Legendary counts switch to
      // different words. Never fatal: a failure is retried on the next start.
      try { await this.grandfatherLegendaries(); }
      catch (e) { console.error('legendary grandfather pass failed:', e.message); }
      return 'postgres';
    },
    // Batch 101: Legendary trophies and Hall of Legends used to count plays.
    // They now count different words. Anything a player had already qualified
    // for under the old rule is written down once, here, so it is never taken
    // away (earned rows are only ever inserted, never deleted). Guarded by a
    // marker in snapshot_meta so it runs exactly once per database.
    // Returns { ran, trophies, achievements }.
    async grandfatherLegendaries() {
      const MARK = 'b101_legendary_grandfather';
      const done = await pool.query(`SELECT 1 FROM snapshot_meta WHERE key = $1`, [MARK]);
      if (done.rowCount) return { ran: false, trophies: 0, achievements: 0 };
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Lock the marker row first so two starting processes cannot both run it.
        const claim = await client.query(
          `INSERT INTO snapshot_meta (key, value) VALUES ($1, '{}'::jsonb) ON CONFLICT (key) DO NOTHING RETURNING key`, [MARK]);
        if (!claim.rowCount) { await client.query('ROLLBACK'); return { ran: false, trophies: 0, achievements: 0 }; }
        // Old trophy rule: the Nth Legendary PLAY, dated when it happened. The
        // identity key matches awardTrophies (account rows, else unclaimed device rows).
        const t = await client.query(`
          WITH ev AS (
            SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) AS ik, played_at,
                   ROW_NUMBER() OVER (PARTITION BY COALESCE('u:' || user_id::text, 'd:' || device_id) ORDER BY played_at, id) AS tn
            FROM word_events WHERE tier = 'LEGENDARY'
          )
          INSERT INTO trophies (identity_key, trophy_id, earned_at)
          SELECT ik, CASE tn WHEN 10 THEN 'leg_10' ELSE 'leg_25' END, played_at
          FROM ev WHERE ik IS NOT NULL AND tn IN (10, 25)
          ON CONFLICT (identity_key, trophy_id) DO NOTHING`);
        // Old Hall of Legends rule: 100 Legendary plays, counted the way the
        // achievement history did (room games, plus each date's first scoring
        // Daily run), or a live counter that already reached 100.
        const a = await client.query(`
          WITH first_runs AS (
            SELECT DISTINCT ON (user_id, date_int) user_id, session_id FROM daily_runs
            WHERE user_id IS NOT NULL AND score > 0 ORDER BY user_id, date_int, created_at, id
          ), plays AS (
            SELECT w.user_id, COUNT(*)::int AS n FROM word_events w
            WHERE w.tier = 'LEGENDARY' AND w.user_id IS NOT NULL
              AND (w.mode <> 'daily' OR EXISTS (SELECT 1 FROM first_runs f WHERE f.user_id = w.user_id AND f.session_id = w.game_id))
            GROUP BY w.user_id
          ), who AS (
            SELECT user_id FROM plays WHERE n >= 100
            UNION SELECT user_id FROM achievement_progress WHERE stat = 'legendary_words' AND value >= 100
          )
          INSERT INTO achievements_earned (user_id, achievement_id)
          SELECT who.user_id, 'legendary_100' FROM who JOIN accounts ac ON ac.id = who.user_id
          ON CONFLICT (user_id, achievement_id) DO NOTHING`);
        await client.query(`UPDATE snapshot_meta SET value = $2 WHERE key = $1`,
          [MARK, JSON.stringify({ at: new Date().toISOString(), trophies: t.rowCount, achievements: a.rowCount })]);
        await client.query('COMMIT');
        return { ran: true, trophies: t.rowCount, achievements: a.rowCount };
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    // Batch 83: one row per tutorial start / finish / skip.
    async recordTutorialEvent({ event, step, source, deviceId, userId }) {
      await pool.query(`INSERT INTO tutorial_events (event, step, source, device_id, user_id) VALUES ($1, $2, $3, $4, $5)`,
        [event, step ?? null, source || 'first', deviceId || null, userId ?? null]);
    },
    async recordWordEvent(evt) {
      await pool.query(
        `INSERT INTO word_events (mode, device_id, user_id, game_id, round, word, tier, points, ms, prompt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [evt.mode, evt.deviceId || null, evt.userId ?? null, evt.gameId, evt.round ?? null,
         evt.word, evt.tier, evt.points, evt.ms ?? null, evt.prompt ?? null]
      );
    },
    async saveDailyRun(run) {
      // Batch 42: user_id stamped at write for signed-in runs. On a re-finish
      // never clobber an existing user_id with null (a claimed run stays owned).
      await pool.query(
        `INSERT INTO daily_runs (date_int, session_id, device_id, user_id, name, score, round_reached, words)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (session_id) DO UPDATE
           SET score = EXCLUDED.score,
               round_reached = EXCLUDED.round_reached,
               words = EXCLUDED.words,
               user_id = COALESCE(EXCLUDED.user_id, daily_runs.user_id)`,
        [run.dateInt, run.sessionId, run.deviceId || null, run.userId ?? null, run.name,
         run.score, run.round, JSON.stringify(run.words || [])]
      );
    },
    async getDailyBoard(dateInt) {
      // Batch 47: LEFT JOIN accounts so leaderboard rows can show provider pics
      // and chosen animals. Keeps every existing column.
      const res = await pool.query(
        `SELECT r.session_id, r.name, r.score, r.round_reached, r.words, r.user_id,
                a.avatar_url, a.avatar_animal
         FROM daily_runs r LEFT JOIN accounts a ON r.user_id = a.id
         WHERE r.date_int = $1
         ORDER BY r.score DESC, r.round_reached DESC`,
        [dateInt]
      );
      return res.rows.map(runFromRow);
    },
    // Batch 85: the day's runs with an identity key and save order, so the
    // leaderboard can show one row per identity (their first finished run).
    // The key and the order are for the server only.
    async getDailyBoardRuns(dateInt) {
      const res = await pool.query(
        `SELECT r.id AS rid, r.session_id, r.name, r.score, r.round_reached, r.words, r.user_id,
                COALESCE('u:' || r.user_id::text, 'd:' || r.device_id, 's:' || r.session_id) AS ik,
                a.avatar_url, a.avatar_animal
         FROM daily_runs r LEFT JOIN accounts a ON r.user_id = a.id
         WHERE r.date_int = $1
         ORDER BY r.score DESC, r.round_reached DESC, r.id ASC`,
        [dateInt]
      );
      return res.rows.map(row => ({ ...runFromRow(row), ik: row.ik, seq: Number(row.rid) }));
    },
    // Batch 85: this identity's first finished run of the day, or null. A
    // signed-in player is matched by account, a guest by device id.
    async getDailyRunFor(dateInt, who) {
      if (!who || (who.userId == null && !who.deviceId)) return null;
      const res = who.userId != null
        ? await pool.query(
          `SELECT session_id, name, score, round_reached, words FROM daily_runs
           WHERE date_int = $1 AND user_id = $2 ORDER BY id ASC LIMIT 1`, [dateInt, who.userId])
        : await pool.query(
          `SELECT session_id, name, score, round_reached, words FROM daily_runs
           WHERE date_int = $1 AND device_id = $2 ORDER BY id ASC LIMIT 1`, [dateInt, who.deviceId]);
      return res.rows.length ? runFromRow(res.rows[0]) : null;
    },
    async getDailyRun(sessionId) {
      const res = await pool.query(
        `SELECT session_id, name, score, round_reached, words, date_int, device_id
         FROM daily_runs WHERE session_id = $1`,
        [sessionId]
      );
      return res.rows.length ? runFromRow(res.rows[0]) : null;
    },
    async getDailyPlayCount(dateInt) {
      const res = await pool.query(
        `SELECT COUNT(*)::int AS n FROM daily_runs WHERE date_int = $1`,
        [dateInt]
      );
      return res.rows[0].n;
    },
    async counts() {
      const we = await pool.query(`SELECT COUNT(*)::int AS n FROM word_events`);
      const dr = await pool.query(`SELECT COUNT(*)::int AS n FROM daily_runs`);
      return { wordEvents: we.rows[0].n, dailyRuns: dr.rows[0].n };
    },
    // ── Accounts (batch 41) ──
    // One account per (provider, provider_id). ON CONFLICT DO NOTHING keeps the
    // seeded display_name untouched on re-login; created is true only when this
    // call actually inserted the row (RETURNING yields a row only on insert).
    async findOrCreateAccount({ provider, providerId, displayName }) {
      const ins = await pool.query(
        `INSERT INTO accounts (provider, provider_id, display_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (provider, provider_id) DO NOTHING
         RETURNING id, provider, display_name`,
        [provider, providerId, displayName]
      );
      if (ins.rows.length) {
        const r = ins.rows[0];
        return { id: Number(r.id), provider: r.provider, displayName: r.display_name, created: true };
      }
      const sel = await pool.query(
        `SELECT id, provider, display_name FROM accounts WHERE provider = $1 AND provider_id = $2`,
        [provider, providerId]
      );
      const r = sel.rows[0];
      return { id: Number(r.id), provider: r.provider, displayName: r.display_name, created: false };
    },
    async getAccount(id) {
      const res = await pool.query(
        `SELECT id, provider, display_name, avatar_url, avatar_animal, flair_title, bio, signature_word, locked, appear_offline FROM accounts WHERE id = $1`,
        [id]
      );
      if (!res.rows.length) return null;
      const r = res.rows[0];
      return {
        id: Number(r.id), provider: r.provider, displayName: r.display_name, avatarUrl: r.avatar_url || null,
        avatarAnimal: r.avatar_animal || null, flairTitle: r.flair_title || null,
        bio: r.bio || null, signatureWord: r.signature_word || null, locked: !!r.locked, appearOffline: !!r.appear_offline,
      };
    },
    async setDisplayName(id, name) {
      await pool.query(`UPDATE accounts SET display_name = $2 WHERE id = $1`, [id, name]);
    },
    // Batch 46: personalization setters. Each accepts null to clear the field.
    async setAvatarAnimal(id, animal) {
      await pool.query(`UPDATE accounts SET avatar_animal = $2 WHERE id = $1`, [id, animal || null]);
    },
    async setFlairTitle(id, trophyId) {
      await pool.query(`UPDATE accounts SET flair_title = $2 WHERE id = $1`, [id, trophyId || null]);
    },
    async setBio(id, bio) {
      await pool.query(`UPDATE accounts SET bio = $2 WHERE id = $1`, [id, bio || null]);
    },
    async setSignatureWord(id, word) {
      await pool.query(`UPDATE accounts SET signature_word = $2 WHERE id = $1`, [id, word || null]);
    },
    // Batch 46: has this identity ever played this exact word? (signature guard)
    async hasPlayedWord(identity, word) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      const SCOPE = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;
      const res = await pool.query(
        `SELECT EXISTS (SELECT 1 FROM word_events WHERE ${SCOPE} AND word = $2) AS valid_pick`,
        [v, word]
      );
      return !!res.rows[0].valid_pick;
    },
    // Batch 46: distinct played words, alphabetical (signature picker source).
    async distinctWords(identity) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      const SCOPE = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;
      const res = await pool.query(
        `SELECT DISTINCT word FROM word_events WHERE ${SCOPE} ORDER BY word ASC`,
        [v]
      );
      return res.rows.map(r => r.word);
    },
    // Is a trophy earned by this account? (flair-title validation)
    async hasTrophy(accountId, trophyId) {
      const res = await pool.query(
        `SELECT EXISTS (SELECT 1 FROM trophies WHERE identity_key = $1 AND trophy_id = $2) AS earned`,
        ['u:' + accountId, trophyId]
      );
      return !!res.rows[0].earned;
    },
    // Batch 49: cheap words + legendaries counts for the landing career card.
    async careerSummary(identity) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      const SCOPE = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;
      const res = await pool.query(
        // Batch 101: legendaries = different Legendary words, not plays.
        // The subquery reads the Legendary partial index (idx_we_*_legendary_word).
        `SELECT COUNT(*)::int words, (SELECT COUNT(DISTINCT word) FROM word_events WHERE tier = 'LEGENDARY' AND ${SCOPE})::int legendaries FROM word_events WHERE ${SCOPE}`,
        [v]
      );
      return { words: res.rows[0].words, legendaries: res.rows[0].legendaries };
    },
    // Batch 42: avatars sync on every login (people change avatars); names never
    // update on conflict. A null url clears a previously-set avatar.
    async setAvatarUrl(id, url) {
      await pool.query(`UPDATE accounts SET avatar_url = $2 WHERE id = $1`, [id, url || null]);
    },
    // ── Discord Linked Roles (batch 113) ──
    async findAccountByProvider(provider, providerId) {
      const res = await pool.query(
        `SELECT id, display_name FROM accounts WHERE provider = $1 AND provider_id = $2`, [provider, String(providerId)]);
      return res.rows[0] ? { id: Number(res.rows[0].id), displayName: res.rows[0].display_name } : null;
    },
    async daysPlayedFor(accountId) {
      const res = await pool.query(
        `SELECT COUNT(DISTINCT (played_at AT TIME ZONE 'UTC')::date)::int AS n FROM word_events WHERE user_id = $1`, [accountId]);
      return res.rows[0].n || 0;
    },
    async saveDiscordRoleLink({ discordId, tokenEnc, lastDays }) {
      await pool.query(
        `INSERT INTO discord_role_links (discord_id, token_enc, last_days) VALUES ($1, $2, $3)
         ON CONFLICT (discord_id) DO UPDATE SET token_enc = EXCLUDED.token_enc, last_days = EXCLUDED.last_days, updated_at = now()`,
        [discordId, tokenEnc, lastDays]);
    },
    async listDiscordRoleLinks() {
      const res = await pool.query(`SELECT discord_id, token_enc, last_days FROM discord_role_links`);
      return res.rows.map(r => ({ discordId: r.discord_id, tokenEnc: r.token_enc, lastDays: r.last_days }));
    },
    async deleteDiscordRoleLink(discordId) {
      await pool.query(`DELETE FROM discord_role_links WHERE discord_id = $1`, [discordId]);
    },
    async claimPreview(deviceId) {
      const res = await pool.query(
        `SELECT COUNT(*)::int AS words, COUNT(DISTINCT game_id)::int AS games
         FROM word_events WHERE device_id = $1 AND user_id IS NULL`,
        [deviceId]
      );
      return { words: res.rows[0].words, games: res.rows[0].games };
    },
    async claimDevice(deviceId, accountId) {
      // Batch 42: claim BOTH word_events and daily_runs; the returned count is
      // word_events only (the client copy says words). Idempotent by construction.
      const res = await pool.query(
        `UPDATE word_events SET user_id = $2 WHERE device_id = $1 AND user_id IS NULL`,
        [deviceId, accountId]
      );
      await pool.query(
        `UPDATE daily_runs SET user_id = $2 WHERE device_id = $1 AND user_id IS NULL`,
        [deviceId, accountId]
      );
      // Batch 101: Legendary trophies the guest already held come along, so a
      // play-count award from before the different-words rule is never lost
      // by claiming (the account recomputes the rest from the claimed words).
      await pool.query(
        `INSERT INTO trophies (identity_key, trophy_id, earned_at)
         SELECT 'u:' || $2::text, trophy_id, earned_at FROM trophies
         WHERE identity_key = 'd:' || $1 AND trophy_id IN ('leg_1', 'leg_10', 'leg_25')
         ON CONFLICT (identity_key, trophy_id) DO NOTHING`,
        [deviceId, String(accountId)]
      );
      return { words: res.rowCount };
    },
    // Batch 57: a report, unless this reporter already reported this target in the
    // last 24 hours. Returns { saved: boolean }.
    async saveReport({ reporterKey, targetUserId, reason, note }) {
      const r = await pool.query(
        `INSERT INTO reports (reporter_key, target_user_id, reason, note)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (
           SELECT 1 FROM reports WHERE reporter_key = $1 AND target_user_id = $2
             AND created_at > now() - interval '24 hours')`,
        [reporterKey, targetUserId, reason, note || null]
      );
      return { saved: r.rowCount === 1 };
    },
    // ── Batch 58: admin ──
    async recordAfkGame({ gameId, identityKey }) {
      if (!gameId || !identityKey) return;
      await pool.query(`INSERT INTO afk_games (game_id, identity_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [gameId, identityKey]);
    },
    // Batch 62: every ordered pair of distinct signed-in seats in one statement.
    async recordPlayedWith(userIds) {
      const ids = [...new Set((userIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
      if (ids.length < 2) return;
      ids.sort((a, b) => a - b); // one lock order for every insert: concurrent games cannot deadlock
      await pool.query(
        `INSERT INTO played_with (user_id, other_id)
         SELECT a, b FROM unnest($1::bigint[]) a, unnest($1::bigint[]) b WHERE a <> b ORDER BY a, b
         ON CONFLICT (user_id, other_id) DO UPDATE SET games = played_with.games + 1, last_at = now()`,
        [ids]
      );
    },
    // Batch 65: friends. Returns 'sent' | 'accepted' | 'already' | 'pending' | 'unavailable' | 'limit'.
    // A declined request stays as a 'declined' row for 7 days: the same requester
    // gets a quiet 'pending' (no new notice to the other side) until then.
    // Batch 70: block list.
    async blockUser(uid, other) {
      const t = await pool.query(`SELECT 1 FROM accounts WHERE id = $1`, [other]);
      if (!t.rows.length) return false;
      const had = await pool.query(`SELECT 1 FROM blocks WHERE user_id = $1 AND blocked_id = $2`, [uid, other]);
      if (!had.rows.length) {
        // The cap is checked inside the insert so concurrent calls cannot pass it.
        const ins = await pool.query(
          `INSERT INTO blocks (user_id, blocked_id) SELECT $1, $2 WHERE (SELECT COUNT(*) FROM blocks WHERE user_id = $1) < 500
           ON CONFLICT DO NOTHING`, [uid, other]);
        if (!ins.rowCount && !(await pool.query(`SELECT 1 FROM blocks WHERE user_id = $1 AND blocked_id = $2`, [uid, other])).rows.length) return 'full';
      }
      // Blocking ends any friendship or pending request between the two. The
      // block row is committed BEFORE this delete, and friendRequest re-checks
      // blocks after it writes, so a racing request cannot survive.
      const [a, b] = uid < other ? [uid, other] : [other, uid];
      const del = await pool.query(`DELETE FROM friends WHERE a = $1 AND b = $2 RETURNING status, requester`, [a, b]);
      await pool.query(`UPDATE direct_messages SET read_at = now() WHERE read_at IS NULL AND ((from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1))`, [uid, other]);
      // 'ended' = something the other side could already see end by an unfriend or a cancelled request.
      const row = del.rows[0];
      return row && (row.status === 'accepted' || (row.status === 'pending' && Number(row.requester) === uid)) ? 'ended' : true;
    },
    async unblockUser(uid, other) {
      const r = await pool.query(`DELETE FROM blocks WHERE user_id = $1 AND blocked_id = $2`, [uid, other]);
      return r.rowCount > 0;
    },
    async hasBlocked(uid, other) {
      const r = await pool.query(`SELECT 1 FROM blocks WHERE user_id = $1 AND blocked_id = $2`, [uid, other]);
      return r.rows.length > 0;
    },
    async isBlockedEither(a, b) {
      const r = await pool.query(`SELECT 1 FROM blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1)`, [a, b]);
      return r.rows.length > 0;
    },
    async getBlockIds(uid) { // batch 84: ids only, for the per-socket room chat filter
      const r = await pool.query(`SELECT blocked_id FROM blocks WHERE user_id = $1`, [uid]);
      return r.rows.map(x => Number(x.blocked_id));
    },
    async getBlocks(uid) {
      const r = await pool.query(
        `SELECT x.id, x.display_name, x.avatar_url, x.avatar_animal FROM blocks b JOIN accounts x ON x.id = b.blocked_id
         WHERE b.user_id = $1 ORDER BY b.created_at DESC`, [uid]);
      return r.rows.map(x => ({ id: Number(x.id), name: x.display_name, avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null }));
    },
    async friendRequest(from, to) {
      const res = await this._friendRequest(from, to);
      if (res === 'sent' || res === 'accepted') {
        // A block that landed while we were writing wins: undo and look unavailable.
        if (await this.isBlockedEither(from, to)) {
          const [a, b] = from < to ? [from, to] : [to, from];
          await pool.query(`DELETE FROM friends WHERE a = $1 AND b = $2`, [a, b]);
          return 'unavailable';
        }
      }
      return res;
    },
    async _friendRequest(from, to) {
      const [a, b] = from < to ? [from, to] : [to, from];
      const t = await pool.query(`SELECT 1 FROM accounts WHERE id = $1 AND NOT locked`, [to]);
      if (!t.rows.length) return 'unavailable';
      // Batch 70: a block in either direction looks the same as a missing account.
      const bl = await pool.query(`SELECT 1 FROM blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1)`, [from, to]);
      if (bl.rows.length) return 'unavailable';
      for (let attempt = 0; attempt < 2; attempt++) {
        const cur = await pool.query(`SELECT requester, status, created_at FROM friends WHERE a = $1 AND b = $2`, [a, b]);
        if (cur.rows.length) {
          const row = cur.rows[0];
          const mine = Number(row.requester) === from;
          if (row.status === 'accepted') return 'already';
          if (row.status === 'pending' && mine) return 'pending';
          if (row.status === 'pending') {
            // They already asked me: asking back accepts (only if their request is still there).
            const u = await pool.query(`UPDATE friends SET status = 'accepted', accepted_at = now() WHERE a = $1 AND b = $2 AND status = 'pending' AND requester = $3`, [a, b, to]);
            if (u.rowCount) return 'accepted';
            continue; // it changed under us: look again
          }
          // declined
          if (mine && Date.now() - new Date(row.created_at).getTime() < 7 * 24 * 3600 * 1000) return 'pending';
          const u = await pool.query(
            `UPDATE friends SET status = 'pending', requester = $3, created_at = now(), accepted_at = NULL
             WHERE a = $1 AND b = $2 AND status = 'declined'`, [a, b, from]);
          if (u.rowCount) return 'sent';
          continue;
        }
        const n = await pool.query(
          `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND requester = $1)::int AS out,
                  COUNT(*) FILTER (WHERE status = 'accepted')::int AS friends
           FROM friends WHERE a = $1 OR b = $1`, [from]);
        if (n.rows[0].out >= 30 || n.rows[0].friends >= 200) return 'limit';
        const ins = await pool.query(
          `INSERT INTO friends (a, b, requester) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [a, b, from]);
        if (ins.rowCount) return 'sent';
        // Lost a race with the other side's simultaneous request: loop to accept it.
      }
      return 'pending';
    },
    async friendRespond(uid, other, accept) {
      const [a, b] = uid < other ? [uid, other] : [other, uid];
      const r = accept
        ? await pool.query(`UPDATE friends f SET status = 'accepted', accepted_at = now() WHERE f.a = $1 AND f.b = $2 AND f.status = 'pending' AND f.requester = $3 AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))`, [a, b, other])
        : await pool.query(`UPDATE friends SET status = 'declined', created_at = now() WHERE a = $1 AND b = $2 AND status = 'pending' AND requester = $3`, [a, b, other]);
      return r.rowCount > 0;
    },
    // Unfriend, or cancel my own pending request.
    async friendRemove(uid, other) {
      const [a, b] = uid < other ? [uid, other] : [other, uid];
      const r = await pool.query(`DELETE FROM friends WHERE a = $1 AND b = $2 AND (status = 'accepted' OR (status = 'pending' AND requester = $3))`, [a, b, uid]);
      return r.rowCount > 0;
    },
    async areFriends(uid, other) {
      const [a, b] = uid < other ? [uid, other] : [other, uid];
      const r = await pool.query(
        `SELECT 1 FROM friends f JOIN accounts x ON x.id = $3
         WHERE f.a = $1 AND f.b = $2 AND f.status = 'accepted' AND NOT x.locked AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))`, [a, b, other]);
      return r.rows.length > 0;
    },
    async friendStatus(uid, other) {
      const [a, b] = uid < other ? [uid, other] : [other, uid];
      const r = await pool.query(
        `SELECT f.requester, f.status FROM friends f JOIN accounts x ON x.id = $3 AND NOT x.locked WHERE f.a = $1 AND f.b = $2 AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))`, [a, b, other]);
      if (!r.rows.length) return 'none';
      const mine = Number(r.rows[0].requester) === uid;
      if (r.rows[0].status === 'accepted') return 'friends';
      if (r.rows[0].status === 'declined') return mine ? 'outgoing' : 'none'; // the requester is not told
      return mine ? 'outgoing' : 'incoming';
    },
    // Batch 66: direct messages.
    async dmSend(from, to, body) {
      const r = await pool.query(
        `INSERT INTO direct_messages (from_id, to_id, body) VALUES ($1, $2, $3) RETURNING id, created_at`, [from, to, body]);
      return { id: Number(r.rows[0].id), at: r.rows[0].created_at };
    },
    // Newest `limit` messages of the thread (older than beforeId when given), oldest first.
    async dmThread(uid, other, beforeId, limit = 50) {
      const [lo, hi] = uid < other ? [uid, other] : [other, uid];
      const r = await pool.query(
        `SELECT id, from_id, body, created_at, seen_at FROM direct_messages
         WHERE LEAST(from_id, to_id) = $1 AND GREATEST(from_id, to_id) = $2 AND id < COALESCE($3::bigint, 9223372036854775807)
         ORDER BY id DESC LIMIT $4`, [lo, hi, beforeId || null, Math.max(1, Math.min(100, limit | 0))]);
      // Batch 84: `seen` is only ever attached to the caller's own messages.
      return r.rows.reverse().map(x => ({ id: Number(x.id), fromId: Number(x.from_id), text: x.body, at: x.created_at,
        ...(Number(x.from_id) === uid && x.seen_at ? { seen: true } : {}) }));
    },
    async dmPrune(days) {
      await pool.query(`DELETE FROM direct_messages WHERE created_at < now() - ($1 || ' days')::interval`, [String(days | 0)]);
    },
    // Batch 84: returns the newest message id that became visibly seen, or null.
    // A reader who appears offline or is locked (or a `quiet` call) clears their own unread
    // count without ever stamping seen_at, so the sender learns nothing.
    async dmMarkRead(uid, other, quiet) {
      const r = await pool.query(
        `UPDATE direct_messages SET read_at = now(),
           seen_at = CASE WHEN $3::boolean OR (SELECT appear_offline OR locked FROM accounts WHERE id = $1) THEN seen_at ELSE now() END
         WHERE to_id = $1 AND from_id = $2 AND read_at IS NULL RETURNING id, seen_at`, [uid, other, !!quiet]);
      let top = null;
      for (const x of r.rows) if (x.seen_at && (top == null || Number(x.id) > top)) top = Number(x.id);
      return top;
    },
    // Batch 84: the inbox. One row per accepted friend: their newest message with
    // me (if any) and how many of theirs I have not read. Newest conversation first.
    async dmConversations(uid) {
      const r = await pool.query(
        `SELECT x.id, x.display_name, x.avatar_url, x.avatar_animal, x.appear_offline,
                lm.id AS last_id, lm.from_id AS last_from, left(lm.body, 80) AS last_body, lm.created_at AS last_at,
                COALESCE(u.n, 0) AS unread
         FROM friends f
         JOIN accounts x ON x.id = CASE WHEN f.a = $1 THEN f.b ELSE f.a END
         LEFT JOIN LATERAL (SELECT m.id, m.from_id, m.body, m.created_at FROM direct_messages m
           WHERE LEAST(m.from_id, m.to_id) = f.a AND GREATEST(m.from_id, m.to_id) = f.b ORDER BY m.id DESC LIMIT 1) lm ON true
         LEFT JOIN (SELECT from_id, COUNT(*)::int AS n FROM direct_messages
           WHERE to_id = $1 AND read_at IS NULL GROUP BY from_id) u ON u.from_id = x.id
         WHERE (f.a = $1 OR f.b = $1) AND f.status = 'accepted' AND NOT x.locked
           AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))
         ORDER BY lm.id DESC NULLS LAST, lower(x.display_name), x.id`, [uid]);
      return r.rows.map(x => ({ id: Number(x.id), name: x.display_name, avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null,
        appearOffline: !!x.appear_offline, unread: x.unread,
        last: x.last_id == null ? null : { id: Number(x.last_id), mine: Number(x.last_from) === uid, text: x.last_body, at: x.last_at } }));
    },
    // Batch 84: may `from` show `to` a typing hint? Accepted friends, no block,
    // neither locked, and the typist is not appearing offline. One query.
    async dmTypingAllowed(from, to) {
      const [a, b] = from < to ? [from, to] : [to, from];
      const r = await pool.query(
        `SELECT 1 FROM friends f JOIN accounts me ON me.id = $3 JOIN accounts x ON x.id = $4
         WHERE f.a = $1 AND f.b = $2 AND f.status = 'accepted' AND NOT me.locked AND NOT x.locked AND NOT me.appear_offline
           AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))`, [a, b, from, to]);
      return r.rows.length > 0;
    },
    // Unread counts per sender, accepted friends only (an unfriended sender's old messages stop nagging).
    async dmUnread(uid) {
      const r = await pool.query(
        `SELECT m.from_id, COUNT(*)::int AS n FROM direct_messages m
         JOIN friends f ON f.a = LEAST(m.from_id, m.to_id) AND f.b = GREATEST(m.from_id, m.to_id) AND f.status = 'accepted'
         WHERE m.to_id = $1 AND m.read_at IS NULL GROUP BY m.from_id`, [uid]);
      return r.rows.map(x => ({ fromId: Number(x.from_id), count: x.n }));
    },
    async getFriends(uid) {
      const r = await pool.query(
        `SELECT x.id, x.display_name, x.avatar_url, x.avatar_animal, x.appear_offline, f.status, f.requester, f.created_at, f.accepted_at
         FROM friends f JOIN accounts x ON x.id = CASE WHEN f.a = $1 THEN f.b ELSE f.a END
         WHERE (f.a = $1 OR f.b = $1) AND NOT x.locked AND (f.status <> 'declined' OR f.requester = $1) AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = f.a AND k.blocked_id = f.b) OR (k.user_id = f.b AND k.blocked_id = f.a))
         ORDER BY lower(x.display_name), x.id`, [uid]);
      const out = { friends: [], incoming: [], outgoing: [] };
      for (const x of r.rows) {
        const p = { id: Number(x.id), name: x.display_name, avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null, appearOffline: !!x.appear_offline };
        if (x.status === 'accepted') out.friends.push(p);
        else if (Number(x.requester) === uid) out.outgoing.push(p);
        else out.incoming.push(p);
      }
      return out;
    },
    // Batch 63: invites are only allowed between players who have shared a game.
    async hasPlayedWith(userId, otherId) {
      const r = await pool.query(
        `SELECT 1 FROM played_with p JOIN accounts a ON a.id = p.other_id
         WHERE p.user_id = $1 AND p.other_id = $2 AND NOT a.locked`, [userId, otherId]);
      return r.rows.length > 0;
    },
    async setAppearOffline(userId, on) {
      await pool.query(`UPDATE accounts SET appear_offline = $2 WHERE id = $1`, [userId, !!on]);
    },
    async getPlayedWith(userId, limit = 20) {
      const r = await pool.query(
        `SELECT p.other_id, p.games, p.last_at, a.display_name, a.avatar_url, a.avatar_animal, a.appear_offline
         FROM played_with p JOIN accounts a ON a.id = p.other_id
         WHERE p.user_id = $1 AND NOT a.locked
           AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.user_id = $1 AND k.blocked_id = p.other_id) OR (k.user_id = p.other_id AND k.blocked_id = $1))
         ORDER BY p.last_at DESC, p.games DESC, p.other_id LIMIT $2`,
        [userId, Math.max(1, Math.min(50, limit | 0))]
      );
      return r.rows.map(x => ({ id: Number(x.other_id), name: x.display_name, games: x.games,
        lastAt: x.last_at, avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null, appearOffline: !!x.appear_offline }));
    },
    async touchProfile(id) {
      await pool.query(`UPDATE accounts SET profile_updated_at = now() WHERE id = $1`, [id]);
    },
    async isLocked(id) {
      const r = await pool.query(`SELECT locked FROM accounts WHERE id = $1`, [id]);
      return !!(r.rows[0] && r.rows[0].locked);
    },
    // Batch 73: the admin overview. Queries run two at a time so the game always
    // keeps most of the connection pool; the server caches the result for a minute.
    async adminOverview(tz) {
      const q = async (sql, args) => (await pool.query(sql, args)).rows;
      // The viewer's time zone is only used for the hour-of-day chart. Anything Postgres does not know falls back to UTC.
      let zone = 'UTC';
      if (typeof tz === 'string' && /^[A-Za-z0-9_+\-\/]{1,64}$/.test(tz)) {
        const ok = await q(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [tz]);
        if (ok.length) zone = tz;
      }
      const jobs = {
        daily: () => q(`SELECT (played_at AT TIME ZONE 'UTC')::date::text AS day,
                  COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id))::int AS players,
                  COUNT(DISTINCT user_id)::int AS signed_in,
                  COUNT(DISTINCT game_id)::int AS games,
                  COUNT(*)::int AS words
           FROM word_events WHERE played_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`),
        // Yesterday up to this same time of day, for a fair "vs yesterday".
        yesterday: () => q(`SELECT COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id))::int AS players, COUNT(*)::int AS words FROM word_events
           WHERE played_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 day'
             AND played_at <= now() - interval '1 day'`),
        accountsWeekly: () => q(`SELECT date_trunc('week', created_at AT TIME ZONE 'UTC')::date::text AS week, COUNT(*)::int AS accounts
           FROM accounts WHERE created_at > now() - interval '12 weeks' GROUP BY 1 ORDER BY 1`),
        totals: () => q(`SELECT (SELECT COUNT(*) FROM accounts)::int AS accounts,
                  (SELECT COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id)) FROM word_events)::int AS identities,
                  (SELECT COUNT(DISTINCT user_id) FROM word_events)::int AS played_accounts,
                  (SELECT COUNT(*) FROM word_events)::int AS words,
                  (SELECT COUNT(*) FROM daily_runs)::int AS daily_runs,
                  (SELECT COUNT(*) FROM reports WHERE handled_at IS NULL)::int AS open_reports,
                  (SELECT COUNT(*) FROM feedback WHERE handled_at IS NULL)::int AS open_feedback`),
        topWeek: () => q(`SELECT COALESCE('u:' || w.user_id::text, 'd:' || w.device_id) AS ik, MAX(a.display_name) AS name,
                  COUNT(*)::int AS words, SUM(w.points)::int AS points
           FROM word_events w LEFT JOIN accounts a ON a.id = w.user_id
           WHERE w.played_at > now() - interval '7 days' GROUP BY 1 ORDER BY points DESC LIMIT 10`),
        dailyRuns: () => q(`SELECT date_int, COUNT(*)::int AS runs, MAX(score)::int AS best, ROUND(AVG(score))::int AS avg_score,
                  ROUND(AVG(round_reached), 1)::float AS avg_round FROM daily_runs
           GROUP BY 1 ORDER BY 1 DESC LIMIT 30`),
        // First-ever day per player (the one query that reads the whole table).
        newDaily: () => q(`SELECT day::text AS day, COUNT(*)::int AS n FROM (
             SELECT MIN((played_at AT TIME ZONE 'UTC')::date) AS day FROM word_events WHERE COALESCE('u:' || user_id::text, 'd:' || device_id) IS NOT NULL GROUP BY COALESCE('u:' || user_id::text, 'd:' || device_id)
           ) t WHERE day > ((now() AT TIME ZONE 'UTC') - interval '30 days')::date GROUP BY 1 ORDER BY 1`),
        modes: () => q(`SELECT mode, COUNT(*)::int AS words, COUNT(DISTINCT game_id)::int AS games,
                  COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id))::int AS players
           FROM word_events WHERE played_at > now() - interval '30 days' GROUP BY 1 ORDER BY words DESC`),
        hours: () => q(`SELECT EXTRACT(HOUR FROM played_at AT TIME ZONE $1)::int AS hour, COUNT(*)::int AS words,
                  COUNT(DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id))::int AS players
           FROM word_events WHERE played_at > now() - interval '14 days' GROUP BY 1 ORDER BY 1`, [zone]),
        // One pass over the last 30 days: who played in each window.
        active: () => q(`SELECT COUNT(*) FILTER (WHERE w7)::int AS d7, COUNT(*) FILTER (WHERE p7)::int AS prev7,
                  COUNT(*)::int AS d30, COUNT(*) FILTER (WHERE w7 AND p7)::int AS returned
           FROM (SELECT bool_or(played_at > now() - interval '7 days') AS w7,
                        bool_or(played_at <= now() - interval '7 days' AND played_at > now() - interval '14 days') AS p7
                 FROM word_events WHERE played_at > now() - interval '30 days' AND COALESCE('u:' || user_id::text, 'd:' || device_id) IS NOT NULL GROUP BY COALESCE('u:' || user_id::text, 'd:' || device_id)) t`),
        social: () => q(`SELECT (SELECT COUNT(*) FROM friends WHERE status = 'accepted')::int AS friendships,
                  (SELECT COUNT(*) FROM friends WHERE status = 'pending')::int AS pending,
                  (SELECT COUNT(*) FROM direct_messages WHERE created_at > now() - interval '7 days')::int AS messages7,
                  (SELECT COUNT(*) FROM blocks)::int AS blocks,
                  (SELECT COUNT(*) FROM accounts WHERE locked)::int AS locked`),
        topWords: () => q(`SELECT word, COUNT(*)::int AS n FROM word_events WHERE played_at > now() - interval '7 days'
           GROUP BY 1 ORDER BY n DESC, word LIMIT 15`),
        // Batch 83: first-time tutorial funnel, last 30 days (replays from the menu are left out).
        // Counted per person (account, else device), and only people with a "started" row can
        // count as finished or skipped, so repeats and stray posts cannot inflate it.
        tutorial: () => q(`SELECT COUNT(*) FILTER (WHERE st)::int AS started,
                  COUNT(*) FILTER (WHERE st AND co)::int AS completed,
                  COUNT(*) FILTER (WHERE st AND sk AND NOT co)::int AS skipped
           FROM (SELECT bool_or(event = 'started') AS st, bool_or(event = 'completed') AS co, bool_or(event = 'skipped') AS sk
                 FROM tutorial_events WHERE source = 'first' AND created_at > now() - interval '30 days'
                   AND COALESCE('u:' || user_id::text, 'd:' || device_id) IS NOT NULL
                 GROUP BY COALESCE('u:' || user_id::text, 'd:' || device_id)) t`),
      };
      const names = Object.keys(jobs), r = {};
      for (let i = 0; i < names.length; i += 2) {
        const pair = names.slice(i, i + 2);
        const got = await Promise.all(pair.map(n => jobs[n]()));
        pair.forEach((n, j) => { r[n] = got[j]; });
      }
      const newBy = new Map(r.newDaily.map(x => [x.day, x.n]));
      return {
        totals: r.totals[0],
        daily: r.daily.map(x => ({ day: x.day, players: x.players, signedIn: x.signed_in, games: x.games, words: x.words, fresh: newBy.get(x.day) || 0 })),
        yesterdaySoFar: r.yesterday[0],
        tutorial: r.tutorial[0],
        modes: r.modes, hours: r.hours, hoursZone: zone, active: r.active[0], social: r.social[0], topWords: r.topWords,
        accountsWeekly: r.accountsWeekly,
        topWeek: r.topWeek.map(x => ({ name: x.name || (x.ik && x.ik.startsWith('d:') ? 'Guest' : (x.ik || 'Guest')), words: x.words, points: x.points })),
        dailyRuns: r.dailyRuns.reverse(),
      };
    },
    async adminReports() {
      return (await pool.query(`
        SELECT r.id, r.target_user_id, r.reason, r.note, r.created_at, r.reporter_key,
               a.display_name, a.bio, a.signature_word, a.locked,
               (SELECT COUNT(*)::int FROM reports r2 WHERE r2.target_user_id = r.target_user_id AND r2.handled_at IS NULL) AS open_for_target
        FROM reports r LEFT JOIN accounts a ON a.id = r.target_user_id
        WHERE r.handled_at IS NULL ORDER BY r.created_at DESC LIMIT 200`)).rows;
    },
    async adminProfiles() {
      return (await pool.query(`
        SELECT id, display_name, bio, signature_word, locked, created_at, profile_updated_at
        FROM accounts ORDER BY COALESCE(profile_updated_at, created_at) DESC LIMIT 100`)).rows;
    },
    async adminFeedback() {
      return (await pool.query(`
        SELECT f.id, f.device_id, f.text, f.kind, f.word, f.user_id, f.created_at, a.display_name AS from_name
        FROM feedback f LEFT JOIN accounts a ON a.id = f.user_id
        WHERE f.handled_at IS NULL ORDER BY f.created_at DESC LIMIT 200`)).rows;
    },
    async adminLog() {
      return (await pool.query(`
        SELECT l.id, l.action, l.target_user_id, l.detail, l.created_at, a.display_name AS target_name
        FROM admin_log l LEFT JOIN accounts a ON a.id = l.target_user_id
        ORDER BY l.created_at DESC LIMIT 100`)).rows;
    },
    // ── Batch 98: Dare Notes, Half Burnt Slip, Map Of Everything Said ──
    async createDare(d) {
      await pool.query(
        `INSERT INTO dares (id, prompt, word, tier, points, fuse_ms, creator_id, creator_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [d.id, d.prompt, d.word, d.tier, d.points, d.fuseMs, d.creatorId ?? null, d.creatorName || null]);
      return true;
    },
    async getDare(id) {
      const r = (await pool.query(`SELECT * FROM dares WHERE id = $1`, [id])).rows[0];
      return r ? { id: r.id, prompt: r.prompt, word: r.word, tier: r.tier, points: r.points, fuseMs: r.fuse_ms,
        creatorId: r.creator_id != null ? Number(r.creator_id) : null, creatorName: r.creator_name || null, createdAt: r.created_at } : null;
    },
    // The one attempt of this device: inserted if new, else the stored one.
    async startDarePlay(dareId, deviceKey, userId) {
      const ins = (await pool.query(
        `INSERT INTO dare_plays (dare_id, device_key, user_id, started_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING started_at`,
        [dareId, deviceKey, userId ?? null, new Date()])).rows[0]; // the server's clock times the attempt
      if (ins) return { created: true, startedAt: new Date(ins.started_at).getTime(), finished: false };
      const r = (await pool.query(`SELECT * FROM dare_plays WHERE dare_id = $1 AND device_key = $2`, [dareId, deviceKey])).rows[0];
      return r ? darePlayRow(r) : null;
    },
    async getDarePlay(dareId, deviceKey) {
      const r = (await pool.query(`SELECT * FROM dare_plays WHERE dare_id = $1 AND device_key = $2`, [dareId, deviceKey])).rows[0];
      return r ? darePlayRow(r) : null;
    },
    async finishDarePlay(dareId, deviceKey, res) {
      await pool.query(
        `UPDATE dare_plays SET finished_at = now(), word = $3, tier = $4, points = $5, exploded = $6 WHERE dare_id = $1 AND device_key = $2 AND finished_at IS NULL`,
        [dareId, deviceKey, res.word || null, res.tier || null, res.points ?? null, !!res.exploded]);
    },
    async saveBurntSlip(userId, slip) {
      await pool.query(
        `INSERT INTO burnt_slips (user_id, text, prompt, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id) DO UPDATE SET text = EXCLUDED.text, prompt = EXCLUDED.prompt, created_at = EXCLUDED.created_at`,
        [userId, slip.text, slip.prompt || null, new Date(slip.at || Date.now())]);
    },
    async getBurntSlip(userId) {
      const r = (await pool.query(`SELECT text, prompt, created_at FROM burnt_slips WHERE user_id = $1`, [userId])).rows[0];
      return r ? { text: r.text, prompt: r.prompt || null, at: new Date(r.created_at).toISOString() } : null;
    },
    // Word events in id order, a page at a time (the word map's boot build).
    async wordEventsPage(afterId, limit) {
      // mode and time come along so the map can hold back today's Daily words.
      const rows = (await pool.query(
        `SELECT id, word, mode, played_at FROM word_events WHERE id > $1 AND mode IN ('multiplayer', 'sabotage', 'daily') ORDER BY id LIMIT $2`,
        [afterId, limit])).rows;
      return rows.map(r => ({ id: Number(r.id), word: r.word, mode: r.mode, at: new Date(r.played_at).getTime() }));
    },
    async maxWordEventId() {
      const r = (await pool.query(`SELECT COALESCE(MAX(id), 0) AS m FROM word_events`)).rows[0];
      return Number(r.m);
    },
    async getFeatureFlags() {
      return (await pool.query(`SELECT name, state FROM feature_flags`)).rows;
    },
    // ── Batch 99: The Pilot Light ──
    async getPilotLight() {
      const r = (await pool.query(`SELECT since, last_hour FROM pilot_light WHERE id = 1`)).rows[0];
      return r ? { since: r.since, lastHour: r.last_hour != null ? Number(r.last_hour) : null } : null;
    },
    async setPilotLight({ since, lastHour }) {
      await pool.query(
        `INSERT INTO pilot_light (id, since, last_hour) VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET since = EXCLUDED.since, last_hour = EXCLUDED.last_hour, updated_at = now()`,
        [since != null ? new Date(since) : null, lastHour]);
    },
    // Boot only, when nothing is saved: the hours (newest first) of the last 60
    // days that had a room game word, as a stand-in for game ends. One read on
    // its own connection with a statement timeout, never on a game path.
    async pilotLightHours() {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL statement_timeout = 8000`);
        const r = await c.query(`
          SELECT DISTINCT floor(extract(epoch FROM played_at) / 3600)::bigint AS h
          FROM word_events
          WHERE played_at > now() - interval '60 days' AND mode IN ('multiplayer', 'scramble', 'sabotage')
          ORDER BY h DESC`);
        await c.query('COMMIT');
        return r.rows.map(x => Number(x.h));
      } catch (err) {
        try { await c.query('ROLLBACK'); } catch (e) {}
        throw err;
      } finally { c.release(); }
    },
    async setFeatureFlag(name, state) {
      await pool.query(
        `INSERT INTO feature_flags (name, state) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`, [name, state]);
      return true;
    },
    // ── Batch 93: duel rating ──
    // One finished duel between two accounts, in one transaction. Both rating
    // rows are locked in id order (concurrent games cannot deadlock, and the
    // per-pair daily cap is counted under the lock). A game id that is already
    // stored returns the stored result untouched, flagged duplicate.
    // Pool safety: every duel-rating query runs on a pool of its own, two
    // connections at most (see duelPool above), so this feature can never take a
    // slot in the game's pool, and no statement or lock wait outlives its timeout.
    async recordDuelResult({ gameId, winnerId, loserId, eligible, reason }) {
      winnerId = Number(winnerId); loserId = Number(loserId);
      if (!gameId || !Number.isInteger(winnerId) || !Number.isInteger(loserId) || winnerId === loserId) return null;
      const shape = (r, duplicate) => ({
        duplicate, rated: !!r.rated, reason: r.reason || null, winnerId: Number(r.winner_id), loserId: Number(r.loser_id),
        winner: { before: r.winner_before, delta: r.delta_w, after: r.winner_before + r.delta_w },
        loser: { before: r.loser_before, delta: r.delta_l, after: r.loser_before + r.delta_l },
      });
      const client = await duel().connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '2s'`);
        await client.query(`SET LOCAL statement_timeout = '4s'`);
        await client.query(`INSERT INTO duel_ratings (user_id) SELECT unnest($1::bigint[]) ORDER BY 1 ON CONFLICT (user_id) DO NOTHING`, [[winnerId, loserId].sort((a, b) => a - b)]);
        const rows = (await client.query(`SELECT user_id, rating, games FROM duel_ratings WHERE user_id = ANY($1::bigint[]) ORDER BY user_id FOR UPDATE`, [[winnerId, loserId]])).rows;
        const seen = (await client.query(`SELECT * FROM duel_results WHERE game_id = $1`, [String(gameId)])).rows[0];
        if (seen) { await client.query('ROLLBACK'); return shape(seen, true); }
        const w = rows.find(r => Number(r.user_id) === winnerId), l = rows.find(r => Number(r.user_id) === loserId);
        let rated = !!eligible, why = eligible ? null : (reason || 'friendly');
        if (rated) {
          const n = (await client.query(
            `SELECT COUNT(*)::int AS n FROM duel_results
             WHERE LEAST(winner_id, loser_id) = $1 AND GREATEST(winner_id, loser_id) = $2 AND rated AND created_at > now() - ($3 || ' milliseconds')::interval`,
            [Math.min(winnerId, loserId), Math.max(winnerId, loserId), String(duelRating.PAIR_WINDOW_MS)])).rows[0].n;
          if (n >= duelRating.PAIR_CAP) { rated = false; why = 'pair_cap'; }
        }
        const d = rated ? duelRating.elo(w.rating, l.rating, w.games, l.games) : { deltaW: 0, deltaL: 0 };
        const ins = (await client.query(
          `INSERT INTO duel_results (game_id, winner_id, loser_id, winner_before, loser_before, delta_w, delta_l, rated, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [String(gameId), winnerId, loserId, w.rating, l.rating, d.deltaW, d.deltaL, rated, why])).rows[0];
        if (rated) {
          await client.query(`UPDATE duel_ratings SET rating = rating + $2, games = games + 1, wins = wins + 1, peak = GREATEST(peak, rating + $2), updated_at = now() WHERE user_id = $1`, [winnerId, d.deltaW]);
          await client.query(`UPDATE duel_ratings SET rating = rating + $2, games = games + 1, losses = losses + 1, updated_at = now() WHERE user_id = $1`, [loserId, d.deltaL]);
        }
        await client.query('COMMIT');
        return shape(ins, false);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async getDuelRating(userId) {
      const r = (await duel().query(`SELECT rating, games, wins, losses, peak FROM duel_ratings WHERE user_id = $1`, [userId])).rows[0];
      return r || null;
    },
    // Everyone who qualifies for the ladder, best first (the server caches this).
    async duelLadder() {
      return (await duel().query(
        `SELECT r.user_id, r.rating, r.games, r.wins, r.losses, r.peak, a.display_name, a.avatar_url, a.avatar_animal
         FROM duel_ratings r JOIN accounts a ON a.id = r.user_id
         WHERE r.games >= $1 AND r.updated_at > now() - ($2 || ' days')::interval AND NOT a.locked
         ORDER BY r.rating DESC, r.wins DESC, r.user_id ASC LIMIT 5000`,
        [duelRating.LADDER_MIN_GAMES, String(duelRating.LADDER_ACTIVE_DAYS)])).rows
        .map(x => ({ id: Number(x.user_id), name: x.display_name, rating: x.rating, games: x.games, wins: x.wins, losses: x.losses, peak: x.peak,
          avatarUrl: x.avatar_url || null, avatarAnimal: x.avatar_animal || null }));
    },
    async adminDuelRatings() {
      const q = async (sql, args) => (await duel().query(sql, args)).rows;
      const counts = (await q(`SELECT COUNT(*) FILTER (WHERE rated AND created_at > now() - interval '1 day')::int AS rated_today,
          COUNT(*) FILTER (WHERE rated)::int AS rated_week,
          COUNT(*) FILTER (WHERE NOT rated AND created_at > now() - interval '1 day')::int AS friendly_today,
          COUNT(*) FILTER (WHERE NOT rated)::int AS friendly_week
        FROM duel_results WHERE created_at > now() - interval '7 days'`))[0];
      const players = (await q(`SELECT COUNT(*)::int AS n FROM duel_ratings WHERE games > 0`))[0].n;
      const top = await q(`SELECT r.user_id, a.display_name, a.locked, r.rating, r.games, r.wins, r.losses, r.peak
        FROM duel_ratings r LEFT JOIN accounts a ON a.id = r.user_id WHERE r.games > 0
        ORDER BY r.rating DESC, r.wins DESC, r.user_id ASC LIMIT 10`);
      const recent = await q(`SELECT d.id, d.winner_id, d.loser_id, w.display_name AS winner_name, l.display_name AS loser_name,
          d.winner_before, d.loser_before, d.delta_w, d.delta_l, d.rated, d.reason, d.created_at
        FROM duel_results d LEFT JOIN accounts w ON w.id = d.winner_id LEFT JOIN accounts l ON l.id = d.loser_id
        ORDER BY d.id DESC LIMIT 20`);
      return { ...counts, players, top, recent };
    },
    // ── Batch 91: Distant Thunder (Nuke words) ──
    async getNukeWords() {
      return (await pool.query(`SELECT word, added_at FROM nuke_words ORDER BY added_at, word`)).rows;
    },
    async addNukeWord(word) {
      return (await pool.query(`INSERT INTO nuke_words (word) VALUES ($1) ON CONFLICT DO NOTHING`, [word])).rowCount === 1;
    },
    async removeNukeWord(word) {
      return (await pool.query(`DELETE FROM nuke_words WHERE word = $1`, [word])).rowCount === 1;
    },
    // One short transaction with its own timeouts, so a locked or slow table
    // gives the connection back within a few seconds. (nuke.js sends these one
    // at a time.)
    async recordNukeEvent({ word, userId, deviceId, name, roomMode, gameId, sitewide }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL statement_timeout = 3000`);
        await client.query(`SET LOCAL lock_timeout = 2000`);
        await client.query(
          `INSERT INTO nuke_events (word, user_id, device_id, name, room_mode, game_id, sitewide) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [word, userId ?? null, deviceId || null, name || null, roomMode || null, gameId || null, !!sitewide]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async nukeEventsRecent(limit) {
      return (await pool.query(
        `SELECT id, word, user_id, name, room_mode, sitewide, created_at FROM nuke_events ORDER BY created_at DESC LIMIT $1`, [Math.min(100, limit | 0 || 20)])).rows;
    },
    // What a restart needs: the last sitewide rumble and who already had one today.
    async nukeBootState(dayStart) {
      const last = (await pool.query(`SELECT MAX(created_at) AS at FROM nuke_events WHERE sitewide`)).rows[0];
      const today = (await pool.query(`SELECT word, user_id FROM nuke_events WHERE sitewide AND user_id IS NOT NULL AND created_at >= $1`, [dayStart])).rows;
      return { lastRumbleAt: last && last.at, today };
    },
    async getWordOverrides() {
      return (await pool.query(`SELECT word, action, tier, prev_tier, created_at FROM word_overrides ORDER BY created_at DESC LIMIT 20000`)).rows;
    },
    // action 'add' | 'remove' stores the decision; null clears it (back to the dictionary files).
    // Batch 96: tier is the grade an admin-added word plays at (null for removals and
    // base words); the tier it had before is kept in prev_tier for undo.
    async setWordOverride(word, action, adminId, tier) {
      if (action == null) return (await pool.query(`DELETE FROM word_overrides WHERE word = $1`, [word])).rowCount === 1;
      const t = action === 'add' && tier ? tier : null;
      await pool.query(
        `INSERT INTO word_overrides (word, action, admin_id, tier) VALUES ($1, $2, $3, $4)
         ON CONFLICT (word) DO UPDATE SET action = EXCLUDED.action, admin_id = EXCLUDED.admin_id, created_at = now(),
           prev_tier = CASE WHEN word_overrides.action <> 'add' OR EXCLUDED.action <> 'add' THEN NULL
                            WHEN word_overrides.tier IS DISTINCT FROM EXCLUDED.tier THEN word_overrides.tier
                            ELSE word_overrides.prev_tier END,
           tier = EXCLUDED.tier`, [word, action, adminId ?? null, t]);
      return true;
    },
    // Batch 96: day switches (see day-switch.js).
    async getDaySwitches() {
      return (await pool.query(`SELECT name, state, prev_state, effective_date, history FROM day_switches`)).rows;
    },
    async setDaySwitch(name, state, prevState, effectiveDate, history) {
      await pool.query(
        `INSERT INTO day_switches (name, state, prev_state, effective_date, history) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (name) DO UPDATE SET state = EXCLUDED.state, prev_state = EXCLUDED.prev_state,
           effective_date = EXCLUDED.effective_date, history = EXCLUDED.history, updated_at = now()`,
        [name, state, prevState, effectiveDate, history ? JSON.stringify(history) : null]);
      return true;
    },
    // Batch 96: the top Daily score of each day in [fromInt, toInt) (Daily chart axis).
    async getDailyTopScores(fromInt, toInt) {
      return (await pool.query(
        `SELECT date_int, MAX(score)::int AS top FROM daily_runs WHERE date_int >= $1 AND date_int < $2 GROUP BY date_int`, [fromInt, toInt])).rows;
    },
    async getFeedbackRow(id) {
      return (await pool.query(`SELECT id, kind, word, handled_at FROM feedback WHERE id = $1`, [id])).rows[0] || null;
    },
    // Every unread suggestion about the same word is answered by one decision.
    async adminHandleWordFeedback(word) {
      const r = await pool.query(`UPDATE feedback SET handled_at = now() WHERE handled_at IS NULL AND word = $1 AND kind IN ('word_add', 'word_remove')`, [word]);
      return r.rowCount;
    },
    async adminHandle(kind, id) {
      const table = kind === 'report' ? 'reports' : 'feedback';
      const r = await pool.query(`UPDATE ${table} SET handled_at = now() WHERE id = $1 AND handled_at IS NULL`, [id]);
      return r.rowCount === 1;
    },
    async adminResetField(userId, field) {
      const SQL = {
        displayName: `UPDATE accounts SET display_name = 'Player ' || id::text WHERE id = $1`,
        bio: `UPDATE accounts SET bio = NULL WHERE id = $1`,
        signatureWord: `UPDATE accounts SET signature_word = NULL WHERE id = $1`,
        flairTitle: `UPDATE accounts SET flair_title = NULL WHERE id = $1`,
        avatarAnimal: `UPDATE accounts SET avatar_animal = NULL WHERE id = $1`,
      }[field];
      if (!SQL) throw new Error('bad field');
      const r = await pool.query(SQL, [userId]);
      return r.rowCount === 1;
    },
    async adminSetLocked(userId, locked) {
      const r = await pool.query(`UPDATE accounts SET locked = $2 WHERE id = $1 AND locked IS DISTINCT FROM $2`, [userId, !!locked]);
      return r.rowCount === 1;
    },
    async adminLogAction({ adminId, action, targetUserId, detail }) {
      await pool.query(`INSERT INTO admin_log (admin_id, action, target_user_id, detail) VALUES ($1, $2, $3, $4)`,
        [adminId, action, targetUserId ?? null, detail ? JSON.stringify(detail) : null]);
    },
    // Batch 57: one-time, idempotent: signature words that are no longer playable.
    async clearSignatureWords(words) {
      if (!words.length) return 0;
      const r = await pool.query(`UPDATE accounts SET signature_word = NULL WHERE signature_word = ANY($1)`, [words]);
      return r.rowCount;
    },
    async saveFeedback({ deviceId, text, kind, word, userId }) {
      await pool.query(
        // The same word suggestion from the same sender is kept once while it is unread.
        `INSERT INTO feedback (device_id, text, kind, word, user_id) SELECT $1, $2, $3, $4, $5
         WHERE $4::text IS NULL OR NOT EXISTS (SELECT 1 FROM feedback f WHERE f.handled_at IS NULL AND f.kind = $3 AND f.word = $4
           AND (f.device_id = $1 OR f.user_id = $5::bigint))`,
        [deviceId || null, text, kind || null, word || null, userId ?? null]
      );
    },
    // ── Career (batch 42) ──
    // Fire-and-forget rejection meter, same discipline as recordWordEvent.
    async recordWordRejection(evt) {
      await pool.query(
        `INSERT INTO word_rejections (mode, device_id, user_id, game_id, word, reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [evt.mode, evt.deviceId || null, evt.userId ?? null, evt.gameId || null,
         String(evt.word || '').slice(0, 64), evt.reason]
      );
    },
    // Batch 43: fire-and-forget miss meter, same discipline as recordWordEvent.
    // Batch 100: one Defuse Together run (fire-and-forget from endGame).
    async recordCoopRun({ gameId, roomHash, userIds, cleared, clearedAll }) {
      const ids = (userIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
      await pool.query(
        `INSERT INTO coop_runs (game_id, room_hash, user_ids, cleared, cleared_all) VALUES ($1, $2, $3::bigint[], $4, $5) ON CONFLICT (game_id) DO NOTHING`,
        [String(gameId), String(roomHash), ids, Math.max(0, cleared | 0), !!clearedAll]);
    },
    async recordTurnMiss(evt) {
      await pool.query(
        `INSERT INTO turn_misses (mode, device_id, user_id, game_id)
         VALUES ($1, $2, $3, $4)`,
        [evt.mode, evt.deviceId || null, evt.userId ?? null, evt.gameId || null]
      );
    },
    async getRankSnapshot(identityKey) {
      const res = await pool.query(`SELECT stats FROM rank_snapshots WHERE identity_key = $1`, [identityKey]);
      return res.rows.length ? res.rows[0].stats : null;
    },
    async getSnapshotMeta(key) {
      const res = await pool.query(`SELECT value FROM snapshot_meta WHERE key = $1`, [key]);
      return res.rows.length ? res.rows[0].value : null;
    },
    // ── Living rarity (batch 81) ──
    // Raw material for live-rarity.js: distinct QUALIFIED players (every
    // account; a guest device only once it has minGuestWords accepted words in
    // the window), bucketed by whole days between their latest play and the cutoff.
    async liveRarityAggregate({ cutoffIso, windowDays, minGuestWords, minGuestDays }) {
      const args = [cutoffIso, Math.max(1, windowDays | 0), Math.max(1, minGuestWords | 0), Math.max(1, minGuestDays | 0)];
      // q: who counts. Every account; a guest device only with enough accepted
      // words AND plays on enough different UTC days. Daily plays count here
      // (a Daily player is an active player) but NOT in the per-word or
      // per-prompt counts below: everyone gets the same Daily prompts, so the
      // same answers from many players there are forced, not a habit.
      const BASE = `
        WITH ev AS (
          SELECT word, prompt, played_at, user_id, mode, COALESCE('u:' || user_id::text, 'd:' || device_id) AS ik
          FROM word_events
          WHERE played_at < $1::timestamptz AND played_at >= $1::timestamptz - make_interval(days => $2::int)
        ), q AS (
          SELECT ik, bool_or(user_id IS NOT NULL) AS acct, MAX(played_at) AS last, COUNT(*) AS n FROM ev WHERE ik IS NOT NULL
          GROUP BY ik HAVING bool_or(user_id IS NOT NULL)
            OR (COUNT(*) >= $3::int AND COUNT(DISTINCT (played_at AT TIME ZONE 'UTC')::date) >= $4::int)
        )`;
      const AGE = (col) => `FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - ${col})) / 86400)::int`;
      const SPLIT = `COUNT(*) FILTER (WHERE acct)::int AS accounts, COUNT(*) FILTER (WHERE NOT acct)::int AS guests`;
      const pause = () => new Promise(res => setTimeout(res, 250)); // leave the pool to the game between the three scans
      const active = await pool.query(`${BASE}
        SELECT ${AGE('last')} AS age, ${SPLIT}, SUM(n)::int AS events FROM q GROUP BY 1`, args);
      await pause();
      const words = await pool.query(`${BASE},
        wp AS (SELECT ev.word, ev.ik, q.acct, MAX(ev.played_at) AS last, COUNT(*) AS n FROM ev JOIN q USING (ik)
               WHERE ev.mode <> 'daily' GROUP BY ev.word, ev.ik, q.acct)
        SELECT word, ${AGE('last')} AS age, ${SPLIT}, SUM(n)::int AS plays FROM wp GROUP BY 1, 2`, args);
      await pause();
      const prompts = await pool.query(`${BASE},
        pp AS (SELECT ev.prompt, ev.ik, q.acct, MAX(ev.played_at) AS last FROM ev JOIN q USING (ik)
               WHERE ev.prompt IS NOT NULL AND ev.mode <> 'daily' GROUP BY ev.prompt, ev.ik, q.acct)
        SELECT prompt, ${AGE('last')} AS age, ${SPLIT} FROM pp GROUP BY 1, 2`, args);
      return { activeDays: active.rows, wordDays: words.rows, promptDays: prompts.rows };
    },
    // First writer for a day wins; returns false when the day was already stored.
    async saveLiveRaritySnapshot(dateInt, meta, rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO live_rarity_days (date_int, meta) VALUES ($1, $2) ON CONFLICT (date_int) DO NOTHING RETURNING date_int`,
          [dateInt, JSON.stringify(meta)]);
        if (!ins.rows.length) { await client.query('ROLLBACK'); return false; }
        const list = rows || [];
        for (let i = 0; i < list.length; i += 500) {
          const chunk = list.slice(i, i + 500), params = [], values = [];
          chunk.forEach((r, j) => {
            const b = j * 9;
            params.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`);
            values.push(dateInt, r.word, r.delta, r.base, r.live, r.players | 0, r.plays | 0, r.share ?? null, r.expected ?? null);
          });
          await client.query(`INSERT INTO live_rarity_words (date_int, word, delta, base_tier, live_tier, players, plays, share, expected) VALUES ${params.join(',')}`, values);
        }
        await client.query('COMMIT');
        return true;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    async loadLiveRaritySnapshot(dateInt) {
      const day = await pool.query(`SELECT meta FROM live_rarity_days WHERE date_int = $1`, [dateInt]);
      if (!day.rows.length) return null;
      const res = await pool.query(
        `SELECT word, delta::int AS delta, base_tier AS base, live_tier AS live, players, plays, share, expected
         FROM live_rarity_words WHERE date_int = $1
         ORDER BY delta ASC, (CASE WHEN delta > 0 THEN -expected ELSE -players END) ASC, word ASC`, [dateInt]);
      return { meta: day.rows[0].meta, rows: res.rows };
    },
    async deleteLiveRaritySnapshot(dateInt) {
      await pool.query(`DELETE FROM live_rarity_words WHERE date_int = $1`, [dateInt]);
      await pool.query(`DELETE FROM live_rarity_days WHERE date_int = $1`, [dateInt]);
    },
    async close() { await pool.end(); if (achPool) await achPool.end().catch(() => {}); if (duelPool) await duelPool.end().catch(() => {}); }, // batch 81: lets a test that uses this backend directly exit cleanly
    async pruneLiveRaritySnapshots(beforeDateInt) {
      await pool.query(`DELETE FROM live_rarity_words WHERE date_int < $1`, [beforeDateInt]);
      await pool.query(`DELETE FROM live_rarity_days WHERE date_int < $1`, [beforeDateInt]);
    },
    // Batch 43: nightly global percentile rebuild. One qualification pass, then
    // per-stat ranking (RANK desc) and the skill composite (PERCENT_RANK), all
    // among qualified identities, assembled into one JSONB per identity. Written
    // in a single transaction. Ranking math is done in JS for clarity; the
    // VERIFIED SQL (qualification + unique-owner) is copied verbatim.
    async rebuildRankSnapshots() {
      // Batch 48 (3d): per game, count turns until the alphabet is covered, then
      // reset. VERIFIED: ['jackdaws','lovemy','bigsphinx','ofquartz'] -> [4].
      function extraLifeCompletions(wordsInOrder) {
        let covered = new Set(); let turns = 0; const completions = [];
        for (const w of wordsInOrder) {
          turns += 1;
          for (const ch of w) covered.add(ch);
          if (covered.size === 26) { completions.push(turns); covered = new Set(); turns = 0; }
        }
        return completions;
      }
      // Qualification floor: words >= 5 AND distinct UTC play-days >= 2.
      const qual = (await pool.query(`
        WITH ident AS (
          SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) AS ik,
                 COUNT(*)::int words,
                 COUNT(DISTINCT (played_at AT TIME ZONE 'UTC')::date)::int days,
                 COALESCE(SUM(points),0)::int pts,
                 COUNT(DISTINCT game_id)::int games,
                 COUNT(DISTINCT word) FILTER (WHERE tier = 'LEGENDARY')::int legendaries, -- batch 101: different words
                 COALESCE(SUM(LENGTH(word)),0)::int letters,
                 COUNT(*) FILTER (WHERE ms IS NOT NULL AND ms < 1000)::int subsec
          FROM word_events
          GROUP BY ik
        ), qual AS (
          SELECT * FROM ident WHERE words >= 5 AND days >= 2
        )
        SELECT ik, pts, words, days, games, legendaries, letters, subsec FROM qual
      `)).rows.filter(r => r.ik != null);

      const P = qual.length;
      const M = new Map();
      for (const r of qual) {
        M.set(r.ik, { ik: r.ik, pts: r.pts, words: r.words, games: r.games, legendaries: r.legendaries,
          letters: r.letters, subSecond: r.subsec, daysPlayed: r.days,
          uniqueWords: 0, streak: 0, top10Dailies: 0, misses: 0, med: null,
          roundsAppeared: 0, elCompletions: [] }); // batch 48: rounds/life + letters/life
      }

      if (P > 0) {
        // Unique words: globally single-owner words (VERIFIED).
        const uniq = (await pool.query(`
          WITH ev AS (SELECT word, COALESCE('u:' || user_id::text, 'd:' || device_id) ik FROM word_events),
          owners AS (SELECT word, MIN(ik) ik FROM ev GROUP BY word HAVING COUNT(DISTINCT ik) = 1)
          SELECT ik, COUNT(*)::int uniq FROM owners GROUP BY ik
        `)).rows;
        for (const r of uniq) if (M.has(r.ik)) M.get(r.ik).uniqueWords = r.uniq;

        // Longest daily-play streak per identity (one grouped gaps-and-islands
        // pass partitioned by ik; same grp arithmetic as batch 42 Q13).
        const streak = (await pool.query(`
          WITH d AS (SELECT DISTINCT COALESCE('u:' || user_id::text, 'd:' || device_id) ik, (played_at AT TIME ZONE 'UTC')::date AS day FROM word_events),
          g AS (SELECT ik, day - (ROW_NUMBER() OVER (PARTITION BY ik ORDER BY day))::int AS grp FROM d)
          SELECT ik, MAX(n)::int streak FROM (SELECT ik, grp, COUNT(*)::int n FROM g GROUP BY ik, grp) s GROUP BY ik
        `)).rows;
        for (const r of streak) if (M.has(r.ik)) M.get(r.ik).streak = r.streak;

        // Top 10% daily finishes per identity (batch 42 Q16 shape, keyed).
        const top10 = (await pool.query(`
          WITH r AS (SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) ik, date_int, score FROM daily_runs)
          SELECT ik, COUNT(*)::int top10 FROM r
          WHERE (SELECT COUNT(*) FROM daily_runs b WHERE b.date_int = r.date_int AND b.score > r.score)::float
                / NULLIF((SELECT COUNT(*) FROM daily_runs b WHERE b.date_int = r.date_int),0) < 0.10
          GROUP BY ik
        `)).rows;
        for (const r of top10) if (M.has(r.ik)) M.get(r.ik).top10Dailies = r.top10;

        // Median answer ms per identity (skill speed component).
        const meds = (await pool.query(`
          SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) ik,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) med
          FROM word_events WHERE ms IS NOT NULL GROUP BY ik
        `)).rows;
        for (const r of meds) if (M.has(r.ik)) M.get(r.ik).med = r.med != null ? Number(r.med) : null;

        // Misses per identity (skill safety component).
        const misses = (await pool.query(`
          SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) ik, COUNT(*)::int misses FROM turn_misses t
          WHERE NOT EXISTS (SELECT 1 FROM afk_games a WHERE a.game_id = t.game_id
                            AND a.identity_key = COALESCE('u:' || t.user_id::text, 'd:' || t.device_id))
          GROUP BY ik
        `)).rows;
        for (const r of misses) if (M.has(r.ik)) M.get(r.ik).misses = r.misses;

        // Batch 48 (3c): distinct rounds appeared in (game_id, round pairs).
        const roundsRows = (await pool.query(`
          SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) ik, COUNT(DISTINCT (game_id, round))::int rounds FROM word_events w
          WHERE NOT EXISTS (SELECT 1 FROM afk_games a WHERE a.game_id = w.game_id
                            AND a.identity_key = COALESCE('u:' || w.user_id::text, 'd:' || w.device_id))
          GROUP BY ik
        `)).rows;
        for (const r of roundsRows) if (M.has(r.ik)) M.get(r.ik).roundsAppeared = r.rounds;

        // Batch 48 (3d): letters-per-life (26-letter completion simulation). One
        // query streams every accepted word in per-identity, per-game, played
        // order; the completion count is simulated in JS. Trivial at current
        // scale; REVISIT with a windowed/materialized approach past ~100k rows.
        const wordRows = (await pool.query(`
          SELECT COALESCE('u:' || user_id::text, 'd:' || device_id) ik, game_id, word
          FROM word_events w
          WHERE NOT EXISTS (SELECT 1 FROM afk_games a WHERE a.game_id = w.game_id
                            AND a.identity_key = COALESCE('u:' || w.user_id::text, 'd:' || w.device_id))
          ORDER BY COALESCE('u:' || user_id::text, 'd:' || device_id), game_id, played_at, id
        `)).rows;
        let curKey = null, curGame = null, gameWords = [];
        const flushGame = () => {
          if (curKey != null && M.has(curKey) && gameWords.length) {
            for (const t of extraLifeCompletions(gameWords)) M.get(curKey).elCompletions.push(t);
          }
          gameWords = [];
        };
        for (const r of wordRows) {
          if (r.ik !== curKey || r.game_id !== curGame) { flushGame(); curKey = r.ik; curGame = r.game_id; }
          gameWords.push(r.word);
        }
        flushGame();
      }

      const items = [...M.values()];
      const pctOf = (rank, pop) => Math.max(1, Math.ceil((rank - 1) * 100 / pop));
      // RANK() OVER (ORDER BY value DESC): ties share the lowest rank, next skips.
      function rankStat(valueFn) {
        const arr = items.slice().sort((a, b) => valueFn(b) - valueFn(a));
        const out = new Map();
        let i = 0;
        while (i < arr.length) {
          const v = valueFn(arr[i]);
          let j = i; while (j < arr.length && valueFn(arr[j]) === v) j++;
          const rank = i + 1;
          for (let k = i; k < j; k++) out.set(arr[k].ik, { rank, pct: pctOf(rank, P) });
          i = j;
        }
        return out;
      }
      // Batch 48: rank only the items that pass includeFn (exclusion stats), with
      // the pct computed against the INCLUDED population. Excluded items are absent
      // from the returned map (client shows '-'). dir 'desc' (default) or 'asc'.
      function rankStatFiltered(valueFn, includeFn, dir) {
        const incl = items.filter(includeFn);
        const pop = incl.length;
        const arr = incl.slice().sort((a, b) => dir === 'asc' ? valueFn(a) - valueFn(b) : valueFn(b) - valueFn(a));
        const out = new Map();
        let i = 0;
        while (i < arr.length) {
          const v = valueFn(arr[i]);
          let j = i; while (j < arr.length && valueFn(arr[j]) === v) j++;
          const rank = i + 1;
          for (let k = i; k < j; k++) out.set(arr[k].ik, { rank, pct: Math.max(1, Math.ceil((rank - 1) * 100 / pop)) });
          i = j;
        }
        return out;
      }
      // PERCENT_RANK() OVER (ORDER BY value <dir>): (rank - 1) / (n - 1); single
      // row is 0. Ties share the value.
      function percentRank(valueFn, dir) {
        const n = items.length;
        const out = new Map();
        if (n === 1) { out.set(items[0].ik, 0); return out; }
        const arr = items.slice().sort((a, b) => dir === 'asc' ? valueFn(a) - valueFn(b) : valueFn(b) - valueFn(a));
        let i = 0;
        while (i < n) {
          const v = valueFn(arr[i]);
          let j = i; while (j < n && valueFn(arr[j]) === v) j++;
          const pr = i / (n - 1); // i = rank - 1
          for (let k = i; k < j; k++) out.set(arr[k].ik, pr);
          i = j;
        }
        return out;
      }

      // Skill components. Speed is no longer a skill term (design ruling:
      // slowness is already priced in via misses); median ms is still stored
      // as a raw component for display.
      const compute = (it) => {
        const turns = it.words + it.misses;
        const ppt = turns ? it.pts / turns : 0;
        const missRate = turns ? it.misses / turns : 0;
        return { turns, ppt, missRate };
      };
      const comp = new Map();
      for (const it of items) comp.set(it.ik, compute(it));
      const pPpt = percentRank(it => comp.get(it.ik).ppt, 'asc');
      const pSafety = percentRank(it => comp.get(it.ik).missRate, 'desc');
      const skillMap = new Map();
      for (const it of items) {
        const c = comp.get(it.ik);
        const pp = pPpt.get(it.ik), ps = pSafety.get(it.ik);
        // Weights 0.7 ppt / 0.3 safety; cold start (turns < 20) renormalizes to
        // pure ppt (the miss rate is not yet meaningful).
        const cold = (it.misses + it.words) < 20;
        const skill = cold ? pp : (0.7 * pp + 0.3 * ps);
        skillMap.set(it.ik, { skill, turns: c.turns, ppt: c.ppt, missRate: c.missRate, medianMs: it.med });
      }
      const skillRank = rankStat(it => skillMap.get(it.ik).skill);

      const rPoints = rankStat(it => it.pts);
      const rWords = rankStat(it => it.words);
      const rGames = rankStat(it => it.games);
      const rLeg = rankStat(it => it.legendaries);
      const rLetters = rankStat(it => it.letters);
      const rUniq = rankStat(it => it.uniqueWords);
      const rSub = rankStat(it => it.subSecond);
      const rDays = rankStat(it => it.daysPlayed);
      const rStreak = rankStat(it => it.streak);
      const rTop10 = rankStat(it => it.top10Dailies);
      const r2 = (x) => Number(x.toFixed(2));

      // ── Batch 48 competitive stats ──
      // Raw values per identity (null where excluded), computed from skill comps.
      const derived = new Map();
      for (const it of items) {
        const sk = skillMap.get(it.ik);
        const turns = sk.turns; // words + misses
        const survivalRate = turns >= 20 ? (1 - sk.missRate) : null;                 // 3b: >=20 turns only
        const roundsPerLife = it.misses > 0 ? (it.roundsAppeared / it.misses) : null; // 3c: 0 misses excluded
        const meanEl = it.elCompletions.length
          ? it.elCompletions.reduce((a, b) => a + b, 0) / it.elCompletions.length : null; // 3d: 0 completions excluded
        const legendaryRate = it.words ? (it.legendaries * 100 / it.words) : 0;       // 3e
        derived.set(it.ik, { ppt: sk.ppt, survivalRate, roundsPerLife, meanEl, legendaryRate });
      }
      const rPpt = rankStat(it => derived.get(it.ik).ppt);                                              // 3a desc
      const rSurvival = rankStatFiltered(it => derived.get(it.ik).survivalRate, it => derived.get(it.ik).survivalRate != null); // 3b desc
      const rRoundsLife = rankStatFiltered(it => derived.get(it.ik).roundsPerLife, it => derived.get(it.ik).roundsPerLife != null); // 3c desc
      const rLettersLife = rankStatFiltered(it => derived.get(it.ik).meanEl, it => derived.get(it.ik).meanEl != null, 'asc');   // 3d asc
      const rLegRate = rankStat(it => derived.get(it.ik).legendaryRate);                                // 3e desc
      const withVal = (rankMap, ik, value) => { const r = rankMap.get(ik); return r ? { rank: r.rank, pct: r.pct, value } : null; };

      const toInsert = items.map(it => {
        const sk = skillMap.get(it.ik);
        return {
          ik: it.ik,
          stats: {
            population: P,
            points: rPoints.get(it.ik),
            words: rWords.get(it.ik),
            games: rGames.get(it.ik),
            legendaries: rLeg.get(it.ik),
            letters: rLetters.get(it.ik),
            uniqueWords: rUniq.get(it.ik),
            subSecond: rSub.get(it.ik),
            daysPlayed: rDays.get(it.ik),
            streak: rStreak.get(it.ik),
            top10Dailies: rTop10.get(it.ik),
            skill: {
              rank: skillRank.get(it.ik).rank, pct: skillRank.get(it.ik).pct,
              ppt: r2(sk.ppt), missRate: r2(sk.missRate),
              medianMs: sk.medianMs == null ? null : r2(sk.medianMs), turns: sk.turns,
            },
            // Batch 48 competitive percentiles: { rank, pct, value } or null.
            pptRank: withVal(rPpt, it.ik, r2(derived.get(it.ik).ppt)),
            survivalRate: withVal(rSurvival, it.ik, derived.get(it.ik).survivalRate == null ? null : r2(derived.get(it.ik).survivalRate)),
            roundsPerLife: withVal(rRoundsLife, it.ik, derived.get(it.ik).roundsPerLife == null ? null : r2(derived.get(it.ik).roundsPerLife)),
            lettersPerLife: withVal(rLettersLife, it.ik, derived.get(it.ik).meanEl == null ? null : r2(derived.get(it.ik).meanEl)),
            legendaryRate: withVal(rLegRate, it.ik, r2(derived.get(it.ik).legendaryRate)),
            // Raw counts for the client rows that show them even when excluded.
            roundsAppeared: it.roundsAppeared,
            misses: it.misses,
          },
        };
      });

      const nowIso = new Date().toISOString();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM rank_snapshots');
        if (toInsert.length) {
          const params = [], values = [];
          toInsert.forEach((r, i) => { params.push(`($${i * 2 + 1}, $${i * 2 + 2})`); values.push(r.ik, JSON.stringify(r.stats)); });
          await client.query(`INSERT INTO rank_snapshots (identity_key, stats) VALUES ${params.join(',')}`, values);
        }
        await client.query(
          `INSERT INTO snapshot_meta (key, value) VALUES ('last_rebuild', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [JSON.stringify({ at: nowIso, population: P })]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      return { population: P };
    },
    // Assemble the whole career payload from the verified queries. identity is
    // { userId } (account) or { deviceId } (unclaimed guest rows). IDENT and its
    // negation expand per identity kind; all values flow through as $1.
    async careerStats(identity) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      // IDENT: account reads its own rows; guest reads only unclaimed device rows.
      const IDENT = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;
      // NOT-IDENT: the negation used by unique-to-me (Q8).
      const NOTID = isAccount ? `user_id IS DISTINCT FROM $1` : `NOT (device_id = $1 AND user_id IS NULL)`;
      // IDENT-ON-r: the identity predicate against alias r (Q16).
      const IDENTR = isAccount ? `r.user_id = $1` : `r.device_id = $1 AND r.user_id IS NULL`;
      const q = (sql) => pool.query(sql, [v]);
      const one = async (sql) => (await q(sql)).rows[0] || {};
      const rows = async (sql) => (await q(sql)).rows;

      const core = await one(`SELECT COUNT(*)::int words, COALESCE(SUM(points),0)::int pts, COUNT(DISTINCT game_id)::int games, COUNT(DISTINCT word)::int dw FROM word_events WHERE ${IDENT}`);
      if (!core.words) {
        // Fresh identity: 200 with the shape intact, everything zeroed/null.
        return emptyCareer();
      }
      // Batch 101: the tier breakdown (Legendary tile, tier bar, Legendary
      // trophies) counts different words found per tier, not plays. A word
      // whose grade moved counts once in each tier it was played at.
      // (Hash form: about twice as fast as COUNT(DISTINCT) on a 22k-word career.)
      const tierRows = await rows(`SELECT tier, COUNT(*)::int n FROM (SELECT DISTINCT tier, word FROM word_events WHERE ${IDENT}) t GROUP BY tier`);
      const tiers = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 };
      for (const r of tierRows) if (r.tier in tiers) tiers[r.tier] = r.n;

      const speed = await one(`SELECT (percentile_cont(0.5) WITHIN GROUP (ORDER BY ms))::int med, COUNT(*) FILTER (WHERE ms < 1000)::int subsec FROM word_events WHERE ${IDENT} AND ms IS NOT NULL`);
      const fastest = (await rows(`SELECT word, ms FROM word_events WHERE ${IDENT} AND ms IS NOT NULL ORDER BY ms ASC LIMIT 1`))[0] || null;
      const slowest = (await rows(`SELECT word, ms FROM word_events WHERE ${IDENT} AND ms IS NOT NULL ORDER BY ms DESC LIMIT 1`))[0] || null;

      const best = await rows(`SELECT * FROM (
          SELECT DISTINCT ON (word) word, tier, points, mode, played_at::date AS d
          FROM word_events WHERE ${IDENT}
          ORDER BY word, points DESC, played_at DESC) t
        ORDER BY points DESC, d DESC LIMIT 5`);

      const scale = await one(`SELECT COALESCE(SUM(ms),0)::bigint tub, COALESCE(SUM(LENGTH(word)),0)::int letters FROM word_events WHERE ${IDENT}`);
      const first = (await rows(`SELECT word, played_at FROM word_events WHERE ${IDENT} ORDER BY played_at ASC, id ASC LIMIT 1`))[0] || null;
      const fav = (await rows(`SELECT word, COUNT(*)::int n FROM word_events WHERE ${IDENT} GROUP BY word ORDER BY n DESC, MAX(played_at) DESC LIMIT 1`))[0] || null;
      const unique = await one(`SELECT COUNT(*)::int c FROM (
          SELECT word FROM word_events GROUP BY word
          HAVING COUNT(*) FILTER (WHERE ${NOTID}) = 0
             AND COUNT(*) FILTER (WHERE ${IDENT}) > 0) t`);
      const longest = (await rows(`SELECT word, LENGTH(word) len FROM word_events WHERE ${IDENT} ORDER BY LENGTH(word) DESC, points DESC LIMIT 1`))[0] || null;
      const firstLetter = (await rows(`SELECT LEFT(word,1) l, COUNT(*)::int n FROM word_events WHERE ${IDENT} GROUP BY l ORDER BY n DESC, l ASC LIMIT 1`))[0] || null;
      const usedLetters = (await one(`SELECT array_agg(DISTINCT LEFT(word,1)) a FROM word_events WHERE ${IDENT}`)).a || [];
      const busiest = (await rows(`SELECT ((played_at AT TIME ZONE 'UTC')::date) d, COUNT(*)::int n FROM word_events WHERE ${IDENT} GROUP BY d ORDER BY n DESC, d DESC LIMIT 1`))[0] || null;
      const daysPlayed = (await one(`SELECT COUNT(DISTINCT (played_at AT TIME ZONE 'UTC')::date)::int c FROM word_events WHERE ${IDENT}`)).c || 0;
      const streak = (await one(`WITH d AS (SELECT DISTINCT (played_at AT TIME ZONE 'UTC')::date AS day FROM word_events WHERE ${IDENT}),
          g AS (SELECT day, day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp FROM d)
          SELECT COALESCE(MAX(n),0)::int c FROM (SELECT COUNT(*)::int n FROM g GROUP BY grp) s`)).c || 0;
      const hourRows = await rows(`SELECT EXTRACT(HOUR FROM played_at AT TIME ZONE 'UTC')::int h, COUNT(*)::int n FROM word_events WHERE ${IDENT} GROUP BY h ORDER BY h`);
      const hourHistogram = new Array(24).fill(0);
      for (const r of hourRows) if (r.h >= 0 && r.h < 24) hourHistogram[r.h] = r.n;

      const dailyAgg = await one(`SELECT COUNT(*)::int runs, MAX(score)::int best, MAX(round_reached)::int bestround, COUNT(*) FILTER (WHERE round_reached >= 30)::int perfect, ROUND(AVG(round_reached),1)::float avgr FROM daily_runs WHERE ${IDENT}`);
      const top10 = (await one(`SELECT COUNT(*)::int c FROM daily_runs r WHERE ${IDENTR} AND
          (SELECT COUNT(*) FROM daily_runs b WHERE b.date_int=r.date_int AND b.score > r.score)::float
          / NULLIF((SELECT COUNT(*) FROM daily_runs b WHERE b.date_int=r.date_int),0) < 0.10`)).c || 0;
      const modeRows = await rows(`SELECT mode, COUNT(*)::int n FROM word_events WHERE ${IDENT} GROUP BY mode ORDER BY n DESC`);
      const modes = { multiplayer: 0, scramble: 0, sabotage: 0, daily: 0 };
      for (const r of modeRows) if (r.mode in modes) modes[r.mode] = r.n;
      const rejections = (await one(`SELECT COUNT(*)::int c FROM word_rejections WHERE ${IDENT}`)).c || 0;
      // Batch 43: longest game (max round reached) per mode; missing modes null.
      const maxRoundRows = await rows(`SELECT mode, MAX(round)::int mr FROM word_events WHERE ${IDENT} GROUP BY mode`);
      const maxRounds = { multiplayer: null, scramble: null, sabotage: null, daily: null };
      for (const r of maxRoundRows) if (r.mode in maxRounds) maxRounds[r.mode] = r.mr;

      // Batch 43: attach the global rank snapshot for this identity, or null.
      const identityKey = isAccount ? ('u:' + v) : ('d:' + v);
      let ranks = null;
      try {
        const snap = await pool.query(`SELECT stats FROM rank_snapshots WHERE identity_key = $1`, [identityKey]);
        if (snap.rows.length) ranks = snap.rows[0].stats;
      } catch (e) { ranks = null; }

      const toDate = (d) => d ? new Date(d).toISOString().slice(0, 10) : null;
      return {
        ranks,
        since: first ? new Date(first.played_at).toISOString().slice(0, 10) : null,
        overview: {
          words: core.words, points: core.pts, games: core.games, distinctWords: core.dw,
          tiers,
          best: best.map(b => ({ word: b.word, tier: b.tier, points: b.points, mode: b.mode, date: toDate(b.d) })),
          medianMs: speed.med ?? null,
          fastest: fastest ? { word: fastest.word, ms: fastest.ms } : null,
          slowest: slowest ? { word: slowest.word, ms: slowest.ms } : null,
          modes,
          maxRounds,
          daily: { runs: dailyAgg.runs || 0, best: dailyAgg.best ?? 0, bestRound: dailyAgg.bestround ?? 0, perfect: dailyAgg.perfect || 0, avgRound: dailyAgg.avgr ?? 0 },
        },
        // Batch 48: vault is now three sections. hourHistogram stays at the top
        // for the persona line. Competitive percentiles come from the snapshot
        // (null for a fresh identity); the rest are live-computed rows.
        vault: {
          hourHistogram,
          competitive: {
            pointsPerTurn: (ranks && ranks.pptRank) || null,
            survivalRate: (ranks && ranks.survivalRate) || null,
            roundsPerLife: (ranks && ranks.roundsPerLife) || null,
            lettersPerLife: (ranks && ranks.lettersPerLife) || null,
            legendaryRate: (ranks && ranks.legendaryRate) || null,
            medianAnswerMs: speed.med ?? null,
            skillComponents: (ranks && ranks.skill) || null,
            roundsAppeared: (ranks && ranks.roundsAppeared != null) ? ranks.roundsAppeared : null,
            misses: (ranks && ranks.misses != null) ? ranks.misses : null,
          },
          volume: {
            timeUnderBombMs: Number(scale.tub) || 0,
            lettersTyped: scale.letters || 0,
            daysPlayed,
            busiestDay: busiest ? { date: toDate(busiest.d), n: busiest.n } : null,
            rejections,
          },
          curiosities: {
            firstWord: first ? { word: first.word, date: toDate(first.played_at) } : null,
            favoriteWord: fav ? { word: fav.word, n: fav.n } : null,
            uniqueWords: unique.c || 0,
            longestWord: longest ? { word: longest.word, len: longest.len } : null,
            modalFirstLetter: firstLetter ? firstLetter.l : null,
            usedFirstLetters: usedLetters,
            subSecond: speed.subsec || 0,
            slowestSave: slowest ? { word: slowest.word, ms: slowest.ms } : null,
            longestDayStreak: streak,
            perfectDailies: dailyAgg.perfect || 0,
            top10Dailies: top10,
          },
        },
      };
    },
    // ── Trophies (batch 44) ──
    // Evaluate an identity's achievements and INSERT any newly earned (idempotent
    // via ON CONFLICT DO NOTHING). Returns every earned trophy row for the
    // identity. earned_at is the historical date the criterion was met, except
    // unique_100 whose uniqueness drifts and so is stamped now() on first award.
    async awardTrophies(identity) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      const key = isAccount ? ('u:' + v) : ('d:' + v);
      const SCOPE = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;

      const q1 = (await pool.query(`
        WITH ev AS (
          SELECT ms, played_at,
                 ROW_NUMBER() OVER (ORDER BY played_at, id) AS wn,
                 CASE WHEN ms IS NOT NULL AND ms < 1000 THEN ROW_NUMBER() OVER (PARTITION BY (ms IS NOT NULL AND ms < 1000) ORDER BY played_at, id) END AS sn
          FROM word_events WHERE ${SCOPE}
        )
        SELECT
          MIN(played_at) FILTER (WHERE sn=1)  AS subsec_1,
          MIN(played_at) FILTER (WHERE sn=25) AS subsec_25,
          MIN(played_at) FILTER (WHERE wn=1000)  AS words_1k,
          MIN(played_at) FILTER (WHERE wn=10000) AS words_10k
        FROM ev
      `, [v])).rows[0] || {};

      // Batch 101: Legendary trophies count DIFFERENT words. Each word's first
      // Legendary play, in order; the Nth trophy is dated when the Nth different
      // word was first played. (Earlier play-count awards stay: see
      // grandfatherLegendaries; rows here are only inserted, never removed.)
      const qLeg = (await pool.query(`
        WITH f AS (SELECT word, MIN(played_at) AS first_at FROM word_events WHERE tier = 'LEGENDARY' AND ${SCOPE} GROUP BY word),
        n AS (SELECT first_at, ROW_NUMBER() OVER (ORDER BY first_at, word) AS k FROM f)
        SELECT MIN(first_at) FILTER (WHERE k = 1) AS leg_1,
               MIN(first_at) FILTER (WHERE k = 10) AS leg_10,
               MIN(first_at) FILTER (WHERE k = 25) AS leg_25
        FROM n
      `, [v])).rows[0] || {};

      const q2 = (await pool.query(`
        WITH d AS (SELECT DISTINCT (played_at AT TIME ZONE 'UTC')::date AS day FROM word_events WHERE ${SCOPE}),
        g AS (SELECT day, day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp FROM d),
        isl AS (SELECT grp, MIN(day) AS start_day, COUNT(*)::int AS len FROM g GROUP BY grp)
        SELECT
          MIN(start_day + 6)  FILTER (WHERE len >= 7)  AS streak7_earned,
          MIN(start_day + 29) FILTER (WHERE len >= 30) AS streak30_earned
        FROM isl
      `, [v])).rows[0] || {};

      const q3 = (await pool.query(`
        WITH r AS (SELECT date_int, score, round_reached, created_at FROM daily_runs WHERE ${SCOPE}),
        t10 AS (
          SELECT created_at, ROW_NUMBER() OVER (ORDER BY created_at) AS qn
          FROM r
          WHERE (SELECT COUNT(*) FROM daily_runs b WHERE b.date_int = r.date_int AND b.score > r.score)::float
                / NULLIF((SELECT COUNT(*) FROM daily_runs b WHERE b.date_int = r.date_int), 0) < 0.10
        )
        SELECT p.perfect_earned, q.top10x10_earned FROM
          (SELECT MIN(created_at) AS perfect_earned FROM r WHERE round_reached >= 30) p
          CROSS JOIN (SELECT MIN(created_at) FILTER (WHERE qn = 10) AS top10x10_earned FROM t10) q
      `, [v])).rows[0] || {};

      const uniq = (await pool.query(`
        WITH ev AS (SELECT word, COALESCE('u:' || user_id::text, 'd:' || device_id) ik FROM word_events),
        owners AS (SELECT word, MIN(ik) ik FROM ev GROUP BY word HAVING COUNT(DISTINCT ik) = 1)
        SELECT COUNT(*)::int c FROM owners WHERE ik = $1
      `, [key])).rows[0].c;

      const earned = [];
      const add = (id, at) => { if (at) earned.push({ id, at }); };
      add('leg_1', qLeg.leg_1); add('leg_10', qLeg.leg_10); add('leg_25', qLeg.leg_25);
      add('subsec_1', q1.subsec_1); add('subsec_25', q1.subsec_25);
      add('words_1k', q1.words_1k); add('words_10k', q1.words_10k);
      add('streak_7', q2.streak7_earned); add('streak_30', q2.streak30_earned);
      add('daily_perfect', q3.perfect_earned); add('daily_top10x10', q3.top10x10_earned);
      if (uniq >= 100) earned.push({ id: 'unique_100', at: new Date() });

      for (const e of earned) {
        await pool.query(
          `INSERT INTO trophies (identity_key, trophy_id, earned_at) VALUES ($1, $2, $3)
           ON CONFLICT (identity_key, trophy_id) DO NOTHING`,
          [key, e.id, e.at]
        );
      }
      const rows = (await pool.query(`SELECT trophy_id, earned_at FROM trophies WHERE identity_key = $1`, [key])).rows;
      return rows.map(r => ({ id: r.trophy_id, earned_at: r.earned_at }));
    },
    // Every DISTINCT legendary word for an identity, best-scoring instance kept.
    async legendaryWall(identity) {
      const isAccount = identity.userId != null;
      const v = isAccount ? identity.userId : identity.deviceId;
      const SCOPE = isAccount ? `user_id = $1` : `device_id = $1 AND user_id IS NULL`;
      const rows = (await pool.query(`
        SELECT word, points, prompt, mode, (played_at AT TIME ZONE 'UTC')::date AS day FROM (
          SELECT word, points, prompt, mode, played_at,
                 ROW_NUMBER() OVER (PARTITION BY word ORDER BY points DESC, played_at ASC) AS rn
          FROM word_events WHERE tier = 'LEGENDARY' AND ${SCOPE}
        ) s WHERE rn = 1 ORDER BY points DESC
      `, [v])).rows;
      return rows.map(r => ({
        word: r.word, points: r.points, prompt: r.prompt, mode: r.mode,
        date: r.day ? new Date(r.day).toISOString().slice(0, 10) : null,
      }));
    },
    // ── Achievements (batch 80) ── accounts only. achievements.js decides what
    // the numbers mean; these methods only read and write them. They run on
    // their own single connection (see ach() above), never the game's pool.
    async achDbNow() { return (await ach().query(`SELECT now() AS now`)).rows[0].now; },
    // Everything stored for one account, or null when the account is missing.
    async achLoad(uid) {
      const acct = (await ach().query(`SELECT 1 FROM accounts WHERE id = $1`, [uid])).rowCount;
      if (!acct) return null;
      const [c, e, lw] = await Promise.all([
        ach().query(`SELECT stat, value FROM achievement_progress WHERE user_id = $1`, [uid]),
        ach().query(`SELECT achievement_id, earned_at FROM achievements_earned WHERE user_id = $1`, [uid]),
        this.achLegendaryWords(uid), // batch 101
      ]);
      const counters = {};
      for (const r of c.rows) counters[r.stat] = Number(r.value);
      return { counters, earned: e.rows.map(r => ({ id: r.achievement_id, earned_at: r.earned_at })), legendaryWords: lw };
    },
    // Batch 101: every different Legendary word this account has played, by
    // the same rule as the other achievement word counters (room games, plus
    // each date's first scoring Daily run). The tracker keeps it as a set, so
    // a word already counted live is never counted twice.
    async achLegendaryWords(uid) {
      const r = await ach().query(`
        SELECT DISTINCT w.word FROM word_events w
        WHERE w.user_id = $1 AND w.tier = 'LEGENDARY'
          AND (w.mode <> 'daily' OR w.game_id IN (
            SELECT DISTINCT ON (date_int) session_id FROM daily_runs
            WHERE user_id = $1 AND score > 0 ORDER BY date_int, created_at, id))
      `, [uid]);
      return r.rows.map(x => x.word);
    },
    // Write changed counters (absolute values) and award ids. Returns only the
    // ids that were not already earned: [{ id, earned_at }].
    async achSave(uid, counters, earnedIds) {
      const stats = Object.keys(counters || {});
      if (stats.length) {
        await ach().query(
          `INSERT INTO achievement_progress (user_id, stat, value)
           SELECT $1, s, v FROM unnest($2::text[], $3::bigint[]) AS t(s, v)
           ON CONFLICT (user_id, stat) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [uid, stats, stats.map(k => Math.floor(Number(counters[k]) || 0))]
        );
      }
      if (!earnedIds || !earnedIds.length) return [];
      const r = await ach().query(
        `INSERT INTO achievements_earned (user_id, achievement_id)
         SELECT $1, unnest($2::text[])
         ON CONFLICT (user_id, achievement_id) DO NOTHING
         RETURNING achievement_id, earned_at`,
        [uid, earnedIds]
      );
      return r.rows.map(x => ({ id: x.achievement_id, earned_at: x.earned_at }));
    },
    // Batch 92: secret trophies. Both run on the achievements connection, off
    // the game's pool. secretAward is idempotent and returns true only when
    // the row is new. secretWordIsNew asks whether any OTHER game has ever
    // recorded the word (idx_we_word makes it one index probe).
    async secretAward(uid, trophyId) {
      const r = await ach().query(
        `INSERT INTO trophies (identity_key, trophy_id, earned_at) VALUES ($1, $2, now())
         ON CONFLICT (identity_key, trophy_id) DO NOTHING RETURNING trophy_id`,
        ['u:' + uid, trophyId]
      );
      return r.rows.length > 0;
    },
    // The account's own display name (Self-Titled never trusts a room nickname).
    async secretAccountName(uid) {
      const r = await ach().query(`SELECT display_name FROM accounts WHERE id = $1`, [uid]);
      return r.rows[0] ? r.rows[0].display_name : null;
    },
    // Batch 110: store one Honk Words family for the account (idempotent) and
    // return every family the account has. One statement, on the achievements
    // connection, from the secret-trophy queue only.
    async honkFamilyAdd(uid, family) {
      const r = await ach().query(
        `WITH ins AS (INSERT INTO honk_families (user_id, family) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING family)
         SELECT family FROM honk_families WHERE user_id = $1 UNION SELECT family FROM ins`,
        [uid, family]
      );
      return r.rows.map(x => x.family);
    },
    async secretWordIsNew(word, gameId) {
      const r = await ach().query(`SELECT NOT EXISTS (SELECT 1 FROM word_events WHERE word = $1 AND game_id IS DISTINCT FROM $2) AS fresh`, [word, gameId]);
      return !!r.rows[0].fresh;
    },
    async achEarned(uid) {
      const r = await ach().query(`SELECT achievement_id, earned_at FROM achievements_earned WHERE user_id = $1`, [uid]);
      return r.rows.map(x => ({ id: x.achievement_id, earned_at: x.earned_at }));
    },
    // Friend and co-player numbers for one account; `others` are the accounts
    // in the game that just ended (friendsHere = how many of them are friends).
    async achSocial(uid, others) {
      const ids = (others || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
      const r = (await ach().query(
        `SELECT
           (SELECT COUNT(*) FROM friends WHERE status = 'accepted' AND (a = $1 OR b = $1))::int AS friends,
           (SELECT COUNT(*) FROM played_with WHERE user_id = $1)::int AS co_players,
           (SELECT COUNT(*) FROM friends WHERE status = 'accepted'
              AND ((a = $1 AND b = ANY($2::bigint[])) OR (b = $1 AND a = ANY($2::bigint[]))))::int AS friends_here`,
        [uid, ids]
      )).rows[0];
      return { friends: r.friends, coPlayers: r.co_players, friendsHere: r.friends_here };
    },
    // What the older tables already know about one account, in the counter
    // names achievements.js uses. Read-only. Wins, lives, alphabet clears,
    // invites, Practice and Quick Play were never recorded, so they are absent.
    // Only rows from before `before` (a database time) count: anything later is
    // tracked live, so a row written while this runs is never counted twice.
    // Tiers are the ones stored on each play (what the player was shown).
    // Daily words count only from the first scoring run of each date, the same
    // run the Daily counters use. Approximations: "games" are games in which
    // the account played a word (wordless games and instant leaves are not in
    // the old tables), and none are reported until some game has 3 of its words.
    async achHistory(uid, before) {
      const p = [uid, before || new Date()];
      const FIRST_RUNS = `SELECT DISTINCT ON (date_int) session_id FROM daily_runs
                          WHERE user_id = $1 AND created_at < $2 AND score > 0 ORDER BY date_int, created_at, id`;
      const w = (await ach().query(`
        SELECT COUNT(*)::int AS words,
               COALESCE(SUM(points), 0)::bigint AS points,
               COALESCE(MAX(points), 0)::int AS best_word_points,
               COALESCE(MAX(length(word)), 0)::int AS longest_word,
               COUNT(*) FILTER (WHERE length(word) >= 12)::int AS long_words,
               COUNT(*) FILTER (WHERE tier = 'RARE')::int AS rare_words,
               COUNT(*) FILTER (WHERE tier = 'EPIC')::int AS epic_words,
               COUNT(*) FILTER (WHERE tier = 'LEGENDARY')::int AS legendary_words,
               COUNT(*) FILTER (WHERE word LIKE '%q%')::int AS q_words,
               COUNT(*) FILTER (WHERE word LIKE '%z%')::int AS z_words,
               COUNT(*) FILTER (WHERE word LIKE '%x%')::int AS x_words,
               COUNT(*) FILTER (WHERE word LIKE '%j%')::int AS j_words,
               COUNT(*) FILTER (WHERE word LIKE '%q%' AND word LIKE '%z%')::int AS qz_words,
               COUNT(*) FILTER (WHERE word LIKE '%a%' AND word LIKE '%e%' AND word LIKE '%i%' AND word LIKE '%o%' AND word LIKE '%u%')::int AS vowel_words,
               COUNT(*) FILTER (WHERE word !~ '[aeiou]')::int AS novowel_words,
               COUNT(*) FILTER (WHERE length(word) >= 5 AND word = reverse(word))::int AS palindromes,
               COUNT(*) FILTER (WHERE ms >= 0 AND ms < 2000)::int AS quick_words,
               COUNT(*) FILTER (WHERE ms >= 0 AND ms < 500)::int AS blink_words,
               COUNT(*) FILTER (WHERE ms >= 0 AND ms < 3000 AND length(word) >= 12)::int AS speed_long,
               COUNT(*) FILTER (WHERE word = 'bomb')::int AS w_bomb,
               COUNT(*) FILTER (WHERE word LIKE '%party%')::int AS w_party,
               COUNT(*) FILTER (WHERE prompt IS NOT NULL AND word = lower(prompt))::int AS w_literal,
               COUNT(DISTINCT game_id) FILTER (WHERE mode = 'multiplayer')::int AS classic_games,
               COUNT(DISTINCT game_id) FILTER (WHERE mode = 'scramble')::int AS scramble_games,
               COUNT(DISTINCT game_id) FILTER (WHERE mode = 'sabotage')::int AS duel_games
        FROM word_events
        WHERE user_id = $1 AND played_at < $2 AND (mode <> 'daily' OR game_id IN (${FIRST_RUNS}))
      `, p)).rows[0];
      const g3 = (await ach().query(`
        SELECT 1 FROM word_events WHERE user_id = $1 AND played_at < $2 AND mode IN ('multiplayer', 'scramble', 'sabotage')
        GROUP BY game_id HAVING COUNT(*) >= 3 LIMIT 1
      `, p)).rowCount > 0;
      const d = (await ach().query(`
        WITH d AS (SELECT DISTINCT (played_at AT TIME ZONE 'UTC')::date AS day FROM word_events WHERE user_id = $1 AND played_at < $2),
        g AS (SELECT day, day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp FROM d),
        isl AS (SELECT grp, MAX(day) AS e, COUNT(*)::int AS len FROM g GROUP BY grp)
        SELECT (SELECT COUNT(*) FROM d)::int AS days_played,
               (SELECT COALESCE(MAX(len), 0) FROM isl)::int AS day_streak_best,
               (SELECT (e - DATE '1970-01-01') FROM isl ORDER BY e DESC LIMIT 1)::int AS last_day,
               (SELECT len FROM isl ORDER BY e DESC LIMIT 1)::int AS day_streak
      `, p)).rows[0];
      // Only the first scoring run of each date counts (same rule as live).
      const r = (await ach().query(`
        WITH f AS (SELECT DISTINCT ON (date_int) date_int, score, round_reached, jsonb_array_length(words) AS n
                   FROM daily_runs WHERE user_id = $1 AND created_at < $2 AND score > 0 AND date_int BETWEEN 20200101 AND 99991231
                   ORDER BY date_int, created_at, id),
        dd AS (SELECT to_date(date_int::text, 'YYYYMMDD') AS day, score, round_reached, n FROM f),
        g AS (SELECT day, day - (ROW_NUMBER() OVER (ORDER BY day))::int AS grp FROM dd),
        isl AS (SELECT grp, MAX(day) AS e, COUNT(*)::int AS len FROM g GROUP BY grp)
        SELECT (SELECT COUNT(*) FROM dd)::int AS dailies,
               (SELECT COALESCE(MAX(score), 0) FROM dd)::int AS daily_best_score,
               (SELECT COALESCE(MAX(round_reached), 0) FROM dd)::int AS daily_best_round,
               (SELECT COUNT(*) FROM dd WHERE n >= 30)::int AS daily_perfects,
               (SELECT COUNT(*) FROM dd WHERE score > 0 AND score % 100 = 0)::int AS daily_round_score,
               (SELECT COALESCE(MAX(len), 0) FROM isl)::int AS daily_streak_best,
               (SELECT (e - DATE '1970-01-01') FROM isl ORDER BY e DESC LIMIT 1)::int AS daily_last_day,
               (SELECT len FROM isl ORDER BY e DESC LIMIT 1)::int AS daily_streak
      `, p)).rows[0];
      // The social rows are written just BEFORE their event reaches the tracker
      // (a friendship is accepted, then reported), unlike a word, whose row is
      // written after. So these three look back a further ten seconds: a row
      // that new belongs to the event being handled and is counted live.
      // played_with keeps one total per pair, not per game, so games shared
      // with two friends cannot be told apart from two games. The most games
      // shared with any single friend never counts a game twice (it can only
      // undercount).
      const s = (await ach().query(`
        SELECT
          (SELECT COUNT(*) FROM friends WHERE status = 'accepted' AND COALESCE(accepted_at, created_at) < $2::timestamptz - interval '10 seconds' AND (a = $1 OR b = $1))::int AS friends,
          (SELECT COUNT(*) FROM played_with WHERE user_id = $1 AND last_at < $2::timestamptz - interval '10 seconds')::int AS co_players,
          (SELECT COALESCE(MAX(pw.games - CASE WHEN pw.last_at >= $2::timestamptz - interval '10 seconds' THEN 1 ELSE 0 END), 0) FROM played_with pw
             JOIN friends f ON f.status = 'accepted' AND f.a = LEAST(pw.user_id, pw.other_id) AND f.b = GREATEST(pw.user_id, pw.other_id)
            WHERE pw.user_id = $1)::int AS friend_games
      `, p)).rows[0];
      const out = { ...w, ...d, ...r, ...s };
      for (const k of Object.keys(out)) out[k] = Number(out[k]) || 0;
      out.games = g3 ? out.classic_games + out.scramble_games + out.duel_games : 0;
      // Batch 101: the different Legendary words (a list, not a counter; the
      // tracker merges it into its set, so no time cut is needed).
      out.legendaryWords = await this.achLegendaryWords(uid);
      return out;
    },
    async achAccountIds() {
      return (await ach().query(`SELECT id FROM accounts ORDER BY id`)).rows.map(r => Number(r.id));
    },
    // Admin: how many accounts hold each achievement.
    async achAdminCounts() {
      const [c, t] = await Promise.all([
        ach().query(`SELECT achievement_id AS id, COUNT(*)::int AS n FROM achievements_earned GROUP BY achievement_id`),
        ach().query(`SELECT (SELECT COUNT(*) FROM accounts)::int AS accounts,
                           (SELECT COUNT(DISTINCT user_id) FROM achievements_earned)::int AS earners,
                           (SELECT COUNT(*) FROM achievements_earned)::int AS unlocks`),
      ]);
      return { counts: c.rows, ...t.rows[0] };
    },
  };
}

// The all-zero career shape (fresh identity). The endpoint still returns 200.
function emptyCareer() {
  return {
    ranks: null,
    since: null,
    overview: {
      words: 0, points: 0, games: 0, distinctWords: 0,
      tiers: { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 },
      best: [], medianMs: null, fastest: null, slowest: null,
      modes: { multiplayer: 0, scramble: 0, sabotage: 0, daily: 0 },
      maxRounds: { multiplayer: null, scramble: null, sabotage: null, daily: null },
      daily: { runs: 0, best: 0, bestRound: 0, perfect: 0, avgRound: 0 },
    },
    vault: {
      hourHistogram: new Array(24).fill(0),
      competitive: {
        pointsPerTurn: null, survivalRate: null, roundsPerLife: null, lettersPerLife: null,
        legendaryRate: null, medianAnswerMs: null, skillComponents: null,
        roundsAppeared: null, misses: null,
      },
      volume: { timeUnderBombMs: 0, lettersTyped: 0, daysPlayed: 0, busiestDay: null, rejections: 0 },
      curiosities: {
        firstWord: null, favoriteWord: null, uniqueWords: 0, longestWord: null,
        modalFirstLetter: null, usedFirstLetters: [], subSecond: 0, slowestSave: null,
        longestDayStreak: 0, perfectDailies: 0, top10Dailies: 0,
      },
    },
  };
}

function createMemoryBackend() {
  const memDares = new Map(), memPlays = new Map(), memSlips = new Map(); // batch 98
  let memPilot = null; // batch 99: The Pilot Light
  const memHonk = new Map(); // batch 110: uid -> Set of Honk Words families
  // The pre-database daily board, verbatim in behavior: one day's entries
  // keyed by sessionId, wiped when the UTC day rolls over.
  let board = { dateInt: 0, entries: new Map() };
  const forDay = (dateInt) => {
    if (board.dateInt !== dateInt) board = { dateInt, entries: new Map() };
    return board;
  };
  return {
    name: 'memory',
    async init() { return 'memory'; },
    async recordWordEvent() { /* no database: word events are skipped */ },
    async recordTutorialEvent() { /* no database: tutorial counts are skipped */ },
    async saveDailyRun(run) {
      forDay(run.dateInt).entries.set(run.sessionId, run);
    },
    async getDailyBoard(dateInt) {
      return [...forDay(dateInt).entries.values()]
        .sort((a, b) => b.score - a.score || b.round - a.round);
    },
    async getDailyBoardRuns(dateInt) { // batch 85: see the postgres backend
      return [...forDay(dateInt).entries.values()]
        .map((r, i) => ({ ...r, seq: i, ik: r.userId != null ? 'u:' + r.userId : (r.deviceId ? 'd:' + r.deviceId : 's:' + r.sessionId) }))
        .sort((a, b) => b.score - a.score || b.round - a.round || a.seq - b.seq);
    },
    async getDailyRunFor(dateInt, who) {
      if (!who || (who.userId == null && !who.deviceId)) return null;
      for (const r of forDay(dateInt).entries.values()) {
        if (who.userId != null ? r.userId === who.userId : r.deviceId === who.deviceId) return r;
      }
      return null;
    },
    async getDailyRun(sessionId) {
      return board.entries.get(sessionId) || null;
    },
    async getDailyPlayCount(dateInt) {
      return forDay(dateInt).entries.size;
    },
    async counts() {
      return { wordEvents: 0, dailyRuns: board.entries.size };
    },
    // ── Accounts (batch 41) ──
    // Auth requires postgres, so these are never reached in the memory backend.
    // They still return safe values (null / zeroes) so an accidental call can
    // never crash the process. saveFeedback is the standing memory-fallback no-op.
    async findOrCreateAccount() { return null; },
    async getAccount() { return null; },
    async setDisplayName() { /* no database: accounts are postgres-only */ },
    async claimPreview() { return { words: 0, games: 0 }; },
    async claimDevice() { return { words: 0 }; },
    async saveFeedback() { /* no database: feedback is dropped */ },
    async saveReport() { return { saved: true }; /* no database: reports are dropped */ },
    async clearSignatureWords() { return 0; },
    async recordAfkGame() {},
    async recordPlayedWith() {},
    async getPlayedWith() { return []; },
    async setAppearOffline() {},
    async hasPlayedWith() { return false; },
    async friendRequest() { return 'unavailable'; },
    async blockUser() { return false; },
    async unblockUser() { return false; },
    async isBlockedEither() { return false; },
    async hasBlocked() { return false; },
    async getBlocks() { return []; },
    async getBlockIds() { return []; },
    async friendRespond() { return false; },
    async friendRemove() { return false; },
    async areFriends() { return false; },
    async friendStatus() { return 'none'; },
    async getFriends() { return { friends: [], incoming: [], outgoing: [] }; },
    async dmSend() { throw new Error('no database'); },
    async dmThread() { return []; },
    async dmMarkRead() { return null; },
    async dmConversations() { return []; },
    async dmTypingAllowed() { return false; },
    async dmPrune() {},
    async dmUnread() { return []; },
    async touchProfile() {},
    async isLocked() { return false; },
    async adminOverview() { return null; },
    async adminReports() { return []; },
    async adminProfiles() { return []; },
    async adminFeedback() { return []; },
    async adminLog() { return []; },
    async adminHandle() { return false; },
    async getFeatureFlags() { return []; },
    // Batch 98: dares and burnt slips live in memory without a database (lost on restart).
    async createDare(d) { if (memDares.size >= 5000) memDares.delete(memDares.keys().next().value); memDares.set(d.id, { ...d, createdAt: new Date() }); return true; },
    async getDare(id) { return memDares.get(id) || null; },
    async startDarePlay(dareId, deviceKey) {
      const k = dareId + '|' + deviceKey;
      const cur = memPlays.get(k);
      if (cur) return { ...cur, created: false };
      if (memPlays.size >= 20000) memPlays.delete(memPlays.keys().next().value);
      const row = { startedAt: Date.now(), finished: false, word: null, tier: null, points: null, exploded: false };
      memPlays.set(k, row);
      return { ...row, created: true };
    },
    async getDarePlay(dareId, deviceKey) { const r = memPlays.get(dareId + '|' + deviceKey); return r ? { ...r, created: false } : null; },
    async finishDarePlay(dareId, deviceKey, res) {
      const r = memPlays.get(dareId + '|' + deviceKey);
      if (r && !r.finished) Object.assign(r, { finished: true, word: res.word || null, tier: res.tier || null, points: res.points ?? null, exploded: !!res.exploded });
    },
    async saveBurntSlip(userId, slip) { memSlips.set(Number(userId), { text: slip.text, prompt: slip.prompt || null, at: new Date(slip.at || Date.now()).toISOString() }); },
    async getBurntSlip(userId) { return memSlips.get(Number(userId)) || null; },
    async wordEventsPage() { return []; },
    async maxWordEventId() { return 0; },
    // Batch 99: The Pilot Light, kept in memory only.
    async getPilotLight() { return memPilot; },
    async setPilotLight(v) { memPilot = { since: v.since, lastHour: v.lastHour }; },
    async pilotLightHours() { return []; },
    async setFeatureFlag() { return false; },
    // Batch 93: duel rating is postgres-only (no accounts without a database).
    async recordDuelResult() { return null; },
    async getDuelRating() { return null; },
    async duelLadder() { return []; },
    async adminDuelRatings() { return null; },
    // Batch 91: no database, no accounts, so no Nuke list and no admin edits.
    async getNukeWords() { return []; },
    async addNukeWord() { return false; },
    async removeNukeWord() { return false; },
    async recordNukeEvent() {},
    async nukeEventsRecent() { return []; },
    async nukeBootState() { return null; },
    async getWordOverrides() { return []; },
    async setWordOverride() { return false; },
    async getDaySwitches() { return []; }, // batch 96: no database, switches live in memory only
    async setDaySwitch() { return false; },
    async getDailyTopScores() { return []; }, // batch 96: the memory board keeps only today
    async getFeedbackRow() { return null; },
    async adminHandleWordFeedback() { return 0; },
    async adminResetField() { return false; },
    async adminSetLocked() { return false; },
    async adminLogAction() {},
    // ── Career (batch 42) ── postgres-only, same posture as accounts.
    async setAvatarUrl() { /* no database: avatars are postgres-only */ },
    // Discord Linked Roles (batch 113): postgres-only.
    async findAccountByProvider() { return null; },
    async daysPlayedFor() { return 0; },
    async saveDiscordRoleLink() {},
    async listDiscordRoleLinks() { return []; },
    async deleteDiscordRoleLink() {},
    async recordWordRejection() { /* no database: rejections are skipped */ },
    async careerStats() { return null; },
    // ── Percentiles (batch 43) ── postgres-only, same posture as accounts.
    async recordTurnMiss() { /* no database: misses are skipped */ },
    async recordCoopRun() { /* no database: co-op runs are kept in memory for the session only */ },
    async rebuildRankSnapshots() { return null; },
    async getRankSnapshot() { return null; },
    async getSnapshotMeta() { return null; },
    // ── Living rarity (batch 81) ── postgres-only: with no database it is simply off.
    async liveRarityAggregate() { return null; },
    async saveLiveRaritySnapshot() { return false; },
    async loadLiveRaritySnapshot() { return null; },
    async pruneLiveRaritySnapshots() {},
    async deleteLiveRaritySnapshot() {},
    async close() {},
    // ── Trophies (batch 44) ── postgres-only, same posture as accounts.
    async awardTrophies() { return []; },
    async legendaryWall() { return []; },
    // ── Identity (batch 46) ── postgres-only, same posture as accounts.
    async setAvatarAnimal() { /* no database: accounts are postgres-only */ },
    async setFlairTitle() { /* no database: accounts are postgres-only */ },
    async setBio() { /* no database: accounts are postgres-only */ },
    async setSignatureWord() { /* no database: accounts are postgres-only */ },
    async hasPlayedWord() { return false; },
    async distinctWords() { return []; },
    async hasTrophy() { return false; },
    async careerSummary() { return { words: 0, legendaries: 0 }; },
    // ── Achievements (batch 80) ── postgres-only, same posture as accounts.
    async achLoad() { return null; },
    async achLegendaryWords() { return []; }, // batch 101
    async achSave() { return []; },
    async achEarned() { return []; },
    async secretAward() { return false; }, // batch 92
    async secretWordIsNew() { return false; },
    async secretAccountName() { return null; },
    // Batch 110: Honk Words families per account, kept in memory.
    async honkFamilyAdd(uid, family) {
      const m = memHonk.get(uid) || new Set();
      memHonk.set(uid, m.add(family));
      return [...m];
    },
    async achSocial() { return { friends: 0, coPlayers: 0, friendsHere: 0 }; },
    async achHistory() { return null; },
    async achDbNow() { return new Date(); },
    async achAccountIds() { return []; },
    async achAdminCounts() { return { counts: [], accounts: 0, earners: 0, unlocks: 0 }; },
  };
}

// Batch 97: history, Nemesis, First Footprint, Contagious and money tree
// methods live in records-store.js and are mixed in here.
const recordsStore = require('./records-store');
function withRecords(backend, extra) {
  const baseClose = backend.close;
  Object.assign(backend, extra);
  backend.close = async function () { await extra.recordsClose(); return baseClose.call(this); };
  return backend;
}
module.exports = process.env.DATABASE_URL
  ? withRecords(createPgBackend(process.env.DATABASE_URL), recordsStore.pg(process.env.DATABASE_URL))
  : withRecords(createMemoryBackend(), recordsStore.memory());
