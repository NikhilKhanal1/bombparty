const express = require('express');
const path = require('path');
const { createServer } = require('http');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('crypto');
const { Server } = require('socket.io');
// Persistence spine: postgres when DATABASE_URL is set, else in-memory.
// Gameplay NEVER blocks on it; word-event writes are fire-and-forget.
const storage = require('./storage');
const { suggestTier, adminAddedWords, isBaseWord, TIER_NAMES } = require('./dictionary'); // batch 96
const { applyWordOverride, removedWords, validWords, playablePrompts, generatePrompt, generateSabotagePrompt, generatePracticePrompt, solutionCount, killerAnswersFor, exampleWordFor, isValidWord, getWordTier, getWordScore, rarityScore, generateDailyPrompts, letterBaseline, getWordLive, baseWordTier, baseRarityScore } = require('./dictionary');
const duelRating = require('./duelRating'); // batch 93: duel rating rules and maths
const liveRarity = require('./live-rarity'); // batch 81: living rarity (batch 96: admin switch, BP_LIVE_RARITY overrides)
const daySwitch = require('./day-switch'); // batch 96: scoring switches that change only at a UTC midnight
const dictionary = require('./dictionary'); // batch 96
dictionary.setFamilyTiersProvider((dateInt) => daySwitch.isOn('family_tiers', dateInt)); // batch 96
const { generateWellPrompt, unplayedCount } = require('./dictionary'); // batch 94: The Well
const rightThere = require('./right-there'); // batch 94: It Was Right There
// Batch 100: Defuse Together (co-op) and Haunting, two Classic room settings.
const defuseTogether = require('./defuse-together');
const { createHaunting } = require('./haunting');

const app = express();
const { isAllowedIdentityText, scrubRemovedWords } = require('./moderation'); // batch 57
const httpServer = createServer(app);
const io = new Server(httpServer);

// Batch 80: achievements. Tracked silently for signed-in accounts; every call
// into `ach` is fire-and-forget and never throws (see achievement-tracker.js).
// Accepted words are picked up at the one place every mode already reports
// them, the word event write, so no game path needs its own hook.
const achievements = require('./achievements');
const ach = require('./achievement-tracker').createTracker({
  storage,
  emit: (uid, payload) => {
    for (const sid of onlineUsers.get(uid) || []) { const s = io.sockets.sockets.get(sid); if (s) s.emit('achievement_unlocked', payload); }
  },
});
{
  const recordWordEvent = storage.recordWordEvent.bind(storage);
  storage.recordWordEvent = (evt) => { ach.onWord(evt); return recordWordEvent(evt); };
}
// Batch 92: secret trophies (see secret-trophies.js). Tracked for every signed-in
// account whatever the preview switch says; only what is SHOWN is gated. Every
// call into `secrets` is fire-and-forget and never throws.
const secretTrophies = require('./secret-trophies');
const secretNews = new Set(); // accounts with a secret found since their last results screen
const secrets = secretTrophies.createSecrets({
  storage,
  isValid: (word, prompt, used) => isValidWord(word, prompt, used).valid,
  onNew: (uid) => { if (secretNews.size < 5000) secretNews.add(uid); },
  // Batch 97: the first account listed in ADMIN_USER_IDS starts the Contagious
  // chain. Unset (or empty) means no patient zero: the trophy then does nothing.
  patientZero: Number(String(process.env.ADMIN_USER_IDS || '').split(',')[0].trim()) || null,
});
// ── Batch 97: records (play history, Nemesis, First Footprint, money tree) ──
// Tracked for every signed-in account whatever the preview switches say; see
// records.js. They ride on the secret-trophy hooks, which every room game mode
// and the Daily already call at the right moments, so no game path changes.
const records = require('./records').createRecords({ storage, afkRetire: 3 }); // afkRetire: the same as AFK_RETIRE_TIMEOUTS below
for (const k of ['gameStart', 'turnStart', 'accepted', 'lifeLost', 'gameEnd', 'dailyEnd']) {
  const first = secrets[k];
  secrets[k] = (...args) => { first(...args); records[k](...args); };
}
// After a game or a Daily ends: one quiet line on the results screen for anyone
// who found a secret. Sent a moment later so the write has landed, to that
// account's own sockets only, and only when the feature is on for them.
function secretNotice(uids) {
  const list = [...new Set((uids || []).filter(u => u != null).map(Number))];
  if (!secrets.enabled || !list.length) return;
  const t = setTimeout(() => {
    for (const uid of list) {
      if (!secretNews.delete(uid) || !featureOn('secret_trophies', uid)) continue;
      for (const sid of onlineUsers.get(uid) || []) { const sk = io.sockets.sockets.get(sid); if (sk) sk.emit('secret_found'); }
    }
  }, SECRET_NOTICE_MS);
  if (t.unref) t.unref();
}
const SECRET_NOTICE_MS = Number(process.env.BP_SECRET_NOTICE_MS) || 1500;
const PORT = process.env.PORT || 3000;

// ── Batch 82: link previews + installable site ────────────────────────────────
// The app page is index.html with its <title> swapped for a per-URL head block
// (title, description, Open Graph/Twitter tags, manifest and icon links) built
// in site.js. Crawlers do not run JS, so this happens here. The template is read
// once and split around <title>; a request costs two string concatenations. The
// file's mtime is rechecked at most once a second so an edited index.html shows
// up without a restart. These routes sit before express.static so "/" gets the
// injected page instead of the raw file.
const fs = require('fs');
const site = require('./site');
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');
let pageTpl = null, pageTplMtime = 0, pageTplChecked = 0;
function pageTemplate() {
  const now = Date.now();
  if (pageTpl && now - pageTplChecked < 1000) return pageTpl;
  pageTplChecked = now;
  try {
    const mtime = fs.statSync(INDEX_PATH).mtimeMs;
    if (!pageTpl || mtime !== pageTplMtime) {
      pageTpl = site.compileTemplate(fs.readFileSync(INDEX_PATH, 'utf8'));
      pageTplMtime = mtime;
    }
  } catch (err) {
    if (!pageTpl) throw err; // nothing cached to fall back on
  }
  return pageTpl;
}
function sendPage(req, res, meta) {
  const origin = site.originFor(process.env.BASE_URL, req.protocol, req.get('host'));
  // no-cache = always revalidate. The ETag is built from the template's mtime and
  // a hash of the small injected head only, so a repeat load (304) or a HEAD never
  // has to assemble or hash the whole 700 KB page.
  const tpl = pageTemplate();
  const head = tpl.hasSlot ? site.headHtml(meta, origin) : '';
  res.set('Cache-Control', 'no-cache');
  res.set('ETag', 'W/"' + Math.round(pageTplMtime).toString(36) + '-' + require('crypto').createHash('sha1').update(head).digest('base64url').slice(0, 16) + '"');
  res.type('html');
  if (req.fresh) return res.status(304).end();
  if (req.method === 'HEAD') return res.end();
  res.send(tpl.hasSlot ? tpl.before + head + tpl.after : tpl.before);
}
app.get(['/', '/index.html'], (req, res) => sendPage(req, res, site.homeMeta()));
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('application/manifest+json').send(JSON.stringify(site.manifest()));
});
// Icons and the preview image carry ?v=<assetVersion>, so they can cache for a week.
app.use('/icons', express.static(path.join(__dirname, 'public', 'icons'), { maxAge: '7d' }));
app.get('/og.png', (req, res) => res.sendFile(path.join(__dirname, 'public', 'og.png'), { maxAge: '7d' }));
// Batch 108: attribution page for the recorded sounds. Public for everyone.
app.get('/credits', (req, res) => res.sendFile(path.join(__dirname, 'public', 'credits.html')));
// Display name for a profile preview, or null for the generic card: missing or
// locked accounts, names the slur filter rejects, no database, or a slow lookup
// (the page never waits more than 250 ms for this). Cached for a minute so a
// crawler burst is one query per profile.
const previewNameCache = new Map(); // id -> { at, name }
const previewPending = new Map();   // id -> the lookup in flight, shared by concurrent requests
async function previewAccount(id) {
  const hit = previewNameCache.get(id);
  if (hit && Date.now() - hit.at < 60000) return hit.name ? { displayName: hit.name } : null;
  if (storage.name !== 'postgres') return null;
  let timer;
  // One query per profile however many requests arrive together, and never more
  // than a handful of preview lookups at once on the pool the game shares.
  if (!previewPending.has(id) && previewPending.size >= 3) return null;
  const lookup = previewPending.get(id) || previewLookup(id);
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 250); });
  try { return await Promise.race([lookup, timeout]); } finally { clearTimeout(timer); }
}
function previewLookup(id) {
  const lookup = storage.getAccount(id).then(acct => {
    const ok = acct && !acct.locked && acct.displayName && isAllowedIdentityText(acct.displayName)
      && !removedWords.has(String(acct.displayName).trim().toLowerCase()); // same scrub as every other read surface
    if (previewNameCache.size >= 2000) previewNameCache.clear();
    previewNameCache.set(id, { at: Date.now(), name: ok ? String(acct.displayName) : null });
    return ok ? { displayName: String(acct.displayName) } : null;
  }).catch(() => null).finally(() => previewPending.delete(id));
  previewPending.set(id, lookup);
  return lookup;
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '8kb' }));
// Batch 81: with living rarity on, nothing is scored until today's stored table
// is loaded after a restart. The Daily answers 503 if that takes too long (it
// must never be scored on the wrong table); other paths wait briefly, then go
// on. With the flag off isReady() is always true and this is a plain next().
const LIVE_READY_CAP_MS = 4000;
const liveGate = (strict) => (req, res, next) => {
  if (liveRarity.isReady()) return next();
  liveRarity.waitReady(LIVE_READY_CAP_MS).then(ok => {
    if (ok || !strict) return next();
    res.status(503).json({ error: 'starting' });
  });
};
app.use(['/daily/start', '/daily/submit'], liveGate(true));
app.use(['/practice/start', '/practice/answer'], liveGate(false));
// End-of-game summaries rank words by the grade they were played at (stored on
// the word), never by a grade recomputed later. Same order as rarityScore
// whenever nothing is shifted.
const STORED_TIER_RANK = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
const storedRarity = (w) => (STORED_TIER_RANK[w.tier] || 0) + baseRarityScore(w.word);
// Batch 57: words removed from the dictionary (data/removals.txt) stop validating,
// but past plays still sit in word_events. Every read route that shows words from
// history is scrubbed here, at the boundary, so no single query can forget it.
const SCRUBBED_PREFIXES = ['/career', '/me', '/landing/pulse', '/daily/run', '/daily/leaderboard', '/daily/insights', '/daily/redpen', '/dare']; // batch 98: red pen, dares
app.use((req, res, next) => {
  const lp = req.path.toLowerCase(); // Express routes ignore case, so this must too
  if (req.method !== 'GET' || !SCRUBBED_PREFIXES.some(p => lp === p || lp.startsWith(p + '/'))) return next();
  const json = res.json.bind(res);
  res.json = (body) => json(scrubRemovedWords(body, removedWords));
  next();
});

// ── Accounts / auth (batch 41) ────────────────────────────────────────────────
// Optional, stateless, signed-cookie sessions over Discord/Google OAuth. Auth is
// ENABLED only when the storage backend is postgres, SESSION_SECRET is set, and
// at least one provider's id+secret pair is configured. Otherwise every /auth/*
// route except /auth/config answers 503, /me returns { user: null }, and the
// client hides the whole account surface. Local dev and verification runs work
// with zero setup. Accounts are optional forever: no gameplay path depends on
// them, and a signed-out user sees exactly the old flows plus two header buttons.
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const SESSION_MAX_AGE_S = 15552000; // 180 days
const OAUTH_PROVIDERS = {
  discord: {
    clientId: process.env.DISCORD_CLIENT_ID || '',
    clientSecret: process.env.DISCORD_CLIENT_SECRET || '',
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    scope: 'identify',
    userInfoUrl: 'https://discord.com/api/users/@me',
    // Discord identity -> { providerId, seedName, avatarUrl }. The avatar field is
    // a hash (may be null); build the CDN URL when present (batch 42).
    identity: (u) => ({
      providerId: String(u.id),
      seedName: u.global_name || u.username || '',
      avatarUrl: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=128` : null,
    }),
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid profile',
    userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    identity: (u) => ({ providerId: String(u.sub), seedName: u.name || 'Player', avatarUrl: u.picture || null }),
  },
};
const configuredProviders = () =>
  Object.keys(OAUTH_PROVIDERS).filter(k => OAUTH_PROVIDERS[k].clientId && OAUTH_PROVIDERS[k].clientSecret);
const authEnabled = () =>
  storage.name === 'postgres' && !!SESSION_SECRET && configuredProviders().length > 0;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const hmac = (str) => createHmac('sha256', SESSION_SECRET).update(str).digest();

// Cookie value: base64url(payloadJSON) + '.' + base64url(hmac(payloadJSON)).
function signSession(uid) {
  const payload = JSON.stringify({ uid, iat: Math.floor(Date.now() / 1000) });
  return b64url(payload) + '.' + b64url(hmac(payload));
}
// Parse a raw Cookie header string and return { uid } or null. Batch 42 pulled
// this core out of readSession so the socket handshake (which has no req object)
// can reuse the exact same verification. Behavior is byte-identical for HTTP.
function readSessionFromCookieHeader(cookieHeader) {
  if (!SESSION_SECRET) return null;
  const raw = (cookieHeader || '')
    .split('; ').find(c => c.startsWith('bp_session='));
  if (!raw) return null;
  const value = raw.slice('bp_session='.length);
  const dot = value.indexOf('.');
  if (dot < 0) return null;
  let payloadJSON, sig;
  try {
    payloadJSON = Buffer.from(value.slice(0, dot), 'base64url').toString('utf8');
    sig = Buffer.from(value.slice(dot + 1), 'base64url');
  } catch { return null; }
  const expected = hmac(payloadJSON);
  if (sig.length !== expected.length) return null;
  if (!timingSafeEqual(sig, expected)) return null;
  let payload;
  try { payload = JSON.parse(payloadJSON); } catch { return null; }
  if (!payload || typeof payload.uid !== 'number' || typeof payload.iat !== 'number') return null;
  if (Math.floor(Date.now() / 1000) - payload.iat > SESSION_MAX_AGE_S) return null;
  return { uid: payload.uid };
}
function readSession(req) {
  return readSessionFromCookieHeader(req.headers.cookie || '');
}
const cookieSecure = () => (BASE_URL.startsWith('https') ? '; Secure' : '');
function setSessionCookie(res, value) {
  res.append('Set-Cookie',
    `bp_session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_S}${cookieSecure()}`);
}
function clearSessionCookie(res) {
  res.append('Set-Cookie',
    `bp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecure()}`);
}
function readOAuthState(req) {
  const raw = (req.headers.cookie || '')
    .split('; ').find(c => c.startsWith('bp_oauth_state='));
  return raw ? raw.slice('bp_oauth_state='.length) : null;
}
function setOAuthStateCookie(res, value) {
  res.append('Set-Cookie',
    `bp_oauth_state=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${cookieSecure()}`);
}
function clearOAuthStateCookie(res) {
  res.append('Set-Cookie',
    `bp_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecure()}`);
}

// ── Daily solo mode (Feature 8) ──────────────────────────────────────────────
// A single-player, HTTP-driven gauntlet. The day's 30-prompt sequence is seeded
// by the UTC date so everyone worldwide plays the same run. The server is the
// sole authority on prompts, validation, timing, and scoring. Per-player state
// lives in short-lived in-memory sessions; the leaderboard resets at UTC midnight.
// One life, base-game rules: wrong submissions are free retries within the
// fuse; only a fuse expiring (or clearing all 30 prompts) ends the run.
const DAILY_TOTAL = 30;
const DAILY_TIMER_MS = 15000;
const DAILY_GRACE_MS = 2000;      // network slack before a late answer counts as timeout
const DAILY_FAST_MS = 3000;       // "answered quickly" bonus threshold
const DAILY_ALPHABET_BONUS = 50;  // points for lighting all 26 letters (repeatable)
const DAILY_SESSION_TTL_MS = 30 * 60 * 1000;
const DAILY_TIER_RANK = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3, LEGENDARY: 4 };
// LEGENDARY is a star, not a yellow square: green vs yellow squares are
// indistinguishable to protan viewers, so the top tier stands out by shape.
const DAILY_TIER_SQUARE = { COMMON: '⚪', UNCOMMON: '🟢', RARE: '🔵', EPIC: '🟣', LEGENDARY: '⭐' };

function utcDateInfo(d = new Date()) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return { int: Number(`${y}${m}${day}`), iso: `${y}-${m}-${day}` };
}

let dailyCache = null;                 // { int, iso, prompts }
const dailySessions = new Map();       // sessionId -> session
// Batch 85: one scoring run per identity per day. Signed-in players are known by
// account, guests by device id (spoofable, accepted). identity key -> sessionId.
const dailyByIdentity = new Map();
const dailySaves = new Set();          // run saves still in flight (the board waits for them)
function dailyIdentity(userId, deviceId) {
  if (userId != null) return 'u:' + userId;
  return deviceId ? 'd:' + deviceId : null; // no identity (an old tab): cannot be held to one run
}

// (Re)build the day's sequence and reset the day's sessions if the UTC day
// has rolled over since the cache was built. The leaderboard itself lives
// behind the storage interface, keyed by date_int, so it needs no reset here
// (the memory backend wipes its own single-day board on rollover).
function ensureDaily() {
  const info = utcDateInfo();
  if (!dailyCache || dailyCache.int !== info.int) {
    if (dailyCache) secrets.dailyRollover(dailySessions, dailyCache.int, DAILY_TIMER_MS + DAILY_GRACE_MS); // batch 92: runs in progress at midnight
    if (dailyCache) wordMap.dailyRollover(); // batch 98: yesterday's Daily words may light the word map now
    dailyCache = { int: info.int, iso: info.iso, prompts: generateDailyPrompts(info.int) };
    dailySessions.clear();
    dailyByIdentity.clear();
    console.log(`Daily sequence generated for ${info.iso}`);
  }
  return dailyCache;
}

// Batch 85: no request waits on the database for long. Resolves to the promise's
// value, or rejects after ms; the slow promise's own failure is swallowed.
function within(promise, ms) {
  let t;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out after ' + ms + ' ms')), ms); })])
    .finally(() => clearTimeout(t));
}
const DAILY_DB_WAIT_MS = 1500;

function sweepDailySessions() {
  const cutoff = Date.now() - DAILY_SESSION_TTL_MS;
  for (const [id, s] of dailySessions) {
    if (s.lastActivity >= cutoff) continue;
    // Batch 85: a run walked away from still counts as that player's run for
    // the day (its fuse ran out long ago), so it is closed and saved, not dropped.
    // A start with no word played is just dropped: nothing to keep, and it cannot fill the board.
    if (!s.finished && s.words && s.words.length && dailyCache && s.date === dailyCache.int && dailyIdentity(s.userId, s.deviceId)) {
      try { endDaily(s, dailyCache, null, 'timeout'); } catch (err) { console.error('daily sweep close failed:', err.message); }
    }
    dailySessions.delete(id);
    const key = dailyIdentity(s.userId, s.deviceId);
    if (key && dailyByIdentity.get(key) === id) dailyByIdentity.delete(key);
  }
}

function newSessionId() {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

// A simple incrementing day number from the UTC date (Daily #1 = 2025-01-01).
function dailyDayNumber(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const EPOCH = Date.UTC(2025, 0, 1);
  return Math.floor((Date.UTC(y, m - 1, d) - EPOCH) / 86400000) + 1;
}

// Compact, scannable share card: a title line, a stats line, one row of up to
// 30 tier-colored squares, and the URL. The colors are self-explanatory, so no
// legend line.
function dailyShareText(session, daily, req, round) {
  const host = String((req && req.get('host')) || 'bombparty.app');
  const squares = session.tiles.map(t => DAILY_TIER_SQUARE[t] || '⚪').join('');
  return [
    `Bombparty Daily #${dailyDayNumber(daily.iso)}  ${session.score} pts`,
    `Reached round ${round}/${DAILY_TOTAL}` + (session.maxStreak != null ? `  best streak ${session.maxStreak}` : ''),
    squares || '(no words)',
    `${host}/daily`,
  ].join('\n');
}

function dailyResult(session, daily, req) {
  const round = session.completed ? DAILY_TOTAL : Math.min(DAILY_TOTAL, session.promptIndex + 1);
  return {
    gameOver: true,
    completed: session.completed,
    finalScore: session.score,
    round,
    total: DAILY_TOTAL,
    answered: session.tiles.length,
    maxStreak: session.maxStreak,
    bestWord: session.bestWord,
    tiles: session.tiles,
    words: session.words,                 // full recap: {word, tier, points}
    alphabetClears: session.alphabetClears,
    killer: session.killer || null,       // { prompt, exampleWord } on timeout only
    shareText: dailyShareText(session, daily, req, round),
  };
}

function endDaily(session, daily, req, reason) {
  session.finished = true;
  session.completed = (reason === 'completed');
  const round = session.completed ? DAILY_TOTAL : Math.min(DAILY_TOTAL, session.promptIndex + 1);
  // The prompt that ended the run, plus one word that would have answered it.
  if (reason === 'timeout') {
    const prompt = daily.prompts[session.promptIndex];
    session.killer = { prompt, exampleWord: exampleWordFor(prompt, session.usedWords) };
    // Batch 43: the fuse ended the run - a miss for the safety meter.
    storage.recordTurnMiss({
      mode: 'daily', deviceId: session.deviceId, userId: session.userId, gameId: session.id,
    }).catch(err => console.error('turn_miss insert failed:', err.message));
  }
  // One durable entry per run, keyed by sessionId, so same-named strangers
  // never overwrite each other; a repeat finish for the same session updates
  // in place (matching the old Map.set overwrite). Fire-and-forget: the run
  // is already over, a storage failure must never surface to the player.
  const saving = storage.saveDailyRun({
    sessionId: session.id, dateInt: session.date, deviceId: session.deviceId || null,
    userId: session.userId ?? null,
    id: session.id, name: session.name, score: session.score, round,
    completed: session.completed, bestWord: session.bestWord,
    words: session.words, tiles: session.tiles,
  }).catch(err => console.error('daily run save failed:', err.message));
  dailySaves.add(saving); // batch 85: a board read right after the finish waits for this
  saving.finally(() => dailySaves.delete(saving));
  ach.onDaily(session.userId, { // batch 80
    sessionId: session.id, dateInt: session.date, score: session.score, round, completed: session.completed,
    maxStreak: session.maxStreak, alphabetClears: session.alphabetClears, total: DAILY_TOTAL,
  });
  insightsOnFinish(session); // batch 60: count the run in the live insights now
  secrets.dailyEnd(session); secretNotice([session.userId]); // batch 92
  // Tier distribution of the run, for later calibration from live logs.
  const tc = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 };
  for (const t of session.tiles) tc[t] = (tc[t] || 0) + 1;
  console.log(`[tiers] daily round=${round} score=${session.score} C=${tc.COMMON} U=${tc.UNCOMMON} R=${tc.RARE} E=${tc.EPIC} L=${tc.LEGENDARY}`);
  return dailyResult(session, daily, req);
}

// Serve the SPA for the daily route; the client renders the daily screen.
app.get('/daily', (req, res) => {
  sendPage(req, res, site.dailyMeta(ensureDaily().iso)); // batch 82
});

// Batch 85: the finished-run answer for a run that is only in storage now (its
// live session was swept or the server restarted). Rebuilt from the saved words.
function dailyStoredResult(run, daily, req) {
  const words = run.words || [];
  const tiles = run.tiles || words.map(w => w.tier);
  const seen = new Set(); let alphabetClears = 0;
  for (const w of words) {
    for (const ch of String(w.word || '')) if (ch >= 'a' && ch <= 'z') seen.add(ch);
    if (seen.size >= 26) { alphabetClears += 1; seen.clear(); }
  }
  return {
    gameOver: true, completed: !!run.completed, finalScore: run.score, round: run.round,
    total: DAILY_TOTAL, answered: words.length, maxStreak: null, bestWord: run.bestWord || null,
    tiles, words, alphabetClears, killer: null,
    shareText: dailyShareText({ tiles, score: run.score, maxStreak: null }, daily, req, run.round),
  };
}
// Batch 85: one scoring run per identity per day. An unfinished run of today's
// is carried on (same round, same burnt fuse); a finished one is answered with
// its result; only otherwise does a new run begin. Prompts and scoring are untouched.
app.post('/daily/start', async (req, res) => {
  const daily = ensureDaily();
  sweepDailySessions();
  const body = req.body || {};
  let name = String(body.name || '').trim().slice(0, 20);
  if (!name) name = 'Anonymous';
  if (!isAllowedIdentityText(name)) name = 'Player'; // batch 57: slurs never reach the board
  // Device identity for the persistence spine; absent on older tabs is fine.
  const deviceId = String(body.deviceId || '').trim().slice(0, 64) || null;
  // Batch 42: write-time identity. Daily is HTTP, so read the session here once.
  const userId = readSession(req)?.uid ?? null;
  const resumeOnly = body.resumeOnly === true;
  const key = dailyIdentity(userId, deviceId);
  // The identity's run of today that is still in memory: carry on, or report it finished.
  const existing = () => {
    const s = key ? dailySessions.get(dailyByIdentity.get(key)) : null;
    if (!s || s.date !== daily.int) return null;
    const now = Date.now();
    if (!s.finished && now - s.promptStartedAt > DAILY_TIMER_MS + DAILY_GRACE_MS) endDaily(s, daily, req, 'timeout'); // the fuse ran out while away
    s.lastActivity = now;
    if (s.finished) return { finished: true, sessionId: s.id, date: daily.iso, result: dailyResult(s, daily, req) };
    return {
      resumed: true, sessionId: s.id, date: daily.iso, total: DAILY_TOTAL,
      promptIndex: s.promptIndex, prompt: daily.prompts[s.promptIndex],
      score: s.score, streak: s.streak, timerMs: DAILY_TIMER_MS,
      elapsedMs: Math.max(0, now - s.promptStartedAt),
      alphabet: [...s.alphabet], words: s.words,
    };
  };
  try {
    let found = existing();
    if (found) return res.json(found);
    if (key) {
      // Not in memory: a finished run may still be in storage (a restart, or a
      // session swept after half an hour). A storage failure never blocks play.
      try {
        const run = await within((async () => {
          if (dailySaves.size) await Promise.all([...dailySaves]);
          return storage.getDailyRunFor(daily.int, { userId, deviceId });
        })(), DAILY_DB_WAIT_MS);
        if (run) return res.json({ finished: true, sessionId: run.id, date: daily.iso, result: dailyStoredResult(run, daily, req) });
      } catch (err) { console.error('daily run lookup failed:', err.message); }
      // Batch 85: a locked account plays under its stored name, whatever the page sent.
      if (userId != null && !resumeOnly) {
        try {
          const acct = await within(storage.getAccount(userId), DAILY_DB_WAIT_MS);
          if (acct && acct.locked && acct.displayName) name = String(acct.displayName).slice(0, 20);
        } catch (err) { console.error('daily name lookup failed:', err.message); }
      }
      found = existing(); // a second request may have started the run while this one waited
      if (found) return res.json(found);
    }
    if (resumeOnly) return res.json({ none: true });
    const id = newSessionId();
    const now = Date.now();
    dailySessions.set(id, {
      id, name, deviceId, userId, date: daily.int,
      promptIndex: 0, score: 0, streak: 0, maxStreak: 0,
      tiles: [], words: [], bestWord: null, usedWords: new Set(),
      alphabet: new Set(), alphabetClears: 0,
      promptStartedAt: now, lastActivity: now,
      finished: false, completed: false,
    });
    if (key) dailyByIdentity.set(key, id);
    res.json({
      sessionId: id, date: daily.iso, total: DAILY_TOTAL,
      promptIndex: 0, prompt: daily.prompts[0],
      score: 0, streak: 0, timerMs: DAILY_TIMER_MS,
    });
  } catch (err) {
    console.error('daily start failed:', err.message);
    if (!res.headersSent) res.status(503).json({ error: 'daily_unavailable' });
  }
});

app.post('/daily/submit', (req, res) => {
  const daily = ensureDaily();
  const body = req.body || {};
  const session = dailySessions.get(String(body.sessionId || ''));
  if (!session) return res.status(404).json({ error: 'session_not_found' });
  if (session.date !== daily.int) {
    dailySessions.delete(session.id);
    return res.status(410).json({ error: 'stale_day' });
  }
  session.lastActivity = Date.now();
  if (session.finished) return res.json(dailyResult(session, daily, req));

  // Ignore out-of-order / duplicate submissions (e.g. a timeout that races a
  // valid answer). The promptIndex disambiguates without penalising the player.
  if (Number(body.promptIndex) !== session.promptIndex) {
    return res.json({ ignored: true, promptIndex: session.promptIndex, prompt: daily.prompts[session.promptIndex] });
  }

  const elapsed = Date.now() - session.promptStartedAt;
  const prompt = daily.prompts[session.promptIndex];

  // Timer expiry (client-signalled or server-measured past the grace) ends the run.
  if (body.timeout === true || elapsed > DAILY_TIMER_MS + DAILY_GRACE_MS) {
    return res.json(endDaily(session, daily, req, 'timeout'));
  }

  const word = String(body.word || '').trim().toLowerCase();
  const result = isValidWord(word, prompt, session.usedWords);
  if (!result.valid) {
    // Free retry (base-game parity): no penalty, it just breaks the clean streak.
    session.streak = 0;
    secrets.dailyReject(session); // batch 92
    storage.recordWordRejection({
      mode: 'daily', deviceId: session.deviceId, userId: session.userId, gameId: session.id,
      word, reason: result.reason,
    }).catch(err => console.error('word_rejection insert failed:', err.message));
    return res.json({ valid: false, reason: result.reason, promptIndex: session.promptIndex });
  }

  // Valid answer: score it with the unified per-word score plus a speed bonus.
  session.usedWords.add(word);
  // Batch 81: graded with the table of the Daily's own UTC day, so every run of
  // the same Daily uses the same grades.
  const tier = getWordTier(word, session.date);
  let points = getWordScore(word, session.date);
  if (elapsed < DAILY_FAST_MS) points += 5;
  session.score += points;
  session.streak += 1;
  session.maxStreak = Math.max(session.maxStreak, session.streak);
  session.tiles.push(tier);
  session.words.push({ word, tier, points, prompt });
  secrets.dailyWord(session, word, prompt, elapsed, DAILY_TIMER_MS); // batch 92
  // Persistence spine: one event per accepted word, fire-and-forget (rule:
  // gameplay never blocks on the database).
  storage.recordWordEvent({
    mode: 'daily', deviceId: session.deviceId, userId: session.userId, gameId: session.id,
    round: session.promptIndex, word, tier, points, ms: elapsed, prompt,
  }).catch(err => console.error('word_event insert failed:', err.message));

  // Alphabet tracker: light this word's letters; all 26 pays a bonus and
  // resets so it can be completed again (multiplayer parity, points not lives).
  for (const ch of word) {
    if (ch >= 'a' && ch <= 'z') session.alphabet.add(ch);
  }
  let alphaCleared = false;
  if (session.alphabet.size >= 26) {
    session.score += DAILY_ALPHABET_BONUS;
    session.alphabetClears += 1;
    session.alphabet = new Set();
    alphaCleared = true;
  }

  if (!session.bestWord ||
      DAILY_TIER_RANK[tier] > DAILY_TIER_RANK[session.bestWord.tier] ||
      (DAILY_TIER_RANK[tier] === DAILY_TIER_RANK[session.bestWord.tier] && word.length > session.bestWord.word.length)) {
    session.bestWord = { word, tier, points };
  }
  session.promptIndex += 1;

  if (session.promptIndex >= DAILY_TOTAL) {
    return res.json(endDaily(session, daily, req, 'completed'));
  }
  session.promptStartedAt = Date.now();
  res.json({
    valid: true, word, tier, points, score: session.score, streak: session.streak,
    live: getWordLive(word, session.date), // batch 81: { base, tier, delta, trend } or null
    promptIndex: session.promptIndex, prompt: daily.prompts[session.promptIndex],
    total: DAILY_TOTAL,
    alphabet: [...session.alphabet],
    alphaCleared,
    alphaBonus: alphaCleared ? DAILY_ALPHABET_BONUS : 0,
  });
});

app.get('/daily/leaderboard', async (req, res) => {
  const daily = ensureDaily();
  try {
    // Batch 85: a run that finished a moment ago is still being saved; wait for it
    // so the player always finds their own row.
    if (dailySaves.size) await within(Promise.all([...dailySaves]), DAILY_DB_WAIT_MS).catch(() => {});
    // Sorted score desc then round desc by the backend (SQL or memory). One row
    // per identity: their first finished run of the day.
    const all = await within(storage.getDailyBoardRuns(daily.int), DAILY_DB_WAIT_MS * 2);
    const first = new Map();
    for (const r of all) { const cur = first.get(r.ik); if (!cur || r.seq < cur.seq) first.set(r.ik, r); }
    const sorted = all.filter(r => first.get(r.ik) === r);
    const players = sorted.length;
    const entries = sorted
      .slice(0, 10)
      .map((e, i) => ({ rank: i + 1, id: e.id, name: e.name, score: e.score, round: e.round, accountId: e.accountId ?? null, avatarUrl: e.avatarUrl || null, avatarAnimal: e.avatarAnimal || null }));
    // The asking run's own placement (by sessionId), so the client can show
    // its rank even when it falls outside the top 10.
    let me = null;
    const id = String(req.query.id || '');
    if (id) {
      // A later run of the same identity (from before the one-run rule) answers with the run that counts.
      const asked = all.find(e => e.id === id);
      const idx = asked ? sorted.indexOf(first.get(asked.ik)) : -1;
      if (idx !== -1) { const s = sorted[idx]; me = { rank: idx + 1, id: s.id, name: s.name, score: s.score, round: s.round, accountId: s.accountId ?? null, avatarUrl: s.avatarUrl || null, avatarAnimal: s.avatarAnimal || null }; }
    }
    res.json({ date: daily.iso, players, entries, me });
  } catch (err) {
    console.error('daily leaderboard read failed:', err.message);
    res.status(503).json({ error: 'leaderboard_unavailable' });
  }
});

