// Riftline multiplayer server: serves the game and relays messages between a room's host and its guests.
// The match itself runs in the host's browser; this process only forwards packets, so a free Replit/Render/Glitch box is plenty.
// It also keeps a public list of open lobbies (host name, mode, players — never the room code) and passes
// "request to join" asks to the host, who accepts or declines them.
// Run:  npm install && npm start     (PORT env var respected, default 3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
let pg = null; try { pg = require('pg'); } catch (e) { }   // optional: only needed for a permanent leaderboard

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'index.html');   // the same file GitHub Pages serves
// AUTO UPDATE: the build id stamped into index.html. Every Render deploy restarts the server, so this is always the newest.
let BUILD = ''; try { const mm = /window\.RL_BUILD='([^']+)'/.exec(fs.readFileSync(INDEX, 'utf8').slice(0, 4000)); BUILD = mm ? mm[1] : ''; } catch (e) { }
console.log('serving build', BUILD || '(unstamped)');
// a game on an older build can't host or join: it is told to update (it reloads itself) instead of desyncing a lobby
function outdated(ws, m) { if (!BUILD || m.v === BUILD) return false; send(ws, { t: 'err', msg: 'Riftline has been updated: reload the page to play (it updates itself from now on).', up: BUILD }); try { ws.close(); } catch (e) { } return true; }
const REQ_TIMEOUT = 45000;                          // a join request the host never answers expires after this
const MAX_PENDING = 6;                              // open join requests per room

// rooms: code -> { host, guests: Map<cid, ws>, pending: Map<cid, {ws, timer}>, rid, meta, born }
const rooms = new Map();
const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += CH[Math.floor(Math.random() * CH.length)]; if (!rooms.has(c)) return c; } };
let nextCid = 1;
const send = (ws, o) => { if (ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); };
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const int = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

// the public lobby list: only what the host chose to show, and never the code
function listRooms() {
  const out = [];
  for (const r of rooms.values()) {
    const m = r.meta; if (!m || !m.open) continue;
    out.push({ rid: r.rid, name: m.ln, host: m.h, mode: m.m, map: m.mp, n: m.n, cap: m.cap, inGame: m.g, born: r.born });
  }
  return out.sort((a, b) => b.born - a.born).slice(0, 60);
}

// ------------------------------------------------------------ GLOBAL LEADERBOARD (Quick Ranked + Standard Ranked)
// Each browser keeps a private random key; the board only ever sees a hash of it (pid), so nobody can post as someone else.
// With DATABASE_URL set (e.g. a free Neon Postgres) the board is permanent; without it, it lives in memory until a restart.
const LB = { pool: null, db: false, mem: new Map(), hits: new Map() };
const LB_MODES = ['rq', 'rs'], LB_TOP = 100, RANK_TOP = 24;   // one board per ranked queue; every map pool shares the rank
if (process.env.DATABASE_URL && pg) {
  LB.pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 15000 });
  LB.pool.on('error', e => console.log('leaderboard db:', e.message));
}
function initTables() {
  LB.pool.query(`create table if not exists rl_lb (pid text not null, mode text not null, name text not null, idx int not null, rr int not null, peak int not null, lv int not null default 1, updated bigint not null, primary key (pid, mode));
    create table if not exists rl_users (uid text primary key, uname text unique not null, name text not null, pass text not null, rec text not null, pid text not null, created bigint not null);
    create table if not exists rl_sessions (tok text primary key, uid text not null, created bigint not null, seen bigint not null);
    create table if not exists rl_saves (uid text primary key, data text not null, sha text not null, at bigint not null, size int not null);
    create table if not exists rl_friends (a text not null, b text not null, st text not null, req text not null, created bigint not null, primary key (a, b));
    create table if not exists rl_blocks (uid text not null, target text not null, created bigint not null, primary key (uid, target));
    alter table rl_users add column if not exists seen bigint not null default 0;
    alter table rl_lb add column if not exists games int not null default -1;
    alter table rl_lb add column if not exists flag text not null default '';
    alter table rl_users add column if not exists trusted boolean not null default false;
    create table if not exists rl_admin_log (id serial primary key, at bigint not null, kind text not null, text text not null);
    create table if not exists rl_quarantine (id serial primary key, uid text not null, at bigint not null, why text not null, data text not null, restored boolean not null default false);
    delete from rl_lb where pid not in (select pid from rl_users);
    delete from rl_lb where mode not in ('rq', 'rs');`)   // entries from before accounts are dropped: one entry per account from now on
    .then(() => { LB.db = true; console.log('leaderboard: database ready'); console.log('accounts: database ready'); alogFlush().then(() => alog('server', 'Server started and connected to the database.')); lbSweep().catch(e => console.log('leaderboard sweep:', e.message)); }).catch(e => { console.log('database not reachable yet, retrying in 5 s:', e.message); setTimeout(dbInit, 5000); });
}
// a sleeping Neon database can take a few seconds to wake: keep retrying instead of silently falling back to memory
function dbInit() { if (!ALOG.waited) { ALOG.waited = 1; alog('server', 'The database was asleep when the server started; waited for it to wake up.'); } LB.pool.query('select 1').then(() => initTables(), e => { console.log('database still waking:', e.message); setTimeout(dbInit, 5000); }); }
if (LB.pool) initTables();
if (!LB.pool) console.log(process.env.DATABASE_URL ? 'leaderboard: run npm install (pg missing), using memory' : 'leaderboard: no DATABASE_URL, using memory');
// ---- RANK VERIFICATION: the board only lists ranks read from the account's own cloud save, after career checks.
// Every limit is the game's own hard maximum, so no real career can trip one. A rank that fails is reset to Iron 1, 0 RR
// in the cloud save itself (devices pull the corrected save) and on the board.
// Score = one number for "how far up": 100 per division below Eternal (+ RR), then Eternal's cumulative ladder RR on top.
const LB_IDX = 21, PLACEMENTS = 3;
const RV = { PLACED_MAX: LB_IDX * 100,   // placements can place at most Vanguard 3 (the game clamps to LB_IDX - 1)
  PER_GAME: 250 };                       // one ranked game: the biggest RR swing plus a double rank-up, with room to spare
