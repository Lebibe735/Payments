const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.set('trust proxy', 1);

// ---------- DATABAZA (Postgres / Neon) ----------
// .env (vetëm për provë në kompjuterin tënd; në Vercel nuk përdoret)
try {
  const fs = require('fs');
  const envFile = path.join(__dirname, '.env');
  if (!process.env.VERCEL && fs.existsSync(envFile)) {
    fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).forEach(line => {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) return; // .env ka përparësi mbi variablat e vjetra të terminalit
      let v = m[2];
      if (v.length > 1 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    });
  }
} catch (e) {}

const RAW_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL;
// pranon edhe adresën e kopjuar me "psql '...'" ose me thonjëza
const DB_URL = RAW_URL ? RAW_URL.trim().replace(/^psql\s+/i, '').replace(/^['"]|['"]$/g, '') : RAW_URL;
if (!DB_URL) {
  console.error('\n*** MUNGON DATABASE_URL ***');
  console.error('Krijo në folderin e programit një skedar me emrin .env me një rresht:');
  console.error('DATABASE_URL=adresa-e-databazës-nga-Neon\n');
  if (require.main === module) process.exit(1);
}

// Lexon adresën me dorë, që fjalëkalimi me shenja speciale (@ / : ? # %) të mos e prishë
function parseDbUrl(url) {
  const m = String(url).match(/^postgres(?:ql)?:\/\/(.*)$/i);
  if (!m) return null;
  const rest = m[1];
  const at = rest.lastIndexOf('@');
  if (at < 0) return null;
  const userinfo = rest.slice(0, at), after = rest.slice(at + 1);
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const ci = userinfo.indexOf(':');
  const user = dec(ci < 0 ? userinfo : userinfo.slice(0, ci));
  const password = ci < 0 ? '' : dec(userinfo.slice(ci + 1));
  const qi = after.indexOf('?');
  const main = qi < 0 ? after : after.slice(0, qi);
  const query = qi < 0 ? '' : after.slice(qi + 1);
  const si = main.indexOf('/');
  const hostport = si < 0 ? main : main.slice(0, si);
  const database = si < 0 ? '' : dec(main.slice(si + 1));
  const pm = hostport.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!pm) return null;
  return { user, password, host: pm[1].replace(/^\[|\]$/g, ''), port: pm[2] ? Number(pm[2]) : 5432, database: database || user, query };
}

const dbCfg = DB_URL ? parseDbUrl(DB_URL) : null;
if (DB_URL && !dbCfg) {
  console.error('\n*** ADRESA E DATABAZËS NUK LEXOHET. Kopjoje përsëri të plotë nga Neon (fillon me postgresql://). ***');
  console.error('Adresa që u lexua fillon me: "' + DB_URL.slice(0, 14) + '" (gjatësia ' + DB_URL.length + ' shkronja)\n');
} else if (dbCfg) {
  console.log('Databaza: ' + dbCfg.host + '/' + dbCfg.database);
  if (!/^(localhost|127\.0\.0\.1|::1)$/.test(dbCfg.host) && !dbCfg.host.includes('.')) {
    console.error('\n*** ADRESA E DATABAZËS DUKET E GABUAR ***');
    console.error('Hosti i lexuar është "' + dbCfg.host + '", por duhet të duket si ep-xxxx.region.aws.neon.tech');
    console.error('Kopjoje përsëri të plotë nga Neon (Connect, pastaj Show password).\n');
  }
}
// SSL: i detyrueshëm për Neon/Vercel; i fikur vetëm për databazë lokale ose kur e kërkon ti (DB_SSL=false)
const noSsl = process.env.DB_SSL === 'false'
  || (dbCfg && (/sslmode=disable/i.test(dbCfg.query) || /^(localhost|127\.0\.0\.1|::1)$/.test(dbCfg.host)));
const ssl = noSsl ? false : { rejectUnauthorized: false };
const pool = new Pool(dbCfg
  ? { user: dbCfg.user, password: dbCfg.password, host: dbCfg.host, port: dbCfg.port, database: dbCfg.database, ssl, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 }
  : { connectionString: DB_URL, ssl, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
pool.on('error', e => console.error('Gabim i lidhjes me databazën (shpërfillet):', e.message));
process.on('unhandledRejection', e => console.error('Gabim i pakapur:', e && e.message ? e.message : e));
const q = (text, params) => pool.query(text, params);
const rowsOf = async (text, params) => (await q(text, params)).rows;
const one = async (text, params) => (await q(text, params)).rows[0];

const MONTHS = ['Janar','Shkurt','Mars','Prill','Maj','Qershor','Korrik','Gusht','Shtator','Tetor','Nëntor','Dhjetor'];
const pad = n => String(n).padStart(2, '0');
const SESSION_DAYS = 30;
const TZ = process.env.APP_TZ || 'Europe/Skopje';

// ora sipas zonës së klubit (serveri në Vercel punon në UTC)
function nowParts() {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const o = {};
  f.formatToParts(new Date()).forEach(p => { o[p.type] = p.value; });
  return o;
}
function stamp() { const p = nowParts(); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; }
function today() { const p = nowParts(); return `${p.year}-${p.month}-${p.day}`; }
function nowKey() { const p = nowParts(); return `${p.year}-${p.month}`; }

let readyP = null;
function ensureDb() {
  if (!readyP) readyP = initDb().catch(e => { readyP = null; throw e; });
  return readyP;
}
async function initDb() {
  await q(`
CREATE TABLE IF NOT EXISTS generations(
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS students(
  id SERIAL PRIMARY KEY,
  emri TEXT NOT NULL,
  mbiemri TEXT DEFAULT '',
  tel TEXT DEFAULT '',
  shuma DOUBLE PRECISION DEFAULT 0,
  generation_id INTEGER REFERENCES generations(id) ON DELETE CASCADE,
  start TEXT,
  modified_by TEXT,
  modified_at TEXT
);
CREATE TABLE IF NOT EXISTS payments(
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  paid_at TEXT,
  paid_by TEXT,
  PRIMARY KEY(student_id, month)
);
CREATE TABLE IF NOT EXISTS comments(
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  month TEXT,
  text TEXT NOT NULL,
  author TEXT,
  author_id INTEGER,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users(
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'trener',
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
INSERT INTO generations(name) SELECT 'Gjenerata 1' WHERE NOT EXISTS (SELECT 1 FROM generations);
`);
  await q('DELETE FROM sessions WHERE created_at < $1', [Date.now() - SESSION_DAYS * 86400000]);
}

async function getSetting(k) {
  const r = await one('SELECT value FROM settings WHERE key=$1', [k]);
  return r ? r.value : null;
}
async function setSetting(k, v) {
  await q('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, v]);
}

const DEFAULT_SETTINGS = {
  cur: 'denarë',
  cc: '389',
  tpl: 'Përshëndetje!\n\nKy është një mesazh automatik për t’ju rikujtuar pagesën mujore të lojtarit *{emri}*, për muajin *{muaji}*, në shumën prej *{shuma} {monedha}*.\n\nJu rikujtojmë se pagesat mujore duhet të kryhen nga data 1 deri më 10 të çdo muaji. Sipas evidencës sonë, pagesa për këtë muaj ende nuk është regjistruar.\n\nJu lutemi, realizoni pagesën brenda afatit të përcaktuar.\n\nFaleminderit për bashkëpunimin dhe mirëkuptimin!'
};
async function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  (await rowsOf("SELECT key, value FROM settings WHERE key IN ('cur','cc','tpl')")).forEach(r => { out[r.key] = r.value; });
  return out;
}

// ---------- LLOGARITË ----------
function hashPass(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPass(pw, salt, hash) {
  const a = Buffer.from(hashPass(pw, salt), 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sha(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function parseCookies(req) {
  const o = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) {} }
  });
  return o;
}
async function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await q('INSERT INTO sessions(token,user_id,created_at) VALUES($1,$2,$3)', [sha(token), userId, Date.now()]);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}
async function currentUser(req) {
  const t = parseCookies(req).sid;
  if (!t) return null;
  const row = await one('SELECT u.id, u.username, u.name, u.role, s.created_at AS sc FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1', [sha(t)]);
  if (!row) return null;
  if (Date.now() - Number(row.sc) > SESSION_DAYS * 86400000) { await q('DELETE FROM sessions WHERE token=$1', [sha(t)]); return null; }
  return { id: row.id, username: row.username, name: row.name, role: row.role };
}
async function inviteCode() {
  let c = await getSetting('invite_code');
  if (!c) { c = crypto.randomBytes(3).toString('hex').toUpperCase(); await setSetting('invite_code', c); }
  return c;
}
const fails = new Map();
function limited(ip) { const f = fails.get(ip); return !!f && f.n >= 10 && Date.now() - f.t < 15 * 60000; }
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
}
const usersCount = async () => Number((await one('SELECT COUNT(*)::int AS c FROM users')).c);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- MIDDLEWARE ----------
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store'); }
}));
// kontroll i shpejtë (hapi në shfletues): /healthz  dhe  /healthz/db
app.get('/healthz', (req, res) => res.json({ ok: true, ka_adrese_databaze: !!DB_URL, host: dbCfg ? dbCfg.host : null }));
app.get('/healthz/db', async (req, res) => {
  try { await ensureDb(); await q('SELECT 1'); res.json({ ok: true, databaza: 'lidhja punon' }); }
  catch (e) { res.status(500).json({ ok: false, gabimi: e.message }); }
});
app.use('/api', wrap(async (req, res, next) => { await ensureDb(); next(); }));