// ── Daily insights (batch 60) ────────────────────────────────────────────────
// What everyone did today: every score (for the curve and "better than N%"),
// and per prompt, how many runs answered it and what they typed. Built from
// today's runs, cached for 60s; `mine` (with ?id=<sessionId>) adds, for each of
// that run's words, how many runs played the same word on the same prompt.
const INSIGHTS_TTL_MS = 60 * 1000;
const dailyChart = require('./daily-chart'); // batch 96: Daily score chart v2
const dailyChartAxis = dailyChart.createAxis(storage);
const INSIGHTS_BINS = 24;
let insightsCache = null;    // { dateInt, at, scores (asc), counts[i]: Map word->{count,tier}, answered[], ids:Set }
let insightsBuilding = null; // one shared rebuild at a time
// A run's words are in prompt order: words[j] answered prompts[j] (the push and
// promptIndex++ happen together), so the position is the round index.
function insightsAddRun(cache, daily, run) {
  if (!run || cache.ids.has(run.id)) return;
  cache.ids.add(run.id);
  if (Number.isFinite(run.score)) {
    const sc = cache.scores; let lo = 0, hi = sc.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sc[m] < run.score) lo = m + 1; else hi = m; }
    sc.splice(lo, 0, run.score);
  }
  (run.words || []).forEach((w, j) => {
    if (!w || !w.word || j >= daily.prompts.length) return;
    if (w.prompt && String(w.prompt).toLowerCase() !== String(daily.prompts[j]).toLowerCase()) return;
    const word = String(w.word).toLowerCase();
    if (removedWords.has(word)) return;
    const e = cache.counts[j].get(word) || { count: 0, tier: w.tier };
    e.count += 1;
    cache.counts[j].set(word, e);
    cache.answered[j] += 1;
  });
  // Batch 98: a finished run short of all prompts exploded on the next one.
  const nw = (run.words || []).length;
  if (cache.exploded && nw < daily.prompts.length) cache.exploded[nw] += 1;
}
async function dailyInsightsData(daily) {
  const c = insightsCache;
  if (c && c.dateInt === daily.int && Date.now() - c.at < INSIGHTS_TTL_MS) return c;
  if (!insightsBuilding || insightsBuilding.dateInt !== daily.int) {
    const p = (async () => {
      const runs = await storage.getDailyBoard(daily.int);
      const fresh = { dateInt: daily.int, at: Date.now(), scores: [],
        counts: daily.prompts.map(() => new Map()), answered: daily.prompts.map(() => 0), ids: new Set(),
        exploded: daily.prompts.map(() => 0) }; // batch 98: runs that ended on each prompt
      for (const run of runs) insightsAddRun(fresh, daily, run);
      // Runs that finished while this rebuild was reading must not drop out.
      const prev = insightsCache;
      if (prev && prev.dateInt === daily.int) {
        for (const s of dailySessions.values()) {
          if (s.finished && s.date === daily.int && prev.ids.has(s.id)) insightsAddRun(fresh, daily, s);
        }
      }
      if (!insightsCache || insightsCache.dateInt <= daily.int) insightsCache = fresh;
      return fresh;
    })().finally(() => { if (insightsBuilding === p) insightsBuilding = null; });
    p.dateInt = daily.int; // a rebuild for yesterday is never handed to today
    insightsBuilding = p;
  }
  return insightsBuilding;
}
// Called when a daily run ends: patch it into a live cache instead of clearing it.
function insightsOnFinish(session) {
  const daily = ensureDaily();
  if (insightsCache && insightsCache.dateInt === daily.int && session.date === daily.int) insightsAddRun(insightsCache, daily, session);
}
function insightsRound(cache, daily, i) {
  const all = [...cache.counts[i].entries()].map(([word, e]) => ({ word, tier: e.tier, count: e.count }));
  all.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));
  return { i, prompt: daily.prompts[i], answered: cache.answered[i], distinct: all.length,
    unique: all.filter(x => x.count === 1).length, top: all.slice(0, 6) };
}
// Insights are a results screen: they need a finished run of today's, and only
// cover the rounds that run reached, so they never preview prompts ahead.
app.get('/daily/insights', async (req, res) => {
  const daily = ensureDaily();
  try {
    const id = String(req.query.id || '');
    // Session ids are public (leaderboard rows carry them), so the run must also
    // come from the same device that played it.
    const dev = String(req.query.dev || '').slice(0, 64);
    let run = null;
    const live = id ? dailySessions.get(id) : null;
    if (live) {
      if (live.finished && live.date === daily.int && dev && live.deviceId === dev) {
        run = { id: live.id, score: live.score, words: live.words,
          round: live.completed ? DAILY_TOTAL : Math.min(DAILY_TOTAL, live.promptIndex + 1) };
      }
    } else if (id) {
      const stored = await storage.getDailyRun(id);
      if (stored && stored.dateInt === daily.int && dev && stored.deviceId === dev) run = { id, score: stored.score, words: stored.words || [], round: stored.round };
    }
    const data = await dailyInsightsData(daily);
    if (!run) return res.json({ date: daily.iso, players: data.scores.length, rounds: null, mine: null, curve: null });
    insightsAddRun(data, daily, run); // no-op if already counted
    const scores = data.scores;
    const max = Math.max(scores[scores.length - 1] || 0, run.score, 1);
    const bins = new Array(INSIGHTS_BINS).fill(0);
    let below = 0;
    for (const sc of scores) { bins[Math.min(INSIGHTS_BINS - 1, Math.floor((sc / max) * INSIGHTS_BINS))]++; if (sc < run.score) below++; }
    const reached = Math.max(0, Math.min(daily.prompts.length, run.round || run.words.length));
    const rounds = [];
    for (let i = 0; i < reached; i++) rounds.push(insightsRound(data, daily, i));
    const mine = run.words.map((w, j) => {
      const e = j < daily.prompts.length ? data.counts[j].get(String(w.word).toLowerCase()) : null;
      return { i: j, word: w.word, tier: w.tier, count: e ? e.count : null };
    });
    const out = { date: daily.iso, players: scores.length, rounds, mine,
      curve: { bins, max, score: run.score, below, others: scores.length - 1 } };
    // Batch 96: chart v2 (preview switch). Players without it get the payload above, unchanged.
    const sess = authEnabled() ? readSession(req) : null;
    if (featureOn('daily_chart_v2', sess ? sess.uid : null)) {
      try { out.curve2 = dailyChart.buildChart(scores, run.score, await dailyChartAxis(daily.int)); }
      catch (err) { out.curve2 = null; } // no axis yet: the old chart shows
    }
    res.json(out);
  } catch (err) {
    console.error('daily insights failed:', err.message);
    res.status(503).json({ error: 'insights_unavailable' });
  }
});

// Full detail of one leaderboard run, for the expandable rows. Kept out of
// the main leaderboard payload so the list stays light.
app.get('/daily/run', async (req, res) => {
  ensureDaily();
  try {
    const e = await storage.getDailyRun(String(req.query.id || ''));
    if (!e) return res.status(404).json({ error: 'run_not_found' });
    res.json({
      name: e.name, score: e.score, round: e.round, completed: e.completed,
      bestWord: e.bestWord, words: e.words, tiles: e.tiles,
    });
  } catch (err) {
    console.error('daily run read failed:', err.message);
    res.status(503).json({ error: 'run_unavailable' });
  }
});

// ── Practice solo mode ───────────────────────────────────────────────────────
// Endless solo sessions over HTTP, following the daily's pattern: an in-memory
// sessions Map with a TTL sweep, per-prompt server timestamps, and the same
// generous solo grace window. Practice is fully isolated: it writes NOTHING to
// the daily leaderboard, daily state, or any career-facing structure.
const PRACTICE_GRACE_MS = 2000;        // network slack, same pattern as DAILY_GRACE_MS
const PRACTICE_SESSION_TTL_MS = 30 * 60 * 1000;
const PRACTICE_LONG_WORD_LENGTH = 12;  // long-word bonus threshold (matches main game)
const practiceSessions = new Map();

function sweepPracticeSessions() {
  const cutoff = Date.now() - PRACTICE_SESSION_TTL_MS;
  for (const [id, s] of practiceSessions) {
    if (s.lastActivity < cutoff) practiceSessions.delete(id);
  }
}

// Overtime in practice: with one player a cycle is one turn, so past the
// configured round the timer drops 0.5 per round to the main-game floor.
// String length never changes.
function practiceEffTimerSec(s) {
  const st = s.settings;
  if (st.overtime && s.round > st.overtimeAfterRound) {
    return Math.max(OVERTIME_MIN_TIMER, st.timer - 0.5 * (s.round - st.overtimeAfterRound));
  }
  return st.timer;
}

function practiceNextPrompt(s) {
  s.prompt = generatePracticePrompt(s.settings.stringLength, s.settings.difficulty, s.usedPrompts);
  s.usedPrompts.add(s.prompt);
  s.effTimerMs = practiceEffTimerSec(s) * 1000;
  s.promptStartedAt = Date.now();
}

function practiceSummary(s) {
  const words = s.words;
  const times = words.map(w => w.ms);
  const livesLost = s.timeouts.length;
  const roundsSurvived = words.length + s.timeouts.length;
  let best = null, longest = null, hardest = null, slowest = null, rarest = null;
  const tierCounts = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 };
  let placeStart = 0, placeEnd = 0, placeMiddle = 0, inflected = 0;
  for (const w of words) {
    tierCounts[w.tier] = (tierCounts[w.tier] || 0) + 1;
    if (!best || w.points > best.points) best = w;
    if (!longest || w.word.length > longest.word.length) longest = w;
    if (!hardest || w.solutionCount < hardest.solutionCount) hardest = w;
    if (!slowest || w.ms > slowest.ms) slowest = w;
    const r = storedRarity(w); // batch 81: the grade it was played at
    if (!rarest || r > rarest.r) rarest = { w, r };
    if (w.word.startsWith(w.prompt)) placeStart += 1;
    else if (w.word.endsWith(w.prompt)) placeEnd += 1;
    else placeMiddle += 1;
    if (w.word.endsWith('s') || w.word.endsWith('ed') || w.word.endsWith('ing')) inflected += 1;
  }
  const pct = n => Math.round((n / words.length) * 100);
  // Pace trend: first third of words versus last third (needs at least 3)
  let paceTrend = null;
  if (words.length >= 3) {
    const third = Math.max(1, Math.floor(words.length / 3));
    const avg = arr => Math.round(arr.reduce((a, w) => a + w.ms, 0) / arr.length);
    paceTrend = { startMs: avg(words.slice(0, third)), endMs: avg(words.slice(words.length - third)) };
  }
  // Median solution count across every prompt faced (solved and timed out)
  const solvabilities = words.map(w => w.solutionCount)
    .concat(s.timeouts.map(t => solutionCount(t.prompt)))
    .sort((a, b) => a - b);
  const mid = solvabilities.length >> 1;
  const medianSolvability = solvabilities.length
    ? (solvabilities.length % 2 ? solvabilities[mid] : Math.round((solvabilities[mid - 1] + solvabilities[mid]) / 2))
    : null;
  // Per-letter counts across the session's VALID words only (timeout prompts
  // do not count), for the postgame letter-habits heatmap.
  const letterUsage = {};
  let totalLetters = 0;
  for (const w of words) {
    for (const ch of w.word) {
      if (ch >= 'a' && ch <= 'z') { letterUsage[ch] = (letterUsage[ch] || 0) + 1; totalLetters++; }
    }
  }
  return {
    finished: true,
    settings: s.settings,
    totalPoints: s.score,
    wordsPlayed: words.length,
    roundsSurvived,
    livesLost,
    bestWord: best ? { word: best.word, tier: best.tier, points: best.points, prompt: best.prompt } : null,
    longestWord: longest ? { word: longest.word, length: longest.word.length, prompt: longest.prompt } : null,
    fastestMs: times.length ? Math.min(...times) : null,
    avgMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    avgWordLength: words.length
      ? Number((words.reduce((a, w) => a + w.word.length, 0) / words.length).toFixed(1))
      : null,
    avgPointsPerWord: words.length ? Number((s.score / words.length).toFixed(1)) : null,
    bestStreak: s.bestStreak,
    clutchSaves: words.filter(w => w.remainingMs < 1000).length,
    slowestAnswer: slowest ? { word: slowest.word, ms: slowest.ms } : null,
    paceTrend, // { startMs, endMs } or null when under 3 words
    placement: words.length ? { start: pct(placeStart), end: pct(placeEnd), middle: pct(placeMiddle) } : null,
    inflectionPct: words.length ? pct(inflected) : null,
    medianSolvability,
    // Rarest word, omitted when it is the same word as bestWord
    rarestWord: (rarest && (!best || rarest.w.word !== best.word))
      ? { word: rarest.w.word, tier: rarest.w.tier, points: rarest.w.points, prompt: rarest.w.prompt }
      : null,
    hardestSolved: hardest ? { prompt: hardest.prompt, solutionCount: hardest.solutionCount, word: hardest.word } : null,
    comeback: { rounds: s.oneLifeRounds, points: s.oneLifePoints },
    roundsPerLife: livesLost ? Number((roundsSurvived / livesLost).toFixed(1)) : null,
    nemesis: s.timeouts.map(t => ({ prompt: t.prompt, exampleWord: t.exampleWord })),
    killers: s.timeouts, // full detail: { prompt, exampleWord, easiestAnswers }
    tierCounts,
    lettersUsed: [...s.letters],
    alphabetClears: s.alphabetClears,
    letterUsage, totalLetters,
    letterBaseline, // dictionary-wide letter shares, for the usage heatmap
    words, // full recap: { word, tier, points, prompt, ms, remainingMs, solutionCount }
    endedBy: (s.lives <= 0 && s.timeouts.length) ? {
      prompt: s.timeouts[s.timeouts.length - 1].prompt,
      exampleWord: s.timeouts[s.timeouts.length - 1].exampleWord,
    } : null,
  };
}

function finishPractice(s) {
  if (!s.finished) {
    s.finished = true;
    // Labeled tier line so calibration data from live logs stays separable.
    const tc = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 };
    for (const w of s.words) tc[w.tier] = (tc[w.tier] || 0) + 1;
    console.log(`[tiers] practice rounds=${s.words.length + s.timeouts.length} score=${s.score} C=${tc.COMMON} U=${tc.UNCOMMON} R=${tc.RARE} E=${tc.EPIC} L=${tc.LEGENDARY}`);
    ach.onPractice(s.achUid, { words: s.words.length }); // batch 80
  }
  return practiceSummary(s);
}

app.post('/practice/start', (req, res) => {
  sweepPracticeSessions();
  const b = req.body || {};
  const settings = {
    timer: clamp(b.timer, 5, 15),
    lives: clamp(b.lives, 1, 5),
    stringLength: clamp(b.stringLength, 2, 4),
    difficulty: ['easy', 'medium', 'hard'].includes(b.difficulty) ? b.difficulty : 'medium',
    longWordBonus: b.longWordBonus !== false,
    overtime: !!b.overtime,
    overtimeAfterRound: clamp(b.overtimeAfterRound, 1, 200),
  };
  const id = newSessionId();
  const now = Date.now();
  const s = {
    id, settings,
    round: 1, lives: settings.lives, score: 0,
    usedWords: new Set(), usedPrompts: new Set(),
    prompt: null, promptStartedAt: now, effTimerMs: settings.timer * 1000,
    words: [], timeouts: [],
    streak: 0, bestStreak: 0,
    oneLifeRounds: 0, oneLifePoints: 0, // comeback stats while at exactly 1 life
    letters: new Set(),                  // all-session letter coverage (stats only)
    alphabet: new Set(), alphabetClears: 0, // multiplayer-parity tracker: 26 letters = +1 life
    lastActivity: now, finished: false,
  };
  s.achUid = readSession(req)?.uid ?? null; // batch 80: achievements only; Practice still writes no stats
  practiceNextPrompt(s);
  practiceSessions.set(id, s);
  res.json({ sessionId: id, prompt: s.prompt, settings, timerMs: s.effTimerMs, round: s.round, lives: s.lives, score: 0, alphabet: [] });
});

app.post('/practice/answer', (req, res) => {
  const b = req.body || {};
  const s = practiceSessions.get(String(b.sessionId || ''));
  if (!s) return res.status(404).json({ error: 'session_not_found' });
  s.lastActivity = Date.now();
  if (s.finished) return res.json(practiceSummary(s));

  const elapsed = Date.now() - s.promptStartedAt;

  // Timer expiry (client-signalled or server-measured past the grace).
  if (b.timeout === true || elapsed > s.effTimerMs + PRACTICE_GRACE_MS) {
    s.lives -= 1;
    s.streak = 0;
    // Solo mode spoils nobody: always reveal, and record the cheapest way out
    // plus four random non-legendary answers for the postgame "what killed
    // you" banners. Computed once here so the postgame is stable.
    s.timeouts.push({
      prompt: s.prompt,
      exampleWord: exampleWordFor(s.prompt, s.usedWords),
      easiestAnswers: killerAnswersFor(s.prompt, s.usedWords),
    });
    const reveal = s.timeouts[s.timeouts.length - 1];
    if (s.lives <= 0) return res.json(finishPractice(s));
    s.round += 1;
    practiceNextPrompt(s);
    return res.json({
      timeout: true, exampleWord: reveal.exampleWord, killedBy: reveal.prompt,
      lives: s.lives, round: s.round, prompt: s.prompt, timerMs: s.effTimerMs, score: s.score, streak: 0,
    });
  }

  const word = String(b.word || '').trim().toLowerCase();
  const result = isValidWord(word, s.prompt, s.usedWords);
  if (!result.valid) {
    // Free retry on the same prompt; only the streak breaks.
    s.streak = 0;
    return res.json({ valid: false, reason: result.reason, prompt: s.prompt });
  }

  s.usedWords.add(word);
  const tier = getWordTier(word);
  const points = getWordScore(word);
  const remainingMs = Math.max(0, s.effTimerMs - elapsed);
  s.words.push({
    word, tier, points, prompt: s.prompt, ms: elapsed,
    remainingMs, solutionCount: solutionCount(s.prompt),
  });
  s.score += points;
  s.streak += 1;
  s.bestStreak = Math.max(s.bestStreak, s.streak);
  if (s.lives === 1) { s.oneLifeRounds += 1; s.oneLifePoints += points; }

  // ── Alphabet tracker + bonuses (multiplayer parity) ──
  for (const ch of word) {
    if (ch >= 'a' && ch <= 'z') { s.letters.add(ch); s.alphabet.add(ch); }
  }
  // Long-word bonus: 12+ letters lights one random unlit letter.
  let bonusLetter = null;
  if (s.settings.longWordBonus && word.length >= PRACTICE_LONG_WORD_LENGTH) {
    const unlit = [];
    for (let c = 97; c <= 122; c++) {
      const ch = String.fromCharCode(c);
      if (!s.alphabet.has(ch)) unlit.push(ch);
    }
    if (unlit.length) {
      bonusLetter = unlit[Math.floor(Math.random() * unlit.length)];
      s.alphabet.add(bonusLetter);
    }
  }
  // Completing the alphabet grants a life and resets the tracker (repeatable).
  let alphabetCleared = false;
  if (s.alphabet.size >= 26) {
    s.lives += 1;
    s.alphabetClears += 1;
    s.alphabet = new Set();
    alphabetCleared = true;
  }

  s.round += 1;
  practiceNextPrompt(s);
  res.json({
    valid: true, word, tier, points, score: s.score, streak: s.streak,
    live: getWordLive(word), // batch 81
    lives: s.lives, round: s.round, prompt: s.prompt, timerMs: s.effTimerMs,
    alphabet: [...s.alphabet], alphabetCleared, bonusLetter,
  });
});

// Ends the session immediately (the Finish button and the leave-via-logo flow).
app.post('/practice/finish', (req, res) => {
  const s = practiceSessions.get(String((req.body || {}).sessionId || ''));
  if (!s) return res.status(404).json({ error: 'session_not_found' });
  s.lastActivity = Date.now();
  res.json(finishPractice(s));
});

// ── First-game tutorial (batch 83) ───────────────────────────────────────────
// A scripted mini-round for brand new players. The client owns the script; the
// server only answers "is this a real word for step N" against a fixed prompt
// list (never a client-sent prompt) and counts started / completed / skipped.
// Nothing here touches word_events, careers or the daily.
const TUTORIAL_PROMPTS = ['at', 'ing'];
const TUTORIAL_EVENTS = ['started', 'completed', 'skipped'];
const TUTORIAL_SOURCES = ['first', 'replay'];
// Fixed windows. The address bucket is a ceiling only (the host's proxy may
// make every visitor share one address), the device bucket is the fair limit.
const tutorialHits = new Map(); // key -> { n, resetAt }
function tutorialAllow(key, limit, windowMs) {
  const now = Date.now();
  if (tutorialHits.size > 5000) { for (const [k, v] of tutorialHits) if (v.resetAt <= now) tutorialHits.delete(k); }
  let h = tutorialHits.get(key);
  if (!h || h.resetAt <= now) { h = { n: 0, resetAt: now + windowMs }; tutorialHits.set(key, h); }
  if (h.n >= limit) return false;
  h.n += 1;
  return true;
}
function tutorialDevice(body) {
  const d = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 64) : '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(d) ? d : null;
}
app.post('/tutorial/check', (req, res) => {
  const b = req.body || {};
  const step = b.step;
  if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step >= TUTORIAL_PROMPTS.length) return res.status(400).json({ error: 'bad step' });
  if (typeof b.word !== 'string' || b.word.length > 45) return res.status(400).json({ error: 'bad word' });
  const dev = tutorialDevice(b);
  if (!tutorialAllow('c:all:' + (req.ip || 'unknown'), 1200, 60 * 1000) ||
      !tutorialAllow('c:' + (dev ? 'd:' + dev : 'ip:' + (req.ip || 'unknown')), 40, 60 * 1000)) {
    return res.status(429).json({ error: 'rate limited' });
  }
  const word = b.word.trim().toLowerCase();
  const prompt = TUTORIAL_PROMPTS[step];
  if (!/^[a-z]{1,45}$/.test(word)) return res.json({ valid: false, reason: 'Letters only.' });
  const result = isValidWord(word, prompt, new Set());
  if (!result.valid) return res.json({ valid: false, reason: result.reason });
  res.json({ valid: true, word, tier: getWordTier(word), points: getWordScore(word) });
});
app.post('/tutorial/event', (req, res) => {
  const b = req.body || {};
  if (!TUTORIAL_EVENTS.includes(b.event)) return res.status(400).json({ error: 'bad event' });
  const source = TUTORIAL_SOURCES.includes(b.source) ? b.source : 'first';
  if (b.step != null && (typeof b.step !== 'number' || !Number.isInteger(b.step))) return res.status(400).json({ error: 'bad step' });
  const step = b.step != null && b.step >= 0 && b.step <= 9 ? b.step : null;
  const dev = tutorialDevice(b);
  const userId = readSession(req)?.uid ?? null;
  if (!tutorialAllow('e:all:' + (req.ip || 'unknown'), 3000, 60 * 60 * 1000) ||
      !tutorialAllow('e:' + (userId != null ? 'u:' + userId : (dev ? 'd:' + dev : 'ip:' + (req.ip || 'unknown'))), 12, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'rate limited' });
  }
  // Fire-and-forget, same discipline as recordWordEvent.
  storage.recordTutorialEvent({ event: b.event, step, source, deviceId: dev, userId }).catch(err => console.error('tutorial event save failed:', err.message));
  res.json({ ok: true });
});

// ── Auth / accounts routes (batch 41) ─────────────────────────────────────────
// All placed before the /:code catch-all. When auth is disabled every route
// here except /auth/config short-circuits to 503, so nothing depends on config.
function authGate(req, res) {
  if (!authEnabled()) { res.status(503).json({ error: 'auth disabled' }); return false; }
  return true;
}
// requireUser: 503 if auth disabled, 401 if no valid session. Returns uid or null.
function requireUser(req, res) {
  if (!authGate(req, res)) return null;
  const sess = readSession(req);
  if (!sess) { res.status(401).json({ error: 'not signed in' }); return null; }
  return sess.uid;
}

app.get('/auth/config', (req, res) => {
  const enabled = authEnabled();
  res.json({ enabled, providers: enabled ? configuredProviders() : [] });
});

// Start OAuth: random state in a short-lived cookie, then redirect to provider.
function startOAuth(providerKey) {
  return (req, res) => {
    if (!authGate(req, res)) return;
    const p = OAUTH_PROVIDERS[providerKey];
    if (!p.clientId || !p.clientSecret) return res.status(503).json({ error: 'auth disabled' });
    const state = randomBytes(32).toString('hex');
    setOAuthStateCookie(res, state);
    const params = new URLSearchParams({
      client_id: p.clientId,
      response_type: 'code',
      redirect_uri: `${BASE_URL}/auth/${providerKey}/callback`,
      scope: p.scope,
      state,
    });
    res.redirect(302, `${p.authorizeUrl}?${params.toString()}`);
  };
}
app.get('/auth/discord', startOAuth('discord'));
app.get('/auth/google', startOAuth('google'));

// OAuth callback: verify state, exchange code, fetch identity, sign a session.
function oauthCallback(providerKey) {
  return async (req, res) => {
    if (!authGate(req, res)) return;
    const p = OAUTH_PROVIDERS[providerKey];
    const cookieState = readOAuthState(req);
    clearOAuthStateCookie(res);
    const { state, code } = req.query;
    if (!code || !state || !cookieState || String(state) !== cookieState) {
      return res.redirect(302, '/?auth=error');
    }
    try {
      const tokenRes = await fetch(p.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: new URLSearchParams({
          client_id: p.clientId,
          client_secret: p.clientSecret,
          grant_type: 'authorization_code',
          code: String(code),
          redirect_uri: `${BASE_URL}/auth/${providerKey}/callback`,
        }).toString(),
      });
      if (!tokenRes.ok) { console.error(`oauth ${providerKey}: token exchange failed (${tokenRes.status})`); return res.redirect(302, '/?auth=error'); }
      const token = await tokenRes.json();
      const accessToken = token.access_token;
      if (!accessToken) { console.error(`oauth ${providerKey}: no access_token in response`); return res.redirect(302, '/?auth=error'); }

      const infoRes = await fetch(p.userInfoUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!infoRes.ok) { console.error(`oauth ${providerKey}: userinfo failed (${infoRes.status})`); return res.redirect(302, '/?auth=error'); }
      const info = await infoRes.json();
      const { providerId, seedName, avatarUrl } = p.identity(info);
      if (!providerId) { console.error(`oauth ${providerKey}: identity missing provider id`); return res.redirect(302, '/?auth=error'); }
      let displayName = (String(seedName || '').trim().slice(0, 24)) || 'Player';
      if (!isAllowedIdentityText(displayName)) displayName = 'Player'; // batch 57

      const account = await storage.findOrCreateAccount({ provider: providerKey, providerId, displayName });
      // Batch 42: avatars sync on every login (names never do). Fire-and-forget.
      storage.setAvatarUrl(account.id, avatarUrl || null).catch(err => console.error(`oauth ${providerKey}: avatar sync failed:`, err.message));
      setSessionCookie(res, signSession(account.id));
      return res.redirect(302, '/?signedin=1');
    } catch (err) {
      console.error(`oauth ${providerKey}: callback error: ${err.message}`);
      return res.redirect(302, '/?auth=error');
    }
  };
}
app.get('/auth/discord/callback', oauthCallback('discord'));
// Batch 113: Discord Linked Roles (days played -> server roles). See discord-roles.js.
const discordRoles = require('./discord-roles').createDiscordRoles({
  storage,
  clientId: OAUTH_PROVIDERS.discord.clientId,
  clientSecret: OAUTH_PROVIDERS.discord.clientSecret,
  botToken: process.env.DISCORD_BOT_TOKEN || '',
  sessionSecret: SESSION_SECRET,
  baseUrl: BASE_URL,
  secureCookies: BASE_URL.startsWith('https://'),
});
discordRoles.mount(app);
app.get('/auth/google/callback', oauthCallback('google'));