const rvScore = R => R.idx < LB_IDX ? R.idx * 100 + R.rr : LB_IDX * 100 + R.rr;
const num = (v, lo, hi) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
const IRON = () => ({ idx: 0, rr: 0, peak: 0, placed: PLACEMENTS, shields: 0, mmr: 0, sys: 2 });
// what the save claims: career-stat problems (bad) and per-queue rank problems (badQ)
function rvRead(prof) {
  const st = prof && prof.stats || {}, out = { lv: num(prof && prof.level, 1, 1000) ? Math.floor(prof.level) : 1, games: num(st.ranked, 0, 1e6) ? Math.floor(st.ranked) : 0, ranks: {}, bad: [], badQ: {} };
  const n = k => num(st[k], 0, 1e7) ? st[k] : -1, qbad = (q, why) => (out.badQ[q] = out.badQ[q] || []).push(why);
  if (n('matches') < 0 || n('wins') < 0 || n('ranked') < 0) out.bad.push('career stats are missing or invalid');
  else {
    if (n('wins') > n('matches')) out.bad.push('more wins than matches');
    if (n('ranked') > n('matches')) out.bad.push('more ranked games than matches');
    if (n('rankedWins') > n('ranked')) out.bad.push('more ranked wins than ranked games');
    if (n('losses') >= 0 && n('wins') + n('losses') > n('matches') + 1) out.bad.push('wins + losses exceed matches');
  }
  let placedGames = 0;
  for (const q of LB_MODES) {
    const R = prof && prof.ranks && prof.ranks[q]; if (!R || typeof R !== 'object') continue;
    if (!num(R.idx, -1, RANK_TOP) || !num(R.rr, 0, 99999) || !num(R.placed | 0, 0, 1e6)) { qbad(q, 'invalid rank values'); continue; }
    const idx = Math.floor(R.idx), rr = Math.floor(R.rr), placed = R.placed | 0; placedGames += Math.min(placed, PLACEMENTS);
    if (idx < 0 || placed < PLACEMENTS) continue;                                      // unranked / in placements: nothing to list
    if (idx < LB_IDX && rr > 99) { qbad(q, 'RR above 99 below Eternal'); continue; }
    if (num(R.peak, -1, RANK_TOP) && R.peak < idx) { qbad(q, 'rank above its own peak'); continue; }
    out.ranks[q] = { idx, rr, peak: Math.max(idx, num(R.peak, 0, RANK_TOP) ? Math.floor(R.peak) : idx) };
  }
  if (!out.bad.length && out.games < placedGames) out.bad.push('fewer ranked games than placement games');
  // career floor: reaching a rank takes games (both queues share the ranked-games count, so each is checked against all of it)
  for (const q in out.ranks) if (rvScore(out.ranks[q]) > RV.PLACED_MAX + RV.PER_GAME * Math.max(0, out.games - PLACEMENTS)) qbad(q, 'rank higher than ' + out.games + ' ranked games can reach');
  // recent match history: each ranked result's RR swing must be possible
  for (const h of (Array.isArray(prof && prof.history) ? prof.history : []).slice(0, 25)) if (h && h.rr != null && !num(h.rr, -80, 80)) { out.bad.push('match history has an impossible RR change'); break; }
  return out;
}
// career stats that can't be true are pulled back into line (so the reset save passes next time)
function rvFixStats(st) {
  const f = k => (st[k] = num(st[k], 0, 1e7) ? Math.floor(st[k]) : 0);
  for (const k of ['matches', 'wins', 'losses', 'ranked', 'rankedWins', 'kills', 'deaths', 'assists', 'hs', 'rounds', 'roundsWon']) f(k);
  st.wins = Math.min(st.wins, st.matches); st.losses = Math.min(st.losses, st.matches - st.wins);
  st.ranked = Math.min(st.ranked, st.matches); st.rankedWins = Math.min(st.rankedWins, st.ranked);
}
// read the stored cloud save; list valid ranks. A save that fails is reset: failed ranks → Iron 1 / 0 RR, and the account's
// Prism credits, Flux and skins are wiped. Fail-safes for real players:
//  • the original save is copied to rl_quarantine first (nothing is ever lost) and can be put back from /admin in one click
//  • accounts marked trusted on /admin skip the checks for good
//  • switching to an older save lineage (fewer ranked games than the last entry) is never treated as cheating
//  • the start-up sweep stops and resets nobody if an unusual share of players would be reset (that means a bug, not cheaters)
async function lbFromSave(u, opt) {
  opt = opt || {}; if (LB.breaker && !opt.dry && !opt.force) opt.dry = true, opt.paused = true;   // breaker tripped: check but never reset
  const sv = await saveGet(u.uid); if (!sv || !sv.data) return { ok: true, reset: [] };
  let file, prof; try { file = JSON.parse(sv.data); prof = file.data['riftline.profile']; } catch (e) { return { ok: false, reset: [] }; }
  const c = rvRead(prof), reset = {}, why = {}, list = [];
  for (const q of LB_MODES) {
    const R = c.ranks[q], qb = c.badQ[q] || [];
    if (!u.trusted) {
      if (c.bad.length && (R || qb.length)) { reset[q] = 1; why[q] = c.bad.concat(qb).join('; '); continue; }
      if (qb.length) { reset[q] = 1; why[q] = qb.join('; '); continue; }
    }
    if (!R) continue;                                                                    // unranked in this save: the last entry stays
    // progress check: a rise since the last verified entry needs that many ranked games in between. Only along the same
    // save lineage: a save with fewer ranked games than the last entry is an older/other device's save, which just rebaselines.
    const prev = LB.db ? (await LB.pool.query('select idx, rr, games from rl_lb where pid = $1 and mode = $2', [u.pid, q])).rows[0] : LB.mem.get(u.pid + q);
    if (!u.trusted && prev && +prev.games >= 0 && c.games >= +prev.games) {
      const gained = rvScore(R) - rvScore({ idx: +prev.idx, rr: +prev.rr });
      if (gained > RV.PER_GAME * (c.games - +prev.games)) { reset[q] = 1; why[q] = 'rank rose by more than ' + (c.games - +prev.games) + ' ranked games allow'; continue; }
    }
    list.push([q, R]);
  }
  const rq = Object.keys(reset);
  if (opt.paused) for (const [q, R] of list) await lbSave(u.pid, q, { n: u.name, i: R.idx, r: R.rr, k: R.peak, lv: c.lv, g: c.games });
  if (opt.dry) return { ok: !rq.length, reset: opt.paused ? [] : rq, why };
  for (const [q, R] of list) await lbSave(u.pid, q, { n: u.name, i: R.idx, r: R.rr, k: R.peak, lv: c.lv, g: c.games });
  if (!rq.length) return { ok: true, reset: [] };
  const reason = rq.map(q => (q === 'rq' ? 'Quick' : 'Standard') + ': ' + why[q]).join(' | ');
  await quarantine(u.uid, sv.data, reason);                                             // fail-safe: keep the original first
  // rewrite the cloud save: failed ranks → Iron 1 / 0 RR, credits + Flux + skins wiped, impossible career stats corrected
  for (const q of rq) prof.ranks[q] = IRON();
  prof.wallet = { prism: 0, flux: 0 }; prof.owned = {}; prof.equipped = {};
  if (c.bad.length && prof.stats) rvFixStats(prof.stats);
  file.data['riftline.profile'] = prof; file.sha256 = sha(JSON.stringify(file.data)); file.note = 'Riftline cloud save (reset by the leaderboard check)';
  await savePut(u.uid, JSON.stringify(file), file.sha256, Math.max(Date.now(), sv.at + 1));
  for (const q of rq) { await lbSave(u.pid, q, { n: u.name, i: 0, r: 0, k: 0, lv: c.lv, g: c.games }); await lbFlag(u.pid, q, 'reset to Iron 1: ' + why[q]); }
  console.log('leaderboard: RESET', u.name, '-', reason, '(original kept: restore it from /admin if this was a mistake)');
  alog('reset', u.name + ' was reset to Iron 1 and lost credits, Flux and skins. ' + reason);
  return { ok: false, reset: rq, why };
}
const ALOG = { buf: [], mem: [] };
function alog(kind, text) {
  const e = { at: Date.now(), kind, text: String(text).slice(0, 600) };
  if (LB.db) { LB.pool.query('insert into rl_admin_log (at, kind, text) values ($1,$2,$3)', [e.at, e.kind, e.text]).then(() => { if (Math.random() < 0.05) LB.pool.query('delete from rl_admin_log where id < (select max(id) - 1000 from rl_admin_log)').catch(() => { }); }).catch(() => { }); }
  else if (LB.pool) ALOG.buf.push(e);                       // database still waking: written once it's ready
  else { ALOG.mem.unshift(e); ALOG.mem.length = Math.min(ALOG.mem.length, 1000); }
}
async function alogFlush() { const b = ALOG.buf.splice(0); for (const e of b) await LB.pool.query('insert into rl_admin_log (at, kind, text) values ($1,$2,$3)', [e.at, e.kind, e.text]).catch(() => { }); }
async function quarantine(uid, data, why) {
  if (LB.db) await LB.pool.query('insert into rl_quarantine (uid, at, why, data) values ($1,$2,$3,$4)', [uid, Date.now(), why, data]);
  else (A.quar = A.quar || []).push({ id: (A.quar.length + 1), uid, at: Date.now(), why, data, restored: false });
}
// once at start-up: check every stored save, so invalid ones are reset straight away rather than on their next upload.
// Circuit breaker: a dry run first; if it would reset more than 3 accounts AND more than 15% of them, nothing is reset.
async function lbSweep() {
  if (!LB.db) return;
  const users = (await LB.pool.query('select u.* from rl_users u join rl_saves s on s.uid = u.uid')).rows, bad = [];
  for (const u of users) { try { const v = await lbFromSave(u, { dry: true }); if (v.reset.length) bad.push(u); } catch (e) { console.log('leaderboard sweep:', u.name, e.message); } }
  if (bad.length > 3 && bad.length > users.length * 0.15) {
    LB.breaker = { at: Date.now(), n: bad.length, of: users.length, names: bad.map(u => u.name) };
    alog('safety', 'Safety stop: ' + bad.length + ' of ' + users.length + ' saves failed the start-up check at once, so nobody was reset. (' + bad.map(u => u.name).join(', ') + ')');
    console.log('leaderboard: SWEEP STOPPED - ' + bad.length + ' of ' + users.length + ' saves would be reset, which looks like a bug, not cheating. Nobody was reset. Review on /admin.');
    return;
  }
  for (const u of bad) { try { await lbFromSave(u); } catch (e) { console.log('leaderboard sweep:', u.name, e.message); } }
  for (const u of users) if (!bad.includes(u)) { try { await lbFromSave(u); } catch (e) { } }
  console.log('leaderboard: verified ' + users.length + ' saves, reset ' + bad.length);
  alog('check', 'Start-up check: ' + users.length + ' save' + (users.length === 1 ? '' : 's') + ' checked, ' + (bad.length ? bad.length + ' reset' : 'all passed') + '.');
}
async function lbFlag(pid, mode, why) {
  if (LB.db) await LB.pool.query('update rl_lb set flag = $3 where pid = $1 and mode = $2', [pid, mode, why]);
  else { const e = LB.mem.get(pid + mode); if (e) e.flag = why; }
}
async function lbSave(pid, mode, e) {
  if (e == null) { if (LB.db) await LB.pool.query('delete from rl_lb where pid = $1 and mode = $2', [pid, mode]); LB.mem.delete(pid + mode); return; }
  if (LB.db) await LB.pool.query(`insert into rl_lb (pid, mode, name, idx, rr, peak, lv, updated, games, flag) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'')
    on conflict (pid, mode) do update set name = excluded.name, idx = excluded.idx, rr = excluded.rr, peak = excluded.peak, lv = excluded.lv, updated = excluded.updated, games = excluded.games, flag = case when rl_lb.idx = excluded.idx and rl_lb.rr = excluded.rr then rl_lb.flag else '' end`, [pid, mode, e.n, e.i, e.r, e.k, e.lv, Date.now(), e.g == null ? -1 : e.g]);
  else { const p = LB.mem.get(pid + mode); LB.mem.set(pid + mode, Object.assign({ pid, mode, t: Date.now(), idx: e.i, rr: e.r, games: e.g == null ? -1 : e.g, flag: p && p.idx === e.i && p.rr === e.r ? p.flag || '' : '' }, e)); }   // a reset note stays until the rank moves
}
async function lbTop(mode, me) {
  let rows, total, mine = null;
  if (LB.db) {
    rows = (await LB.pool.query('select pid, name as n, idx as i, rr as r, peak as k, lv from rl_lb where mode = $1 order by idx desc, rr desc, updated asc limit $2', [mode, LB_TOP])).rows;
    total = +(await LB.pool.query('select count(*) from rl_lb where mode = $1', [mode])).rows[0].count;
    if (me) { const m = (await LB.pool.query('select name as n, idx as i, rr as r, peak as k, lv, updated, flag from rl_lb where pid = $1 and mode = $2', [me, mode])).rows[0];
      if (m) { const ahead = +(await LB.pool.query('select count(*) from rl_lb where mode = $1 and (idx > $2 or (idx = $2 and rr > $3) or (idx = $2 and rr = $3 and updated < $4))', [mode, m.i, m.r, m.updated])).rows[0].count; mine = { pos: ahead + 1, n: m.n, i: m.i, r: m.r, k: m.k, lv: m.lv, flag: m.flag || '' }; } }
  } else {
    const all = [...LB.mem.values()].filter(e => e.mode === mode).map(e => Object.assign(e, { i: e.idx, r: e.rr })).sort((a, b) => b.i - a.i || b.r - a.r || a.t - b.t);
    total = all.length; rows = all.slice(0, LB_TOP);
    const at = me ? all.findIndex(e => e.pid === me) : -1; if (at >= 0) { const m = all[at]; mine = { pos: at + 1, n: m.n, i: m.i, r: m.r, k: m.k, lv: m.lv, flag: m.flag || '' }; }
  }
  return { rows: rows.map((e, x) => ({ pos: x + 1, n: e.n, i: e.i, r: e.r, k: e.k, lv: e.lv, me: !!me && e.pid === me })), me: mine, total, persistent: LB.db };
}
function readBody(req, max) {
  return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { no(new Error('too big')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', no); });
}
function json(res, code, o) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); }
async function lbRoute(req, res, url) {
  try {
    if (url === '/lb/submit' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const now = Date.now(), h = (LB.hits.get(ip) || []).filter(t => now - t < 60000); if (h.length >= 20) return json(res, 429, { err: 'slow down' }); h.push(now); LB.hits.set(ip, h);
      await readBody(req, 4096); const u = await authed(req);
      if (!u) return json(res, 401, { err: 'Sign in to appear on the leaderboard' });
      if (LB.pool && !LB.db) return json(res, 503, { err: 'database waking up, try again shortly' });   // never write to throwaway memory when a database is configured
      const r = await lbFromSave(u);   // ranks come only from the account's cloud save, after the career checks
      return json(res, 200, { pid: u.pid, reset: r.reset, why: r.why });
    }
    if (url === '/lb' && req.method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams, mode = LB_MODES.includes(q.get('mode')) ? q.get('mode') : 'rq';
      const me = /^[0-9a-f]{20}$/.test(q.get('me') || '') ? q.get('me') : null;
      return json(res, 200, await lbTop(mode, me));
    }
  } catch (e) { console.error('leaderboard:', e && e.message); return json(res, 500, { err: 'leaderboard unavailable' }); }
  json(res, 404, { err: 'not found' });
}