app.get('/api/me', wrap(async (req, res) => {
  res.json({ user: await currentUser(req), setup: (await usersCount()) === 0 });
}));

app.post('/api/register', wrap(async (req, res) => {
  const ip = req.ip;
  if (limited(ip)) return res.status(429).json({ error: 'Shumë tentativa. Provo pas pak minutash.' });
  const name = String(req.body.name || '').trim().slice(0, 40);
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!name) return res.status(400).json({ error: 'Shkruaj emrin tënd (si do shfaqet te “ndryshuar nga”)' });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Përdoruesi: 3 deri 30 shkronja ose numra, pa hapësira' });
  if (password.length < 6) return res.status(400).json({ error: 'Fjalëkalimi duhet të ketë të paktën 6 shkronja' });
  const first = (await usersCount()) === 0;
  if (!first && code !== await inviteCode()) { addFail(ip); return res.status(400).json({ error: 'Kodi i regjistrimit nuk është i saktë' }); }
  if (await one('SELECT id FROM users WHERE username=$1', [username]))
    return res.status(400).json({ error: 'Ky përdorues ekziston tashmë' });
  const salt = crypto.randomBytes(16).toString('hex');
  try {
    const r = await one('INSERT INTO users(username,name,salt,hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [username, name, salt, hashPass(password, salt), first ? 'admin' : 'trener', stamp()]);
    await startSession(req, res, r.id);
    res.json({ user: { id: r.id, username, name, role: first ? 'admin' : 'trener' } });
  } catch (e) { res.status(400).json({ error: 'Ky përdorues ekziston tashmë' }); }
}));

