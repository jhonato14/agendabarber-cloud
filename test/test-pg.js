// Testes contra Postgres emulado em memória (pg-mem).
// Não precisa de banco real nem da DATABASE_URL da Neon.
// A DATABASE_URL é ignorada aqui de propósito: mesmo que o ambiente
// a tenha definida (ex.: npm test com Postgres real), este arquivo
// testa só o pg-mem.
delete process.env.DATABASE_URL;
process.env.DB_PATH = `/tmp/agendabarber-test-pg-${process.pid}.db`;
process.env.PORT = '3456';
// Segredo do webhook da Kiwify nos testes (o servidor lê a variável
// ao carregar; o mesmo valor está em test/suite.js, que assina os
// avisos de teste com ele).
process.env.KIWIFY_WEBHOOK_SECRET = 'kiwify-webhook-test-secret';

const { newDb } = require('pg-mem');
const dbModule = require('../db');

(async () => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await dbModule.__setPoolForTests(pool);

  // Contas pré-existentes para os testes de assinatura (antes do
  // start(), para a migração marcar a mais antiga como isenta/admin).
  const { seedSubscriptionAccounts } = require('./seed-subscription');
  await seedSubscriptionAccounts(dbModule.db);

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