// ------------------------------------------------------------ ACCOUNTS + CLOUD SAVES
// Username + password (scrypt-hashed), a one-time recovery code shown at sign-up, and session tokens (only their hash is
// stored). Each account keeps one cloud save: the same checksummed file the game's Export save makes. The leaderboard
// lists accounts only, so a player appears once however many devices they use.
const A = { users: new Map(), byName: new Map(), sessions: new Map(), saves: new Map(), fails: new Map(), hits: new Map() };
const SAVE_MAX = 3 * 1024 * 1024, SESSION_DAYS = 120;
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? no(e) : ok(k.toString('hex'))));
async function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + await scrypt(pw, salt); }
async function checkPw(pw, stored) { const [salt, h] = String(stored).split(':'); if (!salt || !h) return false; const k = await scrypt(pw, salt); return crypto.timingSafeEqual(Buffer.from(k, 'hex'), Buffer.from(h, 'hex')); }
const newRecovery = () => { const C = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 12; i++) s += C[crypto.randomInt(C.length)]; return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8); };
const normRec = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const USER_RE = /^[A-Za-z0-9_]{3,16}$/;
const db = () => LB.db;
async function userByName(u) { const k = String(u || '').toLowerCase(); if (db()) return (await LB.pool.query('select * from rl_users where uname = $1', [k])).rows[0] || null; const id = A.byName.get(k); return id ? A.users.get(id) : null; }
async function userById(id) { if (db()) return (await LB.pool.query('select * from rl_users where uid = $1', [id])).rows[0] || null; return A.users.get(id) || null; }
async function putUser(u) {
  if (db()) await LB.pool.query(`insert into rl_users (uid, uname, name, pass, rec, pid, created) values ($1,$2,$3,$4,$5,$6,$7) on conflict (uid) do update set pass = excluded.pass, rec = excluded.rec, name = excluded.name`, [u.uid, u.uname, u.name, u.pass, u.rec, u.pid, u.created]);
  else { A.users.set(u.uid, u); A.byName.set(u.uname, u.uid); }
}
async function newSession(uid) {
  const tok = crypto.randomBytes(32).toString('base64url'), h = sha(tok), now = Date.now();
  if (db()) await LB.pool.query('insert into rl_sessions (tok, uid, created, seen) values ($1,$2,$3,$3)', [h, uid, now]); else A.sessions.set(h, { uid, seen: now });
  return tok;
}
async function dropSessions(uid, except) {
  if (db()) await LB.pool.query('delete from rl_sessions where uid = $1 and tok <> $2', [uid, except || '']);
  else for (const [k, v] of A.sessions) if (v.uid === uid && k !== except) A.sessions.delete(k);
}
async function authed(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization || ''); if (!m) return null;
  const h = sha(m[1]), now = Date.now(), old = now - SESSION_DAYS * 864e5; let uid = null;
  if (db()) { const r = (await LB.pool.query('update rl_sessions set seen = $2 where tok = $1 and seen > $3 returning uid', [h, now, old])).rows[0]; uid = r && r.uid; }
  else { const s = A.sessions.get(h); if (s && s.seen > old) { s.seen = now; uid = s.uid; } }
  if (!uid) return null; const u = await userById(uid); return u ? Object.assign({ tokHash: h }, u) : null;
}
async function saveMeta(uid) { if (db()) { const r = (await LB.pool.query('select sha, at, size from rl_saves where uid = $1', [uid])).rows[0]; return r ? { sha: r.sha, at: +r.at, size: r.size } : null; } const s = A.saves.get(uid); return s ? { sha: s.sha, at: s.at, size: s.size } : null; }
async function saveGet(uid) { if (db()) { const r = (await LB.pool.query('select data, sha, at from rl_saves where uid = $1', [uid])).rows[0]; return r ? { data: r.data, sha: r.sha, at: +r.at } : null; } return A.saves.get(uid) || null; }
async function savePut(uid, data, s, at) { if (db()) await LB.pool.query('insert into rl_saves (uid, data, sha, at, size) values ($1,$2,$3,$4,$5) on conflict (uid) do update set data = excluded.data, sha = excluded.sha, at = excluded.at, size = excluded.size', [uid, data, s, at, data.length]); else A.saves.set(uid, { data, sha: s, at, size: data.length }); }
function ipOf(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function limited(map, key, max, ms) { const now = Date.now(), h = (map.get(key) || []).filter(t => now - t < ms); if (h.length >= max) { map.set(key, h); return true; } h.push(now); map.set(key, h); return false; }
const pub = u => ({ name: u.name, created: +u.created });
// a cloud save must be a real Riftline save file whose checksum matches its data, like Import save requires
function checkSaveFile(text) {
  if (typeof text !== 'string' || !text.length || text.length > SAVE_MAX) return 'The save is too large';
  let f; try { f = JSON.parse(text); } catch (e) { return 'The save is not valid JSON'; }
  if (!f || f.format !== 'riftline-save' || !f.data || typeof f.data !== 'object' || Array.isArray(f.data)) return 'Not a Riftline save';
  if (Object.keys(f.data).some(k => !k.startsWith('riftline.'))) return 'The save contains keys Riftline does not use';
  if (sha(JSON.stringify(f.data)) !== f.sha256) return 'The save checksum does not match';
  if (!f.data['riftline.profile'] || typeof f.data['riftline.profile'] !== 'object') return 'The save has no profile';
  return null;
}
async function acctRoute(req, res, url) {
  try {
    const ip = ipOf(req);
    if (req.method === 'POST' && (url === '/acct/signup' || url === '/acct/login' || url === '/acct/recover')) {
      if (limited(A.hits, ip, 30, 600000)) return json(res, 429, { err: 'Too many attempts. Wait a few minutes and try again.' });
      const b = JSON.parse(await readBody(req, 4096) || '{}'), user = String(b.user || '').trim(), pass = String(b.pass || '');
      if (!USER_RE.test(user)) return json(res, 400, { err: 'Usernames are 3–16 letters, numbers or _' });
      if (pass.length < 6 || pass.length > 128) return json(res, 400, { err: 'Passwords are 6–128 characters' });
      const lower = user.toLowerCase();
      if (url === '/acct/signup') {
        if (await userByName(lower)) return json(res, 409, { err: 'That username is taken' });
        const rec = newRecovery(), uid = crypto.randomBytes(9).toString('hex');
        const u = { uid, uname: lower, name: user, pass: await hashPw(pass), rec: await hashPw(normRec(rec)), pid: sha('acct:' + uid).slice(0, 20), created: Date.now() };
        await putUser(u);
        return json(res, 200, { token: await newSession(uid), user: pub(u), pid: u.pid, recovery: rec, save: null });
      }
      if (limited(A.fails, lower, 8, 900000)) return json(res, 429, { err: 'Too many tries for this account. Wait 15 minutes.' });
      const u = await userByName(lower);
      if (url === '/acct/login') {
        if (!u || !await checkPw(pass, u.pass)) return json(res, 401, { err: 'Wrong username or password' });
        A.fails.delete(lower);
        return json(res, 200, { token: await newSession(u.uid), user: pub(u), pid: u.pid, save: await saveMeta(u.uid) });
      }
      // recover: username + recovery code + new password → new recovery code, other sessions signed out
      if (!u || !await checkPw(normRec(b.code), u.rec)) return json(res, 401, { err: 'That recovery code doesn’t match this username' });
      const rec = newRecovery(); u.pass = await hashPw(pass); u.rec = await hashPw(normRec(rec)); await putUser(u); await dropSessions(u.uid); A.fails.delete(lower);
      return json(res, 200, { token: await newSession(u.uid), user: pub(u), pid: u.pid, recovery: rec, save: await saveMeta(u.uid) });
    }
    const u = await authed(req);
    if (!u) return json(res, 401, { err: 'Signed out' });
    if (url === '/acct/me' && req.method === 'GET') return json(res, 200, { user: pub(u), pid: u.pid, save: await saveMeta(u.uid) });
    if (url === '/acct/logout' && req.method === 'POST') { if (db()) await LB.pool.query('delete from rl_sessions where tok = $1', [u.tokHash]); else A.sessions.delete(u.tokHash); return json(res, 200, { ok: true }); }
    if (url === '/acct/password' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req, 4096) || '{}'), np = String(b.pass || '');
      if (!await checkPw(String(b.old || ''), u.pass)) return json(res, 401, { err: 'Your current password is wrong' });
      if (np.length < 6 || np.length > 128) return json(res, 400, { err: 'Passwords are 6–128 characters' });
      u.pass = await hashPw(np); await putUser(u); await dropSessions(u.uid, u.tokHash); return json(res, 200, { ok: true });
    }
    if (url === '/acct/save' && req.method === 'GET') { const s = await saveGet(u.uid); return json(res, 200, s ? { data: s.data, sha: s.sha, at: s.at } : { data: null }); }
    if (url === '/acct/save' && req.method === 'PUT') {
      if (limited(A.hits, 'save:' + u.uid, 30, 60000)) return json(res, 429, { err: 'Saving too often' });
      const b = JSON.parse(await readBody(req, SAVE_MAX + 4096) || '{}'), bad = checkSaveFile(b.data);
      if (bad) return json(res, 400, { err: bad });
      const cur = await saveMeta(u.uid), base = +b.base || 0, force = !!b.force;
      if (cur && !force && base !== cur.at) return json(res, 409, { err: 'The cloud save changed on another device', at: cur.at, sha: cur.sha });
      const f = JSON.parse(b.data), at = Math.max(Date.now(), cur ? cur.at + 1 : 0);
      await savePut(u.uid, b.data, f.sha256, at);
      let v = { reset: [] }; try { v = await lbFromSave(u); } catch (e) { console.log('leaderboard:', e.message); }
      return json(res, 200, { at, sha: f.sha256, reset: v.reset, why: v.why });   // reset: the device pulls the corrected save next
    }
  } catch (e) { console.log('accounts:', e.message); return json(res, 500, { err: 'The account service had a problem. Try again.' }); }
  json(res, 404, { err: 'not found' });
}

