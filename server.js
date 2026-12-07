const express = require('express');
const Database = require('better-sqlite3');
const ExcelJS = require('exceljs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const app = express();
app.set('trust proxy', 1);
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'pagesat.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const MONTHS = ['Janar','Shkurt','Mars','Prill','Maj','Qershor','Korrik','Gusht','Shtator','Tetor','Nëntor','Dhjetor'];
const pad = n => String(n).padStart(2, '0');
const SESSION_DAYS = 30;

// ---------- DATABAZA ----------
db.exec(`
CREATE TABLE IF NOT EXISTS generations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS students(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  emri TEXT NOT NULL,
  mbiemri TEXT DEFAULT '',
  tel TEXT DEFAULT '',
  shuma REAL DEFAULT 0,
  generation_id INTEGER,
  start TEXT
);
CREATE TABLE IF NOT EXISTS payments(
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  paid_at TEXT,
  PRIMARY KEY(student_id, month)
);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  created_at INTEGER NOT NULL
);
`);

function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('students', 'generation_id', 'INTEGER');
addColumn('students', 'start', 'TEXT');
addColumn('students', 'modified_by', 'TEXT');
addColumn('students', 'modified_at', 'TEXT');
addColumn('payments', 'paid_at', 'TEXT');
addColumn('payments', 'paid_by', 'TEXT');

if (!db.prepare('SELECT COUNT(*) c FROM generations').get().c)
  db.prepare('INSERT INTO generations(name) VALUES(?)').run('Gjenerata 1');
const firstGen = db.prepare('SELECT id FROM generations ORDER BY id LIMIT 1').get().id;
db.prepare('UPDATE students SET generation_id=? WHERE generation_id IS NULL').run(firstGen);
db.prepare('DELETE FROM sessions WHERE created_at < ?').run(Date.now() - SESSION_DAYS * 86400000);

function getSetting(k) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? r.value : null;
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
}

const DEFAULT_SETTINGS = {
  cur: 'denarë',
  cc: '389',
  tpl: 'Përshëndetje!\n\nKy është një mesazh automatik për t’ju rikujtuar pagesën mujore të lojtarit *{emri}*, për muajin *{muaji}*, në shumën prej *{shuma} {monedha}*.\n\nJu rikujtojmë se pagesat mujore duhet të kryhen nga data 1 deri më 10 të çdo muaji. Sipas evidencës sonë, pagesa për këtë muaj ende nuk është regjistruar.\n\nJu lutemi, realizoni pagesën brenda afatit të përcaktuar.\n\nFaleminderit për bashkëpunimin dhe mirëkuptimin!'
};
function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
 db.prepare("DELETE FROM settings WHERE key='tpl' AND value LIKE 'Përshëndetje, dua t%'").run();
  return out;
}
function stamp() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// ---------- LLOGARITË (login / register) ----------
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
function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)').run(sha(token), userId, Date.now());
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}
function currentUser(req) {
  const t = parseCookies(req).sid;
  if (!t) return null;
  const row = db.prepare('SELECT u.id, u.username, u.name, u.role, s.created_at AS sc FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(sha(t));
  if (!row) return null;
  if (Date.now() - row.sc > SESSION_DAYS * 86400000) { db.prepare('DELETE FROM sessions WHERE token=?').run(sha(t)); return null; }
  return { id: row.id, username: row.username, name: row.name, role: row.role };
}
function inviteCode() {
  let c = getSetting('invite_code');
  if (!c) { c = crypto.randomBytes(3).toString('hex').toUpperCase(); setSetting('invite_code', c); }
  return c;
}
const fails = new Map();
function limited(ip) { const f = fails.get(ip); return !!f && f.n >= 10 && Date.now() - f.t < 1 * 60000; }
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 1 * 60000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
}
const usersCount = () => db.prepare('SELECT COUNT(*) c FROM users').get().c;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
  }
}));

app.get('/api/me', (req, res) => {
  res.json({ user: currentUser(req), setup: usersCount() === 0 });
});

