// Testes contra o SQLite local (fallback sem DATABASE_URL).
// Sobe o servidor de verdade como processo filho, com um banco
// temporário, para não tocar no agendabarber.db do desenvolvimento.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = '3457';
const DB_PATH = `/tmp/agendabarber-test-sqlite-${process.pid}.db`;

(async () => {
  // A DATABASE_URL é ignorada aqui de propósito: mesmo que o ambiente
  // a tenha definida (ex.: npm test com Postgres real), este arquivo
  // testa só o SQLite local — no processo do runner e no filho.
  delete process.env.DATABASE_URL;
  // Contas pré-existentes para os testes de assinatura: o banco é
  // criado aqui (com o esquema do app) e o filho só o abre depois,
  // para a migração do start() marcar a mais antiga como isenta/admin.
  process.env.DB_PATH = DB_PATH;
  delete require.cache[require.resolve('../db')];
  const dbModule = require('../db');
  await dbModule.dbReady;
  const { seedSubscriptionAccounts } = require('./seed-subscription');
  await seedSubscriptionAccounts(dbModule.db);
  await dbModule.closeDb();

  const childEnv = {
    ...process.env, PORT, DB_PATH, NODE_ENV: 'test',
    // Segredo do webhook da Kiwify nos testes (o servidor filho lê a
    // variável ao carregar; o mesmo valor está em test/suite.js).
    KIWIFY_WEBHOOK_SECRET: 'kiwify-webhook-test-secret',
  };
  delete childEnv.DATABASE_URL;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });

  // Espera o /health responder.
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try {
      const res = await fetch(`http://localhost:${PORT}/health`);
      up = res.ok;
    } catch { /* ainda subindo */ }
    if (!up) await new Promise((r) => setTimeout(r, 200));
  }
  if (!up) {
    console.error('Servidor SQLite não subiu:\n', out);
    child.kill('SIGTERM');
    process.exit(1);
  }

  const { runTests } = require('./suite');
  let failed = 1;
  try {
    failed = await runTests(`http://localhost:${PORT}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    try { fs.unlinkSync(DB_PATH); } catch { /* já removido */ }
  }
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('ERRO no teste sqlite:', err);
  process.exit(1);
});