app.post('/api/login', wrap(async (req, res) => {
  const ip = req.ip;
  if (limited(ip)) return res.status(429).json({ error: 'Shumë tentativa. Provo pas 15 minutash.' });
  const username = String(req.body.username || '').trim().toLowerCase();
  const u = await one('SELECT * FROM users WHERE username=$1', [username]);
  if (!u || !checkPass(String(req.body.password || ''), u.salt, u.hash)) {
    addFail(ip);
    return res.status(400).json({ error: 'Përdoruesi ose fjalëkalimi nuk është i saktë' });
  }
  fails.delete(ip);
  await startSession(req, res, u.id);
  res.json({ user: { id: u.id, username: u.username, name: u.name, role: u.role } });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const t = parseCookies(req).sid;
  if (t) await q('DELETE FROM sessions WHERE token=$1', [sha(t)]);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

// çdo gjë poshtë kërkon hyrje
app.use('/api', wrap(async (req, res, next) => {
  const u = await currentUser(req);
  if (!u) return res.status(401).json({ error: 'Duhet të hysh në llogari' });
  req.user = u;
  next();
}));
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Vetëm administratori mund ta bëjë këtë' });
  next();
}

app.put('/api/me/password', wrap(async (req, res) => {
  const row = await one('SELECT * FROM users WHERE id=$1', [req.user.id]);
  if (!checkPass(String(req.body.old || ''), row.salt, row.hash)) return res.status(400).json({ error: 'Fjalëkalimi i vjetër nuk është i saktë' });
  const nw = String(req.body.new || '');
  if (nw.length < 6) return res.status(400).json({ error: 'Fjalëkalimi i ri duhet të ketë të paktën 6 shkronja' });
  const salt = crypto.randomBytes(16).toString('hex');
  await q('UPDATE users SET salt=$1, hash=$2 WHERE id=$3', [salt, hashPass(nw, salt), req.user.id]);
  await q('DELETE FROM sessions WHERE user_id=$1 AND token<>$2', [req.user.id, sha(parseCookies(req).sid || '')]);
  res.json({ ok: true });
}));

app.put('/api/me/profile', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const username = String(req.body.username || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ error: 'Shkruaj emrin tënd' });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Përdoruesi: 3 deri 30 shkronja ose numra, pa hapësira' });
  if (await one('SELECT id FROM users WHERE username=$1 AND id<>$2', [username, req.user.id]))
    return res.status(400).json({ error: 'Ky përdorues ekziston tashmë' });
  await q('UPDATE users SET name=$1, username=$2 WHERE id=$3', [name, username, req.user.id]);
  res.json({ user: { id: req.user.id, username, name, role: req.user.role } });
}));