app.post('/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

// Batch 46: the 20 animal-avatar ids. Order matters for the client's hash
// assignment (ANIMAL_ORDER must match); the server only validates membership.
const ANIMAL_IDS = ['cat', 'dog', 'frog', 'meerkat', 'redpanda', 'rabbit', 'bear', 'polarbear', 'koala', 'tiger', 'deer', 'pig', 'duck', 'mouse', 'chick', 'whale', 'axolotl', 'frenchie', 'bat', 'elephant'];
// The account-facing user object, including batch 46 personalization fields.
// Batch 57: a signature word removed from the dictionary is never shown.
function visibleSignature(w) { return w && !removedWords.has(String(w).toLowerCase()) ? w : null; }
function userPayload(acct) {
  return {
    id: acct.id, displayName: acct.displayName, provider: acct.provider,
    avatarUrl: acct.avatarUrl || null, avatarAnimal: acct.avatarAnimal || null,
    flairTitle: acct.flairTitle || null, bio: acct.bio || null, signatureWord: visibleSignature(acct.signatureWord),
    signatureTier: visibleSignature(acct.signatureWord) ? baseWordTier(acct.signatureWord) : null, // batch 81: profiles show the base grade
  };
}

// ── Batch 65: friends ──
// Requests are rate-limited per account; names pass the identity filter; the
// other side's open tabs get a 'friends_changed' nudge so lists stay current.
const FRIEND_REQ_MAX = 20, FRIEND_REQ_WINDOW_MS = 60 * 60 * 1000;
const friendReqLog = new Map(); // uid -> [at]
const offlineToggleLog = new Map(); // uid -> [at], batch 68
const friendNudgeAt = new Map(); // "from:to" -> last time `to` was shown a request notice from `from`
const FRIEND_NUDGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
// Ids arrive as JSON numbers or digit strings only (true, [15], 1e300 are refused).
function cleanId(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function friendsNudge(uid, payload) {
  for (const sid of onlineUsers.get(uid) || []) { const s = io.sockets.sockets.get(sid); if (s) s.emit('friends_changed', payload || {}); }
}
// Batch 67: where an accepted friend is playing. A public Classic or Scramble
// room is joinable (it is already listed in the public lobby); a private room
// or a Sabotage match only shows as busy, with no code.
function friendRoom(uid) {
  let busy = false;
  for (const sid of onlineUsers.get(uid) || []) {
    const s = io.sockets.sockets.get(sid);
    const code = s && s.data.roomCode;
    const room = code && rooms[code];
    if (!room || !room.players.some(p => p.id === sid)) continue; // must really be in it
    if (room.isPublic && !room.hidden && room.settings.mode !== 'sabotage') {
      return { code, mode: room.settings.mode, players: room.players.length, playing: !!(room.game && room.game.started) };
    }
    busy = true;
  }
  return busy ? { private: true } : null;
}
// Batch 68: someone who chose to appear offline looks exactly like someone who
// is offline: no green dot, no room. The flag is only ever sent to its owner.
const friendView = ({ appearOffline, ...p }) => ({ ...p, name: isAllowedIdentityText(p.name) ? p.name : 'Player', online: !appearOffline && onlineUsers.has(p.id) });
const hiddenIds = list => new Set(list.filter(p => p.appearOffline).map(p => p.id));
function friendAuth(req, res) {
  if (!authEnabled()) { res.status(401).json({ error: 'auth_required' }); return null; }
  const sess = readSession(req);
  if (!sess) { res.status(401).json({ error: 'auth_required' }); return null; }
  return Number(sess.uid);
}
app.get('/me/friends', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  try {
    const f = await storage.getFriends(uid);
    const hidden = p => ({ ...friendView(p), online: false }); // presence is for accepted friends only
    // A locked account sees its friends but not where they are playing.
    const me = await storage.getAccount(uid);
    const locked = !!(me && me.locked);
    const hide = hiddenIds(f.friends);
    const blocked = await storage.getBlocks(uid);
    res.json({ me: { appearOffline: !!(me && me.appearOffline), blocked: blocked.map(p => p.id) },
      blocked: blocked.map(p => ({ ...p, name: isAllowedIdentityText(p.name) ? p.name : 'Player' })),
      friends: f.friends.map(p => ({ ...friendView(p), room: (locked || hide.has(p.id)) ? null : friendRoom(p.id) })), incoming: f.incoming.map(hidden), outgoing: f.outgoing.map(hidden) });
  } catch (err) { console.error('GET /me/friends failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.post('/me/appear-offline', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  if (!req.body || typeof req.body.on !== 'boolean') return res.status(400).json({ error: 'invalid' });
  const now = Date.now();
  const log = (offlineToggleLog.get(uid) || []).filter(t => now - t < 60000);
  if (log.length >= 10) { offlineToggleLog.set(uid, log); return res.status(429).json({ error: 'rate' }); }
  log.push(now); offlineToggleLog.set(uid, log);
  try {
    await storage.setAppearOffline(uid, req.body.on);
    // Only the caller's own tabs are told. Friends are NOT nudged: a real
    // disconnect never refreshes their lists, so a toggle must not either.
    friendsNudge(uid);
    res.json({ appearOffline: req.body.on });
  } catch (err) { console.error('POST /me/appear-offline failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
// ── Batch 70: block list ──
// Blocking ends the friendship, and stops friend requests and invites in both
// directions. The blocked player is never told: to them it looks like the
// account is unavailable.
const blockLog = new Map(); // uid -> [at]
app.get('/me/blocks', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  try { res.json({ blocked: (await storage.getBlocks(uid)).map(p => ({ ...p, name: isAllowedIdentityText(p.name) ? p.name : 'Player' })) }); }
  catch (err) { console.error('GET /me/blocks failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.post('/me/blocks', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const other = cleanId(req.body && req.body.userId);
  if (other == null || other === uid || !req.body || typeof req.body.on !== 'boolean') return res.status(400).json({ error: 'invalid' });
  const now = Date.now();
  const log = (blockLog.get(uid) || []).filter(t => now - t < 60000);
  if (log.length >= 20) { blockLog.set(uid, log); return res.status(429).json({ error: 'rate' }); }
  log.push(now); blockLog.set(uid, log);
  try {
    const r = req.body.on ? await storage.blockUser(uid, other) : await storage.unblockUser(uid, other);
    // Only the caller's tabs refresh. The other side gets a plain list refresh
    // ONLY when a friendship or my own request to them ended (the same thing an
    // unfriend or a cancel does), and nothing otherwise, so a block is not a signal.
    friendsNudge(uid);
    reloadBlocksFor(uid); // batch 84: room chat follows the block list at once
    if (r === 'ended') friendsNudge(other);
    if (r === 'full') return res.json({ ok: false, reason: 'full' });
    res.json({ ok: req.body.on ? !!r : true });
  } catch (err) { console.error('POST /me/blocks failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.get('/me/friends/status', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const other = cleanId(req.query.id);
  if (other == null || other === uid) return res.json({ status: 'none' });
  try {
    // `blocked` is only ever true for the caller's OWN block; being blocked is never revealed.
    const mine = await storage.hasBlocked(uid, other);
    res.json({ status: mine ? 'none' : await storage.friendStatus(uid, other), blocked: mine });
  } catch (err) { res.status(503).json({ error: 'unavailable' }); }
});
app.post('/me/friends/:action', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const action = req.params.action;
  const other = cleanId(req.body && req.body.userId);
  if (other == null || other === uid) return res.status(400).json({ error: 'invalid' });
  try {
    const myName = async () => { try { const a = await storage.getAccount(uid); if (a && isAllowedIdentityText(a.displayName || '')) return a.displayName; } catch (e) { /* cosmetic */ } return 'Player'; };
    if (action === 'request') {
      if (await storage.isLocked(uid)) return res.status(403).json({ error: 'locked' });
      const now = Date.now();
      const log = (friendReqLog.get(uid) || []).filter(t => now - t < FRIEND_REQ_WINDOW_MS);
      if (log.length >= FRIEND_REQ_MAX) { friendReqLog.set(uid, log); return res.status(429).json({ error: 'rate' }); }
      log.push(now); friendReqLog.set(uid, log);
      const result = await storage.friendRequest(uid, other);
      if (result === 'sent' || result === 'accepted') {
        // A request notice reaches the same person from the same sender at most once
        // a day (cancel and re-request cannot be used to spam toasts); the list still refreshes.
        const key = uid + ':' + other;
        const quiet = result === 'sent' && now - (friendNudgeAt.get(key) || 0) < FRIEND_NUDGE_COOLDOWN_MS;
        if (quiet) friendsNudge(other);
        else { if (result === 'sent') friendNudgeAt.set(key, now); friendsNudge(other, { kind: result === 'sent' ? 'request' : 'accepted', fromId: uid, fromName: await myName() }); }
        friendsNudge(uid);
        if (result === 'accepted') { ach.onFriends(uid); ach.onFriends(other); } // batch 80
      }
      // 'unavailable' covers missing and locked accounts alike.
      return res.json({ result });
    }
    if (action === 'respond') {
      const accept = req.body && req.body.accept === true;
      if (accept && await storage.isLocked(uid)) return res.status(403).json({ error: 'locked' });
      const ok = await storage.friendRespond(uid, other, accept);
      // A decline is silent for the requester: their list is not even refreshed.
      if (ok) { friendsNudge(uid); if (accept) friendsNudge(other, { kind: 'accepted', fromId: uid, fromName: await myName() }); }
      if (ok && accept) { ach.onFriends(uid); ach.onFriends(other); } // batch 80
      return res.json({ ok });
    }
    if (action === 'remove') {
      const ok = await storage.friendRemove(uid, other);
      if (ok) {
        // Old unread messages should not come back as a badge if they re-friend.
        storage.dmMarkRead(uid, other, true).catch(() => {}); storage.dmMarkRead(other, uid, true).catch(() => {});
        friendsNudge(uid); friendsNudge(other);
      }
      return res.json({ ok });
    }
    res.status(404).json({ error: 'unknown_action' });
  } catch (err) { console.error('POST /me/friends failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});

// ── Batch 66: direct messages between friends ──
// Same policy as room chat: anti-spam limits, no content filter. Friends only,
// so removing a friend ends the conversation.
const DM_MAX_CHARS = 500, DM_RATE_MAX = 10, DM_RATE_WINDOW_MS = 10000;
const dmRate = new Map(); // uid -> [at]
// Tell every tab of `uid` that the thread with `other` is read, so badges agree.
function dmReadNudge(uid, other) {
  for (const sid of onlineUsers.get(uid) || []) { const s = io.sockets.sockets.get(sid); if (s) s.emit('dm_read', { userId: other }); }
}
// Batch 84: mark the thread read, sync my own tabs, and tell the sender their
// messages were seen. The sender hears nothing when the reader appears offline
// (storage never stamps seen_at then) or when the two are no longer friends.
async function dmMarkReadAndTell(uid, other, knownFriends) {
  // Not friends (any more): the unread count still clears, but nothing is stamped as seen.
  const friends = knownFriends || await storage.areFriends(uid, other);
  const upTo = await storage.dmMarkRead(uid, other, !friends);
  dmReadNudge(uid, other);
  if (upTo == null || !friends || !onlineUsers.has(other)) return;
  for (const sid of onlineUsers.get(other) || []) { const s = io.sockets.sockets.get(sid); if (s) s.emit('dm_seen', { userId: uid, upTo }); }
}
// Batch 84: typing hints. At most one relayed per account every DM_TYPING_MIN_MS.
const DM_TYPING_MIN_MS = 2000;
const dmTypingAt = new Map(); // uid -> last relayed at
// Batch 84: room chat keeps its last few messages in memory (on the room, so
// they die with it) and replays the recent ones to whoever joins or reconnects.
const CHAT_HISTORY_MAX = 50, CHAT_HISTORY_MS = 30 * 60 * 1000;
// A signed-in socket carries the ids its account has blocked, so room chat from
// those players is never sent to it.
async function loadSocketBlocks(socket) {
  const uid = socket.data.uid;
  if (uid == null) { socket.data.blocked = null; return; }
  try { const ids = await storage.getBlockIds(uid); if (socket.data.uid === uid) socket.data.blocked = new Set(ids); }
  catch (err) { /* chat still works; the client filters too */ }
}
function reloadBlocksFor(uid) {
  for (const sid of onlineUsers.get(uid) || []) { const s = io.sockets.sockets.get(sid); if (s) loadSocketBlocks(s); }
}
const chatHidden = (socket, msg) => !!(msg.uid != null && socket.data.blocked && socket.data.blocked.has(msg.uid));
// Who a joiner is for the purposes of "when did you first enter this room":
// the account when signed in, else the device. Server side only, never sent.
const chatJoinKeys = (uid, devId) => [uid != null ? 'u:' + uid : null, devId ? 'd:' + devId : null].filter(Boolean);
function noteFirstJoin(room, uid, devId) {
  if (!room.firstJoin) room.firstJoin = new Map();
  // Remember the id of the last line said BEFORE this player arrived. Counting
  // lines, not clock time: two things in the same millisecond still have an order.
  const seen = room.chatSeq || 0;
  for (const k of chatJoinKeys(uid, devId)) if (!room.firstJoin.has(k) && room.firstJoin.size < 1000) room.firstJoin.set(k, seen);
}
// Public rooms replay the recent lines to anyone. A private room only replays
// what was said since this player first entered it, so a refresh keeps the
// conversation but someone arriving later (or guessing the code) never sees the past.
function sendChatHistory(socket, room, devId) {
  const cutoff = Date.now() - CHAT_HISTORY_MS;
  let afterId = 0; // public rooms: any recent line
  if (!room.isPublic) {
    afterId = Infinity; // unknown player: nothing
    for (const k of chatJoinKeys(socket.data.uid, devId)) { const t = room.firstJoin && room.firstJoin.get(k); if (t != null && t < afterId) afterId = t; }
  }
  const here = new Set(room.players.map(p => p.userId).filter(id => id != null));
  const messages = (room.chatLog || []).filter(m => m.at >= cutoff && m.id > afterId && !chatHidden(socket, m))
    .map(m => (m.uid != null && !here.has(m.uid)) ? { ...m, uid: null } : m); // no account id for someone who has left
  socket.emit('chat_history', { messages });
}
// Batch 84: wrong room codes are limited per socket to slow code guessing.
const JOIN_FAIL_MAX = 10, JOIN_FAIL_WINDOW_MS = 60 * 1000;
// Batch 84: the inbox list is limited per account.
const DM_LIST_MAX = 30, DM_LIST_WINDOW_MS = 60 * 1000;
const dmListLog = new Map(); // uid -> [at]
// Batch 97: messages are kept (the 180-day deletion sweep is gone).
// Message text: no NULs (Postgres rejects them), capped without splitting an
// emoji, and not made only of invisible characters.
function cleanDmText(raw) {
  let t = String(raw).replace(/\u0000/g, '').trim().slice(0, DM_MAX_CHARS);
  if (/[\uD800-\uDBFF]$/.test(t)) t = t.slice(0, -1);
  if (!t.replace(/[\s\u200B-\u200F\u2060\uFEFF]/g, '')) return '';
  return t;
}
app.get('/me/dm/unread', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  try { res.json({ unread: await storage.dmUnread(uid) }); }
  catch (err) { console.error('GET /me/dm/unread failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.get('/me/dm/thread', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const other = cleanId(req.query.id);
  const before = req.query.before === undefined ? null : cleanId(req.query.before);
  if (other == null || other === uid) return res.status(400).json({ error: 'invalid' });
  if (req.query.before !== undefined && before == null) return res.status(400).json({ error: 'invalid' });
  try {
    if (!(await storage.areFriends(uid, other))) return res.status(403).json({ error: 'not_friends' });
    const messages = await storage.dmThread(uid, other, before, 50);
    // Only opening the thread marks it read; paging back through history never does.
    if (before == null) await dmMarkReadAndTell(uid, other, true);
    res.json({ messages });
  } catch (err) { console.error('GET /me/dm/thread failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.post('/me/dm/read', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const other = cleanId(req.body && req.body.userId);
  if (other == null) return res.status(400).json({ error: 'invalid' });
  try { await dmMarkReadAndTell(uid, other, false); res.json({ ok: true }); }
  catch (err) { console.error('POST /me/dm/read failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
// Batch 84: the inbox. Every accepted friend, newest conversation first, with a
// short preview of the last message, my unread count and the usual presence.
app.get('/me/dm/conversations', async (req, res) => {
  const uid = friendAuth(req, res); if (uid == null) return;
  const now = Date.now();
  const log = (dmListLog.get(uid) || []).filter(t => now - t < DM_LIST_WINDOW_MS);
  if (log.length >= DM_LIST_MAX) { dmListLog.set(uid, log); return res.status(429).json({ error: 'rate' }); }
  log.push(now); dmListLog.set(uid, log);
  try {
    const list = await storage.dmConversations(uid);
    res.json({ conversations: list.map(c => friendView(c)) });
  } catch (err) { console.error('GET /me/dm/conversations failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});

// Batch 62: the signed-in player's recent co-players (groundwork for friends).
app.get('/me/played-with', async (req, res) => {
  if (!authEnabled()) return res.json({ players: [] });
  const sess = readSession(req);
  if (!sess) return res.status(401).json({ error: 'auth_required' });
  try {
    const players = await storage.getPlayedWith(sess.uid, 20);
    // Blocked names show as "Player" (as the seeding code does) so the list never comes back short.
    // Batch 63: online = has a connected tab right now (presence is in-memory).
    res.json({ players: players.map(friendView) });
  } catch (err) {
    console.error('GET /me/played-with failed:', err.message);
    res.status(503).json({ error: 'unavailable' });
  }
});

app.get('/me', async (req, res) => {
  if (!authEnabled()) return res.json({ user: null });
  const sess = readSession(req);
  if (!sess) return res.json({ user: null });
  try {
    const acct = await storage.getAccount(sess.uid);
    if (!acct) return res.json({ user: null });
    res.json({ user: userPayload(acct) });
  } catch (err) {
    console.error('GET /me failed:', err.message);
    res.json({ user: null });
  }
});

// Batch 46: PATCH /me updates only the fields present in the body. Any invalid
// field fails the whole request 400 before any write. displayName keeps its
// existing 1..24 rule; the four personalization fields validate per spec.
// Batch 85: characters nobody can see (control, zero-width, text-direction marks)
// are dropped from a display name before it is measured or stored.
const INVISIBLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff\u115f\u1160\u2800\u3164\uffa0]/g;
app.patch('/me', async (req, res) => {
  const uid = requireUser(req, res);
  if (uid == null) return;
  const body = req.body || {};
  const trophyIds = TROPHY_DEFS.map(d => d.id);
  try {
    // Batch 58: an admin-locked account keeps its picture and title choices but
    // cannot set custom text (name, bio, signature).
    if (('displayName' in body || 'bio' in body || 'signatureWord' in body) && await storage.isLocked(uid)) {
      return res.status(403).json({ error: 'locked' });
    }
    // Batch 85: every field is checked first and only then written, so a
    // request with one bad field changes nothing.
    const writes = [];
    if ('displayName' in body) {
      if (typeof body.displayName !== 'string') return res.status(400).json({ error: 'invalid name' });
      const name = body.displayName.replace(INVISIBLE_CHARS, '').trim();
      if (name.length < 1 || name.length > 24) return res.status(400).json({ error: 'invalid name' });
      if (!isAllowedIdentityText(name)) return res.status(400).json({ error: 'not allowed' });
      writes.push(() => storage.setDisplayName(uid, name));
    }
    if ('avatarAnimal' in body) {
      const a = body.avatarAnimal;
      if (a !== null && !ANIMAL_IDS.includes(a)) return res.status(400).json({ error: 'invalid animal' });
      writes.push(() => storage.setAvatarAnimal(uid, a));
    }
    if ('flairTitle' in body) {
      const t = body.flairTitle;
      if (t !== null) {
        if (typeof t !== 'string' || !trophyIds.includes(t)) return res.status(400).json({ error: 'invalid title' });
        if (!(await storage.hasTrophy(uid, t))) return res.status(400).json({ error: 'title not earned' });
      }
      writes.push(() => storage.setFlairTitle(uid, t));
    }
    if ('bio' in body) {
      const b = body.bio;
      if (b !== null && typeof b !== 'string') return res.status(400).json({ error: 'invalid bio' });
      const trimmed = b === null ? null : b.trim();
      if (trimmed && trimmed.length > 80) return res.status(400).json({ error: 'bio too long' });
      if (trimmed && !isAllowedIdentityText(trimmed)) return res.status(400).json({ error: 'not allowed' });
      writes.push(() => storage.setBio(uid, trimmed || null));
    }
    if ('signatureWord' in body) {
      const w = body.signatureWord;
      if (w !== null) {
        if (typeof w !== 'string') return res.status(400).json({ error: 'invalid word' });
        const word = w.trim().toLowerCase();
        if (!word) return res.status(400).json({ error: 'invalid word' });
        if (removedWords.has(word)) return res.status(400).json({ error: 'invalid word' }); // batch 57
        if (!(await storage.hasPlayedWord({ userId: uid }, word))) return res.status(400).json({ error: 'word not played' });
        writes.push(() => storage.setSignatureWord(uid, word));
      } else {
        writes.push(() => storage.setSignatureWord(uid, null));
      }
    }
    for (const write of writes) await write();
    // Batch 58: only a successful text edit moves the account up the admin Profiles list.
    if ('displayName' in body || 'bio' in body || 'signatureWord' in body) {
      storage.touchProfile(uid).catch(err => console.error('touchProfile failed:', err.message));
    }
    const acct = await storage.getAccount(uid);
    if (!acct) return res.status(404).json({ error: 'not found' });
    res.json({ user: userPayload(acct) });
  } catch (err) {
    console.error('PATCH /me failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

// Batch 46: the signed-in account's distinct played words (signature picker).
app.get('/me/words', async (req, res) => {
  const uid = requireUser(req, res);
  if (uid == null) return;
  try {
    res.json({ words: await storage.distinctWords({ userId: uid }) });
  } catch (err) {
    console.error('GET /me/words failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

app.get('/claim/preview', async (req, res) => {
  const uid = requireUser(req, res);
  if (uid == null) return;
  const deviceId = String(req.query.deviceId || '').trim().slice(0, 64);
  if (!deviceId) return res.json({ words: 0, games: 0 });
  try {
    res.json(await storage.claimPreview(deviceId));
  } catch (err) {
    console.error('GET /claim/preview failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

app.post('/claim', async (req, res) => {
  const uid = requireUser(req, res);
  if (uid == null) return;
  const deviceId = String((req.body || {}).deviceId || '').trim().slice(0, 64);
  if (!deviceId) return res.json({ claimed: 0 });
  try {
    const r = await storage.claimDevice(deviceId, uid);
    ach.refresh(uid); // batch 80: claimed words and Daily runs count toward achievements (rate limited inside)
    res.json({ claimed: r.words });
  } catch (err) {
    console.error('POST /claim failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

// ── Feedback (batch 41) ───────────────────────────────────────────────────────
// Works in both backends (memory saveFeedback is a no-op, route still returns
// ok). Rate limited per rolling hour: per account or device, and per address
// as a ceiling so rotating device ids cannot flood it.
const FEEDBACK_LIMIT = 10; // batch 72: several word suggestions in one sitting is normal
const FEEDBACK_IP_LIMIT = 120; // ceiling per address (the host's proxy may make this one shared bucket)
const FEEDBACK_KINDS = ['word_add', 'word_remove', 'feature', 'bug', 'other'];
const FEEDBACK_WINDOW_MS = 60 * 60 * 1000;
const feedbackHits = new Map(); // key -> array of timestamps within the window
let feedbackQueue = Promise.resolve(); // batch 85
app.post('/feedback', (req, res) => {
  const body = req.body || {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  // Batch 72: typed feedback. Word suggestions carry the word; the message is then optional.
  const kind = FEEDBACK_KINDS.includes(body.kind) ? body.kind : 'other';
  const wordKind = kind === 'word_add' || kind === 'word_remove';
  const word = wordKind && typeof body.word === 'string' ? body.word.trim().toLowerCase() : '';
  if (wordKind && !/^[a-z]{2,45}$/.test(word)) return res.status(400).json({ error: 'invalid word' });
  if (kind === 'word_add' && word.length < 3) return res.json({ ok: true, note: 'too_short' });
  if (text.length > 2000 || (!wordKind && text.length < 1)) return res.status(400).json({ error: 'invalid text' });
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 64) || null : null;
  const userId = readSession(req)?.uid ?? null;
  const key = userId != null ? 'u:' + userId : (deviceId ? 'd:' + deviceId : 'ip:' + (req.ip || 'unknown'));
  const ipKey = 'all:' + (req.ip || 'unknown');
  const now = Date.now();
  // Opportunistic prune: drop keys whose newest hit fell out of the window.
  for (const [k, arr] of feedbackHits) {
    const kept = arr.filter(t => now - t < FEEDBACK_WINDOW_MS);
    if (kept.length) feedbackHits.set(k, kept); else feedbackHits.delete(k);
  }
  const hits = (feedbackHits.get(key) || []).filter(t => now - t < FEEDBACK_WINDOW_MS);
  const ipHits = (feedbackHits.get(ipKey) || []).filter(t => now - t < FEEDBACK_WINDOW_MS);
  if (hits.length >= FEEDBACK_LIMIT || ipHits.length >= FEEDBACK_IP_LIMIT) return res.status(429).json({ error: 'rate limited' });
  hits.push(now); ipHits.push(now);
  feedbackHits.set(key, hits); feedbackHits.set(ipKey, ipHits);
  // A suggestion the dictionary already answers is told so at once and not stored.
  if (kind === 'word_add' && validWords.has(word)) return res.json({ ok: true, note: 'already_valid' });
  if (kind === 'word_remove' && !validWords.has(word)) return res.json({ ok: true, note: 'not_a_word' });
  // Fire-and-forget, same discipline as recordWordEvent. Batch 85: saves run one
  // after another, so two copies of a suggestion sent milliseconds apart are
  // kept once (the second insert sees the first).
  feedbackQueue = feedbackQueue
    .then(() => within(storage.saveFeedback({ deviceId, text, kind, word: word || null, userId }), 5000))
    .catch(err => console.error('feedback save failed:', err.message));
  res.json({ ok: true });
});

// ── Admin (batch 58) ─────────────────────────────────────────────────────────
// One page for running the game: totals and activity, open reports, recent
// profile edits, feedback, and an action log. Access is a server-side check on
// the signed-in account id (ADMIN_USER_IDS, default "1"), never a hidden link.
// Unset means the default (account 1); set to an empty string to turn admin off.
const ADMIN_USER_IDS = new Set(String(process.env.ADMIN_USER_IDS ?? '1').split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0));
function requireAdmin(req, res) {
  const uid = requireUser(req, res);
  if (uid == null) return null;
  if (!ADMIN_USER_IDS.has(uid)) { res.status(403).json({ error: 'forbidden' }); return null; }
  return uid;
}
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// ── Preview switch (batch 90) ────────────────────────────────────────────────
// Anything new that players can see or hear is registered here and starts 'off'.
// 'preview' shows it to admin accounts only, on the live site; 'on' releases it
// to everyone. Gate with featureOn(name, uid) on the server and BP.feature(name)
// in the client. BP_FEATURES="name=on,other=preview" sets states for tests and
// local runs, and wins over the saved state at boot (production does not set it).
const FEATURE_DEFS = [
  { name: 'nuke', label: 'Distant Thunder (Nuke words)', note: 'A secret list of Nuke words. Playing one marks the room and sends a far-off rumble to everyone on the site.' },
  { name: 'secret_trophies', label: 'Secret trophies', note: 'Quirky hidden trophies on the Trophy Case shelf, shown as blank silhouettes until earned.' },
  { name: 'duel_rating', label: 'Duel rating and leaderboard', note: 'A visible rating for 1v1 duels, with a leaderboard.' },
  { name: 'the_well', label: 'The Well (held prompt)', note: 'A room setting: the prompt stays until someone fails it.' },
  { name: 'right_there', label: 'It Was Right There', note: 'After you explode, the game shows one word that would have worked.' },
  // Batch 98: Daily review and sharing.
  { name: 'red_pen', label: 'Red Pen Answer Key', note: 'After the Daily: every prompt you reached with your word, the most common and rarest word played on it, and how many exploded there.' },
  { name: 'day_card', label: 'Screenshot Day Card', note: 'The Daily share text becomes a 30-square grid (tier colors, X where you exploded), plus a downloadable image.' },
  { name: 'dare_notes', label: 'Dare Notes', note: 'After a room game, turn one of your words into a dare link: one attempt per device at the same prompt and fuse.' },
  { name: 'link_facts', label: 'Link previews with facts', note: 'Room link previews show seats taken and, in public rooms, a win streak line. Crawlers only see this when the switch is on.' },
  { name: 'burnt_slip', label: 'Half Burnt Slip', note: 'Your Vault shows the last word you were typing when your fuse ran out. Only you see it.' },
  { name: 'word_map', label: 'Map Of Everything Said', note: 'A page with every dictionary word as one pixel, lit once anyone has played it. Linked from the Vault.' },
  // Batch 96: scoring rules that must be the same for everyone. Off or On only,
  // and a change applies from the next UTC midnight (day-switch.js).
  { name: 'family_tiers', day: true, label: 'Family tiers', note: 'A plural or tense of a word takes the tier of its base word (etaerios grades like etaerio). Changes points for everyone. Stored points and trophies stay as earned.' },
  { name: 'living_rarity', day: true, label: 'Living rarity', note: 'Words many players keep playing drift down a tier or two (see the Rarity tab). Changes points for everyone. Needs its table built before midnight: switched on in the last few minutes of a UTC day, it starts a day later.' },
  { name: 'daily_chart_v2', label: 'Daily score chart v2', note: 'Daily results: a labelled bar chart on a fixed axis for the day, one plain line above it, hidden until 20 players have finished.' },
  // Batch 99: small game-feel touches.
  { name: 'honk_words', label: 'Honk Words', note: 'About 150 noise words (moo, quack, gong, kazoo...) play a short sound for the room after the turn passes.' },
  { name: 'rarity_stamp', label: 'Rarity Rubber Stamp', note: 'Your accept sound and a small mark on the word log row scale with the word\'s rarity.' },
  { name: 'squeaky_button', label: 'Squeaky Button', note: 'Buttons sink 2px when pressed, with a soft thunk on click.' },
  { name: 'racecar_replay', label: 'Racecar Replay', note: 'A palindrome of 5+ letters slides into the word log, then replays mirrored once.' },
  { name: 'bomb_lines', label: 'Bomb lines', note: 'Short lines from the bomb (keyboard smash, the prompt itself, hi bomb, mutters, rejections). Lines live in lines.js and are empty until approved.' },
  { name: 'key_clacks', label: 'Rising Key Clacks (setting)', note: 'Adds a personal setting: each letter typed plays a clack one step higher.' },
  { name: 'tab_whisper', label: 'Tab Title Whisper', note: 'The tab title says "your turn" while the tab is hidden and it is your turn.' },
  { name: 'pilot_light', label: 'The Pilot Light', note: 'A home page line: games played somewhere every hour for N days.' },
  // Batch 97
  { name: 'play_history', label: 'Play history (Career tab)', note: 'A History tab on Career: recent games with placement, Daily runs, and legendaries found in room games.' },
  { name: 'messages_page', label: 'Messages full page', note: 'A full-page Messages view: conversations on the left, the open thread on the right. The small panel stays for games.' },
  { name: 'nemesis', label: 'Nemesis card', note: 'A small profile card: the account that has knocked this player out most (3 or more), with counts both ways.' },
  { name: 'first_footprint', label: 'First Footprint', note: 'The first account to play each word owns it. Shown in Vault and word log hovers, plus a count on the profile.' },
  // Batch 100: two Classic room settings. Only the host's toggle is gated; once a room has one on, everyone in it plays it.
  { name: 'defuse_together', label: 'Defuse Together (co-op)', note: 'A room setting: the table shares 3 lives and tries to clear 40 prompts. Never rated, never a win.' },
  { name: 'haunting', label: 'Haunting', note: 'A room setting: eliminated players become ghosts and pick the prompt for a living player\'s next turn.' },
  // Batch 105: recorded CC0 sounds (Kenney Interface Sounds) in public/sfx.
  { name: 'real_sounds', label: 'Recorded sounds', note: 'Button, word accepted and word rejected use recorded sounds instead of synth.' },
  // Batch 114: color vision. Visual only; outcomes and points are unchanged.
  { name: 'rarity_contrast', label: 'Rarity contrast', note: 'UNCOMMON gets its own, slightly darker green (#6fa61d) instead of the lime it shared with valid words, and anything LEGENDARY or reward gold gets a slow sheen sweep, so the two never differ by hue alone.' },
];
const FEATURE_STATES = ['off', 'preview', 'on'];
const featureState = new Map(FEATURE_DEFS.filter(f => !f.day).map(f => [f.name, 'off']));
const featureFromEnv = new Set();
for (const part of String(process.env.BP_FEATURES || '').split(',')) {
  const [n, st] = part.split('=').map(x => (x || '').trim());
  if (featureState.has(n) && FEATURE_STATES.includes(st)) { featureState.set(n, st); featureFromEnv.add(n); }
  if (daySwitch.isName(n) && (st === 'on' || st === 'off')) daySwitch.setOverride(n, st); // batch 96
}
function featureOn(name, uid) {
  const st = featureState.get(name);
  return st === 'on' || (st === 'preview' && uid != null && ADMIN_USER_IDS.has(Number(uid)));
}
function featuresFor(uid) {
  const out = {};
  for (const f of FEATURE_DEFS) if (!f.day && featureOn(f.name, uid)) out[f.name] = true;
  return out;
}
async function loadFeatureFlags() {
  try {
    for (const r of await storage.getFeatureFlags()) {
      if (featureState.has(r.name) && FEATURE_STATES.includes(r.state) && !featureFromEnv.has(r.name)) featureState.set(r.name, r.state);
    }
  } catch (err) { console.error('feature flags load failed:', err.message); }
}
function pushFeatures() {
  for (const s of io.sockets.sockets.values()) s.emit('features', featuresFor(s.data.uid));
}
app.get('/features', (req, res) => {
  const sess = authEnabled() ? readSession(req) : null;
  res.set('Cache-Control', 'no-store');
  res.json({ features: featuresFor(sess ? sess.uid : null) });
});
app.get('/admin/api/features', (req, res) => {
  if (requireAdmin(req, res) == null) return;
  res.json({ features: FEATURE_DEFS.map(f => {
    if (!f.day) return { name: f.name, label: f.label, note: f.note || '', state: featureState.get(f.name) };
    // Batch 96: a day switch shows today's state and any change waiting for midnight.
    const v = daySwitch.view(f.name);
    const forced = f.name === 'living_rarity' && String(process.env.BP_LIVE_RARITY || '').trim() !== ''
      ? (liveRarity.enabled() ? 'on' : 'off') : v.forced;
    return { name: f.name, label: f.label, note: f.note || '', day: true, state: forced || v.state, pending: forced ? null : v.pending, forced, loadError: v.loadError };
  }) });
});
app.post('/admin/api/feature', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  const b = req.body || {};
  const name = String(b.name || ''), state = String(b.state || '');
  if (daySwitch.isName(name)) { // batch 96: Off or On, from the next UTC midnight
    if (state !== 'on' && state !== 'off') return res.status(400).json({ error: 'This switch is Off or On only.' });
    if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
    try {
      const v = await daySwitch.set(storage, name, state);
      await storage.adminLogAction({ adminId, action: 'feature_' + state, targetUserId: null, detail: { name, from: v.pending ? v.pending.from : v.today } }).catch(() => {});
      if (name === 'living_rarity') liveRarity.onSwitchChange();
      return res.json({ ok: true, name, state: v.state, pending: v.pending });
    } catch (err) { console.error('day switch set failed:', err.message); return res.status(500).json({ error: 'server error' }); }
  }
  if (!featureState.has(name) || !FEATURE_STATES.includes(state)) return res.status(400).json({ error: 'bad feature or state' });
  try {
    if (storage.name === 'postgres') {
      await storage.setFeatureFlag(name, state);
      await storage.adminLogAction({ adminId, action: 'feature_' + state, targetUserId: null, detail: { name } }).catch(() => {});
    }
    featureState.set(name, state);
    pushFeatures();
    res.json({ ok: true, name, state });
  } catch (err) { console.error('feature set failed:', err.message); res.status(500).json({ error: 'server error' }); }
});
// ── Batch 98: Daily review and sharing ───────────────────────────────────────
// Red Pen Answer Key, Screenshot Day Card (client only), Dare Notes, link
// preview facts, Half Burnt Slip and The Map Of Everything Said. Each visible
// part is behind its own preview switch (see FEATURE_DEFS). Tracking (burnt
// slips, the played-word map) runs for everyone; only showing it is gated.
const reqUid = (req) => { const s = authEnabled() ? readSession(req) : null; return s ? s.uid : null; };
const reqIp = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || '');

// Red Pen: the 30-prompt answer key for a finished run of today's, built from
// the insights cache (batch 60). Same access rules as /daily/insights: the run
// must be finished, of today, and asked for by the device that played it. Only
// the rounds that run reached are ever answered.
function redPenRound(cache, i) {
  const memo = cache.redpen || (cache.redpen = []);
  const m = memo[i];
  const x = cache.exploded ? cache.exploded[i] : 0;
  if (m && m.n === cache.answered[i] && m.x === x) return m.v;
  let common = null, rarest = null, rs = -1;
  for (const [word, e] of cache.counts[i]) {
    if (!common || e.count > common.count || (e.count === common.count && word < common.word)) common = { word, tier: e.tier, count: e.count };
    const r = storedRarity({ word, tier: e.tier });
    if (!rarest || r > rs || (r === rs && word < rarest.word)) { rs = r; rarest = { word, tier: e.tier, count: e.count }; }
  }
  const v = { common, rarest, answered: cache.answered[i], explodedHere: x };
  memo[i] = { n: cache.answered[i], x, v };
  return v;
}
app.get('/daily/redpen', async (req, res, next) => {
  if (!featureOn('red_pen', reqUid(req))) return next();
  const daily = ensureDaily();
  try {
    const id = String(req.query.id || '');
    const dev = String(req.query.dev || '').slice(0, 64);
    let run = null;
    const live = id ? dailySessions.get(id) : null;
    if (live) {
      if (live.finished && live.date === daily.int && dev && live.deviceId === dev) {
        run = { id: live.id, score: live.score, words: live.words,
          round: live.completed ? DAILY_TOTAL : Math.min(DAILY_TOTAL, live.promptIndex + 1) };
      }
    } else if (id) {
      const stored = await within(storage.getDailyRun(id), DAILY_DB_WAIT_MS);
      if (stored && stored.dateInt === daily.int && dev && stored.deviceId === dev) run = { id, score: stored.score, words: stored.words || [], round: stored.round };
    }
    res.set('Cache-Control', 'no-store');
    if (!run) return res.json({ date: daily.iso, rows: null });
    const data = await dailyInsightsData(daily);
    insightsAddRun(data, daily, run); // no-op if already counted
    const words = run.words || [];
    const completed = words.length >= DAILY_TOTAL;
    const reached = Math.max(0, Math.min(daily.prompts.length, run.round || words.length));
    const rows = [];
    for (let i = 0; i < reached; i++) {
      const r = redPenRound(data, i);
      const w = words[i];
      const mine = w && w.word ? { word: String(w.word).toLowerCase(), tier: w.tier || 'COMMON' } : null;
      rows.push({
        i, prompt: daily.prompts[i],
        mine,
        exploded: !mine && !completed && i === words.length,
        common: r.common, rarest: r.rarest,
        answered: r.answered, explodedHere: r.explodedHere,
        star: !!(mine && r.rarest && r.rarest.word === mine.word),
      });
    }
    res.json({ date: daily.iso, rows });
  } catch (err) {
    console.error('daily red pen failed:', err.message);
    res.status(503).json({ error: 'redpen_unavailable' });
  }
});

// Dare Notes (rules in dares.js).
const dares = require('./dares').createDares({
  storage, isValidWord, getWordTier, getWordScore, isAllowedIdentityText,
  // A locked account's dares carry the name 'Player' (a failed lookup does too).
  nameAllowed: async (uid) => { try { const a = await within(storage.getAccount(uid), 500); return !!(a && !a.locked); } catch { return false; } },
});
// After a room game: each player who has the feature gets a private offer of
// the words they answered. Sent after game over, never during a fuse.
function dareOffersOnEnd(game) {
  for (const p of game.players) {
    const s = io.sockets.sockets.get(p.id);
    if (!s || !featureOn('dare_notes', s.data.uid)) continue;
    try { const o = dares.offer(p, s.data.uid ?? null); if (o) s.emit('dare_offer', { gameId: game.gameId, ...o }); }
    catch (err) { console.error('dare offer failed:', err.message); }
  }
}
const dareGate = (req, res, next) => { if (!featureOn('dare_notes', reqUid(req))) return res.status(404).json({ error: 'not found' }); next(); };
const dareSend = (res, out) => {
  res.set('Cache-Control', 'no-store');
  if (!out) return res.status(404).json({ error: 'not found' });
  if (out.error === 'rate') return res.status(429).json(out);
  if (out.error) return res.status(400).json(out);
  res.json(out);
};
const dareFail = (res, err) => { console.error('dare route failed:', err.message); res.status(503).json({ error: 'unavailable' }); };
app.post('/dare/create', dareGate, async (req, res) => {
  const b = req.body || {};
  try { dareSend(res, await dares.create({ token: b.token, index: b.i, uid: reqUid(req), ip: reqIp(req) })); } catch (err) { dareFail(res, err); }
});
app.get('/dare/:id/info', dareGate, async (req, res) => {
  try { dareSend(res, await dares.info(req.params.id, String(req.query.dev || '').slice(0, 64) || null, reqUid(req))); } catch (err) { dareFail(res, err); }
});
app.post('/dare/:id/start', dareGate, async (req, res) => {
  const b = req.body || {};
  try { dareSend(res, await dares.start(req.params.id, String(b.dev || '').slice(0, 64) || null, reqUid(req), reqIp(req))); } catch (err) { dareFail(res, err); }
});
app.post('/dare/:id/answer', dareGate, async (req, res) => {
  const b = req.body || {};
  if (b.word != null && (typeof b.word !== 'string' || b.word.length > 64)) return res.status(400).json({ error: 'bad word' });
  try { dareSend(res, await dares.answer(req.params.id, String(b.dev || '').slice(0, 64) || null, b.word, b.timeout === true, reqUid(req))); } catch (err) { dareFail(res, err); }
});
// The page itself. With the feature off for the asker this path is not a page.
app.get('/dare/:id', async (req, res, next) => {
  if (!featureOn('dare_notes', reqUid(req)) || !dares.ID_RE.test(req.params.id)) return next();
  sendPage(req, res, site.dareMeta(req.params.id, await dares.previewFacts(req.params.id)));
});

// Link previews with facts: who has won the last few games in a row, per room.
// Counted for every room; shown only in a public room's preview, only for a
// name the filters allow, and never for a locked or appear-offline account.
function linkFactsOnEnd(room, game, winner) {
  if (!game.usedWords || !game.usedWords.size) return; // not a real game
  if (!winner) { room.b98Run = null; return; }
  const key = winner.userId != null ? 'u:' + winner.userId : (winner.deviceId ? 'd:' + winner.deviceId : 'n:' + winner.name);
  if (room.b98Run && room.b98Run.key === key) room.b98Run.count += 1;
  else room.b98Run = { key, name: winner.name, uid: winner.userId ?? null, count: 1 };
  room.b98Run.name = winner.name;
}
const factAcctCache = new Map(); // uid -> { at, ok }
// A signed-in viewer never sees the name of someone either side has blocked
// (crawlers have no viewer). A slow or failed lookup leaves the name out.
async function factBlocked(a, b) {
  try { return !!(await within(storage.isBlockedEither(a, b), 250)); } catch { return true; }
}
async function factAccountOk(uid) {
  const hit = factAcctCache.get(uid);
  if (hit && Date.now() - hit.at < 60000) return hit.ok;
  let ok = false;
  try { const a = await within(storage.getAccount(uid), 250); ok = !!(a && !a.locked && !a.appearOffline); } catch { ok = false; }
  if (factAcctCache.size > 2000) factAcctCache.clear();
  factAcctCache.set(uid, { at: Date.now(), ok });
  return ok;
}
async function roomFacts(room, viewerUid) {
  const max = room.quickplay ? QP_MAX_PLAYERS : room.settings.mode === 'sabotage' ? 2 : ROOM_MAX_PLAYERS;
  const facts = { seats: room.players.length, max, streak: null };
  const run = room.b98Run;
  if (run && run.count >= 3 && room.isPublic && !room.hidden && run.name
      && isAllowedIdentityText(run.name) && !removedWords.has(String(run.name).trim().toLowerCase())
      && room.players.some(p => (run.uid != null ? p.userId === run.uid : p.name === run.name))
      && (run.uid == null || await factAccountOk(run.uid))
      && !(viewerUid != null && run.uid != null && viewerUid !== run.uid && await factBlocked(viewerUid, run.uid))) {
    facts.streak = { name: run.name, count: run.count };
  }
  return facts;
}

// Half Burnt Slip: what a signed-in player was typing when their fuse ran out
// (room games), kept only while the switch is on for that player. Only the latest per account is kept. Writes are queued and
// flushed one at a time off the turn path, latest per account wins.
const burntPending = new Map(); // uid -> { text, prompt, at }
let burntFlushing = false;
function burntSlipNote(player, game) {
  if (!player || player.userId == null) return;
  if (!featureOn('burnt_slip', player.userId)) return; // unsent typing is only kept where it can be shown to its owner
  const t = player.b98Typed;
  if (!t || t.round !== game.round || t.gameId !== game.gameId) return;
  const text = String(t.text || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 30);
  if (text.length < 2) return;
  if (burntPending.size >= 5000 && !burntPending.has(player.userId)) return;
  burntPending.set(Number(player.userId), { text, prompt: String(game.prompt || '').toLowerCase().slice(0, 8), at: Date.now() });
}
async function burntFlush() {
  if (burntFlushing || !burntPending.size) return;
  burntFlushing = true;
  try {
    while (burntPending.size) {
      const [uid, slip] = burntPending.entries().next().value;
      burntPending.delete(uid);
      try { await within(storage.saveBurntSlip(uid, slip), 3000); } catch (err) { console.error('burnt slip save failed:', err.message); }
    }
  } finally { burntFlushing = false; }
}
{ const t = setInterval(burntFlush, Number(process.env.BP_BURNT_FLUSH_MS) || 3000); if (t.unref) t.unref(); }
app.get('/me/burnt-slip', async (req, res, next) => {
  const uid = reqUid(req);
  if (uid == null || !featureOn('burnt_slip', uid)) return next();
  res.set('Cache-Control', 'no-store');
  const pend = burntPending.get(Number(uid));
  if (pend) return res.json({ slip: { text: pend.text, prompt: pend.prompt, at: new Date(pend.at).toISOString() } });
  try { res.json({ slip: await within(storage.getBurntSlip(uid), DAILY_DB_WAIT_MS) }); }
  catch (err) { console.error('burnt slip read failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});

// The Map Of Everything Said (see word-map.js).
const wordMap = require('./word-map').createWordMap({
  storage, validWords, baseWordTier,
  pageDelayMs: Number(process.env.BP_WORDMAP_PAGE_MS) || 150,
  rebuildMs: process.env.BP_WORDMAP_REBUILD_MS != null ? Number(process.env.BP_WORDMAP_REBUILD_MS) : 10000,
  // Optional: a first-player lookup, only if some other batch added one.
  firstPlayer: typeof storage.getFirstFootprint === 'function' ? async (w) => {
    const f = await within(storage.getFirstFootprint(w), 300);
    const name = f && (typeof f === 'string' ? f : (f.name || f.displayName));
    return name && isAllowedIdentityText(name) ? String(name).slice(0, 20) : null;
  } : null,
});
{
  const rec = storage.recordWordEvent.bind(storage);
  storage.recordWordEvent = (evt) => { try { wordMap.onWord(evt); } catch (err) { /* never blocks a word */ } return rec(evt); };
  const init = storage.init.bind(storage);
  storage.init = async (...a) => {
    const r = await init(...a);
    if (storage.name === 'postgres') { const t = setTimeout(() => wordMap.boot(), Number(process.env.BP_WORDMAP_DELAY_MS) || 5000); if (t.unref) t.unref(); }
    else wordMap.markComplete();
    return r;
  };
}
function sendBlob(req, res, blob, type) {
  res.set('Cache-Control', 'private, no-cache');
  res.set('ETag', blob.etag);
  res.set('Vary', 'Accept-Encoding, Cookie');
  res.type(type);
  if (req.headers['if-none-match'] === blob.etag) return res.status(304).end();
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { res.set('Content-Encoding', 'gzip'); return res.send(blob.gz); }
  res.send(blob.raw);
}
const wordMapHits = new Map(); // ip -> [window start, count]
app.get('/wordmap', (req, res, next) => {
  if (!featureOn('word_map', reqUid(req))) return next();
  sendPage(req, res, site.wordMapMeta());
});
app.get('/wordmap/bits', async (req, res, next) => {
  if (!featureOn('word_map', reqUid(req))) return next();
  try { sendBlob(req, res, await wordMap.getBits(), 'application/octet-stream'); }
  catch (err) { console.error('word map bits failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.get('/wordmap/words', async (req, res, next) => {
  if (!featureOn('word_map', reqUid(req))) return next();
  try { sendBlob(req, res, await wordMap.getWords(), 'text/plain'); }
  catch (err) { console.error('word map words failed:', err.message); res.status(503).json({ error: 'unavailable' }); }
});
app.get('/wordmap/word', async (req, res, next) => {
  if (!featureOn('word_map', reqUid(req))) return next();
  const ip = reqIp(req), t = Date.now();
  const h = wordMapHits.get(ip);
  if (h && t - h[0] < 60000) { if (++h[1] > 600) return res.status(429).json({ error: 'rate' }); }
  else { if (wordMapHits.size > 5000) wordMapHits.clear(); wordMapHits.set(ip, [t, 1]); }
  const out = await wordMap.lookup(req.query.i);
  res.set('Cache-Control', 'no-store');
  if (!out) return res.status(404).json({ error: 'not found' });
  res.json(out);
});
// ── Batch 91: Distant Thunder (Nuke words) ───────────────────────────────────
// Rules and state live in nuke.js. The list is secret: only the admin routes
// below ever return it. /nuke/last says only that a rumble happened.
const nuke = require('./nuke').createNuke({ storage, io, featureOn, validWords });
// ── Batch 99: Honk Words, bomb lines, The Pilot Light ────────────────────────
const honk = require('./honk').createHonk({ io, featureOn });
const bombLines = require('./bomb-lines').createBombLines({ io, featureOn });
const pilot = require('./pilot-light').createPilotLight({ storage });
app.get('/pilot-light', (req, res, next) => {
  const sess = authEnabled() ? readSession(req) : null;
  if (!featureOn('pilot_light', sess ? sess.uid : null)) return next();
  res.set('Cache-Control', 'no-store');
  res.json({ ...pilot.status(), now: Date.now() });
});
// ── Batch 100: Defuse Together and Haunting (rules in their own files) ────────
// The run write is fire-and-forget with a timeout; gameplay never waits on it.
const coop = defuseTogether.createCoop({
  record: (run) => { within(storage.recordCoopRun(run), 5000).catch(err => console.error('coop_runs insert failed:', err.message)); },
  hash: (s) => require('crypto').createHash('sha256').update(String(s)).digest('hex').slice(0, 32),
});
const haunting = createHaunting({ io, generatePrompt, unplayedCount });
app.get('/nuke/last', (req, res, next) => {
  const sess = authEnabled() ? readSession(req) : null;
  const uid = sess ? sess.uid : null;
  if (!featureOn('nuke', uid)) return next(); // feature off for the caller: this path does not exist
  res.set('Cache-Control', 'no-store');
  res.json(nuke.last(uid));
});
app.get('/admin/api/nuke', async (req, res) => {
  if (requireAdmin(req, res) == null) return;
  try { res.json(await nuke.adminList()); } catch (err) { console.error('nuke list failed:', err.message); res.status(500).json({ error: 'server error' }); }
});
app.post('/admin/api/nuke/word', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  const b = req.body || {};
  const action = String(b.action || '');
  if (action !== 'add' && action !== 'remove') return res.status(400).json({ error: 'bad action' });
  if (typeof b.word !== 'string' || b.word.length > 64) return res.status(400).json({ error: 'bad word' });
  try {
    const out = action === 'add' ? await nuke.adminAdd(b.word) : await nuke.adminRemove(b.word);
    if (out.error) return res.status(400).json(out);
    await storage.adminLogAction({ adminId, action: 'nuke_' + action, targetUserId: null, detail: { word: out.word } }).catch(() => {});
    res.json(out);
  } catch (err) { console.error('nuke word change failed:', err.message); res.status(500).json({ error: 'server error' }); }
});
app.post('/admin/api/nuke/bulk', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  const b = req.body || {};
  if (typeof b.words !== 'string' || b.words.length > 6000) return res.status(400).json({ error: 'bad words' });
  try {
    const out = await nuke.adminAddMany(b.words);
    if (out.error) return res.status(400).json(out);
    if (out.added.length) await storage.adminLogAction({ adminId, action: 'nuke_add', targetUserId: null, detail: { word: out.added.join(' ') } }).catch(() => {});
    res.json(out);
  } catch (err) { console.error('nuke bulk add failed:', err.message); res.status(500).json({ error: 'server error' }); }
});
app.post('/admin/api/nuke/test', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  const sent = nuke.testRumble(); // nothing recorded, cooldown untouched
  await storage.adminLogAction({ adminId, action: 'nuke_test', targetUserId: null, detail: { sent } }).catch(() => {});
  res.json({ ok: true, sent });
});
const adminRead = (fn) => async (req, res) => {
  if (requireAdmin(req, res) == null) return;
  if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
  try { res.json(await fn(req)); } catch (err) { console.error('admin read failed:', err.message); res.status(500).json({ error: 'server error' }); }
};
// Batch 73: the database part of the overview is cached for a minute per time
// zone and shared between concurrent requests, so refreshing (or several open
// tabs) can never pile queries onto the game's connection pool.
const overviewCache = new Map(); // tz -> { at, promise }
const OVERVIEW_TTL_MS = 60 * 1000;
function adminOverviewCached(tz) {
  const key = typeof tz === 'string' ? tz.slice(0, 64) : '';
  const now = Date.now();
  const hit = overviewCache.get(key);
  if (hit && now - hit.at < OVERVIEW_TTL_MS) return hit.promise;
  if (overviewCache.size > 20) overviewCache.clear();
  const entry = { at: now, promise: storage.adminOverview(key) };
  entry.promise.catch(() => { if (overviewCache.get(key) === entry) overviewCache.delete(key); });
  overviewCache.set(key, entry);
  return entry.promise;
}
app.get('/admin/api/overview', adminRead(async (req) => {
  const d = await adminOverviewCached(req.query.tz);
  // What is happening right now (in memory, this server only; never cached).
  const list = Object.values(rooms).filter(Boolean);
  const live = {
    connections: io.engine.clientsCount,
    signedIn: onlineUsers.size,
    rooms: list.length,
    inGame: list.filter(r => r.game && r.game.started).length,
    seated: list.reduce((n, r) => n + (Array.isArray(r.players) ? r.players.length : 0), 0),
  };
  return { ...d, live, cachedAt: (overviewCache.get(typeof req.query.tz === 'string' ? req.query.tz.slice(0, 64) : '') || {}).at || Date.now() };
}));
app.get('/admin/api/reports', adminRead(async () => ({ reports: await storage.adminReports() })));
app.get('/admin/api/profiles', adminRead(async () => ({ profiles: await storage.adminProfiles() })));
app.get('/admin/api/feedback', adminRead(async () => {
  const [feedback, overrides] = await Promise.all([storage.adminFeedback(), storage.getWordOverrides().catch(() => [])]);
  // Tell the admin what the game does with each suggested word right now.
  for (const f of feedback) if (f.word) f.valid_now = validWords.has(f.word);
  // Batch 96: a pre-selected tier for words an approval would add, and every word
  // the admin has added with the tier it plays at.
  for (const f of feedback) {
    if (f.word && f.kind === 'word_add' && !isBaseWord(f.word)) { f.needs_tier = true; f.suggest = suggestTier(f.word); }
  }
  const byWord = new Map(overrides.map(o => [o.word, o]));
  const added = adminAddedWords().map(a => {
    const o = byWord.get(a.word) || {};
    return { word: a.word, tier: a.tier, prev_tier: o.prev_tier || null, created_at: o.created_at || null, suggest: suggestTier(a.word) };
  }).sort((x, y) => String(y.created_at || '').localeCompare(String(x.created_at || '')));
  return { feedback, overrides, added, tiers: TIER_NAMES };
}));
app.get('/admin/api/log', adminRead(async () => ({ log: await storage.adminLog() })));
app.get('/admin/api/live-rarity', adminRead(async () => liveRarity.adminView(storage))); // batch 81
// Batch 76: change one word by hand, or undo an earlier decision (change: 'add' | 'remove' | 'clear').
app.post('/admin/api/word', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
  const b = req.body || {};
  const word = typeof b.word === 'string' ? b.word.trim().toLowerCase() : '';
  if (!/^[a-z]{2,45}$/.test(word)) return res.status(400).json({ error: 'One word, letters only.' });
  if (word.length < 3) return res.status(400).json({ error: 'Words need at least 3 letters to be playable.' });
  if (!['add', 'remove', 'clear'].includes(b.change)) return res.status(400).json({ error: 'bad change' });
  if (b.change === 'add' && removedWords.has(word)) return res.status(400).json({ error: 'That word is on the blocked list (data/removals.txt).' });
  // Batch 96: a word the dictionary files do not have plays at a tier the admin picks.
  const tier = b.change === 'add' && !isBaseWord(word) ? b.tier : null;
  if (b.change === 'add' && !isBaseWord(word) && !TIER_NAMES.includes(tier)) return res.status(400).json({ error: 'Pick a tier for this word.' });
  try {
    const stored = await storage.setWordOverride(word, b.change === 'clear' ? null : b.change, adminId, tier);
    if (b.change === 'clear' && !stored) return res.json({ ok: true, valid: validWords.has(word) }); // nothing to undo
    applyWordOverride(word, b.change, tier);
    if (b.change !== 'clear') await storage.adminHandleWordFeedback(word);
    await storage.adminLogAction({ adminId, action: 'word_' + b.change, targetUserId: null, detail: tier ? { word, tier } : { word } });
    res.json({ ok: true, valid: validWords.has(word), tier: tier || null });
  } catch (err) {
    console.error('admin word change failed:', err.message);
    res.status(500).json({ error: 'failed' });
  }
});
const ADMIN_FIELDS = ['displayName', 'bio', 'signatureWord', 'flairTitle', 'avatarAnimal'];
app.post('/admin/api/action', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
  const b = req.body || {};
  const id = Number(b.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
  try {
    let ok = false, targetUserId = null, detail = null;
    if (b.action === 'handle_report' || b.action === 'handle_feedback') {
      ok = await storage.adminHandle(b.action === 'handle_report' ? 'report' : 'feedback', id);
      detail = { id };
    } else if (b.action === 'word_decision') {
      // Batch 76: approve or reject a word suggestion. Approve changes the live dictionary at once.
      if (typeof b.approve !== 'boolean') return res.status(400).json({ error: 'bad approve' });
      const row = await storage.getFeedbackRow(id);
      if (!row || !row.word || (row.kind !== 'word_add' && row.kind !== 'word_remove')) return res.status(400).json({ error: 'not a word suggestion' });
      if (row.handled_at) return res.status(409).json({ error: 'That suggestion was already answered.' });
      if (b.approve && row.kind === 'word_add' && removedWords.has(row.word)) return res.status(400).json({ error: 'That word is on the blocked list. Reject it instead.' });
      if (b.approve && row.kind === 'word_add' && row.word.length < 3) return res.status(400).json({ error: 'Words need at least 3 letters. Reject it instead.' });
      // Batch 96: approving a new word needs a tier (COMMON..LEGENDARY).
      const addTier = b.approve && row.kind === 'word_add' && !isBaseWord(row.word) ? b.tier : null;
      if (b.approve && row.kind === 'word_add' && !isBaseWord(row.word) && !TIER_NAMES.includes(addTier)) return res.status(400).json({ error: 'Pick a tier for this word.' });
      // Claim the suggestion first so a second click or a stale tab cannot decide it twice.
      if (!(await storage.adminHandleWordFeedback(row.word))) return res.status(409).json({ error: 'That suggestion was already answered.' });
      if (b.approve) {
        const change = row.kind === 'word_add' ? 'add' : 'remove';
        await storage.setWordOverride(row.word, change, adminId, addTier);
        applyWordOverride(row.word, change, addTier);
      }
      ok = true; detail = { word: row.word, kind: row.kind, approved: !!b.approve };
      if (addTier) detail.tier = addTier;
    } else if (b.action === 'reset_field') {
      if (!ADMIN_FIELDS.includes(b.field)) return res.status(400).json({ error: 'bad field' });
      ok = await storage.adminResetField(id, b.field);
      targetUserId = id; detail = { field: b.field };
    } else if (b.action === 'lock' || b.action === 'unlock') {
      ok = await storage.adminSetLocked(id, b.action === 'lock');
      targetUserId = id;
    } else {
      return res.status(400).json({ error: 'bad action' });
    }
    if (ok) await storage.adminLogAction({ adminId, action: b.action, targetUserId, detail });
    res.json({ ok });
  } catch (err) {
    console.error('admin action failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

// ── Reports (batch 57) ───────────────────────────────────────────────────────
// A player flags a public profile. Reporter = the signed-in account, else the
// device. 5 per hour per reporter (in memory, like /feedback); the same reporter
// cannot report the same target twice in 24 hours (enforced in SQL).
const REPORT_REASONS = ['name', 'bio', 'other'];
const REPORT_LIMIT = 5;
const REPORT_IP_LIMIT = 60; // batch 85: ceiling per address (the host's proxy may make this one shared bucket)
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const reportHits = new Map();
app.post('/report', async (req, res) => {
  const body = req.body || {};
  const targetUserId = Number(body.targetUserId);
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 || targetUserId > 1e15) return res.status(400).json({ error: 'invalid target' });
  if (!REPORT_REASONS.includes(body.reason)) return res.status(400).json({ error: 'invalid reason' });
  const note = body.note == null ? null : String(body.note).trim().slice(0, 200) || null;
  const uid = readSession(req)?.uid ?? null;
  const deviceId = body.deviceId == null ? null : String(body.deviceId).trim().slice(0, 64) || null;
  const reporterKey = uid != null ? 'u:' + uid : (deviceId ? 'd:' + deviceId : null);
  if (!reporterKey) return res.status(400).json({ error: 'no identity' });
  if (uid != null && uid === targetUserId) return res.status(400).json({ error: 'cannot report yourself' });
  const now = Date.now();
  for (const [k, arr] of reportHits) {
    const kept = arr.filter(t => now - t < REPORT_WINDOW_MS);
    if (kept.length) reportHits.set(k, kept); else reportHits.delete(k);
  }
  const hits = (reportHits.get(reporterKey) || []).filter(t => now - t < REPORT_WINDOW_MS);
  // Batch 85: a ceiling per address too, since guest device ids are free to make up.
  const ipKey = 'all:' + (req.ip || 'unknown');
  const ipHits = (reportHits.get(ipKey) || []).filter(t => now - t < REPORT_WINDOW_MS);
  if (hits.length >= REPORT_LIMIT || ipHits.length >= REPORT_IP_LIMIT) return res.status(429).json({ error: 'rate limited' });
  hits.push(now); ipHits.push(now);
  reportHits.set(reporterKey, hits); reportHits.set(ipKey, ipHits);
  try {
    // Batch 85: only real accounts can be reported (nothing to check without a database).
    if (storage.name === 'postgres' && !(await storage.getAccount(targetUserId))) return res.status(404).json({ error: 'not found' });
    await storage.saveReport({ reporterKey, targetUserId, reason: body.reason, note });
    res.json({ ok: true }); // a duplicate within 24h also answers ok: nothing to tell the reporter
  } catch (err) {
    console.error('report save failed:', err.message);
    res.status(500).json({ error: 'server error' });
  }
});

// ── Achievements (batch 80) ───────────────────────────────────────────────────
// The caller's own list: the whole catalogue with earned state and progress.
// Hidden achievements stay masked until earned. Accounts only.
app.get('/me/achievements', async (req, res) => {
  const uid = requireUser(req, res);
  if (uid == null) return;
  try {
    const view = await ach.view(uid);
    if (!view) return res.json({ available: false });
    res.json({ available: true, ...view });
  } catch (err) {
    console.error('GET /me/achievements failed:', err.message);
    res.json({ available: false });
  }
});
// Admin: unlock counts per achievement, and a manual history backfill (safe to
// repeat; one run at a time; paced so it never crowds the game's queries).
app.get('/admin/api/achievements', adminRead(async () => {
  const d = await storage.achAdminCounts();
  const n = new Map(d.counts.map(r => [r.id, r.n]));
  return {
    accounts: d.accounts, earners: d.earners, unlocks: d.unlocks, backfill: achBackfillState,
    achievements: achievements.CATALOGUE.map(c => ({ id: c.id, name: c.name, desc: c.desc || '', category: c.category, tier: c.tier, hidden: c.hidden, count: n.get(c.id) || 0 })),
  };
}));
let achBackfillState = { running: false, progress: null, last: null };
app.post('/admin/api/achievements/backfill', async (req, res) => {
  const adminId = requireAdmin(req, res);
  if (adminId == null) return;
  if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
  if (achBackfillState.running) return res.json({ ok: false, running: true });
  achBackfillState = { running: true, progress: { done: 0, total: 0, awarded: 0, failed: 0 }, last: achBackfillState.last };
  res.json({ ok: true, running: true });
  try {
    const r = await ach.backfillAll({ onProgress: (p) => { achBackfillState.progress = p; } });
    achBackfillState = { running: false, progress: null, last: { at: new Date().toISOString(), ...r } };
    console.log(`achievements backfill: ${r.accounts} accounts, ${r.awarded} awarded, ${r.failed} failed`);
    storage.adminLogAction({ adminId, action: 'achievements_backfill', targetUserId: null, detail: r }).catch(() => {});
  } catch (err) {
    achBackfillState = { running: false, progress: null, last: { at: new Date().toISOString(), error: true } };
    console.error('achievements backfill failed:', err.message);
  }
});
// Light enough to poll while a backfill runs (no database).
app.get('/admin/api/achievements/backfill', (req, res) => {
  if (requireAdmin(req, res) == null) return;
  res.json(achBackfillState);
});

// ── Career (batch 42) ─────────────────────────────────────────────────────────
// Own career. A valid session makes the identity the account (the deviceId param
// is then used only for the unclaimed-words banner); otherwise it is the guest
// device. Career data is postgres-only; the memory backend returns available:false.
// Batch 44: trophy definitions (single source of truth). The client receives the
// built { id, name, earned_at, progress } list and hardcodes nothing. `have`
// derives the current count for a locked trophy's progress from the career
// payload the stats handlers already assemble.
const TROPHY_DEFS = [
  { id: 'leg_1', name: 'First legendary', need: 1, have: p => p.overview.tiers.LEGENDARY },
  { id: 'leg_10', name: 'Ten legendaries', need: 10, have: p => p.overview.tiers.LEGENDARY },
  { id: 'leg_25', name: 'Twenty-five legendaries', need: 25, have: p => p.overview.tiers.LEGENDARY },
  { id: 'subsec_1', name: 'Sub-second answer', need: 1, have: p => p.vault.subSecond },
  { id: 'subsec_25', name: 'Twenty-five sub-seconds', need: 25, have: p => p.vault.subSecond },
  { id: 'streak_7', name: 'Seven-day streak', need: 7, have: p => p.vault.longestDayStreak },
  { id: 'streak_30', name: 'Thirty-day streak', need: 30, have: p => p.vault.longestDayStreak },
  { id: 'words_1k', name: 'One thousand words', need: 1000, have: p => p.overview.words },
  { id: 'words_10k', name: 'Ten thousand words', need: 10000, have: p => p.overview.words },
  { id: 'unique_100', name: 'One hundred unique words', need: 100, have: p => p.vault.uniqueWords },
  { id: 'daily_perfect', name: 'Perfect daily', need: null, have: p => p.overview.daily.perfect },
  { id: 'daily_top10x10', name: 'Ten top-ten-percent dailies', need: 10, have: p => p.vault.top10Dailies },
];
function buildTrophyList(earnedRows, payload) {
  const earnedMap = new Map((earnedRows || []).map(r => [r.id, r.earned_at]));
  return TROPHY_DEFS.map(d => {
    const earned_at = earnedMap.get(d.id) || null;
    let progress = null;
    // Boolean criteria (need === null, e.g. daily_perfect) carry no fraction.
    if (!earned_at && d.need != null) {
      progress = { have: Math.min(Number(d.have(payload)) || 0, d.need), need: d.need };
    }
    return { id: d.id, name: d.name, earned_at, progress };
  });
}
// Batch 46: the four personalization fields carried on a career payload; all
// null for a guest (device) career.
function acctFields(acct) {
  return {
    avatarAnimal: acct ? (acct.avatarAnimal || null) : null,
    flairTitle: acct ? (acct.flairTitle || null) : null,
    bio: acct ? (acct.bio || null) : null,
    signatureWord: acct ? visibleSignature(acct.signatureWord) : null,
    signatureTier: (acct && visibleSignature(acct.signatureWord)) ? baseWordTier(acct.signatureWord) : null, // batch 81: base grade
  };
}
// Award (idempotent) then assemble the trophy list + legendary wall for a career.
async function trophiesAndWall(identity, payload) {
  const earned = await storage.awardTrophies(identity);
  const legendaries = await storage.legendaryWall(identity);
  return { trophies: buildTrophyList(earned, payload), legendaries, earned };
}
// Batch 92: the Secrets row of the shelf. Present only when the feature is on
// for the VIEWER, and only ever the secrets that account has earned.
// Clients never see a stored trophy id (s01..s21 would tell them how many
// exist). Each earned secret gets a stable opaque key instead.
const secretKey = id => createHmac('sha256', SESSION_SECRET || 'bombparty').update('secret-trophy:' + id).digest('hex').slice(0, 8);
// Batch 97: the Contagious card's small print names who it was caught from.
async function secretShelf(viewerUid, earned, ownerUid) {
  if (!featureOn('secret_trophies', viewerUid)) return {};
  const notes = await recordsRoutes.contagiousNotes(recordsDeps, viewerUid, ownerUid, earned);
  return { secrets: secretTrophies.shelf(earned, secretKey, notes) };
}
// ── Batch 97: history, Nemesis, First Footprint, money tree (see records-routes.js) ──
const recordsRoutes = require('./records-routes');
const recordsDeps = {
  storage, featureOn, readSession, authEnabled, requireAdmin, records, secretTrophies,
  safeName: (n) => (n && isAllowedIdentityText(n) && !removedWords.has(String(n).trim().toLowerCase())) ? String(n) : null,
};
recordsRoutes.install(app, recordsDeps);

app.get('/career/stats', async (req, res) => {
  const sess = readSession(req);
  try {
    if (sess) {
      const acct = await storage.getAccount(sess.uid);
      if (!acct) return res.json({ available: false });
      const payload = await storage.careerStats({ userId: acct.id });
      if (!payload) return res.json({ available: false });
      const deviceId = String(req.query.deviceId || '').trim().slice(0, 64);
      let unclaimedWords = 0;
      if (deviceId) { try { unclaimedWords = (await storage.claimPreview(deviceId)).words; } catch (e) { unclaimedWords = 0; } }
      const { trophies, legendaries, earned } = await trophiesAndWall({ userId: acct.id }, payload);
      return res.json({ available: true, self: true, displayName: acct.displayName, avatarUrl: acct.avatarUrl || null, ...acctFields(acct), unclaimedWords, ...payload, trophies, legendaries, ...(await secretShelf(acct.id, earned, acct.id)), ...(await duelCareerField(req, acct.id)), ...(await recordsRoutes.careerFields(recordsDeps, acct.id, acct.id)) });
    }
    // Guest device career: only unclaimed rows for that device (no account fields).
    const deviceId = String(req.query.deviceId || '').trim().slice(0, 64);
    if (!deviceId) return res.json({ available: false });
    const payload = await storage.careerStats({ deviceId });
    if (!payload) return res.json({ available: false });
    const { trophies, legendaries } = await trophiesAndWall({ deviceId }, payload);
    return res.json({ available: true, self: true, displayName: null, ...acctFields(null), ...payload, trophies, legendaries });
  } catch (err) {
    console.error('GET /career/stats failed:', err.message);
    return res.json({ available: false });
  }
});

// Batch 43: cheap own-rank lookup for the landing card badge (one indexed
// snapshot read, so it can run on every landing load without the full career
// query fan-out). Never exposes another identity's data.
app.get('/career/rank', async (req, res) => {
  if (storage.name !== 'postgres') return res.json({ ranked: false });
  try {
    const sess = readSession(req);
    let key = null;
    if (sess) {
      const acct = await storage.getAccount(sess.uid);
      if (acct) key = 'u:' + acct.id;
    }
    if (!key) {
      const deviceId = String(req.query.deviceId || '').trim().slice(0, 64);
      if (deviceId) key = 'd:' + deviceId;
    }
    if (!key) return res.json({ ranked: false });
    const snap = await storage.getRankSnapshot(key);
    if (!snap || !snap.skill) return res.json({ ranked: false });
    return res.json({ ranked: true, skill: snap.skill, population: snap.population });
  } catch (err) {
    console.error('GET /career/rank failed:', err.message);
    return res.json({ ranked: false });
  }
});

// Batch 49: cheap words + legendaries for the landing career card.
app.get('/career/summary', async (req, res) => {
  if (storage.name !== 'postgres') return res.json({ words: 0, legendaries: 0 });
  try {
    const sess = readSession(req);
    if (sess) {
      const acct = await storage.getAccount(sess.uid);
      if (acct) return res.json(await storage.careerSummary({ userId: acct.id }));
    }
    const deviceId = String(req.query.deviceId || '').trim().slice(0, 64);
    if (!deviceId) return res.json({ words: 0, legendaries: 0 });
    return res.json(await storage.careerSummary({ deviceId }));
  } catch (err) {
    console.error('GET /career/summary failed:', err.message);
    return res.json({ words: 0, legendaries: 0 });
  }
});

// Public career of an account (numeric id). No auth: this is a public page.
app.get('/career/player/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
  if (cleanId(req.params.id) == null) return res.status(404).json({ error: 'not found' }); // batch 85: no account has an id this size
  // Career data is postgres-only; the memory backend has no accounts to serve.
  if (storage.name !== 'postgres') return res.json({ available: false });
  const id = Number(req.params.id);
  try {
    const acct = await storage.getAccount(id);
    if (!acct) return res.status(404).json({ error: 'not found' });
    const payload = await storage.careerStats({ userId: id });
    if (!payload) return res.json({ available: false });
    const { trophies, legendaries, earned } = await trophiesAndWall({ userId: id }, payload);
    const viewer = authEnabled() ? readSession(req) : null; // batch 92
    // Batch 80: earned achievements are public (earned ones only, never progress).
    let earnedAchievements = { total: achievements.CATALOGUE.length, categories: achievements.CATEGORIES, earned: [] };
    try {
      // Never let a slow achievements read hold the profile page up.
      const rows = await Promise.race([storage.achEarned(id), new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 1500))]);
      earnedAchievements = achievements.publicView(rows);
    } catch (e) { console.error('achievements read failed:', e.message); }
    return res.json({ available: true, self: false, displayName: acct.displayName, avatarUrl: acct.avatarUrl || null, ...acctFields(acct), ...payload, trophies, legendaries, achievements: earnedAchievements, ...(await secretShelf(viewer ? viewer.uid : null, earned, id)), ...(await duelCareerField(req, id)), ...(await recordsRoutes.careerFields(recordsDeps, viewer ? Number(viewer.uid) : null, id)) });
  } catch (err) {
    console.error('GET /career/player failed:', err.message);
    return res.json({ available: false });
  }
});

// Serve the SPA for a public career URL; the client opens the career screen for
// that account on boot. Numeric ids only; placed before the /:code catch-all.
app.get('/player/:id', async (req, res, next) => {
  if (/^\d+$/.test(req.params.id)) {
    // Batch 82: the preview names the player unless the account is locked or hidden.
    const acct = req.params.id.length <= 15 ? await previewAccount(Number(req.params.id)) : null;
    sendPage(req, res, site.playerMeta(req.params.id, acct));
  } else {
    next();
  }
});

// Batch 47: own-career deep link. The client opens the own career on boot.
app.get('/career', (req, res) => {
  sendPage(req, res, site.careerMeta()); // batch 82
});

// ── Batch 49: landing pulse ───────────────────────────────────────────────────
// Cosmetic landing feed: plays today, sabotage queue size, and 12 turns of real
// prompt/word/tier data for the arena vignette. No identity, no auth. The turns
// and playsToday are recomputed at most once per minute (queue stays live).
// Batch 49b: the vignette is a turn machine, so we ship 12 individual turns. Each
// answer word REALLY contains its prompt (asserted); word:null marks a timeout
// turn (~3 of 12), and a prompt that cannot yield a valid word degrades to one.
// Tier diet (batch 49c/f): the homepage should look like normal play, not a
// highlight reel. Per 12-turn payload: LEGENDARY is excluded outright (hard-
// skipped, never accepted, never a fallback), so zero legendary words is
// guaranteed by construction. EPIC is allowed (batch 49f) but treated as
// "above UNCOMMON" like RARE - at most 2 words above UNCOMMON, at most 1 of
// them RARE - so epics stay an occasional spice, not the norm. Because ~half of
// random dictionary words containing a short prompt are LEGENDARY, the per-slot
// retry budget is generous (not 5) so answer slots reliably find an in-diet word
// instead of starving into timeouts; the budget is the soft cap a fallback may
// break (and log).
const VG_TIER_RANK = { COMMON: 0, UNCOMMON: 1, RARE: 2, EPIC: 3 };
const VG_PICK_TRIES = 40;
function buildVignette() {
  const used = new Set();
  const turns = [];
  const promptPool = [...playablePrompts[2], ...playablePrompts[3]];
  if (!promptPool.length) return turns;
  const TURN_COUNT = 12;
  // Pick 3 distinct timeout turns up front so every 12-turn cycle explodes at
  // least once (and never all at once).
  const timeoutIdx = new Set();
  while (timeoutIdx.size < 3) timeoutIdx.add((Math.random() * TURN_COUNT) | 0);
  const pick = () => promptPool[(Math.random() * promptPool.length) | 0];
  // Batch 49e: a prompt worth showing has at least one non-legendary answer, so
  // the vignette never displays a string whose only answers are legendary.
  // Returns a prompt.
  const pickSolvablePrompt = () => {
    for (let tries = 0; tries < VG_PICK_TRIES; tries++) {
      const p = pick();
      const cand = exampleWordFor(p, used);
      if (!cand || cand.length > 14 || !cand.includes(p)) continue;
      if (getWordTier(cand) !== 'LEGENDARY') return p;
    }
    return pick();
  };
  let aboveCount = 0, rareCount = 0; // per-payload tier budget
  for (let i = 0; i < TURN_COUNT; i++) {
    if (timeoutIdx.has(i)) { turns.push({ prompt: pickSolvablePrompt().toUpperCase(), word: null, tier: null }); continue; }
    // Re-pick the prompt each try: obscure prompts (only obscure words contain
    // them) fall away naturally, so answer slots settle on prompts that have
    // common words, like normal play, instead of starving into extra timeouts.
    let w = null, wTier = null, wPrompt = null;
    let fb = null, fbTier = null, fbPrompt = null; // lowest-tier non-legendary fallback
    for (let tries = 0; tries < VG_PICK_TRIES; tries++) {
      const p = pick();
      const cand = exampleWordFor(p, used);
      if (!cand || cand.length > 14 || !cand.includes(p) || used.has(cand)) continue;
      const ct = getWordTier(cand);
      if (ct === 'LEGENDARY') continue; // legendary excluded entirely
      if (fb === null || VG_TIER_RANK[ct] < VG_TIER_RANK[fbTier]) { fb = cand; fbTier = ct; fbPrompt = p; }
      // COMMON/UNCOMMON always fit; RARE and EPIC only within the above-uncommon
      // budget (at most 2 above, at most 1 of them RARE), so they stay occasional.
      const above = ct === 'RARE' || ct === 'EPIC';
      const inDiet = !above || (aboveCount < 2 && (ct !== 'RARE' || rareCount < 1));
      if (inDiet) { w = cand; wTier = ct; wPrompt = p; break; }
    }
    if (!w && fb) { // the above-uncommon budget was unmet: take the fallback and log
      w = fb; wTier = fbTier; wPrompt = fbPrompt;
      console.warn('[pulse] tier diet: above-uncommon budget exceeded, using "' + w + '" for "' + wPrompt + '"');
    }
    if (!w) { turns.push({ prompt: pickSolvablePrompt().toUpperCase(), word: null, tier: null }); continue; }
    used.add(w);
    if (wTier === 'RARE' || wTier === 'EPIC') { aboveCount++; if (wTier === 'RARE') rareCount++; }
    turns.push({ prompt: wPrompt.toUpperCase(), word: w, tier: wTier });
  }
  return turns;
}
let pulseCache = { minute: null, playsToday: 0, turns: [] };
app.get('/landing/pulse', async (req, res) => {
  const minute = Math.floor(Date.now() / 60000);
  if (pulseCache.minute !== minute) {
    let playsToday = 0;
    try { playsToday = await storage.getDailyPlayCount(ensureDaily().int); } catch (e) { playsToday = 0; }
    pulseCache = { minute, playsToday, turns: buildVignette() };
  }
  res.json({ playsToday: pulseCache.playsToday, queue: sabotageQueue.length, turns: pulseCache.turns });
});

// Shareable room URLs: serve the app for any /<CODE> path (4 uppercase letters).
// The client reads the path and auto-joins that room. Other paths fall through.
app.get('/:code', (req, res, next) => {
  // Batch 85: a lowercase or mixed-case room link goes to the real (uppercase) one.
  if (/^[A-Za-z]{4}$/.test(req.params.code) && req.params.code !== req.params.code.toUpperCase()) {
    const q = req.originalUrl.indexOf('?');
    return res.redirect(302, '/' + req.params.code.toUpperCase() + (q === -1 ? '' : req.originalUrl.slice(q)));
  }
  if (/^[A-Z]{4}$/.test(req.params.code)) {
    // Batch 82: the preview shows mode and player count only (no names, and not
    // whether the room is private). Hidden match rooms get the generic card.
    const room = rooms[req.params.code];
    const live = room && !room.hidden && room.players.length
      ? { mode: room.settings.mode, players: room.players.length, playing: !!(room.game && room.game.started) } : null;
    // Batch 98: with link_facts on, seats taken and one notable line (public rooms only).
    const viewer = reqUid(req);
    if (live && featureOn('link_facts', viewer)) {
      return roomFacts(room, viewer).then(facts => sendPage(req, res, site.roomMeta(req.params.code, live, facts)))
        .catch(() => sendPage(req, res, site.roomMeta(req.params.code, live)));
    }
    sendPage(req, res, site.roomMeta(req.params.code, live));
  } else {
    next();
  }
});

// Dictionary summary
console.log(
  `Dictionary loaded: ${validWords.size} words. ` +
  `Playable prompts: 2-letter=${playablePrompts[2].length}, ` +
  `3-letter=${playablePrompts[3].length}, ` +
  `4-letter=${playablePrompts[4].length}.`
);

ensureDaily(); // build today's daily sequence up front
// Batch 96 (review): with a database, scoring waits only for one quick read of
// the day switches. Both off (and BP_LIVE_RARITY unset): released at once, as
// before. Living rarity on today: held until today's table is loaded (start()).
// Family tiers alone needs nothing more than the read. A failed or slow read
// keeps the hold until the full boot step below (capped per request as before).
if (storage.name === 'postgres' && liveRarity.isReady()) { // (BP_LIVE_RARITY on already holds until start())
  liveRarity.expectStart();
  daySwitch.load({ getDaySwitches: () => within(storage.getDaySwitches(), 1500).catch(err => { if (err && err.code === '42P01') return []; throw err; }) }, { tries: 1 }) // 42P01: first boot, no table yet
    .then((ok) => { if (ok && !liveRarity.enabled()) liveRarity.markReady(); })
    .catch(() => {});
}

// Persistence boot: run migrations (pg) and print exactly one status line;
// these lines are the deploy-logs verification signal. A failed init is loud
// but non-fatal: the game keeps running, inserts fail-and-log individually.
storage.init().then(async () => {
  if (storage.name === 'postgres') {
    const c = await storage.counts();
    console.log(`persistence: postgres, word_events: ${c.wordEvents}, daily_runs: ${c.dailyRuns}`);
    // Batch 57: idempotent cleanup of signature words that are no longer playable.
    const cleared = await storage.clearSignatureWords([...removedWords]);
    console.log(`signature words cleared: ${cleared}`);
    await loadFeatureFlags(); // batch 90
    if (!(await daySwitch.load(storage))) console.error('DAY SWITCHES NOT LOADED: family tiers and living rarity play as off until a restart reads them'); // batch 96
    // Batch 97: the one-off records backfill (paced, resumable) and the daily
    // gold check, both off the request path, a little after boot.
    {
      const delay = Number(process.env.BP_RECORDS_DELAY_MS) || 2 * 60 * 1000;
      const t = setTimeout(() => { records.runBackfill().then(() => records.runGold()).catch(() => {}); }, delay);
      if (t.unref) t.unref();
      const g = setInterval(() => { records.runGold().catch(() => {}); }, 60 * 60 * 1000);
      if (g.unref) g.unref();
    }
    // Batch 76: re-apply the admin's word decisions on top of the dictionary files.
    try {
      const overrides = await storage.getWordOverrides();
      let n = 0;
      dictionary.setFamilyBatching(true); // batch 96 review: one family rebuild after all stored decisions
      try { for (const o of overrides) if ((o.action === 'add' || o.action === 'remove') && applyWordOverride(o.word, o.action, o.tier)) n++; }
      finally { dictionary.setFamilyBatching(false); }
      console.log(`word decisions applied: ${n}`);
    } catch (err) {
      console.error('word decisions not applied:', err.message); // never blocks the rest of boot
    }
    nuke.init().catch(err => console.error('nuke init failed:', err && err.message)); // batch 91: not awaited, nothing waits on it
    pilot.init(); // batch 99: not awaited, never throws
    discordRoles.start(); // batch 113: registers the role metadata once, then syncs every 6 hours
    startRankScheduler();
    liveRarity.start(storage).catch(err => { liveRarity.markReady(); console.error('living rarity: start failed:', err.message); }); // batch 81
  } else {
    console.log('persistence: disabled (no DATABASE_URL)');
    nuke.init().catch(err => console.error('nuke init failed:', err && err.message)); // batch 91
    pilot.init(); // batch 99
    liveRarity.markReady(); // batch 81: no database, living rarity is off
  }
}).catch(err => {
  liveRarity.markReady(); // batch 81: no stored table can be read, base grades
  console.error('persistence init failed (continuing without durable writes):', err.message);
});

// ── Rank snapshot scheduler (batch 43) ────────────────────────────────────────
// The first background job in this codebase; kept small and boring. A rebuild
// fires ~30s after boot when the last one is missing or older than 20 hours, and
// a 30-minute interval catches the UTC-date rollover so the nightly refresh lands
// within 30 minutes of midnight. A module-level guard prevents overlapping runs.
let rankRebuildRunning = false;
async function runRankRebuild(trigger) {
  if (rankRebuildRunning) { console.log(`rank snapshot: skipped (${trigger}), a rebuild is already running`); return; }
  rankRebuildRunning = true;
  const t0 = Date.now();
  try {
    const res = await storage.rebuildRankSnapshots();
    console.log(`rank snapshot: rebuilt, population ${res ? res.population : 0}, took ${Date.now() - t0}ms`);
  } catch (err) {
    console.error(`rank snapshot: rebuild failed (${trigger}):`, err.message);
  } finally {
    rankRebuildRunning = false;
  }
}
function startRankScheduler() {
  const utcDateStr = (d) => d.toISOString().slice(0, 10);
  // Boot-staleness: rebuild if never run or the last run is older than 20 hours.
  setTimeout(async () => {
    try {
      const meta = await storage.getSnapshotMeta('last_rebuild');
      const stale = !meta || !meta.at || (Date.now() - new Date(meta.at).getTime()) > 20 * 60 * 60 * 1000;
      if (stale) runRankRebuild('boot-staleness');
    } catch (err) {
      console.error('rank snapshot: boot check failed:', err.message);
    }
  }, 30 * 1000);
  // Rollover: every 30 minutes, rebuild once the UTC date has advanced past the
  // last rebuild's UTC date (lands the nightly refresh within 30 min of midnight).
  setInterval(async () => {
    try {
      const meta = await storage.getSnapshotMeta('last_rebuild');
      const lastDate = meta && meta.at ? utcDateStr(new Date(meta.at)) : null;
      if (lastDate !== utcDateStr(new Date())) runRankRebuild('utc-rollover');
    } catch (err) {
      console.error('rank snapshot: rollover check failed:', err.message);
    }
  }, 30 * 60 * 1000);
}

const rooms = {};
// Batch 63: signed-in presence, uid -> Set of socket ids. Only used to mark
// recent co-players online and to deliver room invites; never broadcast.
const onlineUsers = new Map();
function presenceAdd(uid, sid) { if (uid == null) return; let set = onlineUsers.get(uid); if (!set) onlineUsers.set(uid, set = new Set()); set.add(sid); }
function presenceRemove(uid, sid) { if (uid == null) return; const set = onlineUsers.get(uid); if (!set) return; set.delete(sid); if (!set.size) onlineUsers.delete(uid); }
const INVITE_RATE_MAX = 6;            // invites per window, per socket
const INVITE_RATE_WINDOW_MS = 60000;
const INVITE_REPEAT_MS = 30000;       // same target again only after this
const INVITE_INBOX_MAX = 6;           // invites one account can RECEIVE per window, from everyone
const inviteLog = new Map();          // sender uid -> [{ to, at }] (shared by all their tabs)
const inviteInbox = new Map();        // target uid -> [at]
setInterval(() => { // drop stale invite bookkeeping so the maps never grow without bound
  const now = Date.now();
  for (const [k, v] of inviteLog) { const f = v.filter(e => now - e.at < INVITE_RATE_WINDOW_MS); if (f.length) inviteLog.set(k, f); else inviteLog.delete(k); }
  for (const [k, v] of dmRate) { const f = v.filter(t => now - t < DM_RATE_WINDOW_MS); if (f.length) dmRate.set(k, f); else dmRate.delete(k); }
  for (const [k, at] of dmTypingAt) if (now - at > 60000) dmTypingAt.delete(k); // batch 84
  for (const [k, v] of dmListLog) { const f = v.filter(t => now - t < DM_LIST_WINDOW_MS); if (f.length) dmListLog.set(k, f); else dmListLog.delete(k); }
  for (const [k, t] of friendNudgeAt) if (now - t > FRIEND_NUDGE_COOLDOWN_MS) friendNudgeAt.delete(k);
  for (const [k, v] of offlineToggleLog) { const f = v.filter(t => now - t < 60000); if (f.length) offlineToggleLog.set(k, f); else offlineToggleLog.delete(k); }
  for (const [k, v] of blockLog) { const f = v.filter(t => now - t < 60000); if (f.length) blockLog.set(k, f); else blockLog.delete(k); }
  for (const [k, v] of friendReqLog) { const f = v.filter(t => now - t < FRIEND_REQ_WINDOW_MS); if (f.length) friendReqLog.set(k, f); else friendReqLog.delete(k); }
  for (const [k, v] of inviteInbox) { const f = v.filter(t => now - t < INVITE_RATE_WINDOW_MS); if (f.length) inviteInbox.set(k, f); else inviteInbox.delete(k); }
}, 60000).unref();

const DEFAULT_SETTINGS = { timerDuration: 10, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: true, overtimeStart: 20, stringPersistence: true, mode: 'classic' };
const GAME_MODES = ['classic', 'scramble', 'sabotage']; // game objects carry the mode
const ROOM_MODES = ['classic', 'scramble'];             // modes a room can be created/set to
// Sabotage's entire config surface: server-owned, players configure nothing.
const SABOTAGE_SETTINGS = { timerDuration: 10, startingLives: 3, stringLength: 3, longWordBonus: true, overtime: false, overtimeStart: 20, stringPersistence: false, mode: 'sabotage' };
const READY_WINDOW_MS = 30000; // both players must ready within this window or the match aborts
const CHAT_MAX_CHARS = 300;        // batch 57: per-message cap (truncate, never reject)
const CHAT_RATE_MAX = 6;           // batch 57: messages allowed per window, per socket
const CHAT_RATE_WINDOW_MS = 5000;
const GRACE_MS = Number(process.env.BP_GRACE_MS) || 30000; // a disconnected seat is held (reconnectable) this long before removal (env-overridable for tests)

// ── AFK skip (batch 52) ──────────────────────────────────────────────────────
// A player who lets the fuse burn out on consecutive turns without any input is
// idle and holds the room hostage (each of their turns costs a full fuse). We
// escalate on CONSECUTIVE full-fuse timeouts, reset by ANY submission (a wrong
// word is still presence): after AFK_SOFT_TIMEOUTS their next fuse is shortened
// to AFK_SHORT_FUSE_MS, and at AFK_RETIRE_TIMEOUTS they are auto-retired through
// the normal elimination path with reason "away". Timeouts that happen while a
// seat is held in reconnect grace (batch 37) still count: grace protects the
// seat, not the room's time. Scramble handles idleness via its shared timer and
// only relabels a 3-miss streak "away" (no retire).
const AFK_SOFT_TIMEOUTS = 2;      // consecutive timeouts before the fuse shortens
const AFK_RETIRE_TIMEOUTS = 3;    // consecutive timeouts before auto-retire ("away")
const AFK_SHORT_FUSE_MS = 4000;   // the shortened fuse for a flagged-idle turn

// ── Scramble mode (simultaneous rounds) ──────────────────────────────────────
// Everyone faces one shared string per round with hidden inputs; the first
// valid claim of a word locks it out for the rest of the game. At the horn the
// round reveals and non-submitters (or, on an all-submit round, the single
// lowest scorer) lose a life. These rounds ARE the cycle, so overtime shrinks
// the timer per ROUND past the threshold, not per turn-rotation cycle.
// The reveal window varies with the round's drama: a full window when there is
// a stage-2 loser sequence (all-submit round with a lowest-word loss), a short
// one otherwise (non-submitter losses already exploded at the horn, nothing to
// wait for). The client stays fully server-paced by the next round_start.
const SCRAMBLE_REVEAL_FULL_MS = 6500;  // flips, beat, loser heat-tremble-detonate
const SCRAMBLE_REVEAL_SHORT_MS = 3500; // flips + settle only
const SCRAMBLE_EARLY_HORN_MS = 1200; // beat after the last lock so it registers, then resolve
// A never-mutated empty set: lets isValidWord run its contains/dictionary/length
// checks without its used-word check, so scramble can report 'already claimed'
// as a distinct reason for a claimed word.
const EMPTY_USED = new Set();

// ── Bonus tuning ────────────────────────────────────────────────────────────
// Lower ALPHABET_GOAL (e.g. 5) temporarily to make the alphabet bonus easy to
// trigger while testing, then set back to 26.
const ALPHABET_GOAL = 26;     // distinct letters needed to complete the alphabet
const LONG_WORD_LENGTH = 12;  // word length that lights one bonus letter (host-toggleable)

// ── Overtime convergence (Feature 4, cycle-based) ────────────────────────────
// After the host-configured start round, the timer decays 0.5s per CYCLE,
// where a cycle is one turn for every player alive when the cycle began
// (eliminations shrink the next cycle). Prompt length never changes. The start
// round is a per-room setting (settings.overtimeStart); to test quickly, the
// host can simply type a low number in the pre-game panel.
const OVERTIME_MIN_TIMER = 5;     // timer never drops below this many seconds

function generateCode() {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * 26)]).join('');
  } while (rooms[code]);
  return code;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, Number(val) || min));
}

// Batch 77: a player's device id is a secret (it rebinds a dropped seat and
// claims guest history), so it never leaves the server. Guests keep the same
// lobby avatar because the animal the client used to derive from the device id
// is now worked out here with the same hash.
const ROOM_ANIMALS = ['cat', 'dog', 'frog', 'meerkat', 'redpanda', 'rabbit', 'bear', 'polarbear', 'koala', 'tiger', 'deer', 'pig', 'duck', 'mouse', 'chick', 'whale', 'axolotl', 'frenchie', 'bat', 'elephant'];
function guestAnimal(key) {
  const str = String(key || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return ROOM_ANIMALS[(h >>> 0) % 20];
}
function roomPlayer(p) {
  const { deviceId, lobbyGraceTimer, ...rest } = p; // the timer handle is server-only
  if (!rest.avatarAnimal && rest.userId == null && deviceId) rest.avatarAnimal = guestAnimal(deviceId);
  return rest;
}
function getRoomState(code) {
  const room = rooms[code];
  return { players: room.players.map(roomPlayer), hostId: room.hostId, settings: room.settings,
    quickplay: !!room.quickplay, qpEndsAt: room.qpEndsAt || null, // batch 59
    gamesPlayed: room.gamesPlayed || 0 }; // batch 85: Quick Play says "Game starts" before the first game
}

function broadcastRoom(code) {
  io.to(code).emit('room_updated', getRoomState(code));
}

// ── Public lobby list ────────────────────────────────────────────────────────
// A lightweight snapshot of joinable public rooms for clients sitting on the
// landing page (the 'lobby' socket channel). Private rooms and empty rooms are
// omitted. Waiting rooms sort ahead of in-progress ones, then by player count.
function publicLobbyList() {
  const list = [];
  for (const [code, room] of Object.entries(rooms)) {
    // Private rooms are already excluded by !room.isPublic; hidden sabotage
    // match rooms are excluded explicitly too (they are also isPublic:false).
    if (room.hidden || !room.isPublic || !room.players.length) continue;
    if (!room.players.some(p => !p.disconnectedAt)) continue; // batch 85: nobody connected (seats held in grace only)
    const host = room.players.find(p => p.id === room.hostId);
    list.push({
      code,
      hostName: host ? host.name : '?',
      playerCount: room.players.length,
      inProgress: !!(room.game && room.game.started),
      round: (room.game && room.game.started) ? (room.game.round || 1) : 0, // batch 49 public-rooms line
      quickplay: !!room.quickplay, // batch 59

      settings: {
        timerDuration: room.settings.timerDuration,
        startingLives: room.settings.startingLives,
        stringLength: room.settings.stringLength,
        mode: room.settings.mode, // batch 28 badges rooms by mode
      },
    });
  }
  list.sort((a, b) =>
    (a.inProgress - b.inProgress) ||
    (b.playerCount - a.playerCount) ||
    a.code.localeCompare(b.code));
  return list;
}

// ── Quick Play (batch 59) ────────────────────────────────────────────────────
// One button that puts a player into a game. With few players online at once,
// the rule is to CONCENTRATE them: Quick Play always routes to the fullest
// public Quick Play room of that mode that still has space, and only opens a new
// room when none exists. Quick Play rooms seat everyone automatically, start
// themselves once 2+ are seated, and rematch on their own after each game.
const QP_MAX_PLAYERS = 8;
const ROOM_MAX_PLAYERS = 16; // batch 85: everyone in a normal room, seated or watching
// Batch 85: a seated lobby player (or the host) whose socket drops between games
// keeps the seat this long, so a network blip does not cost the seat or the host role.
const LOBBY_GRACE_MS = Number(process.env.BP_LOBBY_GRACE_MS) || 10000;
// Batch 85: the host is always someone who is connected when anyone is:
// a connected seated player first, then any connected player.
function pickHost(room) {
  return room.players.find(p => p.inGame && !p.disconnectedAt)
    || room.players.find(p => !p.disconnectedAt)
    || room.players[0];
}
// Batch 111: a host who leaves the playing section hands the room to someone
// still playing. Only between games: mid-game seats are fixed and the host keeps the room.
function hostFollowsSeats(room) {
  if (!room || (room.game && room.game.started)) return;
  const host = room.players.find(p => p.id === room.hostId);
  if (host && host.inGame && !host.disconnectedAt) return;
  const next = room.players.find(p => p.inGame && !p.disconnectedAt);
  if (next && next.id !== room.hostId) room.hostId = next.id;
}
// Batch 85: one seat per person per room. Signed-in players are matched by
// account, guests by device id. Returns the other seated entry, if any.
function otherSeatOf(room, player) {
  return room.players.find(p => p !== player && p.inGame && (
    player.userId != null ? p.userId === player.userId
      : (p.userId == null && !!player.deviceId && p.deviceId === player.deviceId))) || null;
}
// Batch 85: a lobby seat's grace ran out with no rejoin: remove it for real.
function expireLobbyGrace(code, socketId) {
  const room = rooms[code];
  const rp = room && room.players.find(p => p.id === socketId);
  if (!rp || !rp.lobbyGraceTimer) return; // rebound or already gone
  rp.lobbyGraceTimer = null;
  finalizeRemoval(code, socketId);
}
// Batch 85: rebind a lobby seat held in grace to the returning socket.
function rebindLobbySeat(code, rp, socket) {
  const room = rooms[code];
  const oldId = rp.id;
  clearTimeout(rp.lobbyGraceTimer); rp.lobbyGraceTimer = null;
  rp.disconnectedAt = null;
  rp.id = socket.id;
  rp.userId = socket.data.uid ?? null;
  if (room.hostId === oldId) room.hostId = socket.id;
  socket.join(code);
  socket.data.roomCode = code;
  socket.data.name = rp.name; // the seat's name wins, as in a mid-game rebind
  for (const m of room.chatLog || []) if (m.playerId === oldId) m.playerId = socket.id;
  socket.emit('room_joined', { code, socketId: socket.id, mode: room.settings.mode, quickplay: !!room.quickplay });
  touch(code);
  broadcastRoom(code);
  sendChatHistory(socket, room, rp.deviceId);
  qpSync(code, { joined: true });
  broadcastLobby();
  console.log(`${rp.name} reconnected to room ${code} (lobby seat)`);
}
// Env overrides exist only so the automated tests can run these flows in seconds.
const QP_COUNTDOWN_MS = Math.max(0, Number(process.env.BP_QP_COUNTDOWN_MS) || 0) || 10000;   // seated >= 2 and idle -> start in 10s
const QP_JOIN_EXTEND_MS = Math.max(0, Number(process.env.BP_QP_EXTEND_MS) || 0) || 5000;     // someone sits down late -> at least 5s left
const QP_REMATCH_MS = Math.max(0, Number(process.env.BP_QP_REMATCH_MS) || 0) || 12000;       // after game over: results, then reseat everyone
function qpPick(mode) {
  let best = null;
  for (const [code, room] of Object.entries(rooms)) {
    if (!room.quickplay || room.hidden || !room.isPublic || room.settings.mode !== mode) continue;
    if (room.players.length >= QP_MAX_PLAYERS) continue;
    const live = room.players.filter(p => !p.disconnectedAt).length;
    if (live === 0) continue; // only ghosts left: never send a real player there
    const idle = !(room.game && room.game.started);
    // Fullest first; among equals prefer a room that is not mid-game.
    if (!best || live > best.n || (live === best.n && idle && !best.idle)) {
      best = { code, n: live, idle };
    }
  }
  return best ? best.code : null;
}
function qpClearCountdown(room) {
  if (room.qpTimer) { clearTimeout(room.qpTimer); room.qpTimer = null; }
  room.qpEndsAt = null;
}
// Called whenever seating or game state may have changed in a Quick Play room.
function qpSync(code, { joined = false } = {}) {
  const room = rooms[code];
  if (!room || !room.quickplay) return;
  const running = !!(room.game && room.game.started);
  const seated = room.players.filter(p => p.inGame && !p.disconnectedAt).length;
  if (running || seated < 2 || room.qpRematchTimer) {
    if (room.qpEndsAt) { qpClearCountdown(room); io.to(code).emit('qp_countdown', { endsAt: null }); }
    return;
  }
  const now = Date.now();
  if (room.qpEndsAt) {
    if (!joined || room.qpEndsAt - now >= QP_JOIN_EXTEND_MS) return;
    clearTimeout(room.qpTimer);
    room.qpEndsAt = now + QP_JOIN_EXTEND_MS;
  } else {
    room.qpEndsAt = now + QP_COUNTDOWN_MS;
  }
  room.qpTimer = setTimeout(() => {
    const r = rooms[code];
    if (!r) return;
    r.qpTimer = null; r.qpEndsAt = null;
    if (r.game && r.game.started) return;
    if (r.players.filter(p => p.inGame && !p.disconnectedAt).length < 2) { io.to(code).emit('qp_countdown', { endsAt: null }); return; }
    beginGame(code);
  }, room.qpEndsAt - now);
  io.to(code).emit('qp_countdown', { endsAt: room.qpEndsAt });
}
// After a Quick Play game ends: leave time for the results, then seat everyone
// still in the room and run the normal countdown.
function qpScheduleRematch(code) {
  const room = rooms[code];
  if (!room || !room.quickplay) return;
  qpClearCountdown(room);
  if (room.qpRematchTimer) clearTimeout(room.qpRematchTimer);
  room.qpRematchTimer = setTimeout(() => {
    const r = rooms[code];
    if (!r) return;
    r.qpRematchTimer = null;
    // Reseat everyone present, except seats retired for being AFK last game:
    // an idle tab should not keep costing the table fuses (or loop games with
    // another idle tab). They can take a seat again themselves.
    const skip = r.qpAfk || new Set();
    // Batch 85: one seat per person. Whoever just played keeps their seat; among
    // the rest the newest connection goes first (an older one may be dead and not yet noticed).
    const had = new Set(r.players.filter(p => p.inGame).map(p => p.id));
    for (const p of r.players) p.inGame = false;
    const order = [...r.players.filter(p => had.has(p.id)), ...r.players.filter(p => !had.has(p.id)).reverse()];
    for (const p of order) p.inGame = !p.disconnectedAt && !skip.has(p.id) && !otherSeatOf(r, p);
    r.qpAfk = null;
    broadcastRoom(code);
    qpSync(code);
  }, QP_REMATCH_MS);
}

function broadcastLobby() {
  io.to('lobby').emit('lobby_update', publicLobbyList());
}

// Mark a room as recently active so the idle sweep leaves it alone.
function touch(code) {
  if (rooms[code]) rooms[code].lastActivity = Date.now();
}

// Remove a player (by socket id) from a room, mirroring disconnect cleanup:
// pull them from a running game (turn handoff or end), drop their seat, transfer
// host if needed, and delete the room if it becomes empty. Returns true if the
// room still exists afterward. Does NOT broadcast; the caller decides.
function removePlayerFromRoom(code, socketId) {
  const room = rooms[code];
  if (!room) return false;
  const wasHost = room.hostId === socketId;

  // Remove from a running game so the rotation never targets a ghost.
  const game = room.game;
  if (game && game.started && game.mode === 'scramble') {
    // No rotation to repair. Drop the player and any pending submission; their
    // claimed word stays claimed in usedWords (a claim is permanent). If this
    // leaves 1 or 0 alive, end now (clearTurnTimer inside endGame cancels the
    // pending round/reveal timeout). A departure during 'reveal' just drops
    // them before the pending advance starts the next round.
    const gi = game.players.findIndex(p => p.id === socketId);
    if (gi !== -1) {
      (game.departed || (game.departed = [])).push(game.players[gi]); // batch 85: kept for the results
      game.players.splice(gi, 1);
      game.roundSubs.delete(socketId);
      const alive = game.players.filter(p => p.lives > 0);
      if (alive.length <= 1) endGame(code, alive[0] || null);
    }
  } else if (game && game.started) {
    const gi = game.players.findIndex(p => p.id === socketId);
    if (gi !== -1) {
      const wasCurrent = gi === game.currentIndex;
      const gone = game.players[gi];
      (game.departed || (game.departed = [])).push(gone); // batch 85: kept for the results
      game.players.splice(gi, 1);
      if (gi < game.currentIndex) game.currentIndex--;
      if (game.haunt) haunting.left(game, gone); // batch 100: their choice closes; a pick waiting on their turn goes back

      const alive = game.players.filter(p => p.lives > 0);
      // Batch 100: a co-op table plays on while anyone is left (even alone); it ends when nobody is.
      if (game.coop ? alive.length === 0 : alive.length <= 1) {
        endGame(code, game.coop ? null : (alive[0] || null));
      } else if (wasCurrent) {
        const n = game.players.length;
        game.currentIndex = nextAliveIndex(game, (gi - 1 + n) % n);
        startTurn(code);
      }
    }
  }

  for (const p of room.players) if (p.id === socketId && p.lobbyGraceTimer) { clearTimeout(p.lobbyGraceTimer); p.lobbyGraceTimer = null; } // batch 85
  room.players = room.players.filter(p => p.id !== socketId);
  if (room.players.length === 0) {
    if (room.game) clearTurnTimer(room.game);
    if (room.game && room.game.haunt) haunting.end(room.game); // batch 100
    qpClearCountdown(room); if (room.qpRematchTimer) clearTimeout(room.qpRematchTimer); // batch 59
    delete rooms[code];
    console.log(`Room ${code} closed (empty)`);
    return false;
  }
  if (wasHost) {
    const next = pickHost(room); // batch 85: never a disconnected seat while someone is connected
    room.hostId = next.id;
    console.log(`Host transferred in room ${code} to ${next.name}`);
  }
  return true;
}

// The post-pendingMatch body of the disconnect handler, shared verbatim by an
// immediate removal (lobby member / spectator) and a grace expiry, so the two
// paths are identical: splice + endgame checks + host handoff + empty close,
// then the broadcasts.
function finalizeRemoval(code, socketId) {
  const wasSabotage = code && rooms[code] && rooms[code].game && rooms[code].game.mode === 'sabotage';
  if (code && rooms[code]) {
    const stillExists = removePlayerFromRoom(code, socketId);
    if (stillExists) { broadcastRoom(code); qpSync(code); }
    broadcastLobby(); // player count changed, or the room closed
  }
  if (wasSabotage) broadcastSabotageOnline();
}

// Grace window elapsed with no rebind: run the original removal. Defensive - a
// timer that fires after the game ended, after a rebind, or into a different
// game is a no-op.
function expireGrace(code, socketId, gameId) {
  const room = rooms[code];
  if (!room || !room.game || room.game.gameId !== gameId) return; // game ended / replaced
  const seat = room.game.players.find(p => p.id === socketId);
  if (!seat || !seat.disconnectedAt) return; // rebound (id changed) or already gone
  finalizeRemoval(code, socketId);
  console.log(`grace expired: removed ${socketId} from ${code}`);
}

// The full in-game snapshot a rebinding player needs to reconstruct its view.
// One shape for all modes; fields the mode does not use are null / []. Scramble
// NEVER exposes a word, points, or tier (secrecy is a hard correctness rule):
// only the set of submitter ids.
// Batch 47: the client-facing player shape for the arena (adds identity so seats
// can render avatars). Scramble secrecy is unaffected - no word/points/tier here.
function clientPlayer(p) {
  return {
    id: p.id, name: p.name, lives: p.lives, accountId: p.userId ?? null,
    avatarUrl: p.avatarUrl || null, avatarAnimal: p.avatarAnimal || null,
  };
}
function buildRejoinState(game, seat) {
  const mode = game.mode;
  const players = game.players.map(clientPlayer);
  const eliminatedIds = game.players.filter(p => p.lives <= 0).map(p => p.id);
  const effTimer = game.effTimer || game.settings.timerDuration;
  const state = {
    mode,
    round: game.round,
    players,
    eliminatedIds,
    myAlphabet: mode === 'sabotage' ? [] : [...seat.alphabet], // sabotage strip is restriction-only
    overtime: { active: !!game.overtimeActive, timer: effTimer },
    // classic / sabotage fields
    currentId: null,
    prompt: null,
    remainingMs: null,
    disabledLetters: [],
    // scramble fields
    phase: null,
    submittedIds: null,
    iSubmitted: null,
  };
  if (mode === 'scramble') {
    const elapsed = Date.now() - (game.roundStartedAt || Date.now());
    state.phase = game.phase;
    state.prompt = game.prompt; // the prompt is public; only submissions are secret
    state.remainingMs = Math.max(0, effTimer * 1000 - elapsed);
    state.submittedIds = [...game.roundSubs.keys()];
    state.iSubmitted = game.roundSubs.has(seat.id);
  } else {
    const current = game.players[game.currentIndex];
    const elapsed = Date.now() - (game.turnStartedAt || Date.now());
    state.currentId = current ? current.id : null;
    state.prompt = game.prompt;
    state.remainingMs = Math.max(0, effTimer * 1000 - elapsed);
    state.disabledLetters = mode === 'sabotage' ? [...(game.currentRestriction || [])].sort() : [];
  }
  // Batch 85: the words played so far, so "Words this game" is whole after a
  // refresh. Only words already public: classic words as accepted, scramble
  // rounds as revealed (the round in progress is never included).
  const curId = (w, fallback) => (game.wordSubmitters && game.wordSubmitters.get(w)) || fallback || null;
  if (game.well) state.well = wellState(game); // batch 94
  if (game.coop) state.coop = coop.state(game); // batch 100
  if (game.haunt && haunting.labelFor(game, seat)) state.hauntedBy = haunting.labelFor(game, seat); // batch 100: victim and ghosts only
  state.words = (game.wordLog || []).map(e => e.well ? { well: e.well } : e.subs // batch 94: well lines replay in place
    ? { round: e.round, prompt: e.prompt, loserId: e.loserWord ? curId(e.loserWord) : null,
        subs: e.subs.map(x => ({ id: curId(x.word, x.id), name: x.name, word: x.word, points: x.points, tier: x.tier })) }
    : { word: e.word, tier: e.tier, score: e.score, prompt: e.prompt, own: curId(e.word) === seat.id });
  state.votes = { ...game.wordVotes };
  state.voted = !!(game.voters && game.voters.has(seat.id));
  return state;
}

// Batch 87: is the connection holding this seat still there? Only asked of pages
// new enough to answer (they say so with bp_hello). Returns false when no check
// could be started; otherwise calls done(dead) once, within about 3 s.
function probeSeatConnection(seat, done) {
  const old = io.sockets.sockets.get(seat.id);
  if (!old || !old.data.canAck) return false;
  if (old.data.probeWaiters) { old.data.probeWaiters.push(done); return true; } // one check at a time per connection
  old.data.probeWaiters = [done];
  old.timeout(3000).emit('bp_alive', (err) => {
    const waiters = old.data.probeWaiters || [];
    old.data.probeWaiters = null;
    const dead = !!err;
    if (dead && old.connected) old.disconnect(true); // runs the usual disconnect path: the seat is held in grace
    for (const w of waiters) { try { w(dead); } catch (e) { console.error('seat check failed:', e.message); } }
  });
  return true;
}

// Rebind a held (graced) seat to a reconnecting socket. Re-keys every id-keyed
// server structure so play continues seamlessly.
function rebindSeat(code, seat, socket) {
  const room = rooms[code];
  const game = room.game;
  const oldId = seat.id;
  const newId = socket.id;
  if (seat.graceTimer) { clearTimeout(seat.graceTimer); seat.graceTimer = null; }
  seat.disconnectedAt = null;
  // Re-key: game seat, room.players entry, hostId.
  seat.id = newId;
  // Batch 42: the rebinding socket's identity wins - the same human may have
  // signed in between disconnect and reconnect. Guests (null) leave it null.
  seat.userId = socket.data.uid ?? null;
  if (seat.userId != null && room.game && room.game.seatUserIds) room.game.seatUserIds.add(seat.userId); // batch 62
  const rp = room.players.find(p => p.id === oldId);
  if (rp) { rp.id = newId; rp.disconnectedAt = null; rp.userId = socket.data.uid ?? null; }
  if (room.hostId === oldId) room.hostId = newId;
  // Re-key: scramble roundSubs (a pre-disconnect submission survives).
  if (game.roundSubs && game.roundSubs.has(oldId)) {
    game.roundSubs.set(newId, game.roundSubs.get(oldId));
    game.roundSubs.delete(oldId);
  }
  // Re-key: wordSubmitters values (self-vote block) and voters set.
  if (game.wordSubmitters) {
    for (const [w, id] of game.wordSubmitters) if (id === oldId) game.wordSubmitters.set(w, newId);
  }
  if (game.voters && game.voters.has(oldId)) { game.voters.delete(oldId); game.voters.add(newId); }
  // Wire the new socket to the room. The SEAT name wins (no mid-game renames).
  socket.join(code);
  socket.data.roomCode = code;
  socket.data.name = seat.name;
  socket.emit('room_joined', { code, socketId: newId, mode: room.settings.mode });
  for (const m of room.chatLog || []) if (m.playerId === oldId) m.playerId = newId; // batch 84: my old lines stay mine
  io.to(code).emit('seat_rebound', { oldId, newId, name: seat.name });
  socket.emit('rejoin_state', buildRejoinState(game, seat));
  if (game.haunt && seat.lives <= 0) haunting.tell(game, seat); // batch 100: a ghost gets its choice back on screen
  broadcastRoom(code);
  noteFirstJoin(room, socket.data.uid, seat.deviceId);
  sendChatHistory(socket, room, seat.deviceId); // batch 84: after the roster, so the client knows its own name
  if (game.mode === 'sabotage') broadcastSabotageOnline();
  console.log(`${seat.name} reconnected to room ${code} (rebind)`);
}

// ── Game turn loop ──────────────────────────────────────────────────────────

function clearTurnTimer(game) {
  if (game.turnTimer) {
    clearTimeout(game.turnTimer);
    game.turnTimer = null;
  }
}

// First alive player strictly after fromIndex, wrapping. -1 if none alive.
function nextAliveIndex(game, fromIndex) {
  const n = game.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (fromIndex + i) % n;
    if (game.players[idx].lives > 0) return idx;
  }
  return -1;
}

function startTurn(code) {
  const room = rooms[code];
  if (!room || !room.game) return;
  const game = room.game;
  clearTurnTimer(game);

  if (game.players.length < 1) {
    // Fail safe: no one left to take a turn - end the game cleanly.
    room.game = null;
    return;
  }
  if (game.currentIndex >= game.players.length) game.currentIndex = 0;
  // Fail safe: never hand the turn to an eliminated player.
  if (game.players[game.currentIndex].lives <= 0) {
    const idx = nextAliveIndex(game, game.currentIndex);
    if (idx === -1) {
      endGame(code, null);
      return;
    }
    game.currentIndex = idx;
  }

  game.round += 1;
  game.turnAttempts = 0;

  // Sabotage: consume the restriction created by the previous valid submission.
  // It applies to exactly this turn, then is gone.
  const isSabotage = game.mode === 'sabotage';
  if (isSabotage) {
    game.currentRestriction = game.pendingRestriction;
    game.pendingRestriction = null;
  }

  // ── Overtime (Feature 4): the timer decays 0.5s per cycle, a cycle being
  // one turn for every player alive when it started. Prompt length is
  // settings.stringLength forever. Inert in sabotage (forced off here, not by
  // mutating settings). ──
  const otEnabled = !isSabotage && !!game.settings.overtime && !game.coop; // batch 100: co-op has its own fuse curve
  const inOvertime = otEnabled && game.round > game.settings.overtimeStart;
  const aliveNow = game.players.filter(p => p.lives > 0).length;
  if (inOvertime && !game.otCycle) {
    game.otCycle = { length: Math.max(1, aliveNow), turns: 0, decrements: 0 };
  }
  let effTimer = inOvertime
    ? Math.max(OVERTIME_MIN_TIMER, game.settings.timerDuration - 0.5 * game.otCycle.decrements)
    : game.settings.timerDuration;
  if (game.coop) effTimer = coop.fuse(game); // batch 100: shortens as the table clears prompts
  if (inOvertime) {
    // Count this turn against the cycle AFTER computing its timer, so the
    // first shortened turn arrives once everyone has had one at the old speed.
    game.otCycle.turns += 1;
    if (game.otCycle.turns >= game.otCycle.length) {
      game.otCycle.decrements += 1;
      game.otCycle.turns = 0;
      game.otCycle.length = Math.max(1, aliveNow); // eliminations shrink the next cycle
    }
  }

  if (inOvertime && !game.overtimeAnnounced) {
    game.overtimeAnnounced = true;
    io.to(code).emit('overtime:start');
  }

  // AFK soft penalty (batch 52): once a player has let the fuse burn out
  // AFK_SOFT_TIMEOUTS times in a row, their subsequent turns run on a
  // shortened fuse so an idle seat can't keep burning full fuses. Any
  // submission resets afkTimeouts (see submit_word), restoring the normal fuse.
  if (game.players[game.currentIndex].afkTimeouts >= AFK_SOFT_TIMEOUTS) {
    effTimer = Math.min(effTimer, AFK_SHORT_FUSE_MS / 1000);
  }

  // String persistence: a failed prompt passes along with a fresh fuse until
  // someone solves it or every alive player has faced it (see onTurnTimeout).
  // Sabotage skips persistence and generates a prompt solvable under the
  // current restriction instead.
  if (isSabotage) {
    game.prompt = generateSabotagePrompt(game.settings.stringLength, game.currentRestriction || new Set());
  } else if (game.settings.stringPersistence && game.persist) {
    game.prompt = game.persist.prompt;
  } else {
    game.prompt = generatePrompt(game.settings.stringLength);
  }
  if (game.well) game.prompt = wellPrompt(code, game); // batch 94: held until someone misses
  // Batch 100: a ghost's pick for this player's turn (a passing prompt keeps priority).
  if (game.haunt) haunting.turnStart(game, game.players[game.currentIndex], !!(game.settings.stringPersistence && game.persist));
  game.turnStartedAt = Date.now();
  game.effTimer = effTimer;         // mirrored by rejoin_state remainingMs
  game.overtimeActive = inOvertime; // mirrored by rejoin_state overtime
  const current = game.players[game.currentIndex];
  secrets.turnStart(game); // batch 92

  const turnPayload = {
    currentId: current.id,
    currentName: current.name,
    prompt: game.prompt,
    players: game.players.map(clientPlayer),
    duration: effTimer,
    round: game.round,
    overtime: { active: inOvertime, timer: effTimer },
    mode: game.mode, // turn_start did not carry mode before; the client reads it for sabotage
    disabledLetters: isSabotage ? [...(game.currentRestriction || [])].sort() : [],
    ...(game.well ? { well: wellState(game) } : null), // batch 94: only in a Well game
    ...(game.coop ? { coop: coop.state(game) } : null), // batch 100: only in a co-op game
  };
  // Batch 100: "prompt picked by NAME" goes to the victim and the ghosts only.
  if (game.haunt && game.haunt.by) {
    const sees = haunting.labelSeesIds(game);
    io.to(code).except(sees).emit('turn_start', turnPayload);
    io.to(sees).emit('turn_start', { ...turnPayload, hauntedBy: game.haunt.by });
  } else {
    io.to(code).emit('turn_start', turnPayload);
  }

  game.turnTimer = setTimeout(() => onTurnTimeout(code), effTimer * 1000 * TEST_FUSE_SCALE);
}

// Batch 100: test hook only. BP_TEST_FUSE_SCALE=0.1 makes every Classic fuse
// burn ten times faster on the server (clients are still told the real length).
const TEST_FUSE_SCALE = Math.min(1, Math.max(0.01, Number(process.env.BP_TEST_FUSE_SCALE) || 1));

// ── The Well (batch 94) ──────────────────────────────────────────────────────
// A Classic room setting. The prompt stays after an accepted word and only
// changes when a player fails it (a life is lost as usual) or when it has no
// unplayed answers left (nobody loses anything). game.well exists only in a
// Well game: { prompt, depth, remaining, seen }. The rule is room-wide, so its
// events go to the whole room; only turning it on is behind the preview switch.
const WELL_MIN_WORDS = 60, WELL_WORDS_PER_SEAT = 15;
// Test hook: BP_WELL_FORCE_PROMPTS="abc,def" makes every Well game draw these in order.
const WELL_FORCED = String(process.env.BP_WELL_FORCE_PROMPTS || '').split(',').map(x => x.trim().toLowerCase()).filter(x => /^[a-z]{2,4}$/.test(x));
function wellPrompt(code, game) {
  const w = game.well;
  if (w.prompt) {
    // Checked again at every turn (cheap): if an admin removed its last answers
    // mid-well, it runs dry here instead of handing someone an impossible prompt.
    if (unplayedCount(w.prompt, game.usedWords) > 0) return w.prompt;
    wellDry(code, game, null);
  }
  const min = Math.max(WELL_MIN_WORDS, WELL_WORDS_PER_SEAT * game.players.length);
  let best = null, bestLeft = -1;
  if (WELL_FORCED.length) {
    best = WELL_FORCED[w.seen.size % WELL_FORCED.length];
    bestLeft = unplayedCount(best, game.usedWords);
  } else {
    // The dictionary count ignores words already played this game, so check
    // what is really left and take another draw if this one is too shallow.
    // Never a prompt the example word just shown to the room would answer.
    const shown = w.shownWord || '';
    for (let i = 0; i < 8; i++) {
      const p = generateWellPrompt(min, game.settings.stringLength);
      if (w.seen.has(p) || (shown && shown.includes(p))) continue;
      const left = unplayedCount(p, game.usedWords);
      if (left > bestLeft) { best = p; bestLeft = left; }
      if (left >= min) break;
    }
    for (let i = 0; i < 40 && best == null; i++) { // every draw was refused: any deep prompt the shown word does not answer
      const p = generateWellPrompt(min, game.settings.stringLength);
      if (i < 39 && shown && shown.includes(p)) continue;
      best = p; bestLeft = unplayedCount(p, game.usedWords);
    }
  }
  w.prompt = best; w.depth = 0; w.remaining = bestLeft; w.shownWord = null;
  w.seen.add(best);
  return best;
}
// What clients are told about the well each turn. dry: the depth of a well that
// just ran out of answers, sent until the first word lands on the new prompt.
function wellState(game) {
  const w = game.well;
  return w.lastDry ? { depth: w.depth, dry: w.lastDry } : { depth: w.depth };
}
// The current well is over. fellName is the player who failed it, or null when
// it simply ran out of answers. Nothing is announced for a well nobody got into.
function wellDry(code, game, fellName) {
  const w = game.well, room = rooms[code];
  if (!w || !w.prompt) return;
  const depth = w.depth, prompt = w.prompt;
  if (room && depth > 0 && (!room.deepestWell || depth > room.deepestWell.depth)) room.deepestWell = { depth, prompt };
  if (depth > 0) {
    const entry = { depth, prompt, name: fellName || null };
    (game.wordLog || (game.wordLog = [])).push({ well: entry }); // replayed to a rejoining player
    io.to(code).emit('well:dry', entry);
  }
  w.lastDry = fellName ? null : depth;
  w.prompt = null; w.depth = 0; w.remaining = 0;
}

// Track the game's most contested prompt under string persistence: the prompt
// that took the most lives (2+), with the player who finally solved it (null
// when it retired unsolved).
function recordContestedPrompt(game, solverName) {
  const rec = game.persist;
  if (!rec || rec.livesTaken < 2) return;
  if (!game.mostContestedPersist || rec.livesTaken > game.mostContestedPersist.livesTaken) {
    game.mostContestedPersist = { prompt: rec.prompt, livesTaken: rec.livesTaken, solver: solverName };
  }
}

function onTurnTimeout(code) {
  const room = rooms[code];
  if (!room || !room.game) return;
  const game = room.game;
  game.turnTimer = null;

  const current = game.players[game.currentIndex];
  // AFK escalation (batch 52): this full-fuse timeout was another turn with no
  // input. On the AFK_RETIRE_TIMEOUTS-th consecutive one, retire the seat by
  // dropping every remaining life at once, funneling into the normal lives<=0
  // elimination below (no parallel path) with reason "away".
  current.afkTimeouts += 1;
  // Batch 100: in co-op nobody is retired on their own; the shared pool decides.
  const afkRetire = !game.coop && current.afkTimeouts >= AFK_RETIRE_TIMEOUTS;
  const livesDropped = afkRetire ? current.lives : Math.min(1, current.lives);
  if (game.coop) coop.miss(game); // one life off the shared pool, mirrored onto every seat
  else current.lives = afkRetire ? 0 : Math.max(0, current.lives - 1);
  current.stats.livesLost += livesDropped; // batch 58: an AFK retire drops every remaining life
  if (afkRetire && room.quickplay) (room.qpAfk || (room.qpAfk = new Set())).add(current.id); // batch 59
  if (afkRetire) {
    // Batch 58 ruling: an AFK-retired game is not a performance. Vault percentiles skip it.
    const identityKey = current.userId != null ? 'u:' + current.userId : (current.deviceId ? 'd:' + current.deviceId : null);
    storage.recordAfkGame({ gameId: game.gameId, identityKey }).catch(err => console.error('afk_games insert failed:', err.message));
  }
  current.stats.currentStreak = 0; // a timeout breaks the valid-word streak
  if (!game.coop) secrets.lifeLost(room, game, current, false); // batch 92 (batch 100: co-op has no losers)
  burntSlipNote(current, game); // batch 98: queued, written off the turn path
  // Batch 43: the bomb exploded on this player's turn - a miss for the safety meter.
  storage.recordTurnMiss({
    mode: game.mode === 'sabotage' ? 'sabotage' : (game.coop ? 'coop' : 'multiplayer'),
    deviceId: current.deviceId, userId: current.userId, gameId: game.gameId,
  }).catch(err => console.error('turn_miss insert failed:', err.message));

  // Sabotage: a timeout plays no word, so the opponent gets a clean next turn.
  if (game.mode === 'sabotage') game.pendingRestriction = null;

  // String persistence: the failed prompt passes to the next player. It
  // retires when every currently alive player has faced it (checked after
  // the life loss above). Inert in sabotage (life_lost then carries exampleWord
  // to everyone via the non-persistence branch below).
  const persistence = game.mode !== 'sabotage' && !!game.settings.stringPersistence && !game.well; // batch 94: a failed Well prompt never passes on
  let retired = null;
  if (persistence) {
    if (!game.persist || game.persist.prompt !== game.prompt) {
      game.persist = { prompt: game.prompt, facedBy: new Set(), livesTaken: 0 };
    }
    game.persist.facedBy.add(current.id);
    game.persist.livesTaken += 1;
    const aliveNow = game.players.filter(p => p.lives > 0);
    if (aliveNow.every(p => game.persist.facedBy.has(p.id))) retired = game.persist;
  }

  const basePayload = {
    playerId: current.id,
    playerName: current.name,
    lives: current.lives,
    eliminated: current.lives === 0,
    reason: afkRetire ? 'away' : null, // batch 52: elimination presentation shows "away" for an AFK retire
    ...(game.coop ? { coop: coop.state(game) } : null), // batch 100: the pool, for every heart on screen
  };
  if (!persistence) {
    // Everyone may see the answer: the string dies with this turn.
    const shownWord = exampleWordFor(game.prompt, game.usedWords);
    if (game.well) game.well.shownWord = shownWord; // batch 94: the next Well prompt must not be one this word answers
    io.to(code).emit('life_lost', { ...basePayload, exampleWord: shownWord });
  } else if (retired) {
    // The retire reveal below shows everyone the answer; no private copy needed.
    io.to(code).emit('life_lost', basePayload);
  } else {
    // The string passes on: reveal the answer ONLY to the player who failed,
    // so the next player is not spoiled.
    io.to(code).except(current.id).emit('life_lost', basePayload);
    io.to(current.id).emit('life_lost', { ...basePayload, exampleWord: exampleWordFor(game.prompt, game.usedWords) });
  }

  if (retired) {
    // Group payoff: the string is dead, so the answer spoils nothing.
    io.to(code).emit('prompt:retired', {
      prompt: retired.prompt,
      exampleWord: exampleWordFor(retired.prompt, game.usedWords),
    });
    recordContestedPrompt(game, null); // retired unsolved
    game.persist = null;
  }

  // It Was Right There (batch 94): one word that would have worked, shown only
  // to the player who missed, only in Classic (Quick Play included), only when
  // the feature is on for them and they have not switched it off. Picked and sent
  // after this function has started the next turn, so it never holds a turn up.
  if (game.mode === 'classic') {
    const s = io.sockets.sockets.get(current.id);
    if (s && !s.data.noRightThere && featureOn('right_there', s.data.uid)) {
      const missed = { prompt: game.prompt, used: game.usedWords, gameId: game.gameId, round: game.round, sid: current.id, well: !!game.well };
      setImmediate(() => {
        try {
          const sock = io.sockets.sockets.get(missed.sid);
          if (!sock || sock.data.noRightThere) return;
          // In a Well game the next prompt is held, so never show a word that answers it.
          const live = rooms[code] && rooms[code].game;
          const avoid = missed.well && live && live.gameId === missed.gameId ? live.prompt : null;
          const rt = rightThere.pick(missed.prompt, missed.used, missed.gameId, missed.round, avoid);
          if (rt) sock.emit('right_there', rt);
        } catch (err) { console.error('right_there failed:', err.message); }
      });
    }
  }
  if (game.well) wellDry(code, game, current.name); // batch 94: the miss ends this well
  if (game.haunt && current.lives <= 0) haunting.eliminated(game, current); // batch 100: a new ghost

  const alive = game.players.filter(p => p.lives > 0);
  if (game.coop ? game.coop.lives <= 0 : alive.length <= 1) { // batch 100: co-op ends only when the pool is empty
    endGame(code, game.coop ? null : (alive[0] || null));
    return;
  }
  game.currentIndex = nextAliveIndex(game, game.currentIndex);
  startTurn(code);
}

function endGame(code, winner) {
  const room = rooms[code];
  if (!room || !room.game) return;
  const game = room.game;
  const wasSabotage = game.mode === 'sabotage';
  clearTurnTimer(game);
  if (game.coop) winner = null; // batch 100: a co-op game has no winner, ever
  if (game.haunt) haunting.end(game); // batch 100: open ghost choices close with the game
  // Batch 94: a well still open when the game ends counts toward the room's deepest.
  if (game.well && game.well.prompt && game.well.depth > 0 && (!room.deepestWell || game.well.depth > room.deepestWell.depth)) {
    room.deepestWell = { depth: game.well.depth, prompt: game.well.prompt };
  }
  // Any held grace timers on this game's seats must not fire after game end.
  for (const p of game.players) { if (p.graceTimer) { clearTimeout(p.graceTimer); p.graceTimer = null; } }

  // A passed prompt still live at game end counts as unsolved. Classic only;
  // scramble and sabotage have no string persistence (never read the setting).
  if (game.mode === 'classic' && game.settings.stringPersistence) {
    recordContestedPrompt(game, null);
    game.persist = null;
  }

  // Batch 85: players who left mid-game keep their place in the results.
  const departed = game.departed || [];
  const everyone = [...game.players, ...departed];
  if (everyone.length >= 2) pilot.onGameEnd(); // batch 99: The Pilot Light (O(1), a save at most once an hour)
  const allWords = [];
  for (const p of everyone) {
    for (const w of p.stats.words) allWords.push({ ...w, player: p.name });
  }
  const totalWords = allWords.length;
  const longestWord = allWords.reduce((a, b) => (!a || b.length > a.length ? b : a), null);
  const fastestAnswer = allWords.reduce((a, b) => (!a || b.timeMs < a.timeMs ? b : a), null);
  const avgAnswerTimeMs = totalWords
    ? Math.round(allWords.reduce((s, w) => s + w.timeMs, 0) / totalWords)
    : null;
  const avgWordLength = totalWords
    ? Number((allWords.reduce((s, w) => s + w.length, 0) / totalWords).toFixed(1))
    : null;
  let mostExtraLives = null;
  for (const p of everyone) {
    if (p.stats.extraLives > 0 && (!mostExtraLives || p.stats.extraLives > mostExtraLives.count)) {
      mostExtraLives = { player: p.name, count: p.stats.extraLives };
    }
  }
  const lastEntry = winner && winner.stats.words.length
    ? winner.stats.words[winner.stats.words.length - 1]
    : null;

  // Per-player stats so each client can show its own numbers on the end screen
  const statsByPlayer = {};
  for (const p of everyone) {
    const words = p.stats.words;
    const longest = words.reduce((a, b) => (!a || b.length > a.length ? b : a), null);
    const fastest = words.reduce((a, b) => (!a || b.timeMs < a.timeMs ? b : a), null);
    statsByPlayer[p.id] = {
      longestWord: longest ? longest.word : null,
      fastestAnswer: fastest ? { word: fastest.word, timeMs: fastest.timeMs } : null,
      avgAnswerTimeMs: words.length
        ? Math.round(words.reduce((s, w) => s + w.timeMs, 0) / words.length)
        : null,
      avgWordLength: words.length
        ? Number((words.reduce((s, w) => s + w.length, 0) / words.length).toFixed(1))
        : null,
      totalWords: words.length,
      extraLives: p.stats.extraLives,
      accountId: p.userId ?? null, // batch 42: makes the postgame name clickable
    };
  }

  // Batch 100: the co-op result (and its stored run), only in a co-op game.
  const coopResult = game.coop ? coop.finish(code, room, game, everyone) : null;
  io.to(code).emit('game_over', {
    ...(coopResult ? { coop: { won: coopResult.won, cleared: coopResult.cleared, goal: coopResult.goal } } : null),
    mode: game.mode, // 'classic' | 'scramble'; batch 28 restyles per mode
    winner: winner ? { id: winner.id, name: winner.name, accountId: winner.userId ?? null } : null,
    winningWord: lastEntry ? { word: lastEntry.word, prompt: lastEntry.prompt } : null,
    statsByPlayer,
    stats: {
      longestWord: longestWord ? { word: longestWord.word, player: longestWord.player } : null,
      fastestAnswer: fastestAnswer
        ? { word: fastestAnswer.word, player: fastestAnswer.player, timeMs: fastestAnswer.timeMs }
        : null,
      avgAnswerTimeMs,
      avgWordLength,
      totalWords,
      mostExtraLives,
    },
  });

  // ── Detailed end-of-game stats (Feature 2) + word of the game (Feature 3) ──
  let topWord = null; // single highest-scoring word of the whole game
  const gameTiers = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 }; // for the [tiers] log
  const endPlayers = everyone.map(p => {
    const valid = p.stats.words;
    const times = valid.map(w => w.timeMs);
    const longest = valid.reduce((a, b) => (!a || b.length > a.length ? b : a), null);
    // Tier breakdown + the player's single rarest word (Feature 5 award)
    const tierCounts = { COMMON: 0, UNCOMMON: 0, RARE: 0, EPIC: 0, LEGENDARY: 0 };
    // Genuinely rarest word by the new system: highest rarityScore wins (this
    // also yields the highest tier present, with finer within-tier resolution).
    let rarest = null, rarestScore = -1;
    // Per-player highlight: best word by getWordScore. The game-wide best feeds topWord.
    let best = null, bestScore = -1;
    for (const w of valid) {
      const t = w.tier || 'COMMON';
      tierCounts[t]++;
      gameTiers[t]++;
      // Batch 81: the tier and points stored when the word was played.
      const rs = storedRarity({ word: w.word, tier: t });
      if (rs > rarestScore) { rarestScore = rs; rarest = { word: w.word, tier: t }; }
      const sc = w.points != null ? w.points : getWordScore(w.word);
      if (sc > bestScore) { bestScore = sc; best = { word: w.word, tier: t, score: sc }; }
      if (!topWord || sc > topWord.score) topWord = { word: w.word, tier: t, score: sc, player: p.name };
    }
    return {
      id: p.id,
      name: p.name,
      left: departed.includes(p), // batch 85: left before the end
      accountId: p.userId ?? null, // batch 42: clickable public-career name
      avatarUrl: p.avatarUrl || null,     // batch 47: postgame avatars + flair pill
      avatarAnimal: p.avatarAnimal || null,
      flairTitle: p.flairTitle || null,
      livesRemaining: departed.includes(p) ? 0 : p.lives, // batch 85: a player who left holds no lives (and wins no Survivor award)
      totalValid: valid.length,
      totalInvalid: p.stats.submissions.filter(s => !s.valid).length,
      longestWord: longest ? longest.word : null,
      fastestMs: times.length ? Math.min(...times) : null,
      slowestMs: times.length ? Math.max(...times) : null,
      avgMs: times.length ? Math.round(times.reduce((s, t) => s + t, 0) / times.length) : null,
      livesLost: p.stats.livesLost,
      livesGained: p.stats.extraLives,
      alphabetCompletions: p.stats.extraLives,
      longWordBonuses: p.stats.longWordBonuses,
      longestStreak: p.stats.longestStreak,
      tierCounts,
      rarestTier: rarest ? rarest.tier : 'COMMON',
      rarestWord: rarest ? rarest.word : null,
      bestWord: best, // { word, tier, score } | null
    };
  });
  // Word of the Game: most voted word with tier and submitter for the header
  // row (explicit null when nothing got a vote).
  let wordOfGame = null;
  for (const [w, votes] of Object.entries(game.wordVotes)) {
    if (!wordOfGame || votes > wordOfGame.votes) wordOfGame = { word: w, votes };
  }
  if (wordOfGame) {
    wordOfGame.tier = getWordTier(wordOfGame.word);
    for (const p of everyone) { // batch 81: prefer the tier it was played at
      const hit = p.stats.words.find(w => w.word === wordOfGame.word);
      if (hit && hit.tier) { wordOfGame.tier = hit.tier; break; }
    }
    const submitterId = game.wordSubmitters.get(wordOfGame.word);
    const submitterP = everyone.find(p => p.id === submitterId);
    wordOfGame.submitter = submitterP ? submitterP.name : null;
  }
  io.to(code).emit('stats:end', {
    mode: game.mode, // 'classic' | 'scramble'
    winner: winner ? { id: winner.id, name: winner.name, accountId: winner.userId ?? null } : null,
    winningWord: lastEntry ? { word: lastEntry.word, prompt: lastEntry.prompt, tier: lastEntry.tier } : null,
    players: endPlayers,
    records: {
      longestWord: longestWord ? { word: longestWord.word, player: longestWord.player } : null,
      fastestAnswer: fastestAnswer
        ? { word: fastestAnswer.word, player: fastestAnswer.player, timeMs: fastestAnswer.timeMs }
        : null,
      // Persistence upgrade: a prompt that took 2+ lives outranks the old
      // retry-count semantics; otherwise fall back to them. Both are null on
      // the scramble path (turn-mode concepts), so this is null there.
      mostContested: game.mostContestedPersist || game.mostContested || null,
    },
    topWord, // highest-scoring word of the game: { word, tier, score, player }
    wordOfGame,
    ...(game.well ? { well: { deepest: room.deepestWell || null } } : null), // batch 94: only after a Well game
    ...(coopResult ? { coop: coopResult } : null), // batch 100: only after a co-op game
  });

  dareOffersOnEnd(game); if (!game.coop) linkFactsOnEnd(room, game, winner); // batch 98 (batch 100: co-op neither extends nor breaks a win run)

  // Tier distribution of the game, for later calibration from live logs.
  console.log(`[tiers] room=${code} words=${totalWords} C=${gameTiers.COMMON} U=${gameTiers.UNCOMMON} R=${gameTiers.RARE} E=${gameTiers.EPIC} L=${gameTiers.LEGENDARY}`);

  // Batch 62: remember who played together (signed-in seats only, real games
  // only: a game needs at least one accepted word to count, by anyone,
  // including a player who has since left).
  if (game.usedWords && game.usedWords.size > 0) {
    // Everyone seated at any point, including players who left before the end.
    const uids = [...(game.seatUserIds || []), ...game.players.map(p => p.userId)].filter(u => u != null);
    if (uids.length >= 2) storage.recordPlayedWith(uids).catch(err => console.error('played_with insert failed:', err.message));
  }
  // Batch 80: achievements. Everyone signed in who was seated at the start
  // gets the game (leavers as a loss); a win needs two distinct people at the
  // start and three words from the winner (rules in achievements.js).
  // Batch 100: a co-op game is not a contest: no game, win or loss is counted
  // (its words already counted through the word events).
  if (!game.coop) ach.onGameEnd({
    mode: game.mode, quickplay: !!room.quickplay,
    seatIds: game.seatIds || [], seatUids: [...(game.seatUserIds || [])],
    players: game.players.filter(p => p.userId != null).map(p => ({
      uid: p.userId, won: !!winner && p.id === winner.id, lives: p.lives, words: p.stats.words.length,
      livesLost: p.stats.livesLost, extraLives: p.stats.extraLives, longestStreak: p.stats.longestStreak,
    })),
  });

  if (wasSabotage) duelOnGameEnd(code, game, winner); // batch 93: rate the duel (async, never blocks)
  if (!game.coop) secrets.gameEnd(room, game, winner); // batch 100: win and loss trophies never come from co-op
  secretNotice([...(game.seatUserIds || [])]); // batch 92

  // Back to lobby state so the host can start a fresh game.
  room.game = null;
  // Batch 59 review: a seat whose socket dropped mid-game had its grace timer
  // cancelled above, so nothing would ever remove it. In Quick Play that ghost
  // would be matched against and even made host. Drop those seats now
  // (room.game is null, so this cannot re-enter endGame).
  // Batch 85: the same in every room, so the next game never seats a ghost.
  {
    for (const p of room.players.filter(x => x.disconnectedAt)) removePlayerFromRoom(code, p.id);
    if (!rooms[code]) {
      broadcastLobby();
      if (wasSabotage) broadcastSabotageOnline();
      console.log(`Game over in room ${code}. Winner: ${winner ? winner.name : 'none'} (room emptied)`);
      return;
    }
  }
  qpScheduleRematch(code); // batch 59: Quick Play rooms rematch on their own
  broadcastRoom(code);
  broadcastLobby(); // clear the in-progress badge in the public list
  if (wasSabotage) broadcastSabotageOnline(); // the two players are no longer in an active match
  console.log(`Game over in room ${code}. Winner: ${winner ? winner.name : 'none'}`);
}

// ── Scramble round loop ──────────────────────────────────────────────────────
// Simultaneous rounds instead of a turn rotation. One shared prompt, hidden
// inputs, first valid claim locks a word out of the whole game, reveal at the
// horn, non-submitters (or the single lowest scorer on an all-submit round)
// lose a life. Uses game.turnTimer as its timer so all the classic teardown
// paths (clearTurnTimer, room sweep) clean it up unchanged.

function startScrambleRound(code) {
  const room = rooms[code];
  if (!room || !room.game || room.game.mode !== 'scramble') return;
  const game = room.game;
  clearTurnTimer(game);

  const alive = game.players.filter(p => p.lives > 0);
  if (alive.length <= 1) { endGame(code, alive[0] || null); return; }

  game.round += 1;
  game.phase = 'round';
  game.roundSubs = new Map();
  game.roundInput = new Set(); // batch 52: ids that produced ANY input this round (presence)

  // Overtime, simultaneous version: rounds ARE the cycle, so the timer shrinks
  // 0.5s per round past the threshold, floored at OVERTIME_MIN_TIMER. This
  // deliberately replaces the classic per-turn-cycle decay.
  const roundsPast = Math.max(0, game.round - game.settings.overtimeStart);
  const inOvertime = !!game.settings.overtime && roundsPast > 0;
  const effTimer = Math.max(OVERTIME_MIN_TIMER,
    game.settings.timerDuration - 0.5 * (inOvertime ? roundsPast : 0));
  // Announce the first time the timer actually shrinks below the base.
  if (inOvertime && effTimer < game.settings.timerDuration && !game.overtimeAnnounced) {
    game.overtimeAnnounced = true;
    io.to(code).emit('overtime:start');
  }

  game.prompt = generatePrompt(game.settings.stringLength);
  game.roundStartedAt = Date.now();
  game.effTimer = effTimer;         // mirrored by rejoin_state remainingMs
  game.overtimeActive = inOvertime; // mirrored by rejoin_state overtime
  secrets.turnStart(game); // batch 92

  io.to(code).emit('round_start', {
    prompt: game.prompt,
    duration: effTimer,
    round: game.round,
    overtime: { active: inOvertime, timer: effTimer },
  });

  // Exactly the effective timer, no grace (timer discipline is a final decision).
  game.turnTimer = setTimeout(() => onScrambleTimeout(code), effTimer * 1000);
}

function onScrambleTimeout(code) {
  const room = rooms[code];
  if (!room || !room.game || room.game.mode !== 'scramble') return;
  const game = room.game;
  game.turnTimer = null;
  game.phase = 'reveal';

  // Snapshot the field entering resolution (before any life loss).
  const alive = game.players.filter(p => p.lives > 0);
  const nonSubmitters = alive.filter(p => !game.roundSubs.has(p.id));

  // AFK relabel (batch 52): a round produced with no input at all extends the
  // player's zero-input miss streak; any input this round (a wrong word counts)
  // resets it. Once a player crosses AFK_RETIRE_TIMEOUTS consecutive zero-input
  // misses, the reveal marks their station "away" instead of "no word". This is
  // presentation only: lives already retire an idle scramble seat naturally.
  for (const p of alive) {
    if (game.roundInput.has(p.id)) p.scrambleMissStreak = 0;
    else p.scrambleMissStreak += 1;
  }
  const awayIds = alive.filter(p => p.scrambleMissStreak >= AFK_RETIRE_TIMEOUTS).map(p => p.id);
  // Batch 43: every living player who converted nothing this round missed it.
  for (const p of nonSubmitters) {
    storage.recordTurnMiss({
      mode: 'scramble', deviceId: p.deviceId, userId: p.userId, gameId: game.gameId,
    }).catch(err => console.error('turn_miss insert failed:', err.message));
  }

  let losers;
  if (nonSubmitters.length > 0) {
    // Anyone who missed the horn loses a life.
    losers = nonSubmitters;
  } else {
    // Everyone alive submitted: exactly one loses - the lowest points, ties
    // broken by the LATER submission (earlier submission survives; this is the
    // only place speed decides anything).
    let worst = null;
    for (const p of alive) {
      const sub = game.roundSubs.get(p.id);
      if (!worst || sub.points < worst.sub.points ||
          (sub.points === worst.sub.points && sub.ms > worst.sub.ms)) {
        worst = { p, sub };
      }
    }
    losers = worst ? [worst.p] : [];
  }

  const eliminated = [];
  for (const p of losers) {
    p.lives = Math.max(0, p.lives - 1);
    p.stats.livesLost += 1;
    p.stats.currentStreak = 0;
    if (p.lives === 0) eliminated.push(p.id);
    secrets.lifeLost(room, game, p, game.roundSubs.has(p.id)); // batch 92
    io.to(code).emit('life_lost', {
      playerId: p.id, playerName: p.name, lives: p.lives, eliminated: p.lives === 0,
    });
  }

  // Words become public NOW: build the reveal from every submission this round
  // (including a just-eliminated submitter), and feed wordSubmitters so votes
  // can attribute them. Nothing carried a word before this point.
  const submissions = [];
  for (const [pid, sub] of game.roundSubs) {
    const p = game.players.find(x => x.id === pid);
    if (!p) continue; // left mid-round; their claim stays in usedWords
    game.wordSubmitters.set(sub.word, pid);
    submissions.push({ id: pid, name: p.name, word: sub.word, points: sub.points, tier: sub.tier, ms: sub.ms });
  }
  submissions.sort((a, b) => b.points - a.points || a.ms - b.ms);
  // Batch 85: revealed rounds are replayed to a rejoining player (public from here on).
  if (submissions.length) (game.wordLog || (game.wordLog = [])).push({ round: game.round, prompt: game.prompt,
    loserWord: (nonSubmitters.length === 0 && losers[0]) ? ((submissions.find(x => x.id === losers[0].id) || {}).word || null) : null,
    subs: submissions.map(x => ({ ...x })) });

  io.to(code).emit('round_reveal', {
    round: game.round,
    prompt: game.prompt,
    submissions,
    losers: losers.map(p => ({ id: p.id, name: p.name })),
    nonSubmitters: nonSubmitters.map(p => p.id),
    away: awayIds, // batch 52: idle stations (3+ zero-input misses) show "away", not "no word"
    lives: game.players.map(clientPlayer),
    eliminated,
  });
  try { nuke.showInRoom(code, game, submissions.map(x => x.word)); } catch (err) { console.error('nuke hook failed:', err && err.message); } // batch 91: only words just made public
  try { honk.onReveal({ code, room, words: submissions.map(x => x.word) }); } catch (err) { console.error('honk failed:', err && err.message); } // batch 99: one per round, at the reveal

  // After the reveal pause: advance, or end. The window is full only when a
  // stage-2 loser sequence will play (all-submit round with a lowest-word loss);
  // otherwise it is short. Reuse game.turnTimer so teardown never leaks it.
  const hasLoserSequence = nonSubmitters.length === 0 && losers.length > 0;
  const revealMs = hasLoserSequence ? SCRAMBLE_REVEAL_FULL_MS : SCRAMBLE_REVEAL_SHORT_MS;
  game.turnTimer = setTimeout(() => {
    const r = rooms[code];
    if (!r || !r.game || r.game.mode !== 'scramble') return;
    r.game.turnTimer = null;
    const stillAlive = r.game.players.filter(p => p.lives > 0);
    if (stillAlive.length > 1) startScrambleRound(code);
    else endGame(code, stillAlive[0] || null); // 1 = winner, 0 = null (double KO)
  }, revealMs);
}

// A scramble submission from any alive, unlocked player during the round.
// Server-side validation and claiming only; the client is never trusted.
function handleScrambleSubmit(code, socket, word) {
  const room = rooms[code];
  const game = room.game;
  if (game.phase !== 'round') return; // not accepting between rounds / during reveal
  const player = game.players.find(p => p.id === socket.id);
  if (!player || player.lives <= 0) return; // must be an alive in-game player
  if (typeof word !== 'string') return;
  const normalized = word.trim().toLowerCase();
  if (!normalized) return;
  touch(code);
  // AFK presence (batch 52): any real submission this round, valid or not, is
  // input; it clears this player's zero-input miss streak (see onScrambleTimeout).
  game.roundInput.add(player.id);

  const reject = (reason) => {
    secrets.rejected(game, player, normalized); // batch 92
    socket.emit('word_rejected', {
      playerId: player.id, playerName: player.name, word: normalized, reason,
    });
    try { bombLines.onRejected({ code, room, word: normalized, prompt: game.prompt, reason, target: socket }); } catch (err) { console.error('bomb line failed:', err && err.message); } // batch 99: private, like the rejection
    storage.recordWordRejection({
      mode: 'scramble', deviceId: player.deviceId, userId: player.userId, gameId: game.gameId,
      word: normalized, reason,
    }).catch(err => console.error('word_rejection insert failed:', err.message));
  };

  // Already locked this round? (does not consume the try; a rejection never locks)
  if (game.roundSubs.has(player.id)) { reject('already submitted'); return; }

  // Validation order: contains prompt, in dictionary, min length (via isValidWord
  // against an empty set), then the claim check with its own 'already claimed'.
  const base = isValidWord(normalized, game.prompt, EMPTY_USED);
  if (!base.valid) { reject(base.reason); return; }
  if (game.usedWords.has(normalized)) { reject('already claimed'); return; }

  // Valid: FINAL for the round. Claim the word immediately (locks it game-wide).
  game.usedWords.add(normalized);
  const ms = Date.now() - game.roundStartedAt;
  const tier = getWordTier(normalized);
  const points = getWordScore(normalized);
  game.roundSubs.set(player.id, { word: normalized, points, tier, ms });
  secrets.accepted(game, player, normalized, ms); // batch 92

  const firstTimeThisGame = !room.playedWords.has(normalized);
  room.playedWords.add(normalized);

  // Same per-player stats classic updates on an accept.
  player.stats.words.push({ word: normalized, length: normalized.length, timeMs: ms, prompt: game.prompt, tier, points, fuseMs: Math.round((game.effTimer || 0) * 1000) }); // batch 98: fuseMs for dares
  player.stats.answerTimes.push(ms);
  player.stats.submissions.push({ word: normalized, valid: true, timeToAnswer: ms, turnNumber: game.round });
  player.stats.currentStreak += 1;
  if (player.stats.currentStreak > player.stats.longestStreak) {
    player.stats.longestStreak = player.stats.currentStreak;
  }

  // Persistence spine: fire-and-forget, same as classic.
  storage.recordWordEvent({
    mode: 'scramble', deviceId: player.deviceId, userId: player.userId, gameId: game.gameId,
    round: game.round, word: normalized, tier, points, ms, prompt: game.prompt,
  }).catch(err => console.error('word_event insert failed:', err.message));
  // Batch 91: the room moment waits for the reveal (the word is secret until then).
  try { nuke.onAccepted({ code, game, player, word: normalized, roomMode: (room.quickplay ? 'quickplay-' : '') + 'scramble', defer: true }); } catch (err) { console.error('nuke hook failed:', err && err.message); }

  // Alphabet mechanic, identical to classic per accepted word.
  for (const ch of normalized) {
    if (ch >= 'a' && ch <= 'z') player.alphabet.add(ch);
  }
  let bonusLetter = null;
  if (game.settings.longWordBonus && normalized.length >= LONG_WORD_LENGTH) {
    const unlit = [];
    for (let c = 97; c <= 122; c++) {
      const ch = String.fromCharCode(c);
      if (!player.alphabet.has(ch)) unlit.push(ch);
    }
    if (unlit.length) {
      bonusLetter = unlit[Math.floor(Math.random() * unlit.length)];
      player.alphabet.add(bonusLetter);
      player.stats.longWordBonuses += 1;
    }
  }
  let gainedLife = false;
  if (player.alphabet.size >= ALPHABET_GOAL) {
    player.lives += 1;
    player.stats.extraLives += 1;
    player.alphabet = new Set();
    gainedLife = true;
  }

  // ── Secrecy (hard rule): the submitter alone learns their own word. The
  // room hears only that this player is locked, with no word content. ──
  socket.emit('word_accepted', {
    playerId: player.id,
    playerName: player.name,
    word: normalized,
    tier,
    live: getWordLive(normalized), // batch 81
    score: points,
    prompt: game.prompt,
    firstTimeThisGame,
  });
  io.to(code).emit('player_submitted', { id: player.id });
  try { bombLines.onAccepted({ code, room, word: normalized, prompt: game.prompt, tier, msLeft: null, target: socket }); } catch (err) { console.error('bomb line failed:', err && err.message); } // batch 99: to the submitter only

  // Alphabet emissions: the strip and the long-word bonus letter are the
  // submitter's private business in scramble (revealing "someone found a 12+
  // word" mid-round is unwanted noise), so letter_bonus goes only to them. A
  // +1 life is material public state, so alphabet_bonus stays broadcast.
  socket.emit('alphabet_update', { letters: [...player.alphabet] });
  if (bonusLetter) {
    socket.emit('letter_bonus', { playerId: player.id, playerName: player.name, letter: bonusLetter });
  }
  if (gainedLife) {
    io.to(code).emit('alphabet_bonus', { playerId: player.id, playerName: player.name, lives: player.lives });
  }

  // Early horn: once every alive player is locked, the rest of the timer is
  // dead air. Cancel the natural round timeout and, after a short beat so the
  // final submission visibly registers, run the exact same resolution path.
  // The beat reuses game.turnTimer (the tracked slot) so teardown can never
  // leak it; a disconnect during the beat just resolves with the submissions
  // as they stand.
  if (game.phase === 'round') {
    const alive = game.players.filter(p => p.lives > 0);
    if (alive.length > 0 && alive.every(p => game.roundSubs.has(p.id))) {
      clearTurnTimer(game);
      game.turnTimer = setTimeout(() => onScrambleTimeout(code), SCRAMBLE_EARLY_HORN_MS);
    }
  }
}

// Build and start a game from a room that has already passed its guards (>= 2
// inGame players, not already started). Reads everything from the room; takes
// no socket, so both the host-started start_game handler and sabotage
// matchmaking start games identically. Host-started classic/scramble behavior
// is byte-identical to before the extraction (the regression suites are proof).
function beginGame(code) {
  const room = rooms[code];
  if (!room) return;
  if (room.quickplay) { // batch 59: a manual start supersedes any Quick Play timer
    if (room.qpEndsAt) io.to(code).emit('qp_countdown', { endsAt: null });
    qpClearCountdown(room);
    if (room.qpRematchTimer) { clearTimeout(room.qpRematchTimer); room.qpRematchTimer = null; }
  }
  const gamePlayers = room.players.filter(p => p.inGame && !p.disconnectedAt); // batch 85: a seat held in lobby grace sits this one out
  room.gamesPlayed = (room.gamesPlayed || 0) + 1; // batch 85

  // Per-player game seats: identical shape for both modes (same stats object,
  // alphabet Set, deviceId) so all shared postgame/stats code reads them the
  // same way.
  const seats = gamePlayers.map(p => ({
    id: p.id,
    name: p.name,
    deviceId: p.deviceId || null,
    userId: p.userId ?? null, // batch 42: write-time identity for word_events
    avatarUrl: p.avatarUrl || null,     // batch 47: identity snapshot from join_game
    avatarAnimal: p.avatarAnimal || null,
    flairTitle: p.flairTitle || null,
    lives: room.settings.startingLives,
    afkTimeouts: 0,      // batch 52: classic consecutive full-fuse timeouts (reset by any submission)
    scrambleMissStreak: 0, // batch 52: scramble consecutive zero-input missed rounds
    alphabet: new Set(),
    stats: {
      words: [],          // valid words: {word, length, timeMs, prompt}
      submissions: [],     // every attempt: {word, valid, timeToAnswer, turnNumber}
      answerTimes: [],
      extraLives: 0,       // alphabet completions = lives gained
      longWordBonuses: 0,
      livesLost: 0,
      currentStreak: 0,
      longestStreak: 0,
    },
  }));
  const mode = GAME_MODES.includes(room.settings.mode) ? room.settings.mode : 'classic';

  if (mode === 'scramble') {
    room.game = {
      started: true,
      gameId: randomUUID(),
      seatUserIds: new Set(seats.map(x => x.userId).filter(u => u != null)), // batch 62
      seatIds: seats.map(x => ({ u: x.userId ?? null, d: x.deviceId || null, s: x.id })), // batch 80: who started (leavers are spliced out later)
      mode: 'scramble',
      settings: { ...room.settings },
      usedWords: new Set(),   // every claimed word this game (prior rounds + this one)
      players: seats,
      round: 0,
      turnTimer: null,        // reused as the round / reveal timer, so clearTurnTimer catches it
      wordVotes: Object.create(null), // word -> vote count (no prototype: "constructor" is a real word) (populated at reveal, then votes)
      voters: new Set(),
      wordSubmitters: new Map(), // word -> submitter id (populated at reveal)
      overtimeAnnounced: false,
      // ── scramble-specific state ──
      phase: 'round',         // 'round' | 'reveal'
      roundStartedAt: null,
      roundSubs: new Map(),   // socketId -> { word, points, tier, ms }; first valid locks
      roundInput: new Set(),  // batch 52: ids that produced ANY input this round (presence)
    };
    io.to(code).emit('game_start');
    broadcastLobby();
    console.log(`Game started in room ${code} (scramble)`);
    secrets.gameStart(room.game); // batch 92
    startScrambleRound(code);
    return;
  }

  // Sabotage rides the CLASSIC game shape (startTurn / onTurnTimeout / classic
  // submit path). It adds the restriction lifecycle fields; overtime and
  // string persistence are forced inert by branching in the loop, never by
  // mutating the saved settings (settings must round-trip unchanged).
  room.game = {
    started: true,
    gameId: randomUUID(), // one id per game instance, for word events
    seatUserIds: new Set(seats.map(x => x.userId).filter(u => u != null)), // batch 62
    seatIds: seats.map(x => ({ u: x.userId ?? null, d: x.deviceId || null, s: x.id })), // batch 80: who started (leavers are spliced out later)
    mode, // 'classic' | 'sabotage' (scramble returned above)
    settings: { ...room.settings },
    usedWords: new Set(),
    players: seats,
    currentIndex: Math.floor(Math.random() * gamePlayers.length),
    prompt: null,
    turnTimer: null,
    turnStartedAt: null,
    round: 0,
    turnAttempts: 0,         // invalid attempts in the current turn (for "most contested")
    mostContested: null,     // { word, player, attempts }
    wordVotes: Object.create(null), // word -> vote count ("Word of the Game")
    voters: new Set(),       // socket ids that have spent their one vote
    wordSubmitters: new Map(), // word -> submitting socket id (blocks self-votes)
    overtimeAnnounced: false, // has overtime:start fired this game?
    otCycle: null,           // overtime decay cycle { length, turns, decrements }
    persist: null,           // live passed-prompt record { prompt, facedBy, livesTaken }
    mostContestedPersist: null, // most lives taken by one prompt (2+): { prompt, livesTaken, solver }
    pendingRestriction: null,   // sabotage: letters the NEXT turn will consume (Set | null)
    currentRestriction: null,   // sabotage: letters active for the turn in progress
  };
  // Batch 100: Defuse Together and Haunting, Classic room settings like The Well.
  // One rule at a time (update_settings keeps them apart; this is the backstop).
  const b100Room = mode === 'classic' && !room.quickplay && !room.hidden;
  if (b100Room && room.settings.coop) coop.start(room.game);
  else if (b100Room && room.settings.haunting && !room.settings.well) haunting.start(room.game);
  // The Well (batch 94): a Classic room setting, never Quick Play or a duel room.
  if (mode === 'classic' && room.settings.well && !room.quickplay && !room.hidden && !room.game.coop) {
    room.game.well = { prompt: null, depth: 0, remaining: 0, seen: new Set() };
  }

  duelTagGame(room); // batch 93: who started this duel, and whether the public queue paired them
  io.to(code).emit('game_start');
  broadcastLobby(); // flip the in-progress badge in the public list
  console.log(`Game started in room ${code}${mode === 'sabotage' ? ' (sabotage)' : ''}`);
  secrets.gameStart(room.game); // batch 92
  startTurn(code);
}

// ── Duel rating (batch 93) ───────────────────────────────────────────────────
// Every finished duel between two accounts is recorded and, when it qualifies,
// rated (rules and maths in duelRating.js). This runs for everyone from the day
// it ships; the `duel_rating` preview switch only gates what players can SEE:
// the results line, the Career tile and the ladder.
// A duel is rated only from here, the server's own game-over path. Nothing a
// client sends can report a result. A server restart loses the game in memory,
// so an interrupted duel changes no rating.
const DUEL_CACHE_MS = 60 * 1000;
const DUEL_FAIL_MS = 10 * 1000;  // a failed or slow lookup counts as "unknown" this long, so callers do not pile up queries
const DUEL_RETRY_MS = 3000;      // a result that could not be written is tried once more after this, then dropped
// uid -> { at, ttl, promise }. The promise itself is cached, so there is never
// more than one lookup per account in flight. It resolves to the row (null =
// never played) or rejects when the rating is unknown right now.
const duelRowCache = new Map();
function duelRowFor(uid) {
  if (uid == null || storage.name !== 'postgres') return Promise.resolve(null);
  const hit = duelRowCache.get(uid);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.promise;
  const entry = { at: Date.now(), ttl: DUEL_CACHE_MS, promise: within(storage.getDuelRating(uid), 1500) };
  entry.promise.catch(() => { entry.at = Date.now(); entry.ttl = DUEL_FAIL_MS; });
  if (duelRowCache.size > 5000) duelRowCache.clear();
  duelRowCache.set(uid, entry);
  return entry.promise;
}
// Called once as a duel starts. Remembers the two starting seats and their
// accounts as they were at the start (a seat's account can change on a rebind),
// and whether this pairing came from the public queue. Only the FIRST game of a
// queue pairing can be rated: the pairing is used up here, so a rematch in the
// same room (which the host can start alone) is always a friendly.
function duelTagGame(room) {
  const game = room && room.game;
  if (!game || game.mode !== 'sabotage' || game.players.length !== 2) return;
  const uids = game.players.map(p => p.userId ?? null);
  const q = room.duelQueueUids;
  const queue = !!q && uids.every(u => u != null) && uids.slice().sort().join() === q.slice().sort().join();
  const rematch = !q && !!room.duelQueueUsed;
  room.duelQueueUids = null; room.duelQueueUsed = true;
  game.duel = { queue, rematch, done: false, seats: game.players.map(p => ({ seat: p, uid: p.userId ?? null, deviceId: p.deviceId || null })) };
}
function duelOnGameEnd(code, game, winner) {
  try {
    const d = game && game.duel;
    if (!d || d.done) return; // not a duel, or this game end already ran
    d.done = true;
    const w = winner && d.seats.find(x => x.seat === winner);
    const l = w && d.seats.find(x => x !== w);
    if (!w || !l) return; // no winner: nothing to rate, nothing to say
    // The winner's own connection was already gone when the loser timed out: nobody was playing.
    const verdict = duelRating.judge({ queue: d.queue, rematch: d.rematch, winner: w, loser: l, bothGone: !!winner.disconnectedAt,
      winnerWords: (winner.stats && winner.stats.words && winner.stats.words.length) || 0 });
    // Who gets told: the sockets in the room right now that may see the feature.
    const watchers = [...(io.sockets.adapter.rooms.get(code) || [])];
    const tell = (payload) => {
      for (const sid of watchers) {
        const sock = io.sockets.sockets.get(sid);
        if (sock && featureOn('duel_rating', sock.data.uid)) sock.emit('duel_rating', payload);
      }
    };
    const friendly = (reason) => ({ gameId: game.gameId, rated: false, reason, cap: duelRating.PAIR_CAP });
    // First, which game the results now on screen belong to; the client ignores a line for any other game.
    tell({ gameId: game.gameId, pending: true });
    if (!verdict.record || storage.name !== 'postgres') { tell(friendly(verdict.reason || 'friendly')); return; }
    const write = () => storage.recordDuelResult({ gameId: game.gameId, winnerId: w.uid, loserId: l.uid, eligible: verdict.eligible, reason: verdict.reason })
      .then(res => {
        if (!res || res.duplicate) return;
        duelRowCache.delete(w.uid); duelRowCache.delete(l.uid);
        if (!res.rated) { tell(friendly(res.reason)); return; }
        const line = (x, r) => ({ id: x.seat.id, rating: r.after, delta: r.delta, tier: duelRating.tierFor(r.after) });
        tell({ gameId: game.gameId, rated: true, players: [line(w, res.winner), line(l, res.loser)] });
      });
    // A busy or locked database: one more try a little later (the game id keeps
    // it idempotent), then the result is dropped. Nothing ever waits on this.
    write().catch(err => {
      console.error('duel rating write failed (will retry once):', err.message);
      setTimeout(() => write().catch(err2 => console.error('duel rating write dropped:', err2.message)), DUEL_RETRY_MS);
    });
  } catch (err) { console.error('duel rating failed:', err && err.message); }
}
// The Career tile. Returns {} for a viewer who may not see the feature, so the
// payload is byte-identical to before for them.
async function duelCareerField(req, targetUid) {
  try {
    const sess = authEnabled() ? readSession(req) : null;
    if (!featureOn('duel_rating', sess ? sess.uid : null) || storage.name !== 'postgres') return {};
    return { duel: duelRating.publicView(await duelRowFor(Number(targetUid))) };
  } catch (err) { console.error('duel rating read failed:', err.message); return {}; }
}
// The ladder: top 50 by rating among accounts with enough rated duels and a
// recent one (locked accounts never appear), plus the caller's own place.
// One query per minute however many people look.
let duelLadderCache = null; // { at, promise }
function duelLadderCached() {
  const now = Date.now();
  if (duelLadderCache && now - duelLadderCache.at < DUEL_CACHE_MS) return duelLadderCache.promise;
  const entry = { at: now, promise: storage.duelLadder() };
  entry.promise.catch(() => { if (duelLadderCache === entry) duelLadderCache = null; });
  duelLadderCache = entry;
  return entry.promise;
}
const duelName = (n) => (n && isAllowedIdentityText(n) && !removedWords.has(String(n).trim().toLowerCase())) ? String(n) : 'Player';
app.get('/duel/leaderboard', async (req, res, next) => {
  const sess = authEnabled() ? readSession(req) : null;
  const uid = sess ? Number(sess.uid) : null;
  if (!featureOn('duel_rating', uid)) return next(); // feature off: exactly what an unknown path returns
  res.set('Cache-Control', 'no-store');
  if (storage.name !== 'postgres') return res.json({ available: true, players: 0, entries: [], me: null, minGames: duelRating.LADDER_MIN_GAMES });
  try {
    const all = await within(duelLadderCached(), 4000);
    const row = (x, i) => ({ rank: i + 1, id: x.id, name: duelName(x.name), rating: x.rating, tier: duelRating.tierFor(x.rating),
      wins: x.wins, losses: x.losses, avatarUrl: x.avatarUrl, avatarAnimal: x.avatarAnimal });
    let me = null;
    if (uid != null) {
      const idx = all.findIndex(x => x.id === uid);
      if (idx !== -1) me = row(all[idx], idx);
      else {
        const mine = duelRating.publicView(await duelRowFor(uid).catch(() => null));
        if (mine.rated) me = { rank: null, id: uid, rating: mine.rating, tier: mine.tier, wins: mine.wins, losses: mine.losses, games: mine.games };
      }
    }
    res.json({ available: true, players: all.length, entries: all.slice(0, duelRating.LADDER_SIZE).map(row), me, minGames: duelRating.LADDER_MIN_GAMES, activeDays: duelRating.LADDER_ACTIVE_DAYS });
  } catch (err) {
    console.error('duel ladder read failed:', err.message);
    res.status(503).json({ error: 'leaderboard_unavailable' });
  }
});
// Admin: a sanity check before release (rated counts, top 10, latest results).
app.get('/admin/api/duel-ratings', adminRead(async () => ({ duel: await storage.adminDuelRatings(), tiers: duelRating.TIERS.map(t => ({ name: t.name, min: Number.isFinite(t.min) ? t.min : null })) })));


// ── Sabotage matchmaking ─────────────────────────────────────────────────────
// A single global FIFO queue. Press one button, get paired with whoever else is
// searching, the game starts immediately with a fixed server-owned config. No
// lobby, no settings, no room codes.
const sabotageQueue = []; // { socketId, name, deviceId, joinedAt }

function sabotageQueueRemove(socketId) {
  const i = sabotageQueue.findIndex(e => e.socketId === socketId);
  if (i !== -1) { sabotageQueue.splice(i, 1); return true; }
  return false;
}

// Live sabotage population: everyone searching, everyone seated awaiting ready,
// and everyone seated in an active (started, not ended) sabotage game.
function sabotageOnlineCount() {
  let n = sabotageQueue.length;
  for (const room of Object.values(rooms)) {
    if (room.pendingMatch) { n += room.players.length; continue; } // matched, awaiting ready
    // endGame nulls room.game, so a finished match no longer counts.
    if (room.game && room.game.started && room.game.mode === 'sabotage') {
      n += room.players.length;
    }
  }
  return n;
}
function broadcastSabotageOnline() {
  io.emit('sabotage_online', { count: sabotageOnlineCount() });
}

// Seat two queued sockets into a fresh hidden room and start immediately.
function sabotageMatch(a, b) {
  const code = generateCode();
  rooms[code] = {
    hostId: a.socketId, // first-queued hosts; postgame rematch reuses host-started flow
    players: [],
    settings: { ...SABOTAGE_SETTINGS }, // a copy, never the shared object
    playedWords: new Set(),
    isPublic: false,
    hidden: true, // never appears in the public lobby list
    lastActivity: Date.now(),
  };
  for (const e of [a, b]) {
    const sock = io.sockets.sockets.get(e.socketId);
    if (!sock) continue;
    sock.join(code);
    sock.data.roomCode = code;
    sock.data.name = e.name;
    rooms[code].players.push({ id: e.socketId, name: e.name, inGame: true, deviceId: e.deviceId, userId: e.userId ?? null });
  }
  // A departure between shift and here could leave < 2 seated; bail cleanly.
  if (rooms[code].players.length < 2) { delete rooms[code]; return; }
  rooms[code].duelQueueUids = [a.userId ?? null, b.userId ?? null]; // batch 93: the pair the public queue made
  for (const e of [a, b]) {
    const opp = e === a ? b : a;
    // room_joined MUST precede match_found (the client wires the room first).
    io.to(e.socketId).emit('room_joined', { code, socketId: e.socketId, mode: 'sabotage' });
    io.to(e.socketId).emit('match_found', { code, opponent: { name: opp.name } });
  }
  broadcastRoom(code); // roster for the client's idle ready-stage arena
  // The game does NOT start yet: both players must Ready within the window.
  rooms[code].pendingMatch = {
    ready: new Set(),
    timer: setTimeout(() => sabotageAbortMatch(code, 'timeout'), READY_WINDOW_MS),
  };
  broadcastSabotageOnline();
}

// Abort a match still awaiting ready (timeout or a seated player leaving).
// Readied-and-still-connected players go to the FRONT of the queue (they did
// nothing wrong); everyone else is dropped. The room is destroyed.
function sabotageAbortMatch(code, reason, leavingId) {
  const room = rooms[code];
  if (!room || !room.pendingMatch) return;
  const pm = room.pendingMatch;
  clearTimeout(pm.timer);
  const readySet = pm.ready;
  delete room.pendingMatch;
  const seated = room.players.slice(); // snapshot before teardown

  const requeue = [];
  for (const p of seated) {
    const connected = p.id !== leavingId && io.sockets.sockets.has(p.id);
    if (connected) io.to(p.id).emit('match_cancelled', { reason });
    if (connected && readySet.has(p.id)) {
      requeue.push({ socketId: p.id, name: p.name, deviceId: p.deviceId, userId: p.userId ?? null, joinedAt: Date.now() });
    }
  }
  // Destroy the room: leave the socket.io room, clear roomCode, and reuse the
  // empty-room cleanup in removePlayerFromRoom (room.game is null while pending,
  // so no game teardown runs; the last removal deletes rooms[code]).
  for (const p of seated) {
    const sock = io.sockets.sockets.get(p.id);
    if (sock) { sock.leave(code); sock.data.roomCode = null; }
    removePlayerFromRoom(code, p.id);
  }
  // Front of the line, preserving the original pairing order.
  for (let i = requeue.length - 1; i >= 0; i--) sabotageQueue.unshift(requeue[i]);
  sabotageRunMatcher(); // re-queued players may match instantly
  broadcastSabotageOnline();
}

function sabotageRunMatcher() {
  while (sabotageQueue.length >= 2) {
    const a = sabotageQueue.shift();
    const b = sabotageQueue.shift();
    sabotageMatch(a, b);
  }
}

// Batch 81: a socket is admitted once living rarity is ready (instant when off).
io.use((socket, next) => {
  if (liveRarity.isReady()) return next();
  liveRarity.waitReady(LIVE_READY_CAP_MS).then(() => next());
});
// Batch 79: nothing a client sends may take the server down. Every socket
// handler runs inside a guard: a missing or null payload becomes {}, and any
// error is logged and swallowed instead of crashing every room in memory.
function guardSocket(socket) {
  const rawOn = socket.on.bind(socket);
  socket.on = (event, handler) => rawOn(event, (...args) => {
    try {
      if (args.length === 0 || args[0] == null) args[0] = {};
      const out = handler(...args);
      if (out && typeof out.catch === 'function') out.catch(err => console.error(`socket handler ${event} failed:`, err && err.message));
    } catch (err) {
      console.error(`socket handler ${event} failed:`, err && err.message);
    }
  });
}
process.on('uncaughtException', (err) => { console.error('uncaught exception (kept running):', err && err.stack || err); });
process.on('unhandledRejection', (err) => { console.error('unhandled rejection (kept running):', err && err.stack || err); });

io.on('connection', (socket) => {
  guardSocket(socket);
  console.log('a user connected');
  // Batch 42: read the session once per connection from the handshake cookie.
  // Auth disabled or no cookie yields null; this never throws. Every player /
  // seat / queue entry created from this socket copies it as userId.
  socket.data.uid = readSessionFromCookieHeader(socket.handshake.headers.cookie || '')?.uid ?? null;
  if (socket.data.uid != null) socket.data.uid = Number(socket.data.uid);
  presenceAdd(socket.data.uid, socket.id); // batch 63
  loadSocketBlocks(socket); // batch 84
  socket.emit('features', featuresFor(socket.data.uid)); // batch 90
  socket.emit('sabotage_online', { count: sabotageOnlineCount() }); // correct landing card at once

  // Clients on the landing page subscribe to the public lobby feed.
  socket.on('lobby:subscribe', () => {
    socket.join('lobby');
    socket.emit('lobby_update', publicLobbyList());
  });
  socket.on('lobby:unsubscribe', () => {
    socket.leave('lobby');
  });

  // ── Sabotage queue ──
  socket.on('sabotage_queue_join', ({ name, deviceId }) => {
    if (typeof name !== 'string' || !name.trim()) return; // same validation as create_room
    name = name.trim().slice(0, 20); // batch 57: same cap and filter as room names
    if (!isAllowedIdentityText(name)) { socket.emit('join_error', 'Pick a different name.'); return; }
    sabotageQueueRemove(socket.id); // re-join replaces the existing entry
    sabotageQueue.push({
      socketId: socket.id,
      name: name.trim(),
      deviceId: String(deviceId || '').trim().slice(0, 64) || null,
      userId: socket.data.uid ?? null,
      joinedAt: Date.now(),
    });
    broadcastSabotageOnline();
    sabotageRunMatcher(); // pairs off the moment two are waiting
  });
  socket.on('sabotage_queue_leave', () => {
    if (sabotageQueueRemove(socket.id)) broadcastSabotageOnline();
  });
  // A matched player signals ready. When both seated players are ready the game
  // starts (beginGame); until then the match sits in its pendingMatch window.
  socket.on('sabotage_ready', () => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if (!room || !room.pendingMatch) return;
    if (!room.players.some(p => p.id === socket.id)) return; // seated players only
    const pm = room.pendingMatch;
    pm.ready.add(socket.id);
    io.to(code).emit('sabotage_ready_state', { readyIds: [...pm.ready] });
    if (room.players.every(p => pm.ready.has(p.id))) {
      clearTimeout(pm.timer);
      delete room.pendingMatch;
      beginGame(code); // game_start + first turn_start follow at once
      broadcastSabotageOnline();
    }
  });

  // Batch 59: name validation shared by create, join and Quick Play.
  function cleanRoomName(name) {
    if (typeof name !== 'string' || !name.trim()) return null;
    const n = name.trim().slice(0, 20).trim(); // batch 57: guest names were uncapped
    if (!isAllowedIdentityText(n)) { socket.emit('join_error', 'Pick a different name.'); return null; }
    return n;
  }
  // Batch 84: a socket that enters a room while still seated in another one
  // leaves the old room first (the same thing 'leave_room' does), so it never
  // counts as a player in two rooms.
  function leaveCurrentRoom() {
    const code = socket.data.roomCode;
    if (code && rooms[code] && rooms[code].players.some(p => p.id === socket.id)) {
      // Walking out of a duel's ready window cancels the match for the other player (same as a disconnect).
      if (rooms[code].pendingMatch) { socket.leave(code); sabotageAbortMatch(code, 'opponent_left', socket.id); socket.data.roomCode = null; return; }
      socket.leave(code);
      const stillExists = removePlayerFromRoom(code, socket.id);
      if (stillExists) { broadcastRoom(code); qpSync(code); }
      broadcastLobby();
    }
    socket.data.roomCode = null;
  }
  // Batch 59: the body of create_room, reused by Quick Play.
  function enterNewRoom(name, devId, gameMode, isPublic, quickplay) {
    if (sabotageQueueRemove(socket.id)) broadcastSabotageOnline(); // queuing and entering a room are mutually exclusive
    const code = generateCode();
    rooms[code] = {
      hostId: socket.id,
      players: [],
      settings: { ...DEFAULT_SETTINGS, mode: gameMode },
      playedWords: new Set(), // words played across this room's session (Feature 5)
      isPublic: isPublic !== false, // public by default; private is an opt-out
      lastActivity: Date.now(),
      quickplay: !!quickplay, // batch 59: auto-seat, auto-start, auto-rematch
    };
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.name = name;
    rooms[code].players.push({ id: socket.id, name, inGame: false, deviceId: devId, userId: socket.data.uid ?? null });
    socket.emit('room_joined', { code, socketId: socket.id, mode: gameMode, quickplay: !!quickplay });
    noteFirstJoin(rooms[code], socket.data.uid, devId); // batch 84
    broadcastRoom(code);
    broadcastLobby();
    console.log(`Room ${code} created by ${name} (${rooms[code].isPublic ? 'public' : 'private'}${quickplay ? ', quick play' : ''})`);
    return code;
  }
  // Batch 59: the body of join_room after the room lookup, reused by Quick Play.
  function enterExistingRoom(upper, name, devId) {
    const room = rooms[upper];
    if (sabotageQueueRemove(socket.id)) broadcastSabotageOnline(); // queuing and entering a room are mutually exclusive

    // Reconnect grace: a started game holding a graced seat for THIS device is a
    // REBIND, not a join. (A live, non-graced seat with the same device is two
    // tabs - fall through to the normal join / room-full rejection below.)
    const game = room.game;
    if (game && game.started && devId) {
      const seat = game.players.find(p => p.disconnectedAt && p.deviceId === devId);
      if (seat) { rebindSeat(upper, seat, socket); return; }
    }
    // Batch 85: a lobby seat held through a short disconnect goes back to its owner.
    const heldLobby = room.players.find(p => p.lobbyGraceTimer &&
      ((devId && p.deviceId === devId) || (socket.data.uid != null && p.userId === socket.data.uid)));
    if (heldLobby) { rebindLobbySeat(upper, heldLobby, socket); return; }
    // Batch 87: this device already holds a live seat in the running game. That is
    // either a second tab, or a phone that changed networks and whose old connection
    // is dead but not yet noticed (which can take 45 s). Ask the old connection to
    // answer; if it does not within 3 s it is closed, which frees the seat for this one.
    const liveSeat = game && game.started && devId
      ? game.players.find(p => !p.disconnectedAt && p.deviceId === devId && p.id !== socket.id) : null;
    const full = room.settings.mode === 'sabotage' ? room.players.length >= 2
      : room.players.length >= (room.quickplay ? QP_MAX_PLAYERS : ROOM_MAX_PLAYERS);
    if (liveSeat) {
      const probing = probeSeatConnection(liveSeat, dead => {
        // In a full room this connection could not wait inside the room, so take the freed seat here.
        if (!full) return; // not full: it joined as a watcher and the disconnect handler hands it the seat
        const r = rooms[upper];
        const stillThere = r && r.game === game && game.players.includes(liveSeat);
        if (dead && stillThere && liveSeat.disconnectedAt && socket.connected && !socket.data.roomCode) {
          if (sabotageQueueRemove(socket.id)) broadcastSabotageOnline(); // it may have queued for a duel while waiting
          rebindSeat(upper, liveSeat, socket);
        } else if (socket.connected && !socket.data.roomCode) {
          socket.emit('join_error', !stillThere ? 'That game has ended.' : room.settings.mode === 'sabotage' ? 'This match is full.' : 'This room is full.');
        }
      });
      if (probing && full) return; // answered when the check comes back
    }
    if (!room.quickplay && room.settings.mode !== 'sabotage' && room.players.length >= ROOM_MAX_PLAYERS) {
      socket.emit('join_error', 'This room is full.');
      return;
    }
    // Sabotage is a strict 1v1: a non-rebind third socket is rejected. (Batch 35
    // removed the old code-join guard on the assumption sabotage rooms are never
    // joined by code; reconnect now joins by code, so the guard is restored.)
    // Quick Play rooms hold QP_MAX_PLAYERS however you arrive (link, invite, friend join).
    if (room.quickplay && room.players.length >= QP_MAX_PLAYERS) {
      socket.emit('join_error', 'This room is full.');
      return;
    }
    if (room.settings.mode === 'sabotage' && room.players.length >= 2) {
      socket.emit('join_error', 'This match is full.');
      return;
    }
    room.players.push({ id: socket.id, name, inGame: false, deviceId: devId, userId: socket.data.uid ?? null });
    socket.join(upper);
    socket.data.roomCode = upper;
    socket.data.name = name;
    socket.emit('room_joined', { code: upper, socketId: socket.id, mode: room.settings.mode, quickplay: !!room.quickplay });
    ach.onJoin(socket.data.uid, upper); // batch 80: an accepted room invite
    touch(upper);
    broadcastRoom(upper);
    noteFirstJoin(room, socket.data.uid, devId);
    sendChatHistory(socket, room, devId); // batch 84: after the roster, so the client knows its own name
    broadcastLobby();
    console.log(`${name} joined room ${upper}`);
  }

  socket.on('create_room', ({ name, isPublic, deviceId, mode }) => {
    name = cleanRoomName(name);
    if (!name) return;
    const devId = String(deviceId || '').trim().slice(0, 64) || null;
    const gameMode = ROOM_MODES.includes(mode) ? mode : 'classic'; // rooms are classic/scramble only; sabotage is matchmade
    leaveCurrentRoom(); // batch 84
    enterNewRoom(name, devId, gameMode, isPublic, false);
  });

  socket.on('join_room', ({ code, name, deviceId }) => {
    if (!code) return;
    name = cleanRoomName(name);
    if (!name) return;
    const upper = String(code).trim().toUpperCase();
    // Batch 84: after too many wrong codes, this socket waits a minute.
    const now = Date.now();
    if (socket.data.joinBlockedUntil && now < socket.data.joinBlockedUntil) {
      socket.emit('join_error', 'Too many wrong codes. Wait a minute and try again.');
      return;
    }
    if (!rooms[upper]) {
      const fails = (socket.data.joinFails || []).filter(t => now - t < JOIN_FAIL_WINDOW_MS);
      fails.push(now); socket.data.joinFails = fails;
      if (fails.length >= JOIN_FAIL_MAX) { socket.data.joinBlockedUntil = now + JOIN_FAIL_WINDOW_MS; socket.data.joinFails = []; }
      socket.emit('join_error', 'Room not found. Check the code and try again.');
      return;
    }
    // Batch 84: already seated in this very room (a repeated join): nothing to do.
    if (socket.data.roomCode === upper && rooms[upper].players.some(p => p.id === socket.id)) return;
    const devId = String(deviceId || '').trim().slice(0, 64) || null;
    // Batch 85: between games, a room whose only members are seats held in lobby
    // grace is closed to everyone but those members (it is about to close, or
    // its owner is about to come back).
    {
      const t = rooms[upper];
      if (!(t.game && t.game.started) && t.players.length && t.players.every(p => p.lobbyGraceTimer) &&
          !t.players.some(p => (devId && p.deviceId === devId) || (socket.data.uid != null && p.userId === socket.data.uid))) {
        socket.emit('join_error', 'Room not found. Check the code and try again.');
        return;
      }
    }
    // A join that would be refused as full must not cost the player the seat they
    // already have somewhere else (a held seat of theirs in the target still rebinds).
    if (socket.data.roomCode && socket.data.roomCode !== upper) {
      const target = rooms[upper];
      const held = (target.game && target.game.started && target.game.players.some(p => p.disconnectedAt &&
        ((devId && p.deviceId === devId) || (socket.data.uid != null && p.userId === socket.data.uid))))
        || target.players.some(p => p.lobbyGraceTimer && // batch 85
          ((devId && p.deviceId === devId) || (socket.data.uid != null && p.userId === socket.data.uid)));
      if (!held && !target.quickplay && target.settings.mode !== 'sabotage' && target.players.length >= ROOM_MAX_PLAYERS) { socket.emit('join_error', 'This room is full.'); return; }
      if (!held && target.quickplay && target.players.length >= QP_MAX_PLAYERS) { socket.emit('join_error', 'This room is full.'); return; }
      if (!held && target.settings.mode === 'sabotage' && target.players.length >= 2) { socket.emit('join_error', 'This match is full.'); return; }
    }
    leaveCurrentRoom(); // batch 84
    enterExistingRoom(upper, name, devId);
  });

  // Batch 59: Quick Play. Fullest open Quick Play room of the mode, else a new one.
  socket.on('quick_play', ({ name, deviceId, mode } = {}) => {
    name = cleanRoomName(name);
    if (!name) return;
    // Already in a Quick Play room (a double click): stay. In any other room: leave it first (batch 84).
    if (socket.data.roomCode && rooms[socket.data.roomCode] && rooms[socket.data.roomCode].quickplay
      && rooms[socket.data.roomCode].players.some(p => p.id === socket.id)) return;
    leaveCurrentRoom();
    const devId = String(deviceId || '').trim().slice(0, 64) || null;
    const gameMode = ROOM_MODES.includes(mode) ? mode : 'classic';
    const target = qpPick(gameMode);
    if (target) enterExistingRoom(target, name, devId);
    else enterNewRoom(name, devId, gameMode, true, true);
  });

  socket.on('join_game', async () => {
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const player = rooms[code].players.find(p => p.id === socket.id);
    const other = player && !player.inGame ? otherSeatOf(rooms[code], player) : null;
    if (other) { // batch 85: one seat per person
      const room = rooms[code];
      if (room.game && room.game.started) { // mid-game the seat stays where it is; the second tab watches
        socket.emit('seat_refused', 'You are already playing in this room from another tab.');
        return;
      }
      // Between games the newest tab wins, so a phone that changed networks is
      // not locked out by its own dead connection. The old tab is told and watches.
      other.inGame = false;
      if (room.hostId === other.id) room.hostId = player.id;
      io.to(other.id).emit('seat_refused', 'You took your seat in this room from another tab.');
    }
    if (player) {
      player.inGame = true;
      // Batch 47: snapshot the account's identity ONCE at the lobby phase (a
      // single awaited DB read here is fine; gameplay paths stay DB-free).
      // Guests get nothing and the client derives a hash animal.
      if (socket.data.uid && player.avatarUrl === undefined) {
        try {
          const acct = await storage.getAccount(socket.data.uid);
          player.avatarUrl = acct ? (acct.avatarUrl || null) : null;
          player.avatarAnimal = acct ? (acct.avatarAnimal || null) : null;
          player.flairTitle = acct ? (acct.flairTitle || null) : null;
        } catch (e) { /* guests / failures fall back to hash animal */ }
      }
    }
    if (!rooms[code]) return; // the room can close during the awaited read
    touch(code);
    broadcastRoom(code);
    qpSync(code, { joined: !other }); // batch 59; a seat moving between one person's tabs is not a new arrival
  });

  socket.on('leave_game', () => {
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const player = rooms[code].players.find(p => p.id === socket.id);
    if (player) player.inGame = false;
    hostFollowsSeats(rooms[code]); // batch 111: a host who stands up hands the room to someone still playing
    touch(code);
    broadcastRoom(code);
    qpSync(code); // batch 59
  });

  socket.on('update_settings', (settings) => {
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    if (rooms[code].hostId !== socket.id) return;
    // Batch 85: Quick Play and duel rooms have a server-owned setup.
    if (rooms[code].quickplay || rooms[code].hidden || rooms[code].settings.mode === 'sabotage') return;
    // Lobby-only in effect: a running game snapshots settings at start, so
    // changes here only ever apply to the NEXT game. Mode is whitelisted; an
    // omitted or invalid mode preserves the current one.
    const prevMode = rooms[code].settings.mode || 'classic';
    const nextMode = ROOM_MODES.includes(settings.mode) ? settings.mode : prevMode; // sabotage is not a room mode
    const prevWell = !!rooms[code].settings.well; // batch 94
    const prevCoop = !!rooms[code].settings.coop, prevHaunt = !!rooms[code].settings.haunting; // batch 100
    rooms[code].settings = {
      timerDuration: clamp(settings.timerDuration, 5, 30),
      startingLives: clamp(settings.startingLives, 1, 5),
      stringLength:  clamp(settings.stringLength,  2, 4),
      longWordBonus: !!settings.longWordBonus,
      overtime:      !!settings.overtime,
      overtimeStart: clamp(settings.overtimeStart, 1, 200),
      stringPersistence: !!settings.stringPersistence,
      mode: nextMode,
    };
    // The Well (batch 94): only a host who has the feature can turn it on. Anyone
    // hosting can turn it off. A client that does not send the field leaves it as is.
    {
      let well = prevWell;
      if (settings.well === false) well = false;
      else if (settings.well === true) well = prevWell || featureOn('the_well', socket.data.uid);
      if (well) rooms[code].settings.well = true; // absent when off: the payload is unchanged for every other room
    }
    // Batch 100: Defuse Together and Haunting, gated exactly like The Well. One of
    // the three rules at a time: a switch the host has just turned on wins and
    // turns the others off (the client unticks them at once too).
    {
      const want = (key, prev, feature) => settings[key] === false ? false
        : settings[key] === true ? (prev || featureOn(feature, socket.data.uid)) : prev;
      let coopOn = want('coop', prevCoop, 'defuse_together');
      let hauntOn = want('haunting', prevHaunt, 'haunting');
      let wellOn = !!rooms[code].settings.well;
      if (coopOn && !prevCoop) { wellOn = false; hauntOn = false; }
      else if (wellOn && !prevWell) { coopOn = false; hauntOn = false; }
      else if (hauntOn && !prevHaunt) { coopOn = false; wellOn = false; }
      else if (coopOn) { wellOn = false; hauntOn = false; }
      else if (wellOn) hauntOn = false;
      if (!wellOn) delete rooms[code].settings.well;
      if (coopOn) rooms[code].settings.coop = true; // absent when off, like well
      if (hauntOn) rooms[code].settings.haunting = true;
    }
    touch(code);
    broadcastRoom(code);
    broadcastLobby(); // settings summary shown in the public list
  });

  socket.on('start_game', () => {
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const room = rooms[code];
    if (room.hostId !== socket.id) return;
    if (room.game && room.game.started) return;
    const gamePlayers = room.players.filter(p => p.inGame && !p.disconnectedAt); // batch 85
    if (gamePlayers.length < 2) return; // scramble and classic share the 2+ gate
    beginGame(code);
  });

  socket.on('submit_word', ({ word }) => {
    if (typeof word !== 'string' || word.length > 64) return; // batch 79: no real word is longer; never relay or store a giant string
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const game = rooms[code].game;
    if (!game || !game.started) return;

    // Scramble accepts from ANY alive, unlocked player during the round; its
    // own path handles validation, claiming, secrecy, and stats.
    if (game.mode === 'scramble') { handleScrambleSubmit(code, socket, word); return; }

    // ── Classic: only the current player, unchanged. ──
    const current = game.players[game.currentIndex];
    if (!current || current.id !== socket.id) return; // never trust the client
    if (typeof word !== 'string') return;

    const normalized = word.trim().toLowerCase();
    if (!normalized) return;
    touch(code);

    // AFK presence (batch 52): any real submission by the current player, valid
    // or not, proves they are present and resets their consecutive-timeout count.
    current.afkTimeouts = 0;

    // Sabotage: before dictionary validation, reject any word using a disabled
    // letter. This is a free retry exactly like an invalid word (turnAttempts
    // increments, the timer keeps running).
    if (game.mode === 'sabotage' && game.currentRestriction && game.currentRestriction.size) {
      const offending = [...new Set(normalized)].filter(ch => game.currentRestriction.has(ch)).sort();
      if (offending.length) {
        current.stats.submissions.push({ word: normalized, valid: false, timeToAnswer: Date.now() - game.turnStartedAt, turnNumber: game.round });
        current.stats.currentStreak = 0;
        game.turnAttempts += 1;
        secrets.rejected(game, current, normalized); // batch 92
        io.to(code).emit('word_rejected', {
          playerId: current.id,
          playerName: current.name,
          word: normalized,
          reason: 'restricted',
          letters: offending,
        });
        try { bombLines.onRejected({ code, room: rooms[code], word: normalized, prompt: game.prompt, reason: 'restricted' }); } catch (err) { console.error('bomb line failed:', err && err.message); } // batch 99
        storage.recordWordRejection({
          mode: game.mode === 'sabotage' ? 'sabotage' : 'multiplayer', deviceId: current.deviceId, userId: current.userId,
          gameId: game.gameId, word: normalized, reason: 'restricted',
        }).catch(err => console.error('word_rejection insert failed:', err.message));
        return;
      }
    }

    const result = isValidWord(normalized, game.prompt, game.usedWords);
    if (!result.valid) {
      // No advance, no timer reset - the active player keeps the remaining time.
      current.stats.submissions.push({ word: normalized, valid: false, timeToAnswer: Date.now() - game.turnStartedAt, turnNumber: game.round });
      current.stats.currentStreak = 0;
      game.turnAttempts += 1;
      secrets.rejected(game, current, normalized); // batch 92
      io.to(code).emit('word_rejected', {
        playerId: current.id,
        playerName: current.name,
        word: normalized,
        reason: result.reason,
      });
      try { bombLines.onRejected({ code, room: rooms[code], word: normalized, prompt: game.prompt, reason: result.reason }); } catch (err) { console.error('bomb line failed:', err && err.message); } // batch 99
      storage.recordWordRejection({
        mode: game.mode === 'sabotage' ? 'sabotage' : (game.coop ? 'coop' : 'multiplayer'), deviceId: current.deviceId, userId: current.userId, // batch 100: co-op tag
        gameId: game.gameId, word: normalized, reason: result.reason,
      }).catch(err => console.error('word_rejection insert failed:', err.message));
      return;
    }

    game.usedWords.add(normalized);
    game.wordSubmitters.set(normalized, current.id);
    const timeMs = Date.now() - game.turnStartedAt;
    // Rarity tier + first-time-in-this-room-session flag (Feature 5)
    const tier = getWordTier(normalized);
    const points = getWordScore(normalized); // batch 81: graded once per accepted word
    const live = getWordLive(normalized);
    const firstTimeThisGame = !rooms[code].playedWords.has(normalized);
    rooms[code].playedWords.add(normalized);
    current.stats.words.push({ word: normalized, length: normalized.length, timeMs, prompt: game.prompt, tier, points, fuseMs: Math.round((game.effTimer || 0) * 1000) }); // batch 98: fuseMs for dares
    secrets.accepted(game, current, normalized, timeMs); // batch 92
    (game.wordLog || (game.wordLog = [])).push({ word: normalized, tier, score: points, prompt: game.prompt }); // batch 85: replayed to a rejoining player
    // Persistence spine: one event per accepted word, fire-and-forget (rule:
    // gameplay never blocks on the database).
    storage.recordWordEvent({
      // Batch 100: co-op words are tagged 'coop' and count for rarity, the vault and legendaries like any room game.
      mode: game.mode === 'sabotage' ? 'sabotage' : (game.coop ? 'coop' : 'multiplayer'), deviceId: current.deviceId, userId: current.userId, gameId: game.gameId,
      round: game.round, word: normalized, tier, points, ms: timeMs, prompt: game.prompt,
    }).catch(err => console.error('word_event insert failed:', err.message));
    current.stats.answerTimes.push(timeMs);
    current.stats.submissions.push({ word: normalized, valid: true, timeToAnswer: timeMs, turnNumber: game.round });
    current.stats.currentStreak += 1;
    if (current.stats.currentStreak > current.stats.longestStreak) {
      current.stats.longestStreak = current.stats.currentStreak;
    }
    const attemptsForWord = game.turnAttempts + 1; // failed tries this turn + the winner
    if (!game.mostContested || attemptsForWord > game.mostContested.attempts) {
      game.mostContested = { word: normalized, player: current.name, attempts: attemptsForWord };
    }

    clearTurnTimer(game);

    // String persistence: a solve retires the passed prompt.
    if (game.settings.stringPersistence && game.persist && game.persist.prompt === game.prompt) {
      recordContestedPrompt(game, current.name);
      game.persist = null;
    }

    io.to(code).emit('word_accepted', {
      playerId: current.id,
      playerName: current.name,
      word: normalized,
      tier,
      live, // batch 81
      score: points, // lets clients spot a new game-high word
      prompt: game.prompt,             // so lists can highlight the substring
      firstTimeThisGame,
    });

    // ── Alphabet tracker + bonuses ──
    // Sabotage has no alphabet lives: the whole tracker/bonus block is skipped,
    // so an accepted word never lights a letter, never emits alphabet_update /
    // letter_bonus / alphabet_bonus, and never grants an extra life or bumps
    // stats.extraLives. Classic and scramble are unchanged.
    // Batch 100: co-op skips it too: the shared pool is fixed, so no alphabet lives.
    if (game.mode !== 'sabotage' && !game.coop) {
      for (const ch of normalized) {
        if (ch >= 'a' && ch <= 'z') current.alphabet.add(ch);
      }

      // Long-word bonus (host-toggleable): 12+ letters lights one random unlit letter.
      let bonusLetter = null;
      if (game.settings.longWordBonus && normalized.length >= LONG_WORD_LENGTH) {
        const unlit = [];
        for (let c = 97; c <= 122; c++) {
          const ch = String.fromCharCode(c);
          if (!current.alphabet.has(ch)) unlit.push(ch);
        }
        if (unlit.length) {
          bonusLetter = unlit[Math.floor(Math.random() * unlit.length)];
          current.alphabet.add(bonusLetter);
          current.stats.longWordBonuses += 1;
        }
      }

      // Completing the alphabet grants a life and resets the tracker (repeatable).
      let gainedLife = false;
      if (current.alphabet.size >= ALPHABET_GOAL) {
        current.lives += 1;
        current.stats.extraLives += 1;
        current.alphabet = new Set();
        gainedLife = true;
      }

      // The submitting player owns this tracker; only they render the tiles.
      socket.emit('alphabet_update', { letters: [...current.alphabet] });
      if (bonusLetter) {
        io.to(code).emit('letter_bonus', {
          playerId: current.id, playerName: current.name, letter: bonusLetter,
        });
      }
      if (gainedLife) {
        io.to(code).emit('alphabet_bonus', {
          playerId: current.id, playerName: current.name, lives: current.lives,
        });
      }
    }

    // Sabotage: this valid word disables its distinct letters for the opponent's
    // next (and only next) turn. No cap; the restriction constrains its author
    // too, which is what balances it.
    if (game.mode === 'sabotage') game.pendingRestriction = new Set(normalized);

    // The Well (batch 94): the prompt stays. If that was its last answer it runs dry.
    if (game.well && game.well.prompt) {
      game.well.depth += 1;
      game.well.lastDry = null;
      // Counted again on every word (cheap), so a word an admin removed mid-well
      // can never leave the next player on a prompt with no answers.
      game.well.remaining = unplayedCount(game.well.prompt, game.usedWords);
      if (game.well.remaining <= 0) wellDry(code, game, null);
    }

    const roomMode = game.coop ? 'coop' : (rooms[code].quickplay ? 'quickplay-' : '') + game.mode; // batch 100
    const playedPrompt = game.prompt, msLeft = Math.round((game.effTimer || 0) * 1000) - timeMs; // batch 99
    // Batch 100: in co-op the word clears a prompt; the 40th wins the game for the table.
    if (game.coop && coop.cleared(game)) {
      endGame(code, null);
    } else {
      game.currentIndex = nextAliveIndex(game, game.currentIndex);
      startTurn(code);
    }
    // Batch 91: after the turn has passed, never over the fuse that just ended.
    try { nuke.onAccepted({ code, game, player: current, word: normalized, roomMode }); } catch (err) { console.error('nuke hook failed:', err && err.message); }
    // Batch 99: after the turn has passed. The honk skips the player whose fuse just lit.
    try {
      const next = game.players[game.currentIndex];
      honk.onTurnPassed({ code, room: rooms[code], word: normalized, currentId: next && next.id });
      bombLines.onAccepted({ code, room: rooms[code], word: normalized, prompt: playedPrompt, tier, msLeft });
    } catch (err) { console.error('batch 99 hook failed:', err && err.message); }
  });

  // Batch 91: a player who reconnects, joins late or just got the feature asks
  // which Nuke marks this game already has. Nothing is sent without the feature.
  socket.on('nuke_sync', () => {
    const t = Date.now();
    if (socket.data.nukeSyncAt && t - socket.data.nukeSyncAt < 1000) return;
    socket.data.nukeSyncAt = t;
    if (!featureOn('nuke', socket.data.uid)) return;
    const code = socket.data.roomCode;
    const game = code && rooms[code] && rooms[code].game;
    if (!game || !game.started) return;
    try { socket.emit('nuke_state', nuke.stateFor(game)); } catch (err) { console.error('nuke hook failed:', err && err.message); }
  });

  // It Was Right There (batch 94): the client says once per connection when the
  // player has switched the line off, so the server never sends it.
  // Batch 100: Haunting. A ghost (a seat out of lives in a Haunting game) opens
  // a choice, flips one of three face-down prompts, and names a living player.
  // Every rule and check is in haunting.js; anything else is ignored.
  const hauntSeat = () => {
    const code = socket.data.roomCode;
    const game = code && rooms[code] && rooms[code].game;
    if (!game || !game.started || !game.haunt) return null;
    const seat = game.players.find(p => p.id === socket.id);
    return seat && seat.lives <= 0 ? { game, seat } : null;
  };
  socket.on('haunt:open', () => { const h = hauntSeat(); if (h) haunting.open(h.game, h.seat); });
  socket.on('haunt:flip', (p) => { const h = hauntSeat(); if (h) haunting.flip(h.game, h.seat, p && p.card); });
  socket.on('haunt:assign', (p) => {
    const h = hauntSeat();
    if (h && p && typeof p.victimId === 'string' && p.victimId.length < 64) haunting.assign(h.game, h.seat, p.victimId);
  });

  socket.on('right_there_pref', (p) => {
    const now = Date.now(); // at most 5 changes per 10 seconds per connection
    const recent = (socket.data.rtPrefTimes || []).filter(t => now - t < 10000);
    if (recent.length >= 5) return;
    recent.push(now); socket.data.rtPrefTimes = recent;
    socket.data.noRightThere = !(p && p.on === true);
  });

  socket.on('typing', ({ text }) => {
    if (typeof text !== 'string') return;
    if (text.length > 64) text = text.slice(0, 64); // batch 79
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const game = rooms[code].game;
    if (!game || !game.started) return;
    // Secrecy (hard rule): the typing relay would leak a live word, so it is
    // suppressed entirely on scramble rooms.
    if (game.mode === 'scramble') return;
    const current = game.players[game.currentIndex];
    if (!current || current.id !== socket.id) return; // only the active player
    current.b98Typed = { round: game.round, gameId: game.gameId, text }; // batch 98: Half Burnt Slip
    // Cosmetic channel: mirror raw, unfiltered, to everyone else in the room.
    socket.to(code).emit('typing', { playerId: current.id, text: String(text == null ? '' : text) });
    secrets.typing(game, socket.id, text); // batch 97: Finish Their Sentence keeps the last text per seat
  });

  // Batch 63: invite a recent co-player (signed in, shared a game, online) to
  // this room. The invite carries the room code, so private rooms work too.
  // Limits are per ACCOUNT (all tabs share them) and every attempt counts, so
  // the reply cannot be used to probe who is online. "Not a co-player" and
  // "offline" give the same answer.
  socket.on('invite', async (payload) => {
    const reply = (ok, reason) => socket.emit('invite_result', { toUserId: payload && payload.toUserId, ok, reason: reason || null });
    try {
      const from = socket.data.uid;
      const to = Number(payload && payload.toUserId);
      const code = socket.data.roomCode;
      const room = code && rooms[code];
      if (from == null) return reply(false, 'sign_in');
      if (!room || room.settings.mode === 'sabotage') return reply(false, 'no_room');
      if (!Number.isInteger(to) || to <= 0 || to === from) return reply(false, 'invalid');
      const now = Date.now();
      const log = (inviteLog.get(from) || []).filter(e => now - e.at < INVITE_RATE_WINDOW_MS);
      if (log.length >= INVITE_RATE_MAX) { inviteLog.set(from, log); return reply(false, 'rate'); }
      if (log.some(e => e.to === to && now - e.at < INVITE_REPEAT_MS)) { inviteLog.set(from, log); return reply(false, 'repeat'); }
      log.push({ to, at: now }); // reserved before any await: a burst cannot slip past
      inviteLog.set(from, log);
      // Friends can always invite each other; otherwise you must have shared a game.
      if (!(await storage.areFriends(from, to)) && !(await storage.hasPlayedWith(from, to))) return reply(false, 'unavailable');
      if (await storage.isBlockedEither(from, to)) return reply(false, 'unavailable'); // batch 70
      const acct = await storage.getAccount(from);
      if (!acct || acct.locked) return reply(false, 'not_allowed');
      const target = await storage.getAccount(to);
      // Re-check after the awaits: the sender may have left or the room closed.
      if (socket.data.uid !== from || socket.data.roomCode !== code || rooms[code] !== room) return reply(false, 'no_room');
      // Batch 68: appearing offline and really offline are one check with one
      // answer, placed after the room re-check so no ordering can tell them apart.
      const targets = onlineUsers.get(to);
      if (!target || target.appearOffline || !targets || !targets.size) return reply(false, 'unavailable');
      const inbox = (inviteInbox.get(to) || []).filter(t => now - t < INVITE_RATE_WINDOW_MS);
      if (inbox.length >= INVITE_INBOX_MAX) { inviteInbox.set(to, inbox); return reply(false, 'unavailable'); }
      const fromName = isAllowedIdentityText(acct.displayName || '') ? acct.displayName : 'Player';
      let delivered = 0, busy = 0;
      for (const sid of targets) {
        const s = io.sockets.sockets.get(sid);
        if (!s || s.data.roomCode === code) continue; // already here
        const theirs = s.data.roomCode && rooms[s.data.roomCode];
        // Never interrupt a sabotage match or someone searching for one.
        if ((theirs && theirs.settings.mode === 'sabotage') || sabotageQueue.some(e => e.socketId === sid)) { busy++; continue; }
        s.emit('room_invite', { fromId: from, fromName, code, mode: room.settings.mode });
        delivered++;
      }
      if (delivered) { inbox.push(now); inviteInbox.set(to, inbox); ach.noteInvite(from, to, code); } // batch 80: credited if they join
      reply(delivered > 0, delivered > 0 ? null : (busy ? 'busy' : 'already_here'));
    } catch (err) {
      console.error('invite failed:', err.message);
      reply(false, 'error');
    }
  });

  // Batch 63 review: signing out in a tab drops that socket's identity at once,
  // so it stops showing online and stops receiving or sending invites.
  socket.on('signed_out', () => {
    const uid = socket.data.uid;
    if (uid == null) return;
    // Signing out ends the session for every tab, so drop them all.
    for (const sid of [...(onlineUsers.get(uid) || [])]) {
      const s = io.sockets.sockets.get(sid);
      if (s) { s.data.uid = null; s.data.blocked = null; }
      presenceRemove(uid, sid);
    }
    socket.data.uid = null;
  });

  // Batch 57: chat gets anti-spam limits only, no content filter. A 300-char cap
  // and at most CHAT_RATE_MAX messages per CHAT_RATE_WINDOW_MS per socket; excess
  // is dropped silently. playerId lets clients mute a player locally.
  // Batch 66: send a direct message to a friend. The ack carries the stored
  // message (or the reason it was refused) back to the sender's tab.
  socket.on('dm_send', async (payload, ack) => {
    const done = (r) => { if (typeof ack === 'function') ack(r); };
    try {
      const from = socket.data.uid;
      const to = cleanId(payload && payload.toUserId);
      const raw = payload && payload.text;
      if (from == null) return done({ ok: false, reason: 'sign_in' });
      if (to == null || to === from || typeof raw !== 'string') return done({ ok: false, reason: 'invalid' });
      const text = cleanDmText(raw);
      if (!text) return done({ ok: false, reason: 'invalid' });
      const now = Date.now();
      const recent = (dmRate.get(from) || []).filter(t => now - t < DM_RATE_WINDOW_MS);
      if (recent.length >= DM_RATE_MAX) { dmRate.set(from, recent); return done({ ok: false, reason: 'rate' }); }
      recent.push(now); dmRate.set(from, recent); // reserved before any await
      if (await storage.isLocked(from)) return done({ ok: false, reason: 'not_allowed' });
      if (!(await storage.areFriends(from, to))) return done({ ok: false, reason: 'not_friends' });
      if (socket.data.uid !== from) return done({ ok: false, reason: 'sign_in' }); // signed out during the awaits
      const saved = await storage.dmSend(from, to, text);
      const msg = { id: saved.id, fromId: from, toId: to, text, at: saved.at };
      for (const uid of [to, from]) {
        for (const sid of onlineUsers.get(uid) || []) {
          if (sid === socket.id) continue;
          const s = io.sockets.sockets.get(sid);
          if (s) s.emit('dm', msg);
        }
      }
      done({ ok: true, message: msg });
    } catch (err) {
      console.error('dm_send failed:', err.message);
      done({ ok: false, reason: 'error' });
    }
  });

  // Batch 84: a friend is typing a direct message. Nothing is stored; the hint
  // is dropped unless the two are friends and the typist is not appearing offline.
  socket.on('dm_typing', async (payload) => {
    try {
      const from = socket.data.uid;
      const to = cleanId(payload && payload.toUserId);
      if (from == null || to == null || to === from) return;
      const now = Date.now();
      if (now - (dmTypingAt.get(from) || 0) < DM_TYPING_MIN_MS) return;
      dmTypingAt.set(from, now); // reserved before any await
      if (!onlineUsers.has(to)) return;
      if (!(await storage.dmTypingAllowed(from, to))) return;
      if (socket.data.uid !== from) return; // signed out during the await
      for (const sid of onlineUsers.get(to) || []) { const s = io.sockets.sockets.get(sid); if (s) s.emit('dm_typing', { fromId: from }); }
    } catch (err) { /* a typing hint is a nicety */ }
  });

  // Batch 84: the optional ack tells the sender when a message was refused, so
  // the client can say so and give the text back instead of losing it.
  socket.on('chat_message', (payload, ack) => {
    const done = (r) => { if (typeof ack === 'function') ack(r); };
    const code = socket.data.roomCode;
    const name = socket.data.name;
    const raw = payload && payload.text;
    const room = code && rooms[code];
    if (!room || !name) return done({ ok: false, reason: 'no_room' });
    if (typeof raw !== 'string') return done({ ok: false, reason: 'invalid' });
    let text = raw.replace(/\u0000/g, '').trim().slice(0, CHAT_MAX_CHARS);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1); // never split an emoji
    if (!text) return done({ ok: false, reason: 'invalid' });
    const now = Date.now();
    const recent = (socket.data.chatTimes || []).filter(t => now - t < CHAT_RATE_WINDOW_MS);
    if (recent.length >= CHAT_RATE_MAX) {
      socket.data.chatTimes = recent;
      return done({ ok: false, reason: 'rate', retryMs: Math.max(500, CHAT_RATE_WINDOW_MS - (now - recent[0])) });
    }
    recent.push(now);
    socket.data.chatTimes = recent;
    touch(code);
    if (!room.chatLog) room.chatLog = [];
    room.chatSeq = (room.chatSeq || 0) + 1;
    const msg = { id: room.chatSeq, name, text, playerId: socket.id, uid: socket.data.uid ?? null, at: now };
    if (socket.data.uid != null && ADMIN_USER_IDS.has(Number(socket.data.uid))) msg.dev = true; // the developer's name shows in gold
    secrets.chat(room, socket.id, socket.data.uid, text); // batch 92
    room.chatLog.push(msg);
    if (room.chatLog.length > CHAT_HISTORY_MAX) room.chatLog.shift();
    // Sent socket by socket so a player you blocked never reaches your chat.
    for (const sid of io.sockets.adapter.rooms.get(code) || []) {
      const s = io.sockets.sockets.get(sid);
      if (s && !chatHidden(s, msg)) s.emit('chat_message', msg);
    }
    done({ ok: true });
    try { bombLines.onChat({ code, room, text }); } catch (err) { console.error('bomb line failed:', err && err.message); } // batch 99: hi bomb
  });

  // ── Word of the Game vote: every seat in the room (players, eliminated,
  // spectators) gets exactly one vote per game, enforced by socket id. ──
  socket.on('words:vote', ({ word }) => {
    const code = socket.data.roomCode;
    if (!code || !rooms[code]) return;
    const game = rooms[code].game;
    if (!game || !game.started) return;
    if (typeof word !== 'string') return;
    const w = word.trim().toLowerCase();
    if (!game.usedWords.has(w)) return;        // only real accepted words can be voted
    if (game.wordSubmitters.get(w) === socket.id) return; // no self-votes
    if (game.voters.has(socket.id)) return;    // one vote per socket per game
    game.voters.add(socket.id);
    game.wordVotes[w] = (game.wordVotes[w] || 0) + 1;
    socket.emit('words:voted', { word: w });   // confirm to the voter
    io.to(code).emit('words:voteUpdate', { word: w, count: game.wordVotes[w] });
  });

  // Explicit "Leave room" from the client: drop the seat like a disconnect, but
  // keep the socket connected (it returns to the landing page and the lobby feed).
  socket.on('leave_room', () => {
    const code = socket.data.roomCode;
    if (code && rooms[code] && rooms[code].pendingMatch && rooms[code].players.some(p => p.id === socket.id)) {
      // Leaving during a duel's ready window cancels the match, so the other player cannot start alone.
      socket.leave(code); sabotageAbortMatch(code, 'opponent_left', socket.id);
    } else if (code && rooms[code]) {
      socket.leave(code);
      const stillExists = removePlayerFromRoom(code, socket.id);
      if (stillExists) { broadcastRoom(code); qpSync(code); }
      broadcastLobby();
    }
    socket.data.roomCode = null;
  });

  socket.on('bp_hello', (p) => { socket.data.canAck = !!(p && p.alive); }); // batch 87: this page answers bp_alive

  socket.on('disconnect', () => {
    presenceRemove(socket.data.uid, socket.id); // batch 63
    if (sabotageQueueRemove(socket.id)) broadcastSabotageOnline(); // drop from the search queue
    const code = socket.data.roomCode;
    // A seated player leaving DURING the ready window aborts the match (the
    // survivor, if readied, is re-queued). This runs BEFORE any grace logic.
    if (code && rooms[code] && rooms[code].pendingMatch) {
      sabotageAbortMatch(code, 'opponent_left', socket.id);
      console.log('user disconnected');
      return;
    }
    // Reconnect grace: a seated player in a STARTED game keeps their seat for
    // GRACE_MS instead of being spliced. Same-device rejoin rebinds it.
    const room = code && rooms[code];
    const game = room && room.game;
    if (game && game.started) {
      const seat = game.players.find(p => p.id === socket.id);
      if (seat && !seat.disconnectedAt) {
        seat.disconnectedAt = Date.now();
        const rp = room.players.find(p => p.id === socket.id);
        if (rp) rp.disconnectedAt = seat.disconnectedAt;
        const gameId = game.gameId;
        seat.graceTimer = setTimeout(() => expireGrace(code, socket.id, gameId), GRACE_MS);
        io.to(code).emit('player_connection', { id: socket.id, name: seat.name, connected: false });
        broadcastRoom(code);
        if (game.mode === 'sabotage') broadcastSabotageOnline(); // still in-match until expiry
        console.log(`user disconnected (grace held) ${seat.name}`);
        // Batch 87: the same device may already be in this room on a newer
        // connection (a phone that changed networks reconnects before the old
        // connection is noticed dead, and so joined as a watcher). Hand it the seat now.
        if (seat.deviceId) {
          const twin = room.players.find(p => p.id !== socket.id && !p.disconnectedAt && p.deviceId === seat.deviceId
            && !game.players.some(g => g.id === p.id));
          const twinSocket = twin && io.sockets.sockets.get(twin.id);
          if (twinSocket && twinSocket.data.roomCode === code) {
            room.players = room.players.filter(p => p !== twin); // the seat's own entry is re-keyed to this connection
            try { rebindSeat(code, seat, twinSocket); } catch (err) { console.error('seat handover failed:', err.message); }
          }
        }
        return;
      }
    }
    // Batch 85: between games, a seated player (or the host) keeps the seat for a
    // short grace, so a network blip does not unseat them or move the host role.
    if (room && !(game && game.started) && room.settings.mode !== 'sabotage') {
      const rp = room.players.find(p => p.id === socket.id);
      if (rp && !rp.disconnectedAt && (rp.inGame || room.hostId === socket.id) && (rp.deviceId || rp.userId != null)) {
        rp.disconnectedAt = Date.now();
        const sid = socket.id;
        rp.lobbyGraceTimer = setTimeout(() => expireLobbyGrace(code, sid), LOBBY_GRACE_MS);
        broadcastRoom(code);
        qpSync(code);
        console.log(`user disconnected (lobby seat held) ${rp.name}`);
        return;
      }
    }
    // Lobby member / spectator / already-graced: the existing removal path.
    finalizeRemoval(code, socket.id);
    console.log('user disconnected');
  });
});

// ── Zombie / idle room sweep ─────────────────────────────────────────────────
// Sockets that drop without a clean disconnect (sleep, network loss, closed tab)
// can leave a room counting a phantom player. Every 60s we (a) drop seats whose
// socket is no longer connected, reusing the same cleanup as disconnect, then
// (b) close any room that is empty or has been idle for 10+ minutes.
const ZOMBIE_SWEEP_MS = Number(process.env.BP_ZOMBIE_SWEEP_MS) || 60 * 1000; // env-overridable for tests
const ROOM_IDLE_MS = 10 * 60 * 1000;
setInterval(() => {
  let changed = false;
  for (const code of Object.keys(rooms)) {
    try {
      if (!rooms[code]) continue;
      // (a) drop real zombies: seats whose socket is no longer connected. A
      // seat inside its reconnect-grace window (disconnectedAt set) is NOT a
      // zombie - it is the feature - and its own graceTimer handles expiry.
      // Batch 84: that protection only lasts while the game is running. Once it
      // is over, a held seat with no socket is a ghost like any other.
      const live = !!(rooms[code].game && rooms[code].game.started);
      const zombieIds = rooms[code].players
        .filter(p => !io.sockets.sockets.has(p.id) && (!p.disconnectedAt || !live) && !p.lobbyGraceTimer) // batch 85: a lobby seat in grace has its own timer
        .map(p => p.id);
      for (const id of zombieIds) {
        if (!rooms[code]) break; // a removal may have deleted the room
        removePlayerFromRoom(code, id);
        changed = true;
      }
      if (!rooms[code]) continue; // deleted by the removals above

      // (b) empty or idle → close it out.
      const idle = Date.now() - (rooms[code].lastActivity || 0) > ROOM_IDLE_MS;
      if (rooms[code].players.length === 0 || idle) {
        if (rooms[code].game) clearTurnTimer(rooms[code].game);
        qpClearCountdown(rooms[code]); if (rooms[code].qpRematchTimer) clearTimeout(rooms[code].qpRematchTimer); // batch 59
        delete rooms[code];
        changed = true;
        console.log(`Room ${code} swept (${idle ? 'idle 10m+' : 'empty'})`);
        continue;
      }
      if (zombieIds.length) broadcastRoom(code);
    } catch (e) {
      console.error(`Room sweep error for ${code}:`, e);
    }
  }
  if (changed) broadcastLobby();
}, ZOMBIE_SWEEP_MS);

// Batch 85: anything no route answered. A page request gets the app (the
// client lands on the home screen and says "Page not found"); anything else gets
// a small JSON 404 instead of Express's "Cannot GET".
app.use((req, res) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !/\.[a-z0-9]{1,8}$/i.test(req.path) && req.accepts('html')) {
    res.status(404);
    return sendPage(req, res, site.homeMeta());
  }
  res.status(404).json({ error: 'not found' });
});
// Batch 85: the last error handler. Bad JSON, oversized bodies and malformed
// URLs answer with a short JSON error: never a stack trace or a file path.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  const status = Number(err && (err.status || err.statusCode));
  const code = status >= 400 && status < 500 ? status : 500;
  if (code === 500) console.error('request failed:', req.method, String(req.path).slice(0, 200), err && err.message);
  const type = err && err.type;
  const message = type === 'entity.too.large' ? 'request too large'
    : type === 'entity.parse.failed' ? 'invalid json'
    : code === 500 ? 'server error' : 'bad request';
  res.status(code).json({ error: message });
});

httpServer.listen(PORT, () => {
  // Batch 97: the real port, so tests can boot with PORT=0 and read it from here.
  console.log(`Server running at http://localhost:${httpServer.address().port}`);
});