// ------------------------------------------------------------ FRIENDS + PRESENCE + LOBBY INVITES
// Friend rows live in the database (a < b, st 'pending' with req = who asked, or 'friends'); blocks are one-way.
// Presence is live only: each signed-in game tab keeps a small socket ({t:'pres'}) and reports menu / lobby / match.
// Statuses and invites go socket to socket and never touch the database.
const F = { mem: [], blocks: [], online: new Map(), tickets: new Map(), invHits: new Map() };   // online: uid → {name, socks:Set, st, friends:Set}
const FRIEND_MAX = 200;
const pair = (x, y) => x < y ? [x, y] : [y, x];
async function frRows(uid) {
  if (db()) return (await LB.pool.query('select a, b, st, req from rl_friends where a = $1 or b = $1', [uid])).rows;
  return F.mem.filter(r => r.a === uid || r.b === uid);
}
async function frGet(x, y) { const [a, b] = pair(x, y); if (db()) return (await LB.pool.query('select * from rl_friends where a = $1 and b = $2', [a, b])).rows[0] || null; return F.mem.find(r => r.a === a && r.b === b) || null; }
async function frPut(x, y, st, req) { const [a, b] = pair(x, y); if (db()) await LB.pool.query('insert into rl_friends (a, b, st, req, created) values ($1,$2,$3,$4,$5) on conflict (a, b) do update set st = excluded.st, req = excluded.req', [a, b, st, req, Date.now()]); else { frDelMem(a, b); F.mem.push({ a, b, st, req }); } }
function frDelMem(a, b) { F.mem = F.mem.filter(r => !(r.a === a && r.b === b)); }
async function frDel(x, y) { const [a, b] = pair(x, y); if (db()) await LB.pool.query('delete from rl_friends where a = $1 and b = $2', [a, b]); else frDelMem(a, b); }
async function blocked(by, who) { if (db()) return !!(await LB.pool.query('select 1 from rl_blocks where uid = $1 and target = $2', [by, who])).rows[0]; return F.blocks.some(r => r.uid === by && r.target === who); }
async function blockList(uid) { if (db()) return (await LB.pool.query('select target from rl_blocks where uid = $1', [uid])).rows.map(r => r.target); return F.blocks.filter(r => r.uid === uid).map(r => r.target); }
async function setBlock(uid, who, on) {
  if (db()) { if (on) await LB.pool.query('insert into rl_blocks (uid, target, created) values ($1,$2,$3) on conflict do nothing', [uid, who, Date.now()]); else await LB.pool.query('delete from rl_blocks where uid = $1 and target = $2', [uid, who]); }
  else { F.blocks = F.blocks.filter(r => !(r.uid === uid && r.target === who)); if (on) F.blocks.push({ uid, target: who }); }
}
async function namesOf(uids) {
  if (!uids.length) return new Map();
  if (db()) return new Map((await LB.pool.query('select uid, name, seen from rl_users where uid = any($1)', [uids])).rows.map(r => [r.uid, r]));
  return new Map(uids.map(u => [u, A.users.get(u)]).filter(x => x[1]));
}
async function friendSet(uid) { return new Set((await frRows(uid)).filter(r => r.st === 'friends').map(r => r.a === uid ? r.b : r.a)); }
const onlineSt = uid => { const o = F.online.get(uid); return o ? o.st : null; };
function pushTo(uid, o) { const p = F.online.get(uid); if (p) for (const w of p.socks) send(w, o); }
function pushStatus(uid) { const p = F.online.get(uid); const st = p ? p.st : { s: 'off', seen: Date.now() }; const name = p ? p.name : null; for (const f of (p ? p.friends : [])) pushTo(f, { t: 'fs', uid, name, st }); }
async function refreshFriends(uid) { const p = F.online.get(uid); if (p) p.friends = await friendSet(uid); pushTo(uid, { t: 'fr' }); }
// what a friend may see of your status
function cleanSt(d) {
  d = d || {}; const s = ['menu', 'lobby', 'match'].includes(d.s) ? d.s : 'menu';
  const o = { s }; if (s !== 'menu') { o.m = str(d.m, 24); o.ln = str(d.ln, 28); o.n = int(d.n, 0, 10, 0); o.cap = int(d.cap, 1, 10, 10); }
  if (s === 'lobby') { o.rid = /^[0-9a-f]{12}$/.test(d.rid || '') ? d.rid : ''; o.open = !!d.open && !!o.rid; o.host = !!d.host; }
  return o;
}
async function friendsView(u) {
  const rows = await frRows(u.uid), blk = await blockList(u.uid), others = [...new Set(rows.map(r => r.a === u.uid ? r.b : r.a).concat(blk))], N = await namesOf(others);
  const nm = id => (N.get(id) || {}).name || '?';
  const friends = [], incoming = [], outgoing = [];
  for (const r of rows) {
    const o = r.a === u.uid ? r.b : r.a; if (!N.get(o)) continue;
    if (r.st === 'friends') friends.push({ name: nm(o), uid: o, st: onlineSt(o) || { s: 'off', seen: +(N.get(o).seen || 0) } });
    else if (r.req === u.uid) outgoing.push({ name: nm(o) }); else incoming.push({ name: nm(o) });
  }
  return { friends, incoming, outgoing, blocked: blk.map(nm).filter(x => x !== '?') };
}
async function friendsRoute(req, res, url) {
  try {
    const u = await authed(req); if (!u) return json(res, 401, { err: 'Signed out' });
    if (url === '/friends' && req.method === 'GET') return json(res, 200, await friendsView(u));
    if (req.method !== 'POST') return json(res, 404, { err: 'not found' });
    if (limited(A.hits, 'fr:' + u.uid, 40, 60000)) return json(res, 429, { err: 'Slow down a little' });
    const b = JSON.parse(await readBody(req, 2048) || '{}'), them = await userByName(String(b.name || '').trim());
    if (!them) return json(res, 404, { err: 'No player with that username' });
    if (them.uid === u.uid) return json(res, 400, { err: 'That’s you' });
    const cur = await frGet(u.uid, them.uid), act = url.slice('/friends/'.length);
    if (act === 'add') {
      if (await blocked(them.uid, u.uid) || await blocked(u.uid, them.uid)) return json(res, 403, { err: 'You can’t add this player' });
      if (cur && cur.st === 'friends') return json(res, 409, { err: 'You’re already friends' });
      if (cur && cur.req === u.uid) return json(res, 409, { err: 'Request already sent' });
      if ((await frRows(u.uid)).length >= FRIEND_MAX) return json(res, 400, { err: 'Friend list is full (' + FRIEND_MAX + ')' });
      if (cur) await frPut(u.uid, them.uid, 'friends', cur.req);   // they had asked us: that's an accept
      else await frPut(u.uid, them.uid, 'pending', u.uid);
    } else if (act === 'accept') {
      if (!cur || cur.st !== 'pending' || cur.req === u.uid) return json(res, 400, { err: 'No request from that player' });
      await frPut(u.uid, them.uid, 'friends', cur.req);
    } else if (act === 'decline' || act === 'remove') {
      if (cur) await frDel(u.uid, them.uid);
    } else if (act === 'block') { if (cur) await frDel(u.uid, them.uid); await setBlock(u.uid, them.uid, true); }
    else if (act === 'unblock') await setBlock(u.uid, them.uid, false);
    else return json(res, 404, { err: 'not found' });
    await refreshFriends(u.uid); await refreshFriends(them.uid); pushStatus(u.uid); pushStatus(them.uid);
    return json(res, 200, await friendsView(u));
  } catch (e) { console.log('friends:', e.message); return json(res, 500, { err: 'Friends are unavailable right now' }); }
}
const authTok = tok => authed({ headers: { authorization: 'Bearer ' + String(tok || '') } });
// a signed-in tab's live socket: status in, statuses and invites out
async function presence(ws, tok) {
  const u = await authTok(tok); if (!u) { refuse(ws, 'Signed out'); return; }
  let p = F.online.get(u.uid);
  if (!p) { p = { name: u.name, socks: new Set(), st: { s: 'menu' }, friends: await friendSet(u.uid) }; F.online.set(u.uid, p); }
  p.socks.add(ws); send(ws, { t: 'ok' }); pushStatus(u.uid);
  ws.on('message', raw => {
    let o; try { o = JSON.parse(raw); } catch (e) { return; }
    if (o.t === 'st') { const n = cleanSt(o.d); if (JSON.stringify(n) !== JSON.stringify(p.st)) { p.st = n; pushStatus(u.uid); } }
    else if (o.t === 'inv') invite(u, p, ws, o);
    else if (o.t === 'wh') whisper(u, p, ws, o);
  });
  ws.on('close', () => {
    p.socks.delete(ws); if (p.socks.size) return;
    F.online.delete(u.uid);
    const st = { s: 'off', seen: Date.now() }; for (const f of p.friends) pushTo(f, { t: 'fs', uid: u.uid, name: u.name, st });
    if (db()) LB.pool.query('update rl_users set seen = $2 where uid = $1', [u.uid, Date.now()]).catch(() => { }); else if (A.users.get(u.uid)) A.users.get(u.uid).seen = Date.now();
  });
}
// whispers: friend to friend, live only (never stored on the server); every tab of the sender sees its own copy
function whisper(u, p, ws, o) {
  const x = String(o.x == null ? '' : o.x).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300), id = String(o.id || '').slice(0, 24);
  if (!x) return;
  const to = [...F.online.entries()].find(([uid, q]) => q.name.toLowerCase() === String(o.to || '').toLowerCase());
  const fail = msg => send(ws, { t: 'whx', to: o.to, id, msg });
  if (limited(F.invHits, 'wh:' + u.uid, 10, 10000)) return fail('Slow down · up to 10 whispers every 10 seconds');
  if (!to) return fail((o.to || 'They') + ' is offline · whispers only reach friends who are online');
  if (!p.friends.has(to[0])) return fail('You can only whisper friends');
  const at = Date.now();
  pushTo(to[0], { t: 'wh', from: u.name, x, at });
  for (const w of p.socks) send(w, { t: 'whs', to: to[1].name, x, at, id });
}
function roomByRid(rid) { for (const r of rooms.values()) if (r.rid === rid) return r; return null; }
function invite(u, p, ws, o) {
  const to = [...F.online.entries()].find(([id, q]) => q.name.toLowerCase() === String(o.to || '').toLowerCase());
  const fail = msg => send(ws, { t: 'invx', to: o.to, msg });
  if (!to || !p.friends.has(to[0])) return fail('They’re offline');
  if (limited(F.invHits, u.uid + '>' + to[0], 1, 4000)) return fail('Wait a moment before inviting again');
  const room = roomByRid(String(o.rid || '')); if (!room) return fail('Your lobby closed');
  if (room.meta && room.meta.g) return fail('Invites open again after the match');
  const id = crypto.randomBytes(9).toString('hex'), direct = room.owner === u.uid;
  F.tickets.set(id, { rid: room.rid, to: to[0], from: u.name, direct, exp: Date.now() + 120000 });
  pushTo(to[0], { t: 'inv', id, from: u.name, ln: room.meta ? room.meta.ln : '', m: room.meta ? room.meta.m : '', n: room.meta ? room.meta.n : 1, cap: room.meta ? room.meta.cap : 10, direct });
  send(ws, { t: 'invok', to: to[1].name });
}
setInterval(() => { const now = Date.now(); for (const [k, t] of F.tickets) if (t.exp < now) F.tickets.delete(k); }, 60000);
// hourly: forget rate-limit buckets
setInterval(() => {
  const now = Date.now(); for (const M of [LB.hits, A.hits, A.fails]) for (const [k, h] of M) if (!h.some(t => now - t < 900000)) M.delete(k);
  if (LB.db) LB.pool.query('delete from rl_sessions where seen < $1', [now - SESSION_DAYS * 864e5]).catch(() => { });
}, 3600000);


