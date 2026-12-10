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
);
CREATE TABLE services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE appointment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  appointment_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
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
);
CREATE TABLE services (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE appointment_items (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL,
  appointment_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`;

async function testSqlite() {
  console.log('Migração SQLite (banco antigo com barbeiro):');
  // A DATABASE_URL é ignorada aqui de propósito: mesmo que o ambiente
  // a tenha definida, esta parte testa só o SQLite local.
  delete process.env.DATABASE_URL;
  const DB_PATH = `/tmp/agendabarber-test-migration-sqlite-${process.pid}.db`;
  try { fs.unlinkSync(DB_PATH); } catch { /* não existia */ }
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(DB_PATH);
  legacy.exec(LEGACY_ACCOUNTS_SQLITE);
  legacy.exec(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Barbearia Antiga', 'barbearia-antiga', 'dono@antiga.com', 'hash')`);
  legacy.exec(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Outra Antiga', 'outra-antiga', 'outro@antiga.com', 'hash')`);
  legacy.exec(`INSERT INTO barbers (account_id, name, commission, active) VALUES (1, 'João Antigo', 40, 1)`);
  legacy.exec(`INSERT INTO services (account_id, name, price, duration_min, active) VALUES (1, 'Corte social', 35, 30, 1)`);
  legacy.exec(`INSERT INTO appointment_items (account_id, appointment_id, type, name, price, quantity) VALUES (1, 1, 'produto', 'Pomada antiga', 30, 2)`);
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
  // Migração das colunas novas: serviço antigo vira 'servico' com 0%
  // e item antigo vira 0% — nada se perde e dá para usar depois.
  const svcs = await dbModule.db.prepare('SELECT * FROM services').all();
  check('serviço antigo preservado', svcs.length === 1 && svcs[0].name === 'Corte social', JSON.stringify(svcs));
  check('serviço antigo vira tipo servico com comissão 0%', svcs[0] && svcs[0].type === 'servico' && Number(svcs[0].commission_pct) === 0, JSON.stringify(svcs[0]));
  const items = await dbModule.db.prepare('SELECT * FROM appointment_items').all();
  check('item antigo preservado', items.length === 1 && items[0].name === 'Pomada antiga', JSON.stringify(items));
  check('item antigo vira comissão 0%', items[0] && Number(items[0].commission_pct) === 0, JSON.stringify(items[0]));
  check('dá para cadastrar produto com comissão depois da migração', await (async () => {
    await dbModule.db.prepare("UPDATE services SET type = 'produto', commission_pct = ? WHERE id = ?").run(15, svcs[0].id);
    await dbModule.db.prepare('UPDATE appointment_items SET commission_pct = ? WHERE id = ?').run(10, items[0].id);
    const s2 = await dbModule.db.prepare('SELECT * FROM services WHERE id = ?').get(svcs[0].id);
    const i2 = await dbModule.db.prepare('SELECT * FROM appointment_items WHERE id = ?').get(items[0].id);
    return s2 && s2.type === 'produto' && Number(s2.commission_pct) === 15 && i2 && Number(i2.commission_pct) === 10;
  })());
  // Migração da assinatura: contas antigas sem trial_ends_at — a mais
  // antiga vira isenta e admin (é a do dono), as demais ganham 7 dias
  // de carência a partir de agora, sem bloquear ninguém de surpresa.
  const { migrateLegacySubscriptions } = require('../server');
  await migrateLegacySubscriptions();
  const accs = await dbModule.db.prepare('SELECT * FROM accounts ORDER BY id').all();
  check('conta antiga mais antiga virou isenta e admin', accs[0] && Number(accs[0].is_exempt) === 1 && Number(accs[0].is_admin) === 1, JSON.stringify(accs[0]));
  check('conta antiga mais antiga ganhou 7 dias de teste', accs[0] && accs[0].trial_ends_at && Math.abs(new Date(accs[0].trial_ends_at).getTime() - (Date.now() + 7 * 24 * 3600 * 1000)) < 60 * 1000, accs[0] && accs[0].trial_ends_at);
  check('segunda conta antiga ganhou 7 dias de teste sem isenção', accs[1] && accs[1].trial_ends_at && Number(accs[1].is_exempt) === 0 && Number(accs[1].is_admin) === 0 && Math.abs(new Date(accs[1].trial_ends_at).getTime() - (Date.now() + 7 * 24 * 3600 * 1000)) < 60 * 1000, JSON.stringify(accs[1]));
  // Idempotente: rodar de novo não muda nada.
  await migrateLegacySubscriptions();
  const accs2 = await dbModule.db.prepare('SELECT * FROM accounts ORDER BY id').all();
  check('migração da assinatura é idempotente', accs2[0] && accs2[0].trial_ends_at === accs[0].trial_ends_at && accs2[1] && accs2[1].trial_ends_at === accs[1].trial_ends_at, JSON.stringify(accs2));
  // Migração do webhook: banco antigo ganha a tabela de avisos vazia.
  const wh = await dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webhook_events'").get();
  check('tabela webhook_events existe depois da migração', !!wh, JSON.stringify(wh));
  check('dá para registrar um aviso depois da migração', await (async () => {
    await dbModule.db.prepare("INSERT INTO webhook_events (event_key, event_type, action, raw_payload) VALUES (?, 'order_approved', 'ignored', '{}')").run('teste-1:order_approved');
    const e = await dbModule.db.prepare('SELECT * FROM webhook_events WHERE event_key = ?').get('teste-1:order_approved');
    return e && e.action === 'ignored';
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
    await pool.query('DROP TABLE IF EXISTS appointment_items CASCADE; DROP TABLE IF EXISTS services CASCADE; DROP TABLE IF EXISTS barbers CASCADE; DROP TABLE IF EXISTS accounts CASCADE');
    await pool.query(LEGACY_ACCOUNTS_PG);
    await pool.query(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Barbearia Antiga', 'barbearia-antiga', 'dono@antiga.com', 'hash')`);
    await pool.query(`INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Outra Antiga', 'outra-antiga', 'outro@antiga.com', 'hash')`);
    await pool.query(`INSERT INTO barbers (account_id, name, commission, active) VALUES (1, 'João Antigo', 40, 1)`);
    await pool.query(`INSERT INTO services (account_id, name, price, duration_min, active) VALUES (1, 'Corte social', 35, 30, 1)`);
    await pool.query(`INSERT INTO appointment_items (account_id, appointment_id, type, name, price, quantity) VALUES (1, 1, 'produto', 'Pomada antiga', 30, 2)`);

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
    const svcs = await dbModule.db.prepare('SELECT * FROM services').all();
    check('serviço antigo preservado', svcs.length === 1 && svcs[0].name === 'Corte social', JSON.stringify(svcs));
    check('serviço antigo vira tipo servico com comissão 0%', svcs[0] && svcs[0].type === 'servico' && Number(svcs[0].commission_pct) === 0, JSON.stringify(svcs[0]));
    const items = await dbModule.db.prepare('SELECT * FROM appointment_items').all();
    check('item antigo preservado', items.length === 1 && items[0].name === 'Pomada antiga', JSON.stringify(items));
    check('item antigo vira comissão 0%', items[0] && Number(items[0].commission_pct) === 0, JSON.stringify(items[0]));
    check('dá para cadastrar produto com comissão depois da migração', await (async () => {
      await dbModule.db.prepare("UPDATE services SET type = 'produto', commission_pct = ? WHERE id = ?").run(15, svcs[0].id);
      await dbModule.db.prepare('UPDATE appointment_items SET commission_pct = ? WHERE id = ?').run(10, items[0].id);
      const s2 = await dbModule.db.prepare('SELECT * FROM services WHERE id = ?').get(svcs[0].id);
      const i2 = await dbModule.db.prepare('SELECT * FROM appointment_items WHERE id = ?').get(items[0].id);
      return s2 && s2.type === 'produto' && Number(s2.commission_pct) === 15 && i2 && Number(i2.commission_pct) === 10;
    })());
    // Migração da assinatura: contas antigas sem trial_ends_at — a mais
    // antiga vira isenta e admin (é a do dono), as demais ganham 7 dias
    // de carência a partir de agora, sem bloquear ninguém de surpresa.
    const { migrateLegacySubscriptions } = require('../server');
    await migrateLegacySubscriptions();
    const accs = await dbModule.db.prepare('SELECT * FROM accounts ORDER BY id').all();
    check('conta antiga mais antiga virou isenta e admin', accs[0] && (accs[0].is_exempt === true || Number(accs[0].is_exempt) === 1) && (accs[0].is_admin === true || Number(accs[0].is_admin) === 1), JSON.stringify(accs[0]));
    check('conta antiga mais antiga ganhou 7 dias de teste', accs[0] && accs[0].trial_ends_at && Math.abs(new Date(accs[0].trial_ends_at).getTime() - (Date.now() + 7 * 24 * 3600 * 1000)) < 60 * 1000, accs[0] && accs[0].trial_ends_at);
    check('segunda conta antiga ganhou 7 dias de teste sem isenção', accs[1] && accs[1].trial_ends_at && (accs[1].is_exempt === false || Number(accs[1].is_exempt) === 0) && (accs[1].is_admin === false || Number(accs[1].is_admin) === 0) && Math.abs(new Date(accs[1].trial_ends_at).getTime() - (Date.now() + 7 * 24 * 3600 * 1000)) < 60 * 1000, JSON.stringify(accs[1]));
    await migrateLegacySubscriptions();
    const accs2 = await dbModule.db.prepare('SELECT * FROM accounts ORDER BY id').all();
    check('migração da assinatura é idempotente', accs2[0] && accs2[0].trial_ends_at === accs[0].trial_ends_at && accs2[1] && accs2[1].trial_ends_at === accs[1].trial_ends_at, JSON.stringify(accs2));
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
