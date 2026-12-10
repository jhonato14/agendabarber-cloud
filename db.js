// Banco de dados SQLite (node:sqlite, embutido no Node 22.5+).
// Um arquivo, sem serviços externos. Cada conta = uma barbearia,
// e TODOS os dados carregam account_id: nada vaza entre contas.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'agendabarber.db');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  whatsapp TEXT DEFAULT '',
  logo TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- Acesso exclusivo por barbeiro: cada barbeiro da Equipe pode ter um
-- login próprio (e-mail ou celular) com senha. O login vale só para ver
-- a agenda dele e a comissão dele — o papel é guardado na sessão.
CREATE TABLE IF NOT EXISTS barber_logins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  barber_id INTEGER NOT NULL REFERENCES barbers(id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(account_id, login),
  UNIQUE(barber_id)
);

CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS barbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission REAL NOT NULL DEFAULT 40,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT, -- opcional: cliente pode ser criado sem telefone (NULL)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(account_id, phone)
);

CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  service_id INTEGER NOT NULL REFERENCES services(id),
  barber_id INTEGER REFERENCES barbers(id),
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'agendado',
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  date TEXT NOT NULL,
  category TEXT DEFAULT ''
);
`);

// Migração: telefone do cliente passa a ser opcional (era NOT NULL).
// Com phone NOT NULL, um cliente sem telefone teria que usar '' — e o
// UNIQUE(account_id, phone) barraria o segundo cliente sem telefone.
// Com NULL, o SQLite aceita vários NULLs no UNIQUE. Bancos antigos são
// recriados com '' convertido para NULL; dados existentes não se perdem.
const _phoneCol = db.prepare("SELECT `notnull` FROM pragma_table_info('clients') WHERE name = 'phone'").get();
if (_phoneCol && _phoneCol.notnull === 1) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE clients_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      phone TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(account_id, phone)
    );
    INSERT INTO clients_new (id, account_id, name, phone, created_at)
      SELECT id, account_id, name, NULLIF(phone, ''), created_at FROM clients;
    DROP TABLE clients;
    ALTER TABLE clients_new RENAME TO clients;
  `);
  db.exec('PRAGMA foreign_keys = ON');
}

// Migração: a sessão passa a carregar o papel de quem entrou
// ('owner' = dono da barbearia, 'barber' = barbeiro com acesso próprio)
// e, no caso do barbeiro, o id dele. Sessões antigas continuam valendo
// como dono (valor padrão). SQL padrão, sem truque de SQLite.
const _sessCols = db.prepare("SELECT name FROM pragma_table_info('sessions')").all().map((r) => r.name);
if (!_sessCols.includes('role')) {
  db.exec("ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
}
if (!_sessCols.includes('barber_id')) {
  db.exec('ALTER TABLE sessions ADD COLUMN barber_id INTEGER');
}

const DEFAULT_SERVICES = [
  { name: 'Corte social', price: 35, duration_min: 30 },
  { name: 'Degradê', price: 40, duration_min: 40 },
  { name: 'Corte + Barba', price: 55, duration_min: 60 },
  { name: 'Barba', price: 25, duration_min: 30 },
  { name: 'Sobrancelha', price: 15, duration_min: 15 },
];

// Conta nova começa LIMPA: só os serviços padrão, sem clientes,
// sem agendamentos, sem barbeiros e sem transações de exemplo.
function seedAccount(accountId) {
  const ins = db.prepare(
    'INSERT INTO services (account_id, name, price, duration_min) VALUES (?, ?, ?, ?)'
  );
  for (const s of DEFAULT_SERVICES) ins.run(accountId, s.name, s.price, s.duration_min);
}

module.exports = { db, seedAccount };