// ------------------------------------------------------------ ADMIN: review leaderboard resets (fail-safe for real players)
// Set ADMIN_KEY on Render (Environment tab) to a long random password, then open https://<your-app>.onrender.com/admin.
// Without ADMIN_KEY the page is switched off.
const ADMIN_PAGE = String.raw`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Riftline admin</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;background:#0f1923;color:#ece8e1;margin:0;padding:28px;max-width:860px}
h1{font-size:22px;margin:0 0 6px}h2{font-size:16px;margin:0 0 4px}p{color:#9fb0bc;margin:0 0 12px}
.card{background:#14212b;border:1px solid #25374a;border-radius:12px;padding:18px 20px;margin:16px 0}
input,button{font:inherit;padding:8px 12px;border-radius:8px;border:1px solid #2c3d4b;background:#0f1923;color:#ece8e1}
button{cursor:pointer;background:#1d2e3b}button.on{border-color:#ff4655;color:#fff}button:hover{border-color:#5d7a8f}button.main{background:#ff4655;border-color:#ff4655;color:#fff}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.msg{margin-top:10px;padding:9px 12px;border-radius:8px;display:none}.msg.ok{display:block;background:#123326;border:1px solid #2f8a5c;color:#9ff0c4}
.msg.err{display:block;background:#3a1418;border:1px solid #a33a45;color:#ffb3bb}.msg.info{display:block;background:#16283a;border:1px solid #2e5677;color:#bfe0ff}
table{border-collapse:collapse;width:100%;margin-top:8px}td,th{border-bottom:1px solid #22323f;padding:9px 6px;text-align:left;vertical-align:top}th{color:#8fa0ad;font-weight:500;font-size:13px}
small{color:#8fa0ad}.egrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:14px}.egrid>div{display:flex;flex-direction:column;gap:5px;background:#14212b;border:1px solid #25374a;border-radius:10px;padding:12px}
.egrid label{display:flex;flex-direction:column;font-size:13px;color:#9fb0bc;gap:3px}.egrid input,.egrid select{width:100%;box-sizing:border-box}select{font:inherit;padding:8px;border-radius:8px;border:1px solid #2c3d4b;background:#0f1923;color:#ece8e1}.tag{font-size:12px;padding:2px 7px;border-radius:99px;background:#123326;color:#9ff0c4;margin-left:6px}
.warn{background:#3a2412;border:1px solid #a8641c;border-radius:12px;padding:14px 16px;margin:16px 0}.hidden{display:none}ul{margin:4px 0 0;padding-left:20px;color:#9fb0bc}
</style>
<h1>Riftline admin</h1>
<p>The leaderboard checks every player's save. If a save looks edited (an impossible rank or impossible stats), that player is reset to Iron 1 and loses their credits, Flux and skins. This page lets you see who was reset and undo it if it was a mistake, give players credits or Flux, change their rank, and see everything that has happened.</p>

<div class="card" id="login"><h2>Sign in</h2><p>Type the password you saved on Render as <b>ADMIN_KEY</b>.</p>
<div class="row"><input id="k" type="password" placeholder="Admin password" size="28" autocomplete="current-password"><button class="main" id="go">Sign in</button></div><div class="msg" id="lmsg"></div></div>

<div id="app" class="hidden">
<p style="text-align:right;margin:-8px 0 0"><button id="out">Sign out</button></p>
<div id="breaker"></div>
<div class="card"><h2>Players who were reset</h2><p>If someone here is a real player (not a cheater), press <b>Undo reset</b>: their old rank, credits, Flux and skins come back, and they're never checked again.</p>
<div id="list"><small>Loading…</small></div><div class="msg" id="rmsg"></div></div>

<div class="card"><h2>All players</h2><p><b>Save check</b> shows whether each player's save looks legit right now. <b>Protect</b> means the check will never reset that player: use it for yourself and people you know are legit.</p>
<input id="q" placeholder="Search players" size="24">
<div id="ed" class="hidden" style="background:#0f1923;border:1px solid #ff4655;border-radius:12px;padding:16px 18px;margin:12px 0">
<div class="row" style="justify-content:space-between"><h2 style="margin:0">Edit <span id="edn"></span></h2><button id="edx">Close</button></div>
<p style="margin:6px 0 14px">Change what you need and press <b>Save changes</b>. Anything you leave alone stays the same. Their game picks up the changes the next time it opens.</p>
<div class="egrid">
<div><b>Credits</b><small>Now: <span id="edp"></span></small><label>Add or remove<input id="edap" type="number" step="100" placeholder="e.g. 1000 or -500"></label></div>
<div><b>Flux</b><small>Now: <span id="edf"></span></small><label>Add or remove<input id="edaf" type="number" step="10" placeholder="e.g. 50 or -20"></label></div>
<div><b>Quick Ranked</b><small>Now: <span id="edqn"></span></small><label>Rank<select id="edqi"></select></label><label>RR<input id="edqr" type="number" min="0"></label></div>
<div><b>Standard Ranked</b><small>Now: <span id="edsn"></span></small><label>Rank<select id="edsi"></select></label><label>RR<input id="edsr" type="number" min="0"></label></div>
</div>
<p style="margin:10px 0 0"><small>RR: 0 to 99 below Eternal. From Eternal 1 up, RR is the leaderboard total (Eternal 2 starts at about 90, Eternal 3 at 200, Zenith at 450). Taking credits or Flux below 0 stops at 0.</small></p>
<div class="row" style="margin-top:12px"><button class="main" id="eds">Save changes</button></div><div class="msg" id="edmsg"></div></div><div id="players" style="margin-top:8px"><small>Loading…</small></div><div class="msg" id="umsg"></div></div>
<div class="card"><h2>Activity log</h2><p>Everything the server did on its own (start-ups, checks, resets, safety stops) and every admin action, newest first.</p>
<div class="row"><button data-f="" class="on">All</button><button data-f="reset">Resets</button><button data-f="admin">Admin actions</button><button data-f="auto">Automatic</button></div><div id="log" style="margin-top:8px;max-height:420px;overflow:auto"><small>Loading…</small></div></div>
</div>
<script>
const $=id=>document.getElementById(id),esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const RN=['Iron','Bronze','Silver','Gold','Platinum','Diamond','Vanguard','Eternal','Zenith'],rname=r=>!r?'<small>Unranked</small>':(r[0]>=24?RN[8]:RN[(r[0]/3)|0]+' '+(r[0]%3+1))+' <small>'+r[1]+' RR</small>';
let P=[];
const say=(id,cls,t)=>{const m=$(id);m.className='msg '+cls;m.textContent=t};
let key=sessionStorage.getItem('rlak')||'';
async function api(act,extra){
  let r;try{r=await fetch('/admin/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({key,act},extra||{}))})}catch(e){throw new Error('Could not reach the server. Check your connection and try again.')}
  if(r.status===404)throw new Error('This server is running an older version. Upload the new server.js to GitHub and wait for Render to show Live.');
  const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.err||('Server error '+r.status));return j}
async function signIn(){
  key=$('k').value.trim();if(!key){say('lmsg','err','Type the password first.');return}
  say('lmsg','info','Checking…');
  try{const j=await api('list',{login:1});sessionStorage.setItem('rlak',key);say('lmsg','ok','Signed in.');$('login').classList.add('hidden');$('app').classList.remove('hidden');draw(j);loadPlayers();loadLog()}
  catch(e){say('lmsg','err',e.message==='Wrong admin key'?'Wrong password. It must match ADMIN_KEY on Render exactly (capitals count).':e.message)}}
async function refresh(){try{draw(await api('list'))}catch(e){say('rmsg','err',e.message)}loadPlayers();loadLog()}
let LG=[],LF='';const KN={reset:['Reset','#ffb3bb'],safety:['Safety stop','#ffcf8a'],check:['Check','#bfe0ff'],server:['Server','#9fb0bc'],admin:['Admin','#d7b8ff']};
async function loadLog(){try{LG=(await api('log')).log;drawLog()}catch(e){$('log').innerHTML='<small>'+esc(e.message)+'</small>'}}
function drawLog(){const L=LG.filter(e=>!LF||(LF==='auto'?e.kind!=='admin':e.kind===LF));
  $('log').innerHTML=!L.length?'<small>Nothing here yet.</small>':'<table>'+L.map(e=>{const k=KN[e.kind]||[e.kind,'#9fb0bc'];return '<tr><td style="white-space:nowrap"><small>'+new Date(e.at).toLocaleString()+'</small></td><td><span class="tag" style="background:#1d2e3b;color:'+k[1]+';margin:0">'+k[0]+'</span></td><td>'+esc(e.text)+'</td></tr>'}).join('')+'</table>'}
const rlabel=i=>i<0?'Unranked':i>=24?'Zenith':RN[(i/3)|0]+' '+(i%3+1),ropts=()=>'<option value="-1">Unranked</option>'+Array.from({length:25},(_,i)=>'<option value="'+i+'">'+rlabel(i)+'</option>').join('');
let ED=null;
function openEdit(n){const p=P.find(x=>x.name===n);if(!p)return;ED=p;$('edn').textContent=p.name;$('edp').textContent=p.prism.toLocaleString();$('edf').textContent=p.flux.toLocaleString();$('edap').value='';$('edaf').value='';
  for(const[q,s,r,t]of[['rq','edqi','edqr','edqn'],['rs','edsi','edsr','edsn']]){$(s).innerHTML=ropts();$(s).value=p[q]?p[q][0]:-1;$(r).value=p[q]?p[q][1]:0;$(t).innerHTML=rname(p[q]);$(r).disabled=!p[q]}
  $('edmsg').className='msg';$('ed').classList.remove('hidden');$('ed').scrollIntoView({behavior:'smooth',block:'center'})}
async function saveEdit(){if(!ED)return;const x={user:ED.name,addPrism:+$('edap').value||0,addFlux:+$('edaf').value||0};
  for(const[q,s,r]of[['rq','edqi','edqr'],['rs','edsi','edsr']]){const i=+$(s).value,rr=+$(r).value||0,cur=ED[q];if((cur?cur[0]:-1)!==i||(cur&&cur[1]!==rr))x[q]={idx:i,rr:i<0?0:rr}}
  say('edmsg','info','Saving…');$('eds').disabled=true;try{const j=await api('edit',x);await loadPlayers();loadLog();openEdit(ED.name);say('edmsg','ok',j.msg)}catch(e){say('edmsg','err',e.message)}$('eds').disabled=false}
async function loadPlayers(){try{P=(await api('players')).players;drawPlayers()}catch(e){$('players').innerHTML='<small>'+esc(e.message)+'</small>'}}
function drawPlayers(){const f=$('q').value.trim().toLowerCase(),L=P.filter(p=>!f||p.name.toLowerCase().includes(f));
  $('players').innerHTML=!P.length?'<p style="margin:0">No players with an account yet.</p>':!L.length?'<small>No player matches “'+esc(f)+'”.</small>':'<table><tr><th>Player</th><th>Quick Ranked</th><th>Standard Ranked</th><th>Save check</th><th></th></tr>'+L.map(p=>'<tr><td><b>'+esc(p.name)+'</b>'+(p.trusted?'<span class="tag">protected</span>':'')+'<br><small>Level '+p.lv+' · '+p.games+' ranked games · '+p.prism.toLocaleString()+' credits · '+p.flux.toLocaleString()+' Flux</small></td><td>'+rname(p.rq)+'</td><td>'+rname(p.rs)+'</td><td>'+(p.fails.length?'<span style="color:#ffb3bb">✗ Fails</span><br><small>'+esc(p.fails.join(' | '))+'</small>':'<span style="color:#9ff0c4">✓ Looks legit</span>')+'</td><td><div class="row" style="gap:6px;flex-wrap:nowrap"><button class="main" data-edit="'+esc(p.name)+'">Edit</button>'+(p.trusted?'<button data-a="untrust" data-u="'+esc(p.name)+'">Unprotect</button>':'<button data-a="trust" data-u="'+esc(p.name)+'">Protect</button>')+'</div></td></tr>').join('')+'</table>'}
function draw(j){
  $('breaker').innerHTML=j.breaker?'<div class="warn"><b>Safety stop.</b> When the server started, '+j.breaker.n+' of '+j.breaker.of+' players failed the check at once. That many usually means a bug, not cheaters, so <b>nobody was reset</b>.<br><small>Players: '+esc(j.breaker.names.join(', '))+'</small><div class="row" style="margin-top:10px"><button data-a="resume">They really are cheaters: reset them</button><button data-a="dismiss">Leave everyone alone</button></div></div>':'';
  $('list').innerHTML=j.rows.length?'<table><tr><th>When</th><th>Player</th><th>Why they were reset</th><th></th></tr>'+j.rows.map(r=>'<tr><td><small>'+new Date(r.at).toLocaleString()+'</small></td><td><b>'+esc(r.name)+'</b>'+(r.trusted?'<span class="tag">protected</span>':'')+'</td><td><small>'+esc(r.why)+'</small></td><td>'+(r.restored?'<small>Undone ✓</small>':'<button class="main" data-a="restore" data-id="'+r.id+'">Undo reset</button>')+'</td></tr>').join('')+'</table>':'<p style="margin:0">Nobody has been reset. Nothing to do here.</p>';
}
document.addEventListener('click',e=>{const f=e.target.closest('[data-f]');if(!f)return;LF=f.dataset.f;document.querySelectorAll('[data-f]').forEach(x=>x.classList.toggle('on',x===f));drawLog()});
document.addEventListener('click',async e=>{const b=e.target.closest('[data-a]');if(!b)return;const a=b.dataset.a,box=(a==='restore'||a==='resume'||a==='dismiss')?'rmsg':'umsg';
  const extra={};if(a==='restore')extra.id=+b.dataset.id;else if(b.dataset.u)extra.user=b.dataset.u;
  b.disabled=true;say(box,'info','Working…');try{const j=await api(a,extra);say(box,'ok',j.msg||'Done.');refresh()}catch(err){say(box,'err',err.message)}b.disabled=false});
$('go').onclick=signIn;$('eds').onclick=saveEdit;$('edx').onclick=()=>{$('ed').classList.add('hidden');ED=null};
for(const[s,r]of[['edqi','edqr'],['edsi','edsr']])$(s).addEventListener('change',()=>{const u=+$(s).value<0;$(r).disabled=u;if(u)$(r).value=0});
document.addEventListener('click',e=>{const b=e.target.closest('[data-edit]');if(b)openEdit(b.dataset.edit)});$('q').addEventListener('input',drawPlayers);$('k').addEventListener('keydown',e=>{if(e.key==='Enter')signIn()});
$('out').onclick=()=>{sessionStorage.removeItem('rlak');key='';$('k').value='';$('app').classList.add('hidden');$('login').classList.remove('hidden');say('lmsg','info','Signed out.')};
if(key){$('k').value=key;signIn()}
</script>`;
const ADM = { hits: new Map() };
function adminOk(key) {
  const want = process.env.ADMIN_KEY || ''; if (want.length < 8 || typeof key !== 'string') return false;
  return crypto.timingSafeEqual(Buffer.from(sha(want)), Buffer.from(sha(key)));
}
async function setTrusted(uid, on) { if (LB.db) await LB.pool.query('update rl_users set trusted = $2 where uid = $1', [uid, !!on]); else { const x = A.users.get(uid); if (x) x.trusted = !!on; } }
async function adminRoute(req, res, url) {
  if ((url === '/admin' || url === '/admin/' || url === '/admin/index.html') && req.method === 'GET') { if (!process.env.ADMIN_KEY) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('The admin page is off. On Render: your service > Environment > Add environment variable, name ADMIN_KEY, value a long password of your choice, then Save (it redeploys). Then reload this page.'); } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(ADMIN_PAGE); }
  if (url !== '/admin/api' || req.method !== 'POST') return json(res, 404, { err: 'not found' });
  try {
    const ip = ipOf(req); if (limited(ADM.hits, ip, 30, 60000)) return json(res, 429, { err: 'slow down' });
    const b = JSON.parse(await readBody(req, 4096) || '{}');
    if (!adminOk(b.key)) { if (process.env.ADMIN_KEY) alog('admin', 'Someone tried to sign in to the admin page with a wrong password.'); return json(res, 403, { err: process.env.ADMIN_KEY ? 'Wrong admin key' : 'Set ADMIN_KEY on the server first' }); }
    if (b.login) alog('admin', 'Admin signed in.');
    if (LB.pool && !LB.db) return json(res, 503, { err: 'database waking up' });
    const byName = async n => { const x = await userByName(n); if (!x) throw Object.assign(new Error('There is no account called “' + n + '”. Check the spelling.'), { code: 400 }); return x; };
    if (b.act === 'list') {
      let rows, trusted;
      if (LB.db) { rows = (await LB.pool.query('select q.id, q.at, q.why, q.restored, u.name, u.trusted from rl_quarantine q join rl_users u on u.uid = q.uid order by q.at desc limit 300')).rows.map(r => Object.assign(r, { at: +r.at })); trusted = (await LB.pool.query('select name from rl_users where trusted order by name')).rows.map(r => r.name); }
      else { rows = (A.quar || []).slice().reverse().map(q => { const x = A.users.get(q.uid) || {}; return { id: q.id, at: q.at, why: q.why, restored: q.restored, name: x.name, trusted: !!x.trusted }; }); trusted = [...A.users.values()].filter(x => x.trusted).map(x => x.name); }
      return json(res, 200, { rows, trusted, breaker: LB.breaker && !LB.breaker.hidden ? LB.breaker : null });
    }
    if (b.act === 'restore') {
      const q = LB.db ? (await LB.pool.query('select * from rl_quarantine where id = $1', [+b.id])).rows[0] : (A.quar || []).find(x => x.id === +b.id);
      if (!q) return json(res, 404, { err: 'not found' }); if (q.restored) return json(res, 200, { msg: 'Already restored' });
      const u = await userById(q.uid); await setTrusted(q.uid, true); u.trusted = true;
      const cur = await saveMeta(q.uid), f = JSON.parse(q.data); f.note = 'Riftline cloud save (restored)';
      const text = JSON.stringify(f); await savePut(q.uid, text, f.sha256, Math.max(Date.now(), cur ? cur.at + 1 : 0));   // newer "at": the player's devices pull it
      if (LB.db) await LB.pool.query('update rl_quarantine set restored = true where id = $1', [q.id]); else q.restored = true;
      for (const m of LB_MODES) await lbFlag(u.pid, m, '');
      await lbFromSave(u, { force: true });
      console.log('admin: restored', u.name); alog('admin', 'Admin undid ' + u.name + '’s reset: old rank, credits, Flux and skins back, and protected.');
      return json(res, 200, { msg: 'Undone: ' + u.name + ' has their old rank, credits, Flux and skins back, and is now protected. Their game loads it next time they open it.' });
    }
    if (b.act === 'edit') {
      const u = await byName(b.user), sv = await saveGet(u.uid);
      if (!sv || !sv.data) return json(res, 400, { err: u.name + ' has no saved game yet (they need to sign in and play once).' });
      const file = JSON.parse(sv.data), prof = file.data['riftline.profile'], done = [];
      prof.wallet = prof.wallet || { prism: 0, flux: 0 };
      const addP = Math.trunc(+b.addPrism || 0), addF = Math.trunc(+b.addFlux || 0);
      if (Math.abs(addP) > 1e7 || Math.abs(addF) > 1e7) return json(res, 400, { err: 'That amount is too big.' });
      if (addP) { const was = prof.wallet.prism | 0; prof.wallet.prism = Math.max(0, was + addP); done.push('credits ' + was + ' → ' + prof.wallet.prism); }
      if (addF) { const was = prof.wallet.flux | 0; prof.wallet.flux = Math.max(0, was + addF); done.push('Flux ' + was + ' → ' + prof.wallet.flux); }
      const RNm = ['Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond', 'Vanguard', 'Eternal', 'Zenith'], rn = i => i < 0 ? 'Unranked' : i >= RANK_TOP ? 'Zenith' : RNm[(i / 3) | 0] + ' ' + (i % 3 + 1);
      prof.ranks = prof.ranks || {};
      for (const q of LB_MODES) {
        const e = b[q]; if (!e) continue;
        const idx = Math.trunc(+e.idx), rr = Math.trunc(+e.rr || 0);
        if (!(idx >= -1 && idx <= RANK_TOP)) return json(res, 400, { err: 'Pick a rank from the list.' });
        if (idx >= 0 && idx < LB_IDX && (rr < 0 || rr > 99)) return json(res, 400, { err: 'Below Eternal, RR must be between 0 and 99.' });
        if (idx >= LB_IDX && (rr < 0 || rr > 99999)) return json(res, 400, { err: 'Eternal and Zenith RR must be between 0 and 99999.' });
        const R = prof.ranks[q] || {}, was = (R.placed | 0) >= PLACEMENTS && R.idx >= 0 ? rn(R.idx) + ' ' + (R.rr | 0) + ' RR' : 'Unranked';
        prof.ranks[q] = idx < 0 ? { idx: -1, rr: 0, peak: R.peak == null ? -1 : R.peak, placed: 0, shields: 0, mmr: 6, sys: 2 }
          : { idx, rr, peak: Math.max(idx, R.peak | 0), placed: Math.max(PLACEMENTS, R.placed | 0), shields: idx % 3 === 0 ? 2 : 0, mmr: Math.min(RANK_TOP, idx), sys: 2 };
        const now = idx < 0 ? 'Unranked' : rn(idx) + ' ' + rr + ' RR';
        if (now !== was) done.push((q === 'rq' ? 'Quick Ranked ' : 'Standard Ranked ') + was + ' → ' + now);
      }
      if (!done.length) return json(res, 200, { msg: 'Nothing changed: the values are the same as before.' });
      file.data['riftline.profile'] = prof; file.sha256 = sha(JSON.stringify(file.data)); file.note = 'Riftline cloud save (edited by admin)';
      await savePut(u.uid, JSON.stringify(file), file.sha256, Math.max(Date.now(), sv.at + 1));   // newer: their game loads it next time it opens
      const c = rvRead(prof);   // the leaderboard takes the new values as this player's verified starting point
      for (const q of LB_MODES) { const R = prof.ranks[q]; if (R && R.idx >= 0 && (R.placed | 0) >= PLACEMENTS) await lbSave(u.pid, q, { n: u.name, i: R.idx, r: R.rr, k: R.peak, lv: c.lv, g: c.games }); else if (b[q]) await lbSave(u.pid, q, null); }
      let prot = '';   // an admin's edit must never be undone by the check: if the new values would fail it, protect the player
      if (!u.trusted) { const v = await lbFromSave(Object.assign({}, u, { trusted: false }), { dry: true, force: true }); if (v.reset.length) { await setTrusted(u.uid, true); prot = ' They are now protected, because the check would otherwise undo this edit.'; } }
      alog('admin', 'Admin edited ' + u.name + ': ' + done.join(', ') + '.' + (prot ? ' (Protected so the check keeps the edit.)' : ''));
      return json(res, 200, { msg: 'Saved for ' + u.name + ': ' + done.join(', ') + '. Their game picks it up the next time it opens.' + prot });
    }
    if (b.act === 'log') {
      const rows = LB.db ? (await LB.pool.query('select at, kind, text from rl_admin_log order by id desc limit 300')).rows.map(r => Object.assign(r, { at: +r.at })) : ALOG.mem.slice(0, 300);
      return json(res, 200, { log: rows });
    }
    if (b.act === 'players') {
      const us = LB.db ? (await LB.pool.query('select u.* from rl_users u join rl_saves s on s.uid = u.uid order by u.name limit 500')).rows : [...A.users.values()].filter(x => A.saves.has(x.uid));
      const out = [];
      for (const u of us) {
        let rk = {}, games = 0, lv = 1, v = { reset: [], why: {} }, w = {};
        try { const sv = await saveGet(u.uid), prof = JSON.parse(sv.data).data['riftline.profile'], c = rvRead(prof); games = c.games; lv = c.lv; w = prof.wallet || {}; for (const q of LB_MODES) { const R = prof.ranks && prof.ranks[q]; rk[q] = R && (R.placed | 0) >= PLACEMENTS ? [R.idx | 0, R.rr | 0] : null; } v = await lbFromSave(Object.assign({}, u, { trusted: false }), { dry: true, force: true }); } catch (e) { }
        out.push({ name: u.name, trusted: !!u.trusted, rq: rk.rq || null, rs: rk.rs || null, games, lv, prism: w.prism | 0, flux: w.flux | 0, fails: v.reset.map(q => (q === 'rq' ? 'Quick' : 'Standard') + ': ' + v.why[q]) });
      }
      return json(res, 200, { players: out });
    }
    if (b.act === 'trust' || b.act === 'untrust') { const u = await byName(b.user); await setTrusted(u.uid, b.act === 'trust'); alog('admin', b.act === 'trust' ? 'Admin protected ' + u.name + ' (never reset).' : 'Admin removed ' + u.name + '’s protection.'); return json(res, 200, { msg: b.act === 'trust' ? u.name + ' is now protected and will never be reset.' : u.name + ' is no longer protected: their save is checked like everyone else’s.' }); }
    if (b.act === 'check') { const u = await byName(b.user); const v = await lbFromSave(Object.assign({}, u, { trusted: false }), { dry: true, force: true }); return json(res, 200, { msg: v.reset.length ? u.name + ' would FAIL and be reset (' + v.reset.map(q => why(q)).join(' | ') + ')' + (u.trusted ? ', but they are protected so nothing will happen.' : '.') : u.name + ' passes. Their save looks legit.' + (u.trusted ? ' (They are also protected.)' : '') }); function why(q) { return (q === 'rq' ? 'Quick' : 'Standard') + ': ' + v.why[q]; } }
    if (b.act === 'resume') { if (!LB.breaker) return json(res, 200, { msg: 'Nothing paused' }); const names = LB.breaker.names; LB.breaker = null; alog('admin', 'Admin confirmed the safety-stop players are cheaters and applied the resets.'); let n = 0; for (const nm of names) { const u = await userByName(nm); if (u) { const v = await lbFromSave(u); if (v.reset.length) n++; } } return json(res, 200, { msg: 'Resets applied to ' + n + ' account(s). Their original saves are listed here if you need to restore one.' }); }
    if (b.act === 'dismiss') { if (LB.breaker) LB.breaker.hidden = true; alog('admin', 'Admin chose to leave the safety-stop players alone.'); return json(res, 200, { msg: 'Resets stay paused until the server restarts.' }); }
    return json(res, 400, { err: 'unknown action' });
  } catch (e) { if (e.code === 400) return json(res, 400, { err: e.message }); console.log('admin:', e.message); return json(res, 500, { err: 'admin error' }); }
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/lb' || url === '/lb/submit') { lbRoute(req, res, url); return; }
  if ((url.startsWith('/acct/') || url === '/friends' || url.startsWith('/friends/')) && LB.pool && !LB.db) { json(res, 503, { err: 'The database is waking up — try again in a few seconds' }); return; }   // never keep accounts in throwaway memory
  if (/^\/admin(\/|$)/i.test(url)) { adminRoute(req, res, url.toLowerCase()); return; }
  if (url.startsWith('/acct/')) { acctRoute(req, res, url); return; }
  if (url === '/friends' || url.startsWith('/friends/')) { friendsRoute(req, res, url); return; }
  if (url === '/rl-relay.json') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end('{"relay":true,"rooms":true,"lb":true,"acct":true,"friends":true}'); return; }
  if (url === '/rooms') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ rooms: listRooms() })); return; }
  if (url === '/version') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ v: BUILD })); return; }
  if (url === '/health') { res.writeHead(200); res.end('ok ' + rooms.size + ' rooms'); return; }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404); res.end('Not found'); return; }
  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); res.end('index.html missing'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// a guest socket becomes part of a room (joined with the code, or accepted by the host)
function addGuest(room, cid, ws) {
  room.guests.set(cid, ws); send(ws, { t: 'ok', cid }); send(room.host, { t: 'peer', cid });
  ws.on('message', raw2 => { let o; try { o = JSON.parse(raw2); } catch (e) { return; } if (o.t === 'up') send(room.host, { t: 'msg', cid, d: o.d }); });
  ws.on('close', () => { if (room.guests.get(cid) === ws) { room.guests.delete(cid); send(room.host, { t: 'leave', cid }); } });
}
function refuse(ws, msg) { send(ws, { t: 'err', msg }); try { ws.close(); } catch (e) { } }
function dropPending(room, cid, msg) {
  const p = room.pending.get(cid); if (!p) return null;
  room.pending.delete(cid); clearTimeout(p.timer);
  if (msg) refuse(p.ws, msg);
  return p;
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  ws.once('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { ws.close(); return; }
    if ((m.t === 'host' || m.t === 'join' || m.t === 'tkt' || m.t === 'req') && outdated(ws, m)) return;
    if (m.t === 'host') {
      const code = newCode(), room = { host: ws, guests: new Map(), pending: new Map(), rid: crypto.randomBytes(6).toString('hex'), meta: null, born: Date.now() };
      rooms.set(code, room); send(ws, { t: 'ok', code, rid: room.rid });
      ws.on('message', raw2 => {
        let o; try { o = JSON.parse(raw2); } catch (e) { return; }
        if (o.t === 'to') { const g = room.guests.get(o.cid); if (g) send(g, JSON.stringify({ t: 'msg', d: o.d })); }
        else if (o.t === 'all') { const pkt = JSON.stringify({ t: 'msg', d: o.d }); for (const [cid, g] of room.guests) if (cid !== o.ex) send(g, pkt); }
        else if (o.t === 'meta') {   // what the lobby browser shows for this room
          const d = o.d || {}, was = room.meta && room.meta.open;
          room.meta = { h: str(d.h, 16) || 'Player', ln: str(d.ln, 28), m: str(d.m, 24), mp: str(d.mp, 24), n: int(d.n, 1, 10, 1), cap: int(d.cap, 1, 10, 10), g: !!d.g, open: !!d.open };
          if (was && !room.meta.open) for (const [cid, pq] of [...room.pending]) if (!pq.fr) { dropPending(room, cid, 'That lobby is no longer listed.'); send(ws, { t: 'reqx', cid }); }   // friends' requests stay
        }
        else if (o.t === 'acc') { const p = dropPending(room, o.cid); if (p && p.ws.readyState === 1) { if (room.guests.size >= 9) refuse(p.ws, 'That room is full.'); else addGuest(room, o.cid, p.ws); } }
        else if (o.t === 'dec') dropPending(room, o.cid, str(o.msg, 120) || 'The host declined your request.');
        else if (o.t === 'own') authTok(o.tok).then(u => { if (u && rooms.get(code) === room) { room.owner = u.uid; room.ownerName = u.name; } }).catch(() => { });
      });
      ws.on('close', () => {
        rooms.delete(code);
        for (const cid of [...room.pending.keys()]) dropPending(room, cid, 'That lobby closed.');
        for (const g of room.guests.values()) { send(g, { t: 'msg', d: { e: 'bye' } }); g.close(); }
      });
      return;
    }
    if (m.t === 'join') {
      const code = String(m.code || '').toUpperCase(), room = rooms.get(code);
      if (!room) { refuse(ws, 'No game found with code ' + code); return; }
      if (room.guests.size >= 9) { refuse(ws, 'That room is full'); return; }
      addGuest(room, 'c' + (nextCid++), ws);
      return;
    }
    if (m.t === 'pres') { presence(ws, m.tok).catch(() => refuse(ws, 'Presence unavailable')); return; }
    if (m.t === 'tkt') {   // accepting a lobby invite
      const t = F.tickets.get(String(m.id || ''));
      authTok(m.tok).then(u => {
        if (!t || !u || u.uid !== t.to || t.exp < Date.now()) return refuse(ws, 'That invite expired');
        F.tickets.delete(m.id); const room = roomByRid(t.rid);
        if (!room) return refuse(ws, 'That lobby closed');
        if (room.meta && room.meta.g) return refuse(ws, 'That lobby is in a match right now. Try again when it ends.');
        if (room.guests.size >= 9 || (room.meta && room.meta.n >= room.meta.cap)) return refuse(ws, 'That lobby is full.');
        if (t.direct) addGuest(room, 'c' + (nextCid++), ws); else joinRequest(room, ws, { name: u.name, lv: m.lv, rq: m.rq, rs: m.rs, fr: true });
      }).catch(() => refuse(ws, 'That invite expired'));
      return;
    }
    if (m.t === 'req') {   // ask to join a listed lobby (or a friend's): held here until the host answers
      const room = roomByRid(m.rid);
      if (room && room.meta && !room.meta.open && m.tok && room.owner) {   // unlisted: only the owner's friends may ask
        authTok(m.tok).then(async u => { if (u && (await friendSet(room.owner)).has(u.uid)) joinRequest(room, ws, Object.assign({}, m, { fr: true })); else refuse(ws, 'That lobby is private.'); }).catch(() => refuse(ws, 'That lobby is private.'));
        return;
      }
      if (!room || !room.meta || !room.meta.open) { refuse(ws, 'That lobby is no longer open.'); return; }
      joinRequest(room, ws, m); return;
    }
    ws.close();
  });
});
function joinRequest(room, ws, m) {
  if (!room.meta) { refuse(ws, 'That lobby is still opening. Try again in a moment.'); return; }
  {
      if (room.meta.g) { refuse(ws, 'That lobby is in a match right now. Try again when it ends.'); return; }
      if (room.guests.size >= 9 || room.meta.n >= room.meta.cap) { refuse(ws, 'That lobby is full.'); return; }
      if (room.pending.size >= MAX_PENDING) { refuse(ws, 'That host has too many requests right now. Try again shortly.'); return; }
      const cid = 'c' + (nextCid++);
      const timer = setTimeout(() => { if (dropPending(room, cid, 'The host didn’t answer your request.')) send(room.host, { t: 'reqx', cid }); }, REQ_TIMEOUT);
      room.pending.set(cid, { ws, timer, fr: !!m.fr });
      send(room.host, { t: 'req', cid, name: str(m.name, 16) || 'Player', lv: int(m.lv, 1, 1000, 1), rq: int(m.rq, -1, 99, -1), rs: int(m.rs, -1, 99, -1), fr: !!m.fr });
      ws.on('close', () => { if (dropPending(room, cid)) send(room.host, { t: 'reqx', cid }); });   // they cancelled
  }
}
// drop dead sockets (closed laptops, lost wifi) so their slot frees up and a bot takes over
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { } } }, 15000);

server.listen(PORT, () => console.log('Riftline server on http://localhost:' + PORT));
