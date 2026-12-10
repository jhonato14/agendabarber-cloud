// Camada de dados do AgendaBarber — dois backends, mesma interface:
// - Postgres (Neon) quando DATABASE_URL está definida;
// - SQLite local (node:sqlite) como fallback sem a variável.
// A interface é a mesma nos dois: db.prepare(sql) com .get/.all/.run
// (tudo promise) e seedAccount(accountId) async. O SQL do app usa `?`
// como placeholder; na camada Postgres ele é convertido para $1, $2...
// O servidor registra no log qual banco está em uso, sem exibir a
// connection string.
const path = require('path');

const USE_POSTGRES = Boolean(process.env.DATABASE_URL);

// ---------- Conversor de placeholders: ? -> $1, $2... ----------
// Entende strings com aspas simples ('' escapa) e comentários --,
// então um `?` dentro de texto não vira placeholder.
function toPg(sql) {
  let out = '';
  let n = 0;
  let inStr = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (inLineComment) {
      out += c;
      if (c === '\n') inLineComment = false;
      continue;
    }
    if (inStr) {
      out += c;
      if (c === "'") {
        if (sql[i + 1] === "'") { out += "'"; i++; }
        else inStr = false;
      }
      continue;
    }
    if (c === "'") { inStr = true; out += c; continue; }
    if (c === '-' && sql[i + 1] === '-') { inLineComment = true; out += '--'; i++; continue; }
    if (c === '?') { n++; out += `$${n}`; continue; }
    out += c;
  }
  return out;
}