app.post('/api/register', (req, res) => {
  const ip = req.ip;
  if (limited(ip)) return res.status(429).json({ error: 'Shumë tentativa. Provo pas pak minutash.' });
  const name = String(req.body.name || '').trim().slice(0, 40);
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!name) return res.status(400).json({ error: 'Shkruaj emrin tënd (si do shfaqet te “ndryshuar nga”)' });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Përdoruesi: 3 deri 30 shkronja ose numra, pa hapësira' });
  if (password.length < 6) return res.status(400).json({ error: 'Fjalëkalimi duhet të ketë të paktën 6 shkronja' });
  const first = usersCount() === 0;
  if (!first && code !== inviteCode()) { addFail(ip); return res.status(400).json({ error: 'Kodi i regjistrimit nuk është i saktë' }); }
  if (db.prepare('SELECT id FROM users WHERE username=?').get(username))
    return res.status(400).json({ error: 'Ky përdorues ekziston tashmë' });
  const salt = crypto.randomBytes(16).toString('hex');
  try {
    const r = db.prepare('INSERT INTO users(username,name,salt,hash,role,created_at) VALUES(?,?,?,?,?,?)')
      .run(username, name, salt, hashPass(password, salt), first ? 'admin' : 'trener', stamp());
    startSession(req, res, r.lastInsertRowid);
    res.json({ user: { id: r.lastInsertRowid, username, name, role: first ? 'admin' : 'trener' } });
  } catch (e) { res.status(400).json({ error: 'Ky përdorues ekziston tashmë' }); }
});

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (limited(ip)) return res.status(429).json({ error: 'Shumë tentativa. Provo pas 1 minutash.' });
  const username = String(req.body.username || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if (!u || !checkPass(String(req.body.password || ''), u.salt, u.hash)) {
    addFail(ip);
    return res.status(400).json({ error: 'Përdoruesi ose fjalëkalimi nuk është i saktë' });
  }
  fails.delete(ip);
  startSession(req, res, u.id);
  res.json({ user: { id: u.id, username: u.username, name: u.name, role: u.role } });
});

app.post('/api/logout', (req, res) => {
  const t = parseCookies(req).sid;
  if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(t));
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// çdo gjë poshtë kërkon hyrje
app.use('/api', (req, res, next) => {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Duhet të hysh në llogari' });
  req.user = u;
  next();
});
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Vetëm administratori mund ta bëjë këtë' });
  next();
}

app.put('/api/me/password', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!checkPass(String(req.body.old || ''), row.salt, row.hash)) return res.status(400).json({ error: 'Fjalëkalimi i vjetër nuk është i saktë' });
  const nw = String(req.body.new || '');
  if (nw.length < 6) return res.status(400).json({ error: 'Fjalëkalimi i ri duhet të ketë të paktën 6 shkronja' });
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt=?, hash=? WHERE id=?').run(salt, hashPass(nw, salt), req.user.id);
  const cur = sha(parseCookies(req).sid || '');
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(req.user.id, cur);
  res.json({ ok: true });
});
// ndrysho profilin (emri dhe përdoruesi)
app.put('/api/me/profile', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const username = String(req.body.username || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ error: 'Shkruaj emrin tënd' });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Përdoruesi: 3 deri 30 shkronja ose numra, pa hapësira' });
  if (db.prepare('SELECT id FROM users WHERE username=? AND id<>?').get(username, req.user.id))
    return res.status(400).json({ error: 'Ky përdorues ekziston tashmë' });
  db.prepare('UPDATE users SET name=?, username=? WHERE id=?').run(name, username, req.user.id);
  res.json({ user: { id: req.user.id, username, name, role: req.user.role } });
});

