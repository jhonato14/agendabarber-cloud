// Testes contra o SQLite local (fallback sem DATABASE_URL).
// Sobe o servidor de verdade como processo filho, com um banco
// temporário, para não tocar no agendabarber.db do desenvolvimento.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = '3457';
const DB_PATH = `/tmp/agendabarber-test-sqlite-${process.pid}.db`;

(async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT, DB_PATH, NODE_ENV: 'test' },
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
