// Batch 97: routes and Career fields for play history, Nemesis, First Footprint,
// the Contagious small print and the money tree admin check.
//
// Every visible part is behind its preview switch (featureOn(name, viewerUid)).
// With a switch off for the caller, its route answers as if it did not exist
// and Career payloads carry no new field. Reads run on the records connections
// (records-store.js), are cached briefly, limited per caller, and never wait
// more than a moment: a slow read leaves the field out instead.

const HISTORY_TTL_MS = 30 * 1000;
const HISTORY_MAX = 40, HISTORY_WINDOW_MS = 60 * 1000;   // reads per caller per minute
const HISTORY_IN_FLIGHT = 4;                             // history reads at once, site-wide
const HIDE_RECENT_MS = 6 * 60 * 60 * 1000;               // appear offline: recent games hidden from others
const FIRST_TTL_MS = 5 * 60 * 1000;
const FIRST_MAX = 120, FIRST_WINDOW_MS = 60 * 1000;      // word hovers per caller per minute

function install(app, d) {
  const { storage, featureOn, readSession, authEnabled, requireAdmin, safeName, records } = d;
  const viewerOf = (req) => { const s = authEnabled() ? readSession(req) : null; return s ? Number(s.uid) : null; };
  const callerKey = (req, uid) => uid != null ? 'u:' + uid : 'ip:' + (req.ip || '');
  const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('slow')), ms); if (t.unref) t.unref(); })]);

  // Per-caller limits: a sliding window of timestamps.
  function limiter(max, windowMs) {
    const log = new Map();
    return (key) => {
      const now = Date.now();
      const list = (log.get(key) || []).filter(t => now - t < windowMs);
      if (list.length >= max) { log.set(key, list); return false; }
      list.push(now);
      if (log.size > 5000) log.clear();
      log.set(key, list);
      return true;
    };
  }
  // A small TTL cache that also shares a read already in flight.
  function cache(ttl, max) {
    const m = new Map();
    return (key, load) => {
      const hit = m.get(key);
      if (hit && Date.now() - hit.at < ttl) return hit.promise;
      if (m.size >= max) m.clear();
      const entry = { at: Date.now(), promise: load() };
      entry.promise.catch(() => { if (m.get(key) === entry) m.delete(key); });
      m.set(key, entry);
      return entry.promise;
    };
  }

  // ── History (Career tab) ──
  const historyLimit = limiter(HISTORY_MAX, HISTORY_WINDOW_MS);
  const historyCache = cache(HISTORY_TTL_MS, 500);
  let inFlight = 0;
  app.get('/career/history/:id', async (req, res, next) => {
    const viewer = viewerOf(req);
    if (!featureOn('play_history', viewer)) return next();
    res.set('Cache-Control', 'no-store');
    if (!/^\d{1,15}$/.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
    if (storage.name !== 'postgres') return res.json({ available: false });
    const id = Number(req.params.id);
    const section = String(req.query.section || 'games');
    if (!['games', 'daily', 'legendaries'].includes(section)) return res.status(400).json({ error: 'bad section' });
    const cursor = String(req.query.cursor || '').slice(0, 80);
    if (!historyLimit(callerKey(req, viewer))) return res.status(429).json({ error: 'slow down' });
    try {
      const acct = await timeout(storage.getAccount(id), 2000);
      if (!acct) return res.status(404).json({ error: 'not found' });
      const owner = viewer === id;
      // A locked account's history is for its owner only, and nobody blocked
      // either way sees it (to them it simply is not available).
      if (!owner && acct.locked) return res.json({ available: false });
      if (!owner && viewer != null && await timeout(storage.isBlockedPair(viewer, id), 2000)) return res.json({ available: false });
      const key = id + '|' + section + '|' + cursor;
      if (inFlight >= HISTORY_IN_FLIGHT) return res.status(503).json({ error: 'busy' });
      inFlight += 1;
      let body;
      try {
        body = await timeout(historyCache(key, async () => {
          if (section === 'games') {
            let before = null;
            if (cursor) { const [at, gid] = cursor.split('|'); if (at && !isNaN(Date.parse(at))) before = { at, id: gid || '' }; }
            const r = await storage.historyGames(id, before, 20);
            return { games: r.games, next: r.next ? r.next.at + '|' + r.next.id : null };
          }
          if (section === 'daily') {
            const r = await storage.historyDaily(id, /^\d{1,18}$/.test(cursor) ? cursor : null, 20);
            return { runs: r.runs, next: r.next != null ? String(r.next) : null };
          }
          const list = await storage.historyLegendaries(id);
          return { legendaries: list };
        }), 4000);
      } finally { inFlight -= 1; }
      // An owner who appears offline does not show others when they play:
      // other viewers get the day only, and nothing from the last few hours.
      if (!owner && acct.appearOffline && body.games) {
        const cutoff = Date.now() - HIDE_RECENT_MS;
        body = { ...body, games: body.games.filter(g => Date.parse(g.at) < cutoff).map(g => ({ ...g, at: String(g.at).slice(0, 10) })) };
      }
      return res.json({ available: true, section, ...body });
    } catch (err) {
      console.error('GET /career/history failed:', err.message);
      return res.status(503).json({ error: 'busy' });
    }
  });

  // ── First Footprint: who first played a word (Vault and word log hovers) ──
  const firstLimit = limiter(FIRST_MAX, FIRST_WINDOW_MS);
  const firstCache = cache(FIRST_TTL_MS, 5000);
  app.get('/words/first', async (req, res, next) => {
    const viewer = viewerOf(req);
    if (!featureOn('first_footprint', viewer)) return next();
    res.set('Cache-Control', 'no-store');
    const word = String(req.query.w || '').toLowerCase();
    if (!/^[a-z]{2,45}$/.test(word)) return res.status(400).json({ error: 'bad word' });
    if (storage.name !== 'postgres') return res.json({ word, first: null });
    if (!firstLimit(callerKey(req, viewer))) return res.status(429).json({ error: 'slow down' });
    try {
      const f = await timeout(firstCache(word, () => storage.wordFirst(word)), 2000);
      if (!f) return res.json({ word, first: null });
      let name = f.locked ? null : safeName(f.name);
      if (name && viewer != null && viewer !== f.userId && await timeout(storage.isBlockedPair(viewer, f.userId), 1500)) name = null;
      return res.json({ word, first: { name, date: f.date } });
    } catch (err) {
      return res.status(503).json({ error: 'busy' });
    }
  });

  // ── Money tree: admin-only check (no player sees any of this yet) ──
  app.get('/admin/api/money-tree', async (req, res) => {
    if (requireAdmin(req, res) == null) return;
    try {
      const uid = /^\d{1,15}$/.test(String(req.query.uid || '')) ? Number(req.query.uid) : null;
      res.json({
        totals: await storage.adminMoneyTreeTotals(),
        account: uid != null ? await storage.adminMoneyTree(uid) : null,
        backfill: { running: records.backfill.running, stage: records.backfill.stage, done: records.backfill.done, progress: records.backfill.progress, error: records.backfill.error },
      });
    } catch (err) { console.error('money tree check failed:', err.message); res.status(500).json({ error: 'server error' }); }
  });
  // Admin: resume the one-off backfill if it stopped (safe to repeat).
  app.post('/admin/api/records/backfill', (req, res) => {
    if (requireAdmin(req, res) == null) return;
    if (storage.name !== 'postgres') return res.status(503).json({ error: 'no database' });
    if (!records.backfill.running) records.runBackfill().then(() => records.runGold()).catch(() => {});
    res.json({ ok: true, running: true });
  });
}