// fshi llogarinë time
app.delete('/api/me', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!checkPass(String(req.body.password || ''), row.salt, row.hash))
    return res.status(400).json({ error: 'Fjalëkalimi nuk është i saktë' });
  if (row.role === 'admin') {
    const others = db.prepare('SELECT COUNT(*) c FROM users WHERE id<>?').get(row.id).c;
    const otherAdmins = db.prepare("SELECT COUNT(*) c FROM users WHERE id<>? AND role='admin'").get(row.id).c;
    if (others > 0 && otherAdmins === 0)
      return res.status(400).json({ error: 'Je administratori i vetëm. Së pari bëje një trajner tjetër administrator.' });
  }
  db.prepare('DELETE FROM users WHERE id=?').run(row.id);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// administratori ndryshon rolin e një trajneri
app.put('/api/trainers/:id/role', adminOnly, (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Nuk mund ta ndryshosh rolin tënd' });
  const role = req.body.role === 'admin' ? 'admin' : 'trener';
  db.prepare('UPDATE users SET role=? WHERE id=?').run(role, req.params.id);
  res.json({ ok: true });
});
app.get('/api/trainers', (req, res) => {
  res.json(db.prepare('SELECT id, name, username, role, created_at FROM users ORDER BY id').all());
});
app.get('/api/admin/code', adminOnly, (req, res) => res.json({ code: inviteCode() }));
app.put('/api/admin/code', adminOnly, (req, res) => {
  let c = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!c) c = crypto.randomBytes(3).toString('hex').toUpperCase();
  if (c.length < 4) return res.status(400).json({ error: 'Kodi duhet të ketë të paktën 4 shenja' });
  setSetting('invite_code', c);
  res.json({ code: c });
});
app.delete('/api/trainers/:id', adminOnly, (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Nuk mund ta fshish llogarinë tënde' });
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- EXCEL ----------
const DEFAULT_EXCEL_DIR = path.join(__dirname, 'excel');
function getExcelDir() { return getSetting('excel_dir') || DEFAULT_EXCEL_DIR; }
let excelErrors = [];

const GREEN = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC8E6C9' } };
const RED = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFCDD2' } };
const HEAD = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E6E2' } };

function safeName(s) { return String(s).replace(/[\\/:*?"<>|\[\]]/g, '').trim().slice(0, 60) || 'Gjenerata'; }
function nowKey() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
function fmtDate(d) { return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.slice(8, 10) + '.' + d.slice(5, 7) : ''; }
function paidMap() {
  const m = new Map();
  db.prepare('SELECT student_id, month, paid_at, paid_by FROM payments').all()
    .forEach(p => m.set(p.student_id + '|' + p.month, { at: p.paid_at || '', by: p.paid_by || '' }));
  return m;
}
function allYears() {
  const ys = new Set([new Date().getFullYear()]);
  db.prepare('SELECT DISTINCT substr(month,1,4) y FROM payments').all().forEach(r => ys.add(Number(r.y)));
  db.prepare('SELECT DISTINCT substr(start,1,4) y FROM students WHERE start IS NOT NULL').all().forEach(r => ys.add(Number(r.y)));
  return [...ys].filter(Boolean).sort();
}
function studentsOf(genId) {
  return db.prepare('SELECT * FROM students WHERE generation_id=? ORDER BY emri COLLATE NOCASE, mbiemri COLLATE NOCASE').all(genId);
}

function buildWorkbook(gen, year) {
  const wb = new ExcelJS.Workbook();
  const cur = getSettings().cur;
  const pm = paidMap();
  const ws = wb.addWorksheet(String(year));

  ws.columns = [
    { header: 'Nr.', width: 6 },
    { header: 'Emri', width: 16 },
    { header: 'Mbiemri', width: 16 },
    { header: 'Nr. i prindit', width: 16 },
    { header: 'Pagesa mujore (' + cur + ')', width: 20 },
    ...MONTHS.map(m => ({ header: m, width: 1 })),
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

  studentsOf(gen.id).forEach((s, i) => {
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
      if (notes[m]) c.note = notes[m];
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

let saving = false, pending = false;
async function saveAll() {
  if (saving) { pending = true; return excelErrors; }
  saving = true;
  const errs = [];
  try {
    const dir = getExcelDir();
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch (e) { errs.push('Folderi nuk mund të krijohet: ' + dir); excelErrors = errs; return errs; }
    const gens = db.prepare('SELECT * FROM generations ORDER BY id').all();
    const years = allYears();
    for (const g of gens) {
      try { fs.mkdirSync(path.join(dir, safeName(g.name)), { recursive: true }); }
      catch (e) { errs.push('Nuk krijohet folderi i gjeneratës: ' + g.name); continue; }
      for (const y of years) {
        const file = path.join(dir, safeName(g.name), 'Viti ' + y + '.xlsx');
        try { await buildWorkbook(g, y).xlsx.writeFile(file); }
        catch (e) {
          errs.push((e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES')
            ? 'Mbylle këtë skedar që është i hapur në Excel: ' + file
            : 'Nuk u ruajt: ' + file);
        }
      }
    }
    excelErrors = errs;
  } catch (e) {
    errs.push('Gabim i papritur me Excel: ' + e.message);
    excelErrors = errs;
  } finally {
    saving = false;
    if (pending) { pending = false; setTimeout(saveAll, 300); }
  }
  return errs;
}
let excelTimer = null;
function scheduleExcel() { clearTimeout(excelTimer); excelTimer = setTimeout(saveAll, 500); }

async function sendWorkbook(res, wb, name) {
  const buf = await wb.xlsx.writeBuffer();
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="pagesat.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`
  });
  res.send(Buffer.from(buf));
}

// ---------- API ----------
app.get('/api/data', (req, res) => {
  res.json({
    generations: db.prepare('SELECT * FROM generations ORDER BY id').all(),
    students: db.prepare('SELECT * FROM students ORDER BY emri COLLATE NOCASE, mbiemri COLLATE NOCASE').all(),
    payments: db.prepare('SELECT student_id, month, paid_at, paid_by FROM payments').all(),
    settings: getSettings()
  });
});

app.get('/api/excel/status', (req, res) => {
  res.json({ dir: getExcelDir(), errors: excelErrors, years: allYears() });
});
app.post('/api/excel/save', async (req, res) => {
  const errors = await saveAll();
  res.json({ dir: getExcelDir(), errors });
});
app.put('/api/excel/dir', adminOnly, async (req, res) => {
  const raw = String(req.body.dir || '').trim();
  if (!raw) return res.status(400).json({ error: 'Shkruaj folderin' });
  if (!path.isAbsolute(raw)) return res.status(400).json({ error: 'Shkruaj rrugën e plotë, p.sh. C:\\Users\\Emri\\Desktop\\Pagesat' });
  const dir = path.resolve(raw);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const t = path.join(dir, '.test');
    fs.writeFileSync(t, 'ok'); fs.unlinkSync(t);
  } catch (e) {
    return res.status(400).json({ error: 'Nuk mund të shkruaj në këtë folder: ' + dir });
  }
  setSetting('excel_dir', dir);
  const errors = await saveAll();
  res.json({ dir, errors });
});
app.post('/api/excel/open', adminOnly, (req, res) => {
  const dir = getExcelDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const cmd = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const p = spawn(cmd, [dir], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch (e) {}
  res.json({ dir });
});
app.get('/api/excel/:gid/:year', async (req, res) => {
  const g = db.prepare('SELECT * FROM generations WHERE id=?').get(req.params.gid);
  const y = Number(req.params.year);
  if (!g || !y) return res.status(404).send('Nuk ekziston');
  try { await sendWorkbook(res, buildWorkbook(g, y), safeName(g.name) + ' - Viti ' + y + '.xlsx'); }
  catch (e) { res.status(500).send('Gabim me Excel'); }
});

// gjeneratat
app.post('/api/generations', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Emri i gjeneratës mungon' });
  try {
    const r = db.prepare('INSERT INTO generations(name) VALUES(?)').run(name);
    scheduleExcel();
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(400).json({ error: 'Kjo gjeneratë ekziston tashmë' }); }
});
app.put('/api/generations/:id', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Emri i gjeneratës mungon' });
  try {
    db.prepare('UPDATE generations SET name=? WHERE id=?').run(name, req.params.id);
    scheduleExcel();
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'Kjo gjeneratë ekziston tashmë' }); }
});
app.delete('/api/generations/:id', (req, res) => {
  if (db.prepare('SELECT COUNT(*) c FROM generations').get().c <= 1)
    return res.status(400).json({ error: 'Duhet të mbetet të paktën një gjeneratë' });
  db.prepare('DELETE FROM students WHERE generation_id=?').run(req.params.id);
  db.prepare('DELETE FROM generations WHERE id=?').run(req.params.id);
  scheduleExcel();
  res.json({ ok: true });
});

// nxënësit
function studentBody(b) {
  const gen = db.prepare('SELECT id FROM generations WHERE id=?').get(b.generation_id);
  return {
    emri: String(b.emri || '').trim(),
    mbiemri: String(b.mbiemri || '').trim(),
    tel: String(b.tel || '').trim(),
    shuma: Number(b.shuma) || 0,
    generation_id: gen ? gen.id : firstGen,
    start: /^\d{4}-\d{2}$/.test(b.start || '') ? b.start : null
  };
}
app.post('/api/students', (req, res) => {
  const s = studentBody(req.body);
  if (!s.emri) return res.status(400).json({ error: 'Emri mungon' });
  const r = db.prepare('INSERT INTO students(emri, mbiemri, tel, shuma, generation_id, start, modified_by, modified_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(s.emri, s.mbiemri, s.tel, s.shuma, s.generation_id, s.start, req.user.name, stamp());
  scheduleExcel();
  res.json({ id: r.lastInsertRowid });
});
app.put('/api/students/:id', (req, res) => {
  const s = studentBody(req.body);
  if (!s.emri) return res.status(400).json({ error: 'Emri mungon' });
  db.prepare('UPDATE students SET emri=?, mbiemri=?, tel=?, shuma=?, generation_id=?, start=?, modified_by=?, modified_at=? WHERE id=?')
    .run(s.emri, s.mbiemri, s.tel, s.shuma, s.generation_id, s.start, req.user.name, stamp(), req.params.id);
  scheduleExcel();
  res.json({ ok: true });
});
app.delete('/api/students/:id', (req, res) => {
  db.prepare('DELETE FROM students WHERE id=?').run(req.params.id);
  scheduleExcel();
  res.json({ ok: true });
});

// pagesat
app.post('/api/payments', (req, res) => {
  const { student_id, month, paid } = req.body;
  if (!student_id || !/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'Të dhëna jo të sakta' });
  if (!db.prepare('SELECT id FROM students WHERE id=?').get(student_id)) return res.status(404).json({ error: 'Nxënësi nuk ekziston' });
  if (paid) {
    const d = new Date();
    const today = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    db.prepare('INSERT OR IGNORE INTO payments(student_id, month, paid_at, paid_by) VALUES(?,?,?,?)').run(student_id, month, today, req.user.name);
  } else db.prepare('DELETE FROM payments WHERE student_id=? AND month=?').run(student_id, month);
  db.prepare('UPDATE students SET modified_by=?, modified_at=? WHERE id=?').run(req.user.name, stamp(), student_id);
  scheduleExcel();
  res.json({ ok: true });
});

// cilësimet
app.put('/api/settings', (req, res) => {
  ['cur', 'cc', 'tpl'].forEach(k => { if (typeof req.body[k] === 'string' && req.body[k].trim()) setSetting(k, req.body[k].trim()); });
  scheduleExcel();
  res.json(getSettings());
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log('Programi po punon në http://localhost:' + PORT);
  console.log('Excel ruhet në: ' + getExcelDir());
  if (usersCount() === 0) console.log('Ende nuk ka llogari. Personi i parë që regjistrohet bëhet administrator.');
  scheduleExcel();
});