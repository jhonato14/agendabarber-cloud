// Testes contra Postgres emulado em memória (pg-mem).
// Não precisa de banco real nem da DATABASE_URL da Neon.
process.env.DB_PATH = `/tmp/agendabarber-test-pg-${process.pid}.db`;
process.env.PORT = '3456';

const { newDb } = require('pg-mem');
const dbModule = require('../db');

(async () => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await dbModule.__setPoolForTests(pool);

  const { start } = require('../server');
  const server = await start();
  const { runTests } = require('./suite');
  let failed = 0;
  try {
    failed = await runTests('http://localhost:3456');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await dbModule.closeDb();
  }
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('ERRO no teste pg:', err);
  process.exit(1);
});