// Career fields, present only when the matching switch is on for the viewer.
async function careerFields(d, viewerUid, ownerUid) {
  const { storage, featureOn, safeName } = d;
  const out = {};
  if (storage.name !== 'postgres' || ownerUid == null) return out;
  const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('slow')), ms); if (t.unref) t.unref(); })]);
  const jobs = [];
  if (featureOn('nemesis', viewerUid)) {
    jobs.push(timeout(storage.nemesisFor(ownerUid, viewerUid), 1500).then(n => {
      out.nemesis = n && safeName(n.name) ? { id: n.id, name: n.name, avatarUrl: n.avatarUrl, avatarAnimal: n.avatarAnimal, them: n.them, you: n.you } : null;
    }).catch(err => { console.error('nemesis read failed:', err.message); }));
  }
  if (featureOn('first_footprint', viewerUid)) {
    jobs.push(timeout(storage.firstsCount(ownerUid), 1500).then(n => { out.wordsFirstPlayed = n; }).catch(err => { console.error('first footprint count failed:', err.message); }));
  }
  await Promise.all(jobs);
  return out;
}

// The Contagious card's small print for one shelf, or null to keep the default.
async function contagiousNotes(d, viewerUid, ownerUid, earned) {
  const { storage, safeName, secretTrophies } = d;
  const def = secretTrophies.DEFS.find(x => x.key === 'contagious');
  if (!def || ownerUid == null || !(earned || []).some(r => r.id === def.id)) return null;
  try {
    const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('slow')), ms); if (t.unref) t.unref(); })]);
    const info = await timeout(storage.contagionInfo(ownerUid), 1500);
    if (!info) return null;
    let name = info.fromLocked ? null : safeName(info.fromName);
    if (name && info.fromId != null) {
      const blocked = await timeout(storage.isBlockedPair(ownerUid, info.fromId), 1500)
        || (viewerUid != null && viewerUid !== info.fromId && await timeout(storage.isBlockedPair(viewerUid, info.fromId), 1500));
      if (blocked) name = null;
    }
    return { contagious: secretTrophies.contagiousNote({ depth: info.depth, fromName: name }) };
  } catch (err) { return null; }
}

module.exports = { install, careerFields, contagiousNotes };