app.delete('/api/me', wrap(async (req, res) => {
  const row = await one('SELECT * FROM users WHERE id=$1', [req.user.id]);
  if (!checkPass(String(req.body.password || ''), row.salt, row.hash))
    return res.status(400).json({ error: 'Fjalëkalimi nuk është i saktë' });
  if (row.role === 'admin') {
    const others = Number((await one('SELECT COUNT(*)::int AS c FROM users WHERE id<>$1', [row.id])).c);
    const otherAdmins = Number((await one("SELECT COUNT(*)::int AS c FROM users WHERE id<>$1 AND role='admin'", [row.id])).c);
    if (others > 0 && otherAdmins === 0)
      return res.status(400).json({ error: 'Je administratori i vetëm. Së pari bëje një trajner tjetër administrator.' });
  }
  await q('DELETE FROM users WHERE id=$1', [row.id]);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
}));

app.get('/api/trainers', wrap(async (req, res) => {
  res.json(await rowsOf('SELECT id, name, username, role, created_at FROM users ORDER BY id'));
}));
app.get('/api/admin/code', adminOnly, wrap(async (req, res) => res.json({ code: await inviteCode() })));
app.put('/api/admin/code', adminOnly, wrap(async (req, res) => {
  let c = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!c) c = crypto.randomBytes(3).toString('hex').toUpperCase();
  if (c.length < 4) return res.status(400).json({ error: 'Kodi duhet të ketë të paktën 4 shenja' });
  await setSetting('invite_code', c);
  res.json({ code: c });
}));
app.put('/api/trainers/:id/role', adminOnly, wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Nuk mund ta ndryshosh rolin tënd' });
  const role = req.body.role === 'admin' ? 'admin' : 'trener';
  await q('UPDATE users SET role=$1 WHERE id=$2', [role, req.params.id]);
  res.json({ ok: true });
}));
app.delete('/api/trainers/:id', adminOnly, wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Nuk mund ta fshish llogarinë tënde' });
  await q('DELETE FROM users WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- API: TË DHËNAT ----------
app.get('/api/data', wrap(async (req, res) => {
  const [generations, students, payments, comments, settings] = await Promise.all([
    rowsOf('SELECT * FROM generations ORDER BY id'),
    rowsOf('SELECT * FROM students ORDER BY LOWER(emri), LOWER(mbiemri)'),
    rowsOf('SELECT student_id, month, paid_at, paid_by FROM payments'),
    rowsOf('SELECT id, student_id, month, text, author, author_id, created_at FROM comments ORDER BY id'),
    getSettings()
  ]);
  res.json({ generations, students, payments, comments, settings });
}));

// gjeneratat
app.post('/api/generations', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Emri i gjeneratës mungon' });
  try {
    const r = await one('INSERT INTO generations(name) VALUES($1) RETURNING id', [name]);
    res.json({ id: r.id });
  } catch (e) { res.status(400).json({ error: 'Kjo gjeneratë ekziston tashmë' }); }
}));
app.put('/api/generations/:id', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Emri i gjeneratës mungon' });
  try {
    await q('UPDATE generations SET name=$1 WHERE id=$2', [name, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'Kjo gjeneratë ekziston tashmë' }); }
}));
app.delete('/api/generations/:id', wrap(async (req, res) => {
  if (Number((await one('SELECT COUNT(*)::int AS c FROM generations')).c) <= 1)
    return res.status(400).json({ error: 'Duhet të mbetet të paktën një gjeneratë' });
  await q('DELETE FROM students WHERE generation_id=$1', [req.params.id]);
  await q('DELETE FROM generations WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
}));

// nxënësit
async function studentBody(b) {
  const gen = await one('SELECT id FROM generations WHERE id=$1', [Number(b.generation_id) || 0]);
  const first = await one('SELECT id FROM generations ORDER BY id LIMIT 1');
  return {
    emri: String(b.emri || '').trim(),
    mbiemri: String(b.mbiemri || '').trim(),
    tel: String(b.tel || '').trim(),
    shuma: Number(b.shuma) || 0,
    generation_id: gen ? gen.id : first.id,
    start: /^\d{4}-\d{2}$/.test(b.start || '') ? b.start : null
  };
}
app.post('/api/students', wrap(async (req, res) => {
  const s = await studentBody(req.body);
  if (!s.emri) return res.status(400).json({ error: 'Emri mungon' });
  const r = await one('INSERT INTO students(emri, mbiemri, tel, shuma, generation_id, start, modified_by, modified_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [s.emri, s.mbiemri, s.tel, s.shuma, s.generation_id, s.start, req.user.name, stamp()]);
  res.json({ id: r.id });
}));
app.put('/api/students/:id', wrap(async (req, res) => {
  const s = await studentBody(req.body);
  if (!s.emri) return res.status(400).json({ error: 'Emri mungon' });
  await q('UPDATE students SET emri=$1, mbiemri=$2, tel=$3, shuma=$4, generation_id=$5, start=$6, modified_by=$7, modified_at=$8 WHERE id=$9',
    [s.emri, s.mbiemri, s.tel, s.shuma, s.generation_id, s.start, req.user.name, stamp(), req.params.id]);
  res.json({ ok: true });
}));
app.delete('/api/students/:id', wrap(async (req, res) => {
  await q('DELETE FROM students WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
}));

// pagesat
app.post('/api/payments', wrap(async (req, res) => {
  const { student_id, month, paid } = req.body;
  if (!student_id || !/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'Të dhëna jo të sakta' });
  if (!await one('SELECT id FROM students WHERE id=$1', [student_id])) return res.status(404).json({ error: 'Nxënësi nuk ekziston' });
  if (paid) await q('INSERT INTO payments(student_id, month, paid_at, paid_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [student_id, month, today(), req.user.name]);
  else await q('DELETE FROM payments WHERE student_id=$1 AND month=$2', [student_id, month]);
  await q('UPDATE students SET modified_by=$1, modified_at=$2 WHERE id=$3', [req.user.name, stamp(), student_id]);
  res.json({ ok: true });
}));

// komentet
app.post('/api/comments', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 500);
  const month = /^\d{4}-\d{2}$/.test(req.body.month || '') ? req.body.month : null;
  if (!text) return res.status(400).json({ error: 'Shkruaj komentin' });
  if (!await one('SELECT id FROM students WHERE id=$1', [Number(req.body.student_id) || 0])) return res.status(404).json({ error: 'Lojtari nuk ekziston' });
  const r = await one('INSERT INTO comments(student_id, month, text, author, author_id, created_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
    [req.body.student_id, month, text, req.user.name, req.user.id, stamp()]);
  res.json({ id: r.id });
}));
app.delete('/api/comments/:id', wrap(async (req, res) => {
  const c = await one('SELECT * FROM comments WHERE id=$1', [Number(req.params.id) || 0]);
  if (!c) return res.json({ ok: true });
  if (c.author_id !== req.user.id && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Vetëm autori ose administratori mund ta fshijë komentin' });
  await q('DELETE FROM comments WHERE id=$1', [c.id]);
  res.json({ ok: true });
}));

// cilësimet
app.put('/api/settings', wrap(async (req, res) => {
  for (const k of ['cur', 'cc', 'tpl']) {
    if (typeof req.body[k] === 'string' && req.body[k].trim()) await setSetting(k, req.body[k].trim());
  }
  res.json(await getSettings());
}));

// ---------- EXCEL (shkarkim sipas kërkesës) ----------
const GREEN = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC8E6C9' } };
const RED = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFCDD2' } };
const HEAD = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E6E2' } };
function safeName(s) { return String(s).replace(/[\\/:*?"<>|\[\]]/g, '').trim().slice(0, 60) || 'Gjenerata'; }
function fmtDate(d) { return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.slice(8, 10) + '.' + d.slice(5, 7) : ''; }

async function buildWorkbook(gen, year) {
  const ExcelJS = require('exceljs'); // ngarkohet vetëm kur duhet
  const wb = new ExcelJS.Workbook();
  const cur = (await getSettings()).cur;
  const pm = new Map();
  (await rowsOf('SELECT student_id, month, paid_at, paid_by FROM payments'))
    .forEach(p => pm.set(p.student_id + '|' + p.month, { at: p.paid_at || '', by: p.paid_by || '' }));
  const cmap = new Map();
  (await rowsOf('SELECT student_id, month, text, author FROM comments WHERE month IS NOT NULL ORDER BY id')).forEach(c => {
    const k = c.student_id + '|' + c.month;
    cmap.set(k, (cmap.get(k) ? cmap.get(k) + ' | ' : '') + c.text + ' (' + c.author + ')');
  });
  const students = await rowsOf('SELECT * FROM students WHERE generation_id=$1 ORDER BY LOWER(emri), LOWER(mbiemri)', [gen.id]);
  const ws = wb.addWorksheet(String(year));

  ws.columns = [
    { header: 'Nr.', width: 6 },
    { header: 'Emri', width: 16 },
    { header: 'Mbiemri', width: 16 },
    { header: 'Nr. i prindit', width: 16 },
    { header: 'Pagesa mujore (' + cur + ')', width: 20 },
    ...MONTHS.map(m => ({ header: m, width: 15 })),
    { header: 'Paguar gjithsej', width: 17 },
    { header: 'Borxh', width: 12 },
    { header: 'Ndryshuar nga', width: 30 }
  ];
  const head = ws.getRow(1);
  head.font = { bold: true };
  head.fill = HEAD;
  ws.views = [{ state: 'frozen', xSplit: 3, ySplit: 1 }];

  const now = nowKey();
  let totalPaid = 0, totalDebt = 0;

  students.forEach((s, i) => {
    const cells = [i + 1, s.emri, s.mbiemri, s.tel, s.shuma];
    const states = [], notes = [];
    let nPaid = 0, nUnpaid = 0;
    for (let m = 0; m < 12; m++) {
      const key = year + '-' + pad(m + 1);
      const info = pm.get(s.id + '|' + key);
      if (info) {
        const d = fmtDate(info.at);
        cells.push('Paguar' + (d ? ' ' + d : '')); states.push('p'); nPaid++;
        notes.push(info.by ? 'Regjistroi: ' + info.by : '');
      } else if ((!s.start || key >= s.start) && key <= now) {
        cells.push('Pa paguar'); states.push('u'); nUnpaid++; notes.push('');
      } else { cells.push(''); states.push(''); notes.push(''); }
    }
    const mod = s.modified_by ? s.modified_by + (s.modified_at ? ' · ' + s.modified_at : '') : '';
    cells.push(nPaid * s.shuma, nUnpaid * s.shuma, mod);
    totalPaid += nPaid * s.shuma;
    totalDebt += nUnpaid * s.shuma;

    const row = ws.addRow(cells);
    states.forEach((st, m) => {
      const c = row.getCell(6 + m);
      c.alignment = { horizontal: 'center' };
      if (st === 'p') { c.fill = GREEN; c.font = { color: { argb: 'FF2E7D32' } }; }
      if (st === 'u') { c.fill = RED; c.font = { color: { argb: 'FFC62828' }, bold: true }; }
      const cm = cmap.get(s.id + '|' + year + '-' + pad(m + 1));
      const note = [notes[m], cm ? 'Koment: ' + cm : ''].filter(Boolean).join('\n');
      if (note) c.note = note;
    });
    if (nUnpaid > 0) row.getCell(19).font = { color: { argb: 'FFC62828' }, bold: true };
  });

  const tot = ws.addRow([]);
  tot.getCell(2).value = 'TOTALI';
  tot.getCell(18).value = totalPaid;
  tot.getCell(19).value = totalDebt;
  tot.font = { bold: true };
  return wb;
}

app.get('/api/excel/:gid/:year', wrap(async (req, res) => {
  const g = await one('SELECT * FROM generations WHERE id=$1', [Number(req.params.gid) || 0]);
  const y = Number(req.params.year);
  if (!g || !y) return res.status(404).send('Nuk ekziston');
  const buf = await (await buildWorkbook(g, y)).xlsx.writeBuffer();
  const name = safeName(g.name) + ' - Viti ' + y + '.xlsx';
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="pagesat.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`
  });
  res.send(Buffer.from(buf));
}));

// gabimet
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Gabim me serverin. Provo përsëri.' });
});

module.exports = app;

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, '0.0.0.0', () => console.log('Programi po punon në http://localhost:' + PORT));
}