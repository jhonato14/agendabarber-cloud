// Migração da coluna photo em banco JÁ EXISTENTE (com barbeiros):
// o esquema antigo é montado sem a coluna photo e com dados; depois
// o db.js é carregado e a migração deve adicionar a coluna sem apagar
// nada. SQLite é testado em processo; Postgres é testado contra um
// Postgres de verdade quando TEST_PG_URL está definida (o pg-mem NÃO
// reproduz o `CREATE TABLE IF NOT EXISTS` sobre tabela existente e
// falha aí — limitação do emulador, não do Postgres real). Sem
// TEST_PG_URL, a parte de Postgres é pulada sem falhar.
// Uso: node test/test-migration.js
//      TEST_PG_URL=postgres://test:test@localhost:5432/agendabarber_migration_test node test/test-migration.js
const fs = require('fs');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ok - ${name}`); }
  else { failed++; console.log(`  FALHOU - ${name}${extra ? ` (${extra})` : ''}`); }
}

const LEGACY_ACCOUNTS_SQLITE = `
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  whatsapp TEXT DEFAULT '',
  logo TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE barbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission REAL NOT NULL DEFAULT 40,
  active INTEGER NOT NULL DEFAULT 1
);`;

const LEGACY_ACCOUNTS_PG = `
CREATE TABLE accounts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  whatsapp TEXT DEFAULT '',
  logo TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE barbers (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission DOUBLE PRECISION NOT NULL DEFAULT 40,
  active INTEGER NOT NULL DEFAULT 1
);`;

async function testSqlite() {
  console.log('Migração SQLite (banco antigo com barbeiro):');
  const DB_PATH = `/tmp/agendabarber-test-migration-sqlite-${process.pid}.db`;
  try { fs.unlinkSync(DB_PATH); } catch { /* não existia */ }
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(DB_PATH);
  legacy.exec(LEGACY_ACCOUNTS_SQLITE);
  legacy.exec(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Barbearia Antiga', 'barbearia-antiga', 'dono@antiga.com', 'hash')`);
  legacy.exec(`INSERT INTO barbers (account_id, name, commission, active) VALUES (1, 'João Antigo', 40, 1)`);
  legacy.close();

  process.env.DB_PATH = DB_PATH;
  delete require.cache[require.resolve('../db')];
  const dbModule = require('../db');
  await dbModule.dbReady;
  const rows = await dbModule.db.prepare('SELECT * FROM barbers').all();
  check('barbeiro antigo preservado', rows.length === 1 && rows[0].name === 'João Antigo', JSON.stringify(rows));
  check('coluna photo existe e começa vazia', rows[0] && (rows[0].photo === '' || rows[0].photo === null), JSON.stringify(rows[0] && rows[0].photo));
  check('dá para salvar a foto depois da migração', await (async () => {
    await dbModule.db.prepare('UPDATE barbers SET photo = ? WHERE id = ?').run('data:image/png;base64,AAA', rows[0].id);
    const again = await dbModule.db.prepare('SELECT photo FROM barbers WHERE id = ?').get(rows[0].id);
    return again && again.photo === 'data:image/png;base64,AAA';
  })());
  await dbModule.closeDb();
  try { fs.unlinkSync(DB_PATH); } catch { /* já removido */ }
}

async function testPgReal() {
  console.log('Migração Postgres real (banco antigo com barbeiro):');
  const url = process.env.TEST_PG_URL;
  if (!url) {
    console.log('  (pulada: sem TEST_PG_URL)');
    return;
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: false });
  try {
    await pool.query('DROP TABLE IF EXISTS barbers CASCADE; DROP TABLE IF EXISTS accounts CASCADE');
    await pool.query(LEGACY_ACCOUNTS_PG);
    await pool.query(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Barbearia Antiga', 'barbearia-antiga', 'dono@antiga.com', 'hash')`);
    await pool.query(`INSERT INTO barbers (account_id, name, commission, active) VALUES (1, 'João Antigo', 40, 1)`);

    const dbModule = require('../db');
    await dbModule.__setPoolForTests(pool);
    const rows = await dbModule.db.prepare('SELECT * FROM barbers').all();
    check('barbeiro antigo preservado', rows.length === 1 && rows[0].name === 'João Antigo', JSON.stringify(rows));
    check('coluna photo existe e começa vazia', rows[0] && (rows[0].photo === '' || rows[0].photo === null), JSON.stringify(rows[0] && rows[0].photo));
    check('dá para salvar a foto depois da migração', await (async () => {
      await dbModule.db.prepare('UPDATE barbers SET photo = ? WHERE id = ?').run('data:image/png;base64,AAA', rows[0].id);
      const again = await dbModule.db.prepare('SELECT photo FROM barbers WHERE id = ?').get(rows[0].id);
      return again && again.photo === 'data:image/png;base64,AAA';
    })());
    await dbModule.closeDb();
  } catch (err) {
    check('migração no Postgres real (conexão/schema)', false, err.message);
    try { await pool.end(); } catch { /* já fechado */ }
  }
}

(async () => {
  await testSqlite();
  await testPgReal();
  console.log(`\nResultado: ${passed} passaram, ${failed} falharam`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('ERRO no teste de migração:', err);
  process.exit(1);
});
