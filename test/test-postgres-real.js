// Testes contra um Postgres de verdade (ex.: local ou Neon de teste).
// O pg-mem NÃO reproduz erros do Postgres real — ex.: `? IS NULL`
// sem contexto de tipo ("could not determine data type of parameter"),
// que quebrou o agendamento público no ar mesmo com a suíte verde.
// Uso: DATABASE_URL=postgres://... node test/test-postgres-real.js
// Sem DATABASE_URL, pula sem falhar (o `npm test` local usa pg-mem
// + SQLite). O banco precisa estar VAZIO (a suíte cria contas com
// logins fixos e falha se já existirem).
if (!process.env.DATABASE_URL) {
  console.log('Sem DATABASE_URL: teste contra Postgres real pulado.');
  process.exit(0);
}
process.env.PORT = process.env.PORT || '3457';
// Segredo do webhook da Kiwify nos testes (o servidor lê a variável
// ao carregar; o mesmo valor está em test/suite.js).
process.env.KIWIFY_WEBHOOK_SECRET = 'kiwify-webhook-test-secret';

const dbModule = require('../db');

(async () => {
  await dbModule.dbReady;
  // Contas pré-existentes para os testes de assinatura (antes do
  // start(), para a migração marcar a mais antiga como isenta/admin).
  const { seedSubscriptionAccounts } = require('./seed-subscription');
  await seedSubscriptionAccounts(dbModule.db);

  const { start } = require('../server');
  const server = await start();
  const { runTests } = require('./suite');
  let failed = 0;
  try {
    failed = await runTests(`http://localhost:${process.env.PORT}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await dbModule.closeDb();
  }
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('ERRO no teste postgres real:', err);
  process.exit(1);
});
