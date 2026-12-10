// Contas pré-existentes para testar a assinatura. Criadas pelos
// runners ANTES do servidor subir, para a migração do start() ver
// a mais antiga (Régua Máxima, do dono) e marcá-la como isenta e
// admin; as demais já trazem trial_ends_at/paid_until preenchidos,
// então a migração não toca nelas. Senha de todas: 'senha123'.
// Uso: await seedSubscriptionAccounts(db) — db é a interface de
// db.js (prepare com .get/.all/.run), igual nos dois bancos.
const crypto = require('crypto');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

async function seedSubscriptionAccounts(db) {
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const past = (n) => new Date(now - n * day).toISOString();
  const future = (n) => new Date(now + n * day).toISOString();
  // 1) Régua Máxima — a conta do dono, sem trial_ends_at: a migração
  // do start() marca como isenta e admin.
  const admin = await db.prepare("INSERT INTO accounts (name, slug, login, password_hash) VALUES ('Régua Máxima', 'regua-maxima', 'admin@teste.com', ?)").run(hashPassword('senha123'));
  // 2) Teste vencido, sem pagamento: bloqueada.
  const vencida = await db.prepare("INSERT INTO accounts (name, slug, login, password_hash, trial_ends_at) VALUES ('Barbearia Vencida', 'barbearia-vencida', 'vencida@teste.com', ?, ?)").run(hashPassword('senha123'), past(1));
  // Barbeiro da conta vencida, para testar o login bloqueado.
  const barber = await db.prepare('INSERT INTO barbers (account_id, name, commission, active) VALUES (?, ?, 40, 1)').run(vencida.lastInsertRowid, 'Zé');
  await db.prepare('INSERT INTO barber_logins (account_id, barber_id, login, password_hash) VALUES (?, ?, ?, ?)').run(vencida.lastInsertRowid, barber.lastInsertRowid, 'ze@teste.com', hashPassword('senha123'));
  // 3) Pago vencido: trial e paid_until no passado — bloqueada.
  await db.prepare("INSERT INTO accounts (name, slug, login, password_hash, trial_ends_at, paid_until) VALUES ('Barbearia Paga Vencida', 'barbearia-paga-vencida', 'pagavencida@teste.com', ?, ?, ?)").run(hashPassword('senha123'), past(10), past(1));
  // 4) Paga até o futuro: trial vencido, paid_until no futuro — liberada.
  await db.prepare("INSERT INTO accounts (name, slug, login, password_hash, trial_ends_at, paid_until) VALUES ('Barbearia Paga', 'barbearia-paga', 'pagafutura@teste.com', ?, ?, ?)").run(hashPassword('senha123'), past(10), future(30));
  return { adminId: admin.lastInsertRowid, vencidaId: vencida.lastInsertRowid };
}

module.exports = { seedSubscriptionAccounts };
