// Fshin të gjitha llogaritë (hyrjet). Lojtarët, gjeneratat dhe pagesat NUK preken.
// Pas kësaj, personi i parë që regjistrohet bëhet administrator.
//
// Përdorimi (programi duhet të jetë i mbyllur):
//   node reset-admin.js
const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'pagesat.db'));
db.pragma('foreign_keys = ON');

try {
  db.prepare('DELETE FROM sessions').run();
  const n = db.prepare('DELETE FROM users').run().changes;
  db.prepare("DELETE FROM settings WHERE key='invite_code'").run();
  console.log('U fshinë ' + n + ' llogari.');
  console.log('Tani nise programin me "npm start", hape faqen dhe krijo llogarinë e re të administratorit.');
} catch (e) {
  console.error('Gabim: ' + e.message);
  console.error('Sigurohu që programi është i mbyllur dhe që je në folderin "pagesat".');
}
db.close();