// ---------- Esquema (Postgres) ----------
// Contém TODAS as tabelas e colunas atuais, incluindo as das últimas
// mudanças: barber_logins, sessions com role/barber_id e telefone do
// cliente anulável (no Postgres, como no SQLite, vários NULLs são
// aceitos no UNIQUE). Ordem pensada para as chaves estrangeiras:
// barber_logins referencia barbers, então barbers vem antes.
const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  whatsapp TEXT DEFAULT '',
  logo TEXT DEFAULT '',
  -- Assinatura (R$ 27/mês): teste grátis de 7 dias e depois cobrança.
  -- trial_ends_at: fim do teste (conta nova = criação + 7 dias);
  -- paid_until: pago até quando (nulo = nunca pagou);
  -- is_exempt: conta isenta, nunca bloqueia (ex.: a do dono);
  -- is_admin: vê e gerencia as assinaturas de todas as contas.
  -- Datas em texto ISO (igual a sessions.expires_at) para o mesmo
  -- tratamento nos dois bancos.
  trial_ends_at TEXT,
  paid_until TEXT,
  is_exempt INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS services (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  -- Tipo: 'servico' é agendável (corte, barba…); 'produto' só é vendido
  -- no atendimento (pomada, shampoo…) e não aparece para agendar.
  -- Produto tem comissão própria em % (o barbeiro ganha sobre a venda);
  -- serviço não tem comissão própria — a comissão do serviço é a % do
  -- barbeiro, então commission_pct de serviço é sempre 0.
  type TEXT NOT NULL DEFAULT 'servico',
  commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS barbers (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission DOUBLE PRECISION NOT NULL DEFAULT 40,
  photo TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);

-- Acesso exclusivo por barbeiro: cada barbeiro da Equipe pode ter um
-- login próprio (e-mail ou celular) com senha. O login vale só para ver
-- a agenda dele e a comissão dele — o papel é guardado na sessão.
CREATE TABLE IF NOT EXISTS barber_logins (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  barber_id INTEGER NOT NULL REFERENCES barbers(id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(account_id, login),
  UNIQUE(barber_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'owner',
  barber_id INTEGER,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT, -- opcional: cliente pode ser criado sem telefone (NULL)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(account_id, phone)
);

CREATE TABLE IF NOT EXISTS appointments (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  service_id INTEGER NOT NULL REFERENCES services(id),
  barber_id INTEGER REFERENCES barbers(id),
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'agendado',
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  date TEXT NOT NULL,
  category TEXT DEFAULT ''
);

-- Itens extras do agendamento: serviços ou produtos adicionados pelo
-- barbeiro no atendimento (ex.: o cliente agendou só o corte e levou
-- uma pomada). O serviço original do agendamento continua como está;
-- o total do atendimento é o serviço base + os extras, e a comissão
-- do barbeiro é (serviços × % do barbeiro) + a comissão de cada produto
-- vendido (preço × qtd × commission_pct do item). Serviço extra não tem
-- comissão própria (commission_pct = 0); produto avulso começa em 0%
-- e pode ser ajustado na hora da venda; produto da tabela de preços já
-- traz a % cadastrada, também ajustável na hora. Item antigo, sem a
-- coluna, vale 0% (a migração preenche com 0).
CREATE TABLE IF NOT EXISTS appointment_items (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  appointment_id INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL DEFAULT 1,
  commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Avisos da Kiwify (webhook): cada evento recebido é guardado aqui,
-- com a ação tomada. event_key (order_id + tipo do evento) é único —
-- é ele que garante a idempotência: o mesmo aviso não libera duas
-- vezes. action: 'granted' (pagamento aprovado e conta liberada),
-- 'unmatched' (pagamento aprovado sem conta — o admin libera
-- manualmente), 'flagged' (reembolso, chargeback ou cancelamento —
-- revisar, sem bloquear sozinho) ou 'ignored' (outro produto ou
-- evento sem ação, ex.: pix gerado). O payload cru é guardado para
-- auditoria; nunca coloque segredo nele.
CREATE TABLE IF NOT EXISTS webhook_events (
  id SERIAL PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  order_id TEXT,
  subscription_id TEXT,
  event_type TEXT NOT NULL,
  order_status TEXT,
  product_id TEXT,
  customer_name TEXT,
  customer_email TEXT,
  customer_phone TEXT,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  raw_payload TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

// ---------- Backend Postgres ----------
function createPgBackend(pool) {
  const ready = (async () => {
    await pool.query(PG_SCHEMA);
    // Migração: foto do barbeiro (coluna nova em tabela que já pode
    // existir com dados). O IF NOT EXISTS não apaga nada.
    await pool.query(`ALTER TABLE barbers ADD COLUMN IF NOT EXISTS photo TEXT DEFAULT ''`);
    // Migração: tipo e comissão do produto na tabela de preços, e
    // comissão por item nos extras do agendamento. Colunas novas em
    // tabelas que já podem existir com dados — o IF NOT EXISTS e o
    // DEFAULT preenchem as linhas antigas sem apagar nada (serviço
    // antigo vira type='servico' com 0%; item antigo vira 0%).
    await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'servico'`);
    await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE appointment_items ADD COLUMN IF NOT EXISTS commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0`);
    // Migração: assinatura (teste de 7 dias + cobrança). Colunas novas
    // em tabela que já pode existir com dados — o IF NOT EXISTS e o
    // DEFAULT preenchem as linhas antigas sem apagar nada (trial nulo
    // até a migração do servidor, que dá a carência de 7 dias).
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS trial_ends_at TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS paid_until TEXT`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_exempt INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_admin INTEGER NOT NULL DEFAULT 0`);
    // A tabela webhook_events (avisos da Kiwify) já é criada pelo
    // PG_SCHEMA acima, que roda a cada início — bancos antigos a
    // ganham vazia na primeira subida depois desta mudança. Não há
    // CREATE TABLE aqui: o pg-mem dos testes não reproduz o
    // CREATE TABLE IF NOT EXISTS sobre tabela já existente.
  })();
  // Erros de consulta carregam o SQL (só o texto, com $1... — sem
  // valores) para o log do servidor dizer qual consulta falhou.
  async function q(pgSql, params) {
    try {
      return await pool.query(pgSql, params);
    } catch (err) {
      err.sql = pgSql;
      throw err;
    }
  }
  return {
    kind: 'postgres',
    ready,
    prepare(sql) {
      const pgSql = toPg(sql);
      return {
        get: async (...params) => {
          const r = await q(pgSql, params);
          return r.rows[0];
        },
        all: async (...params) => {
          const r = await q(pgSql, params);
          return r.rows;
        },
        run: async (...params) => {
          // O app lê lastInsertRowid depois de INSERT; no Postgres
          // isso vem de RETURNING id. Só vale para as tabelas com
          // coluna id (sessions tem token como chave e não tem id).
          let sql = pgSql;
          let returning = false;
          const m = /^\s*insert\s+into\s+"?(\w+)/i.exec(sql);
          if (m && ['accounts', 'services', 'barbers', 'barber_logins', 'clients', 'appointments', 'appointment_items', 'transactions', 'webhook_events'].includes(m[1].toLowerCase()) && !/returning\b/i.test(sql)) {
            sql += ' RETURNING id';
            returning = true;
          }
          const r = await q(sql, params);
          return {
            lastInsertRowid: returning && r.rows[0] ? r.rows[0].id : undefined,
            changes: r.rowCount,
          };
        },
      };
    },
    close: async () => { await pool.end(); },
  };
}

// ---------- Backend SQLite (fallback local) ----------
function createSqliteBackend(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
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
  trial_ends_at TEXT,
  paid_until TEXT,
  is_exempt INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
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
  type TEXT NOT NULL DEFAULT 'servico',
  commission_pct REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS barbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission REAL NOT NULL DEFAULT 40,
  photo TEXT DEFAULT '',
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

CREATE TABLE IF NOT EXISTS appointment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  appointment_id INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL DEFAULT 1,
  commission_pct REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  order_id TEXT,
  subscription_id TEXT,
  event_type TEXT NOT NULL,
  order_status TEXT,
  product_id TEXT,
  customer_name TEXT,
  customer_email TEXT,
  customer_phone TEXT,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  raw_payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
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

  // Migração: foto do barbeiro (coluna nova em tabela que já pode
  // existir com dados). Barbeiro sem foto fica com '' e o app mostra
  // as iniciais do nome no lugar.
  const _barberCols = db.prepare("SELECT name FROM pragma_table_info('barbers')").all().map((r) => r.name);
  if (!_barberCols.includes('photo')) {
    db.exec("ALTER TABLE barbers ADD COLUMN photo TEXT DEFAULT ''");
  }

  // Migração: tipo e comissão do produto na tabela de preços, e
  // comissão por item nos extras do agendamento. Linhas antigas
  // ganham type='servico' e 0% — nada se perde.
  const _svcCols = db.prepare("SELECT name FROM pragma_table_info('services')").all().map((r) => r.name);
  if (!_svcCols.includes('type')) {
    db.exec("ALTER TABLE services ADD COLUMN type TEXT NOT NULL DEFAULT 'servico'");
  }
  if (!_svcCols.includes('commission_pct')) {
    db.exec('ALTER TABLE services ADD COLUMN commission_pct REAL NOT NULL DEFAULT 0');
  }
  const _itemCols = db.prepare("SELECT name FROM pragma_table_info('appointment_items')").all().map((r) => r.name);
  if (!_itemCols.includes('commission_pct')) {
    db.exec('ALTER TABLE appointment_items ADD COLUMN commission_pct REAL NOT NULL DEFAULT 0');
  }

  // Migração: assinatura (teste de 7 dias + cobrança). Contas antigas
  // ficam com as colunas novas (trial nulo até a migração do servidor,
  // que dá a carência de 7 dias e marca a conta do dono como isenta).
  const _accCols = db.prepare("SELECT name FROM pragma_table_info('accounts')").all().map((r) => r.name);
  if (!_accCols.includes('trial_ends_at')) {
    db.exec('ALTER TABLE accounts ADD COLUMN trial_ends_at TEXT');
  }
  if (!_accCols.includes('paid_until')) {
    db.exec('ALTER TABLE accounts ADD COLUMN paid_until TEXT');
  }
  if (!_accCols.includes('is_exempt')) {
    db.exec('ALTER TABLE accounts ADD COLUMN is_exempt INTEGER NOT NULL DEFAULT 0');
  }
  if (!_accCols.includes('is_admin')) {
    db.exec('ALTER TABLE accounts ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  }

  // A tabela webhook_events (avisos da Kiwify) já é criada pelo
  // esquema acima, que roda a cada início — bancos antigos a ganham
  // vazia na primeira subida depois desta mudança.

  return {
    kind: 'sqlite',
    ready: Promise.resolve(),
    prepare(sql) {
      const stmt = db.prepare(sql);
      // Como no Postgres: erros carregam o SQL (sem valores) para o log.
      const wrap = (fn) => async (...params) => {
        try { return await fn(...params); } catch (err) { err.sql = sql; throw err; }
      };
      return {
        get: wrap((...params) => stmt.get(...params)),
        all: wrap((...params) => stmt.all(...params)),
        run: wrap((...params) => {
          const info = stmt.run(...params);
          return { lastInsertRowid: info.lastInsertRowid, changes: info.changes };
        }),
      };
    },
    close: async () => { db.close(); },
  };
}

// ---------- Escolha do backend ----------
let backend;
if (USE_POSTGRES) {
  // Pool pequeno (o plano gratuito da Neon limita conexões) e com
  // tempo generoso na primeira conexão: o compute da Neon suspende
  // após inatividade e pode demorar alguns segundos para acordar.
  // Erros de conexão ociosos só são registrados — não derrubam o
  // servidor; a próxima requisição tenta de novo.
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // SSL exigido pela Neon
    max: 5,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => console.error('[db] erro no pool Postgres:', err.message));
  backend = createPgBackend(pool);
  console.log('[db] Postgres (Neon) via DATABASE_URL');
} else {
  const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'agendabarber.db');
  backend = createSqliteBackend(DB_PATH);
  console.log('[db] SQLite local (sem DATABASE_URL)');
}

let dbReady = backend.ready;

// Hook só para testes: troca o backend por um pool fornecido pelo
// teste (ex.: pg-mem) antes de o servidor subir. Não usar em produção.
function __setPoolForTests(pool) {
  backend = createPgBackend(pool);
  dbReady = backend.ready;
  console.log('[db] Postgres (pool de teste)');
  return dbReady;
}

// A interface exposta delega para o backend atual, então a troca de
// teste acima vale também para quem já importou este módulo.
const db = {
  prepare: (sql) => backend.prepare(sql),
};

const DEFAULT_SERVICES = [
  { name: 'Corte social', price: 35, duration_min: 30 },
  { name: 'Degradê', price: 40, duration_min: 40 },
  { name: 'Corte + Barba', price: 55, duration_min: 60 },
  { name: 'Barba', price: 25, duration_min: 30 },
  { name: 'Sobrancelha', price: 15, duration_min: 15 },
];

// Conta nova começa LIMPA: só os serviços padrão, sem clientes,
// sem agendamentos, sem barbeiros e sem transações de exemplo.
async function seedAccount(accountId) {
  for (const s of DEFAULT_SERVICES) {
    await db.prepare(
      "INSERT INTO services (account_id, name, price, duration_min, type, commission_pct) VALUES (?, ?, ?, ?, 'servico', 0)"
    ).run(accountId, s.name, s.price, s.duration_min);
  }
}

async function closeDb() {
  await backend.close();
}

module.exports = { db, seedAccount, closeDb, __setPoolForTests };
// Getter: dbReady pode ser trocado pelo hook de teste antes de o
// servidor subir, então quem importa lê sempre o valor atual.
Object.defineProperty(module.exports, 'dbReady', { get: () => dbReady });
