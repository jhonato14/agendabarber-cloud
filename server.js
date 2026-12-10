// AgendaBarber na nuvem — servidor Express + Postgres (Neon) ou SQLite local.
// Assinatura (R$ 27/mês): teste grátis de 7 dias e depois bloqueio
// até o pagamento. A liberação é automática pelo webhook da Kiwify
// (POST /api/webhooks/kiwify): pagamento aprovado libera +30 dias
// sozinho; a liberação manual pelo painel "Assinaturas" continua como
// reserva (ex.: o cliente pagou com outro e-mail). O link de
// pagamento é a variável PAYMENT_URL.
//
// O banco é escolhido em db.js: Postgres quando DATABASE_URL está
// definida, SQLite local sem ela. As chamadas ao banco são async
// (promises) nos dois backends.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, seedAccount, dbReady } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------- Assinatura: teste grátis de 7 dias e depois cobrança ----------
// Regra de acesso (aplicada no servidor): a conta usa o app se for
// isenta, ou estiver no teste, ou estiver paga. Conta nova: teste de
// 7 dias a partir da criação. O link de pagamento vem da variável
// PAYMENT_URL; sem ela, a tela de bloqueio pede para falar com o
// responsável no WhatsApp.
// Webhook da Kiwify (liberação automática): o produto da assinatura
// é o "AgendaBarber — Assinatura Mensal" (ID abaixo). O token do
// webhook é a variável KIWIFY_WEBHOOK_SECRET — é ele que assina os
// avisos (HMAC-SHA1 do corpo cru, na query `signature`); nunca deixe
// o segredo fixo no código. Sem a variável, nenhum aviso é aceito
// (o servidor recusa com 401).
const TRIAL_DAYS = 7;
const PRICE_MONTHLY = 27; // R$ 27/mês — aparece nas telas (não cobra aqui)
const PAYMENT_URL = (process.env.PAYMENT_URL || '').trim();
const KIWIFY_PRODUCT_ID = '9befb480-f443-11f1-bf1d-4fa18adb2c8b'; // "AgendaBarber — Assinatura Mensal"
const KIWIFY_WEBHOOK_SECRET = (process.env.KIWIFY_WEBHOOK_SECRET || '').trim();
const trialEndsAt = (from = Date.now()) => new Date(from + TRIAL_DAYS * 24 * 3600 * 1000).toISOString();
function subStatus(acc) {
  if (!acc) return { status: 'bloqueado', blocked: true };
  if (acc.is_exempt) return { status: 'isento', blocked: false };
  const now = Date.now();
  if (acc.paid_until && new Date(acc.paid_until).getTime() > now) {
    return { status: 'pago', blocked: false, paid_until: acc.paid_until };
  }
  if (acc.trial_ends_at && new Date(acc.trial_ends_at).getTime() > now) {
    const days_left = Math.ceil((new Date(acc.trial_ends_at).getTime() - now) / (24 * 3600 * 1000));
    return { status: 'teste', blocked: false, trial_ends_at: acc.trial_ends_at, days_left };
  }
  return { status: 'bloqueado', blocked: true, trial_ends_at: acc.trial_ends_at || null, paid_until: acc.paid_until || null };
}
// Libera o acesso de uma conta por mais `days` dias, a partir de
// hoje ou do vencimento atual, o que for maior: quem renova antes do
// vencimento não perde os dias que já tinha. Usado pelo admin (botão
// "Liberar +30 dias") e pelo webhook da Kiwify (pagamento aprovado).
// Devolve o novo paid_until, ou null se a conta não existir.
async function grantAccess(accountId, days = 30) {
  const acc = await db.prepare('SELECT paid_until FROM accounts WHERE id = ?').get(accountId);
  if (!acc) return null;
  const base = Math.max(Date.now(), acc.paid_until ? new Date(acc.paid_until).getTime() : 0);
  const paidUntil = new Date(base + days * 24 * 3600 * 1000).toISOString();
  await db.prepare('UPDATE accounts SET paid_until = ? WHERE id = ?').run(paidUntil, accountId);
  return paidUntil;
}
// Migração das contas antigas (sem trial_ends_at): a conta mais
// antiga é a do dono (Régua Máxima) — vira isenta e admin; as demais
// ganham 7 dias de carência a partir de agora, para ninguém ser
// bloqueado de surpresa. Idempotente: só toca quem ainda não tem teste.
async function migrateLegacySubscriptions() {
  const legacy = await db.prepare('SELECT id FROM accounts WHERE trial_ends_at IS NULL ORDER BY id ASC').all();
  if (!legacy.length) return;
  const grace = trialEndsAt();
  for (let i = 0; i < legacy.length; i++) {
    if (i === 0) {
      await db.prepare('UPDATE accounts SET trial_ends_at = ?, is_exempt = 1, is_admin = 1 WHERE id = ?').run(grace, legacy[i].id);
    } else {
      await db.prepare('UPDATE accounts SET trial_ends_at = ? WHERE id = ?').run(grace, legacy[i].id);
    }
  }
  console.log(`[assinatura] migração: ${legacy.length} conta(s) antiga(s) — a mais antiga virou isenta/admin, as demais ganharam 7 dias de carência.`);
}

app.use(express.json({
  limit: '10mb', // folga para envio de logomarca (o cliente já reduz a imagem antes de enviar)
  // Guarda o corpo cru: o webhook da Kiwify é validado com HMAC-SHA1
  // sobre os bytes exatos que chegaram — depois do parse o corpo
  // original se perde, então ele é guardado aqui antes.
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
app.use(express.static(path.join(__dirname, 'public')));

// Rotas async no Express 4: sem este wrapper, um erro (ex.: banco
// fora) viraria promise rejeitada sem resposta. O wrapper leva o
// erro para o middleware de erro no fim do arquivo.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- Senhas (scrypt, nativo do Node — sem dependência externa) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
}

// ---------- Login: e-mail ou celular ----------
function normalizeLogin(login) {
  const v = String(login || '').trim();
  if (v.includes('@')) return v.toLowerCase();
  return v.replace(/\D/g, ''); // celular: só dígitos
}
function isValidLogin(v) {
  const s = String(v || '').trim();
  if (s.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
  const d = s.replace(/\D/g, '');
  return d.length >= 10 && d.length <= 13;
}

// ---------- Slug único da barbearia (usado no link /agendar/<slug>) ----------
function slugify(name) {
  return String(name || 'barbearia')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'barbearia';
}
async function uniqueSlug(name) {
  const base = slugify(name);
  let slug = base;
  let n = 2;
  while (await db.prepare('SELECT 1 FROM accounts WHERE slug = ?').get(slug)) {
    slug = `${base}-${n++}`;
  }
  return slug;
}

// ---------- Sessões (tabela sessions, cookie httpOnly, 30 dias) ----------
// A sessão carrega o papel: 'owner' (dono da barbearia) ou 'barber'
// (barbeiro com acesso próprio) — e, no caso do barbeiro, o barber_id.
async function createSession(accountId, role = 'owner', barberId = null) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await db.prepare('INSERT INTO sessions (token, account_id, role, barber_id, expires_at) VALUES (?, ?, ?, ?, ?)').run(token, accountId, role, barberId, expires);
  return token;
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function auth(req, res, next) {
  const token = parseCookies(req).ab_session;
  if (!token) return res.status(401).json({ error: 'Não autenticado.' });
  const sess = await db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!sess || new Date(sess.expires_at) < new Date()) {
    if (sess) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
  }
  const account = await db.prepare('SELECT id, name, slug, login, whatsapp, logo, trial_ends_at, paid_until, is_exempt, is_admin FROM accounts WHERE id = ?').get(sess.account_id);
  if (!account) return res.status(401).json({ error: 'Conta não encontrada.' });
  req.account = account;
  req.sessionToken = token;
  req.role = sess.role || 'owner';
  if (req.role === 'barber') {
    // O acesso do barbeiro só vale enquanto ele existir na Equipe e
    // estiver ativo; se o dono o removeu, a sessão morre aqui.
    const barber = await db.prepare('SELECT id, name, commission, active FROM barbers WHERE id = ? AND account_id = ?').get(sess.barber_id, sess.account_id);
    if (!barber || !barber.active) {
      await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return res.status(401).json({ error: 'Acesso desativado. Fale com o dono da barbearia.' });
    }
    req.barber = barber;
  }
  next();
}
// Dono da barbearia apenas: barbeiro recebe 403 em todo o resto.
function requireOwner(req, res, next) {
  if (req.role !== 'owner') return res.status(403).json({ error: 'Acesso restrito ao dono da barbearia.' });
  next();
}
// Assinatura ativa: conta isenta, em teste ou paga. Conta bloqueada
// recebe 403 em todas as rotas do painel — o bloqueio é no servidor,
// não só na tela. Exceções: /api/auth/* (login, me, logout e senha —
// o dono precisa entrar para ver a tela de bloqueio e assinar) e
// /api/admin/* (o admin precisa entrar para liberar contas).
function requireActive(req, res, next) {
  if (subStatus(req.account).blocked) {
    return res.status(403).json({ error: 'Seu teste grátis acabou. Assine por R$ 27/mês para continuar usando o app.', blocked: true });
  }
  next();
}
// Painel: sessão + assinatura ativa.
const authed = [ah(auth), requireActive];
// Admin (só o dono da conta isenta/admin): gerencia as assinaturas
// de todas as contas. Não passa pelo requireActive — o admin precisa
// conseguir entrar para liberar uma conta, inclusive a própria.
function requireAdmin(req, res, next) {
  if (req.role !== 'owner') return res.status(403).json({ error: 'Acesso restrito ao dono da barbearia.' });
  if (!req.account.is_admin) return res.status(403).json({ error: 'Acesso restrito ao administrador.' });
  next();
}
function setSessionCookie(res, token) {
  res.cookie('ab_session', token, {
    httpOnly: true, sameSite: 'lax', path: '/',
    maxAge: 30 * 24 * 3600 * 1000,
    secure: process.env.NODE_ENV === 'production',
  });
}

// ---------- Horários (09:00–18:30 a cada 30 min, sem domingo, 14 dias) ----------
const ALL_SLOTS = (() => {
  const out = [];
  for (let mins = 9 * 60; mins <= 18 * 60 + 30; mins += 30) {
    out.push(`${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`);
  }
  return out;
})();
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function nowHM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ============================== AUTH ==============================
app.post('/api/auth/signup', ah(async (req, res) => {
  const { name, login, password, whatsapp } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Informe o nome da barbearia.' });
  if (!isValidLogin(login)) return res.status(400).json({ error: 'Informe um e-mail válido ou um celular com DDD.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  const norm = normalizeLogin(login);
  if (await db.prepare('SELECT 1 FROM accounts WHERE login = ?').get(norm)) {
    return res.status(409).json({ error: 'Já existe uma conta com esse e-mail ou celular.' });
  }
  if (await db.prepare('SELECT 1 FROM barber_logins WHERE login = ?').get(norm)) {
    return res.status(409).json({ error: 'Esse e-mail ou celular já é o acesso de um barbeiro.' });
  }
  const slug = await uniqueSlug(name);
  const info = await db.prepare(
    'INSERT INTO accounts (name, slug, login, password_hash, whatsapp, trial_ends_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(String(name).trim(), slug, norm, hashPassword(password), String(whatsapp || '').trim(), trialEndsAt());
  await seedAccount(info.lastInsertRowid);
  const token = await createSession(info.lastInsertRowid);
  setSessionCookie(res, token);
  res.status(201).json({ ok: true, slug });
}));

app.post('/api/auth/login', ah(async (req, res) => {
  const { login, password } = req.body || {};
  const norm = normalizeLogin(login);
  // Mesma tela de acesso: primeiro procura a conta da barbearia…
  const account = await db.prepare('SELECT * FROM accounts WHERE login = ?').get(norm);
  if (account && verifyPassword(String(password || ''), account.password_hash)) {
    const token = await createSession(account.id, 'owner', null);
    setSessionCookie(res, token);
    return res.json({ ok: true, slug: account.slug, role: 'owner' });
  }
  // …depois o acesso exclusivo de um barbeiro (login único no sistema,
  // então não há ambiguidade entre conta e barbeiro).
  const bl = await db.prepare('SELECT * FROM barber_logins WHERE login = ?').get(norm);
  if (bl && verifyPassword(String(password || ''), bl.password_hash)) {
    const barber = await db.prepare('SELECT id, name, active FROM barbers WHERE id = ? AND account_id = ?').get(bl.barber_id, bl.account_id);
    if (!barber || !barber.active) {
      return res.status(401).json({ error: 'Acesso desativado. Fale com o dono da barbearia.' });
    }
    // O barbeiro não entra se a conta da barbearia estiver bloqueada
    // (teste vencido e sem pagamento): o acesso dele também fica
    // bloqueado. O dono, por outro lado, entra normalmente para ver a
    // tela de bloqueio e assinar.
    const accSub = await db.prepare('SELECT trial_ends_at, paid_until, is_exempt FROM accounts WHERE id = ?').get(bl.account_id);
    if (subStatus(accSub).blocked) {
      return res.status(403).json({ error: 'O teste grátis desta barbearia acabou. Fale com o dono da barbearia para liberar o acesso.', blocked: true });
    }
    const token = await createSession(bl.account_id, 'barber', bl.barber_id);
    setSessionCookie(res, token);
    const acc = await db.prepare('SELECT slug FROM accounts WHERE id = ?').get(bl.account_id);
    return res.json({ ok: true, slug: acc.slug, role: 'barber', barber: { id: barber.id, name: barber.name } });
  }
  return res.status(401).json({ error: 'E-mail/celular ou senha incorretos.' });
}));

app.post('/api/auth/logout', ah(auth), ah(async (req, res) => {
  await db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
  res.clearCookie('ab_session', { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/auth/me', ah(auth), (req, res) => {
  // O painel precisa do status da assinatura: é aqui que ele sabe se
  // mostra o painel, o aviso de teste ou a tela de bloqueio — e o
  // link de pagamento (PAYMENT_URL), se estiver configurado.
  const subscription = subStatus(req.account);
  const payment_url = PAYMENT_URL || null;
  if (req.role === 'barber') {
    // O barbeiro não vê o login, o WhatsApp nem a logomarca da conta.
    return res.json({
      role: 'barber',
      account: { id: req.account.id, name: req.account.name, slug: req.account.slug },
      barber: req.barber,
      subscription,
      payment_url,
    });
  }
  res.json({ role: 'owner', account: req.account, subscription, payment_url });
});

app.put('/api/auth/password', ah(auth), ah(async (req, res) => {
  const { current, next } = req.body || {};
  if (!next || next.length < 6) return res.status(400).json({ error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  if (req.role === 'barber') {
    // O barbeiro troca a senha do próprio acesso (não a da barbearia).
    const bl = await db.prepare('SELECT * FROM barber_logins WHERE barber_id = ? AND account_id = ?').get(req.barber.id, req.account.id);
    if (!bl || !verifyPassword(String(current || ''), bl.password_hash)) {
      return res.status(401).json({ error: 'Senha atual incorreta.' });
    }
    await db.prepare('UPDATE barber_logins SET password_hash = ? WHERE id = ?').run(hashPassword(next), bl.id);
    return res.json({ ok: true });
  }
  const account = await db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.account.id);
  if (!verifyPassword(String(current || ''), account.password_hash)) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  await db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.account.id);
  res.json({ ok: true });
}));

// ---------- Itens extras do agendamento ----------
// O cliente agenda um serviço só; no atendimento, o barbeiro pode
// adicionar serviços ou produtos extras (ex.: o cliente agendou o
// corte e levou uma pomada). O total do atendimento é o preço do
// serviço base + a soma dos extras; a comissão do barbeiro é
// (serviços × % do barbeiro) + a comissão de cada produto vendido
// (preço × qtd × % do produto). Serviço extra não tem comissão
// própria — usa a % do barbeiro. Os totais e a comissão vão junto de
// cada agendamento no /api/data, para o painel não precisar calcular
// nada sozinho (o painel só recalcula como fallback de segurança).
async function attachItems(accountId, appointments, barberId, barberCommissions = {}) {
  const rows = barberId
    ? await db.prepare(`SELECT ai.* FROM appointment_items ai JOIN appointments a ON a.id = ai.appointment_id
        WHERE a.account_id = ? AND a.barber_id = ? ORDER BY ai.id`).all(accountId, barberId)
    : await db.prepare('SELECT * FROM appointment_items WHERE account_id = ? ORDER BY id').all(accountId);
  const byAppt = {};
  for (const it of rows) (byAppt[it.appointment_id] = byAppt[it.appointment_id] || []).push(it);
  for (const a of appointments) {
    const items = byAppt[a.id] || [];
    a.items = items;
    const svc = items.filter((i) => i.type === 'servico').reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
    const prod = items.filter((i) => i.type === 'produto').reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
    // Comissão dos produtos: cada produto paga a sua própria % sobre
    // o valor vendido (preço × qtd). Item antigo, sem a coluna, vale 0%.
    const prodComm = items.filter((i) => i.type === 'produto')
      .reduce((s, i) => s + Number(i.price) * Number(i.quantity) * (Number(i.commission_pct) || 0) / 100, 0);
    const base = Number(a.service_price) || 0;
    a.service_total = base + svc;
    a.product_total = prod;
    a.total = base + svc + prod;
    a.product_commission = Math.round(prodComm * 100) / 100;
    // Sem barbeiro no agendamento não há comissão para ninguém.
    const pct = a.barber_id ? (Number(barberCommissions[a.barber_id]) || 0) : 0;
    a.commission = Math.round(((base + svc) * pct / 100 + prodComm) * 100) / 100;
  }
  return appointments;
}

// Dono mexe nos itens de qualquer agendamento; o barbeiro logado só
// nos próprios (403 nos demais). Não dá para mudar os itens de um
// agendamento cancelado ou com falta.
async function loadApptForItems(req, res) {
  const appt = await db.prepare('SELECT id, barber_id, status FROM appointments WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
  if (!appt) { res.status(404).json({ error: 'Agendamento não encontrado.' }); return null; }
  if (req.role === 'barber' && appt.barber_id !== req.barber.id) {
    res.status(403).json({ error: 'Esse agendamento não é seu.' });
    return null;
  }
  if (['cancelado', 'faltou'].includes(appt.status)) {
    res.status(409).json({ error: 'Não dá para mudar os itens de um agendamento cancelado ou com falta.' });
    return null;
  }
  return appt;
}

// ---------- DADOS DA CONTA ----------
// Tudo filtrado por account_id: uma conta nunca vê dados de outra.
// O barbeiro vê SÓ os próprios agendamentos e o próprio cadastro —
// nada de clientes, serviços, caixa, transações ou outros barbeiros.
app.get('/api/data', ...authed, ah(async (req, res) => {
  // Nunca servir de cache: a agenda tem que refletir o banco agora.
  res.set('Cache-Control', 'no-store');
  const id = req.account.id;
  const q = (sql) => db.prepare(sql).all(id);
  const appts = (where, params) => db.prepare(`SELECT a.*, c.name AS client_name, c.phone AS client_phone,
      s.name AS service_name, s.price AS service_price, b.name AS barber_name
      FROM appointments a JOIN clients c ON c.id = a.client_id
      JOIN services s ON s.id = a.service_id
      LEFT JOIN barbers b ON b.id = a.barber_id
      WHERE a.account_id = ? ${where} ORDER BY a.date DESC, a.time DESC`).all(id, ...params);
  if (req.role === 'barber') {
    return res.json({
      account: { id: req.account.id, name: req.account.name, slug: req.account.slug },
      services: [],
      barbers: [req.barber],
      clients: [],
      appointments: await attachItems(id, await appts('AND a.barber_id = ?', [req.barber.id]), req.barber.id, { [req.barber.id]: Number(req.barber.commission) || 0 }),
      transactions: [],
    });
  }
  const barbers = await db.prepare(`SELECT b.*, bl.login AS access_login FROM barbers b
      LEFT JOIN barber_logins bl ON bl.barber_id = b.id
      WHERE b.account_id = ? ORDER BY b.name`).all(id);
  // % de comissão de cada barbeiro, para o cálculo da comissão de
  // cada agendamento (serviços × % do barbeiro + comissão dos produtos).
  const barberCommissions = {};
  for (const b of barbers) barberCommissions[b.id] = Number(b.commission) || 0;
  res.json({
    account: req.account,
    services: await q('SELECT * FROM services WHERE account_id = ? ORDER BY name'),
    // access_login: e-mail/celular do acesso exclusivo do barbeiro (null = sem acesso).
    barbers,
    clients: await q('SELECT * FROM clients WHERE account_id = ? ORDER BY name'),
    appointments: await attachItems(id, await appts('', []), null, barberCommissions),
    transactions: await q('SELECT * FROM transactions WHERE account_id = ? ORDER BY date DESC, id DESC'),
  });
}));

function crud(table, fields) {
  const cols = fields.join(', ');
  const marks = fields.map(() => '?').join(', ');
  const sets = fields.map((f) => `${f} = ?`).join(', ');
  return {
    create: async (req, res) => {
      const vals = fields.map((f) => req.body[f] ?? null);
      const info = await db.prepare(`INSERT INTO ${table} (account_id, ${cols}) VALUES (?, ${marks})`).run(req.account.id, ...vals);
      res.status(201).json({ ok: true, id: info.lastInsertRowid });
    },
    update: async (req, res) => {
      const vals = fields.map((f) => req.body[f] ?? null);
      const info = await db.prepare(`UPDATE ${table} SET ${sets} WHERE id = ? AND account_id = ?`).run(...vals, req.params.id, req.account.id);
      if (!info.changes) return res.status(404).json({ error: 'Não encontrado.' });
      res.json({ ok: true });
    },
    remove: async (req, res) => {
      const info = await db.prepare(`DELETE FROM ${table} WHERE id = ? AND account_id = ?`).run(req.params.id, req.account.id);
      if (!info.changes) return res.status(404).json({ error: 'Não encontrado.' });
      res.json({ ok: true });
    },
  };
}
// Serviços e produtos da tabela de preços. O tipo separa o que é
// agendável (serviço: corte, barba…) do que só é vendido no
// atendimento (produto: pomada, shampoo…) — produto não aparece
// para o cliente agendar. Produto tem comissão própria em % (o
// barbeiro ganha sobre a venda); serviço não tem comissão própria —
// a comissão do serviço é a % do barbeiro, então qualquer valor
// enviado para serviço é ignorado e guardado como 0. O PUT mescla
// com o que já existe, então dá para atualizar só a comissão sem
// apagar os outros campos.
function validateService(body, existing) {
  const merged = { ...(existing || {}), ...(body || {}) };
  const name = String(merged.name || '').trim();
  if (!name) return { error: 'Informe o nome.' };
  const price = Number(merged.price);
  if (!Number.isFinite(price) || price < 0) return { error: 'Preço inválido.' };
  const duration = Number(merged.duration_min);
  if (!Number.isInteger(duration) || duration < 0) return { error: 'Duração inválida.' };
  if (body.type !== undefined && !['servico', 'produto'].includes(body.type)) {
    return { error: 'Tipo inválido: escolha serviço ou produto.' };
  }
  const type = merged.type === 'produto' ? 'produto' : 'servico';
  let cp = merged.commission_pct === undefined || merged.commission_pct === null || merged.commission_pct === '' ? 0 : Number(merged.commission_pct);
  if (!Number.isFinite(cp) || cp < 0 || cp > 100) return { error: 'Comissão inválida (0 a 100%).' };
  if (type === 'servico') cp = 0;
  const active = merged.active === undefined || merged.active === null ? 1 : (merged.active ? 1 : 0);
  return { ok: true, values: { name, price, duration_min: duration, type, commission_pct: cp, active } };
}
const servicesApi = {
  create: async (req, res) => {
    const v = validateService(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error });
    const { name, price, duration_min, type, commission_pct, active } = v.values;
    const info = await db.prepare(
      'INSERT INTO services (account_id, name, price, duration_min, type, commission_pct, active) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(req.account.id, name, price, duration_min, type, commission_pct, active);
    res.status(201).json({ ok: true, id: info.lastInsertRowid });
  },
  update: async (req, res) => {
    const existing = await db.prepare('SELECT * FROM services WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
    if (!existing) return res.status(404).json({ error: 'Não encontrado.' });
    const v = validateService(req.body || {}, existing);
    if (v.error) return res.status(400).json({ error: v.error });
    const { name, price, duration_min, type, commission_pct, active } = v.values;
    await db.prepare(
      'UPDATE services SET name = ?, price = ?, duration_min = ?, type = ?, commission_pct = ?, active = ? WHERE id = ? AND account_id = ?'
    ).run(name, price, duration_min, type, commission_pct, active, req.params.id, req.account.id);
    res.json({ ok: true });
  },
  remove: async (req, res) => {
    const info = await db.prepare('DELETE FROM services WHERE id = ? AND account_id = ?').run(req.params.id, req.account.id);
    if (!info.changes) return res.status(404).json({ error: 'Não encontrado.' });
    res.json({ ok: true });
  },
};
const barbersApi = crud('barbers', ['name', 'commission', 'active']);
const clientsApi = crud('clients', ['name', 'phone']);
const transactionsApi = crud('transactions', ['type', 'description', 'amount', 'date', 'category']);

app.post('/api/services', ...authed, requireOwner, ah(servicesApi.create));
app.put('/api/services/:id', ...authed, requireOwner, ah(servicesApi.update));
app.delete('/api/services/:id', ...authed, requireOwner, ah(servicesApi.remove));
app.post('/api/barbers', ...authed, requireOwner, ah(barbersApi.create));
app.put('/api/barbers/:id', ...authed, requireOwner, ah(barbersApi.update));
app.post('/api/clients', ...authed, requireOwner, ah(clientsApi.create));
app.put('/api/clients/:id', ...authed, requireOwner, ah(clientsApi.update));
app.delete('/api/clients/:id', ...authed, requireOwner, ah(clientsApi.remove));
app.post('/api/transactions', ...authed, requireOwner, ah(transactionsApi.create));
app.put('/api/transactions/:id', ...authed, requireOwner, ah(transactionsApi.update));
app.delete('/api/transactions/:id', ...authed, requireOwner, ah(transactionsApi.remove));

// Excluir barbeiro: o acesso dele é removido primeiro (login e sessões),
// então ele já não entra mais mesmo que a exclusão do cadastro trave.
// O cadastro só é excluído se não houver agendamentos vinculados a ele
// (a chave estrangeira impede apagar e perder o histórico).
app.delete('/api/barbers/:id', ...authed, requireOwner, ah(async (req, res) => {
  const barber = await db.prepare('SELECT id FROM barbers WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
  if (!barber) return res.status(404).json({ error: 'Não encontrado.' });
  await db.prepare('DELETE FROM barber_logins WHERE barber_id = ? AND account_id = ?').run(barber.id, req.account.id);
  await db.prepare('DELETE FROM sessions WHERE barber_id = ? AND account_id = ?').run(barber.id, req.account.id);
  try {
    await db.prepare('DELETE FROM barbers WHERE id = ? AND account_id = ?').run(barber.id, req.account.id);
  } catch (e) {
    if (String(e.message || '').includes('FOREIGN KEY') || String(e.message || '').includes('foreign key')) {
      return res.status(400).json({ error: 'O acesso do barbeiro foi removido, mas o cadastro não pode ser excluído porque ele tem agendamentos.' });
    }
    throw e;
  }
  res.json({ ok: true });
}));

// ---------- Acesso exclusivo do barbeiro (só o dono gerencia) ----------
// Login único em todo o sistema: não pode repetir o login de outra
// conta de barbearia nem o acesso de outro barbeiro. Senha com hash
// scrypt, igual à da conta — nunca em texto.
app.post('/api/barbers/:id/login', ...authed, requireOwner, ah(async (req, res) => {
  const { login, password } = req.body || {};
  if (!isValidLogin(login)) return res.status(400).json({ error: 'Informe um e-mail válido ou um celular com DDD.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  const barber = await db.prepare('SELECT id FROM barbers WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
  if (!barber) return res.status(404).json({ error: 'Barbeiro não encontrado.' });
  if (await db.prepare('SELECT 1 FROM barber_logins WHERE barber_id = ?').get(barber.id)) {
    return res.status(409).json({ error: 'Esse barbeiro já tem um acesso. Use "Trocar senha" para mudar a senha.' });
  }
  const norm = normalizeLogin(login);
  if (await db.prepare('SELECT 1 FROM accounts WHERE login = ?').get(norm)) {
    return res.status(409).json({ error: 'Esse e-mail ou celular já é o login de uma conta de barbearia.' });
  }
  if (await db.prepare('SELECT 1 FROM barber_logins WHERE login = ?').get(norm)) {
    return res.status(409).json({ error: 'Já existe um acesso de barbeiro com esse e-mail ou celular.' });
  }
  await db.prepare('INSERT INTO barber_logins (account_id, barber_id, login, password_hash) VALUES (?, ?, ?, ?)')
    .run(req.account.id, barber.id, norm, hashPassword(password));
  res.status(201).json({ ok: true });
}));

app.put('/api/barbers/:id/login', ...authed, requireOwner, ah(async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  const bl = await db.prepare(`SELECT bl.id FROM barber_logins bl JOIN barbers b ON b.id = bl.barber_id
    WHERE bl.barber_id = ? AND bl.account_id = ?`).get(req.params.id, req.account.id);
  if (!bl) return res.status(404).json({ error: 'Esse barbeiro não tem acesso. Crie um acesso primeiro.' });
  await db.prepare('UPDATE barber_logins SET password_hash = ? WHERE id = ?').run(hashPassword(password), bl.id);
  res.json({ ok: true });
}));

app.delete('/api/barbers/:id/login', ...authed, requireOwner, ah(async (req, res) => {
  const bl = await db.prepare(`SELECT bl.id, bl.barber_id FROM barber_logins bl JOIN barbers b ON b.id = bl.barber_id
    WHERE bl.barber_id = ? AND bl.account_id = ?`).get(req.params.id, req.account.id);
  if (!bl) return res.status(404).json({ error: 'Esse barbeiro não tem acesso.' });
  await db.prepare('DELETE FROM barber_logins WHERE id = ?').run(bl.id);
  await db.prepare('DELETE FROM sessions WHERE barber_id = ? AND account_id = ?').run(bl.barber_id, req.account.id);
  res.json({ ok: true });
}));

// ---------- Foto do barbeiro (só o dono gerencia) ----------
// A foto (base64, já reduzida pelo app para no máximo 256px) aparece
// para o cliente na escolha do barbeiro, na página de agendamento.
// Barbeiro sem foto fica com '' e o app mostra as iniciais do nome.
// Enviar '' remove a foto. Só o dono pode trocar — o barbeiro logado
// recebe 403 (requireOwner), nem a própria foto ele troca.
app.put('/api/barbers/:id/photo', ...authed, requireOwner, ah(async (req, res) => {
  const { photo } = req.body || {};
  if (photo === undefined) return res.status(400).json({ error: 'Informe a foto.' });
  if (photo && (typeof photo !== 'string' || !photo.startsWith('data:image/'))) {
    return res.status(400).json({ error: 'A foto precisa ser uma imagem.' });
  }
  if (photo && photo.length > 2_000_000) return res.status(400).json({ error: 'A foto é muito grande (máx. ~1,5 MB).' });
  const barber = await db.prepare('SELECT id FROM barbers WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
  if (!barber) return res.status(404).json({ error: 'Barbeiro não encontrado.' });
  await db.prepare('UPDATE barbers SET photo = ? WHERE id = ? AND account_id = ?').run(photo || '', barber.id, req.account.id);
  res.json({ ok: true });
}));

// Agendamentos (criação pelo painel; cliente agenda pela rota pública).
// O painel pode enviar client_id (legado) ou client_name + client_phone:
// se o nome/telefone já for de um cliente existente, ele é reutilizado;
// senão o cliente é criado na hora — não precisa cadastrar antes.
// O agendamento continua vinculado a um client_id, então o JOIN de
// /api/data não muda.
async function resolveClient(accountId, body) {
  if (body.client_id) {
    const c = await db.prepare('SELECT id FROM clients WHERE id = ? AND account_id = ?').get(Number(body.client_id), accountId);
    if (!c) return { error: 'Cliente inválido.' };
    return { id: c.id };
  }
  const name = String(body.client_name || '').trim();
  if (!name) return { error: 'Informe o nome do cliente.' };
  const phoneDigits = String(body.client_phone || '').replace(/\D/g, '');
  // Telefone é o identificador mais forte: se veio telefone de um cliente
  // que já existe, é ele — mesmo que o nome digitado seja diferente.
  let client = null;
  if (phoneDigits) {
    client = await db.prepare('SELECT id FROM clients WHERE account_id = ? AND phone = ?').get(accountId, phoneDigits);
  }
  if (!client) {
    client = await db.prepare('SELECT id FROM clients WHERE account_id = ? AND LOWER(name) = LOWER(?)').get(accountId, name);
  }
  if (client) {
    // Cliente achado pelo nome e agora veio telefone: completa o cadastro.
    if (phoneDigits) {
      await db.prepare("UPDATE clients SET phone = ? WHERE id = ? AND (phone IS NULL OR phone = '')").run(phoneDigits, client.id);
    }
    return { id: client.id };
  }
  const info = await db.prepare('INSERT INTO clients (account_id, name, phone) VALUES (?, ?, ?)')
    .run(accountId, name, phoneDigits || null);
  return { id: info.lastInsertRowid };
}

app.post('/api/appointments', ...authed, requireOwner, ah(async (req, res) => {
  const { service_id, barber_id, date, time, status, notes } = req.body || {};
  if (!service_id || !date || !time) return res.status(400).json({ error: 'Serviço, data e hora são obrigatórios.' });
  const resolved = await resolveClient(req.account.id, req.body || {});
  if (resolved.error) return res.status(400).json({ error: resolved.error });
  const client_id = resolved.id;
  // Conflito de horário: casa barbeiro com barbeiro e NULL com NULL.
  // O Postgres real rejeita `? IS NULL` sem contexto de tipo
  // ("could not determine data type of parameter $5"), então o
  // predicado é montado conforme o valor: com parâmetro só quando
  // há barbeiro; sem barbeiro, `barber_id IS NULL` sem parâmetro.
  // Vale nos dois bancos (Postgres e SQLite).
  const barberId = barber_id || null;
  const barberCond = barberId ? 'barber_id = ?' : 'barber_id IS NULL';
  const barberArgs = barberId ? [barberId] : [];
  const busy = await db.prepare(
    `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND ${barberCond} AND status NOT IN ('cancelado','faltou')`
  ).get(req.account.id, date, time, ...barberArgs);
  if (busy && barber_id) return res.status(409).json({ error: 'Esse barbeiro já tem um agendamento nesse horário.' });
  const info = await db.prepare(
    `INSERT INTO appointments (account_id, client_id, service_id, barber_id, date, time, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.account.id, client_id, service_id, barberId, date, time, status || 'agendado', notes || '');
  res.status(201).json({ ok: true, id: info.lastInsertRowid, client_id });
}));

app.put('/api/appointments/:id/status', ...authed, ah(async (req, res) => {
  const { status } = req.body || {};
  const valid = ['agendado', 'confirmado', 'concluído', 'faltou', 'cancelado'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  if (req.role === 'barber') {
    // O barbeiro só muda o status dos PRÓPRIOS agendamentos.
    // Sem barbeiro definido não é dele; de outro barbeiro, também não.
    const appt = await db.prepare('SELECT id, barber_id FROM appointments WHERE id = ? AND account_id = ?').get(req.params.id, req.account.id);
    if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado.' });
    if (appt.barber_id !== req.barber.id) return res.status(403).json({ error: 'Esse agendamento não é seu.' });
  }
  const info = await db.prepare('UPDATE appointments SET status = ? WHERE id = ? AND account_id = ?').run(status, req.params.id, req.account.id);
  if (!info.changes) return res.status(404).json({ error: 'Agendamento não encontrado.' });
  res.json({ ok: true });
}));

app.delete('/api/appointments/:id', ...authed, requireOwner, ah(async (req, res) => {
  const info = await db.prepare('DELETE FROM appointments WHERE id = ? AND account_id = ?').run(req.params.id, req.account.id);
  if (!info.changes) return res.status(404).json({ error: 'Agendamento não encontrado.' });
  res.json({ ok: true });
}));

app.post('/api/appointments/:id/items', ...authed, ah(async (req, res) => {
  const appt = await loadApptForItems(req, res);
  if (!appt) return;
  const { type, name, price, quantity, commission_pct } = req.body || {};
  if (!['servico', 'produto'].includes(type)) return res.status(400).json({ error: 'Tipo inválido: escolha serviço ou produto.' });
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Informe o nome do item.' });
  const p = Number(price);
  if (!Number.isFinite(p) || p < 0) return res.status(400).json({ error: 'Preço inválido.' });
  const q = Number(quantity);
  if (!Number.isInteger(q) || q < 1) return res.status(400).json({ error: 'Quantidade inválida.' });
  // Comissão do produto em % (0 a 100): produto da tabela já traz a %
  // cadastrada e pode ser ajustada na hora da venda; produto avulso
  // começa em 0%. Serviço extra não tem comissão própria — usa a %
  // do barbeiro, então qualquer valor enviado é ignorado (0).
  let cp = commission_pct === undefined || commission_pct === null || commission_pct === '' ? 0 : Number(commission_pct);
  if (!Number.isFinite(cp) || cp < 0 || cp > 100) return res.status(400).json({ error: 'Comissão inválida (0 a 100%).' });
  if (type === 'servico') cp = 0;
  const info = await db.prepare(
    'INSERT INTO appointment_items (account_id, appointment_id, type, name, price, quantity, commission_pct) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(req.account.id, appt.id, type, String(name).trim(), p, q, cp);
  res.status(201).json({ ok: true, id: info.lastInsertRowid });
}));

app.delete('/api/appointments/:id/items/:itemId', ...authed, ah(async (req, res) => {
  const appt = await loadApptForItems(req, res);
  if (!appt) return;
  const info = await db.prepare('DELETE FROM appointment_items WHERE id = ? AND appointment_id = ? AND account_id = ?').run(req.params.itemId, appt.id, req.account.id);
  if (!info.changes) return res.status(404).json({ error: 'Item não encontrado.' });
  res.json({ ok: true });
}));

// Ajustes da barbearia (nome, WhatsApp, logomarca em base64)
app.put('/api/settings', ...authed, requireOwner, ah(async (req, res) => {
  const { name, whatsapp, logo } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'Informe o nome da barbearia.' });
  if (logo !== undefined && logo && logo.length > 2_000_000) return res.status(400).json({ error: 'A logomarca é muito grande (máx. ~1,5 MB).' });
  const sets = [];
  const vals = [];
  if (name !== undefined) { sets.push('name = ?'); vals.push(String(name).trim()); }
  if (whatsapp !== undefined) { sets.push('whatsapp = ?'); vals.push(String(whatsapp).trim()); }
  if (logo !== undefined) { sets.push('logo = ?'); vals.push(logo || ''); }
  if (sets.length) await db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, req.account.id);
  res.json({ ok: true });
}));

// ============================== ASSINATURAS (só o admin) ==============================
// Lista todas as contas com o status da assinatura; o admin libera
// quem pagou (estende paid_until) ou marca uma conta como isenta.
// Não passam pelo requireActive: o admin precisa entrar para liberar
// contas, inclusive se a própria conta estivesse bloqueada.
app.get('/api/admin/accounts', ah(auth), requireAdmin, ah(async (req, res) => {
  const rows = await db.prepare('SELECT id, name, slug, login, whatsapp, trial_ends_at, paid_until, is_exempt, is_admin, created_at FROM accounts ORDER BY id').all();
  res.json({ accounts: rows.map((a) => ({ ...a, subscription: subStatus(a) })) });
}));

app.post('/api/admin/accounts/:id/extend', ah(auth), requireAdmin, ah(async (req, res) => {
  // Sem "days" no corpo, vale 30; 0 ou outro valor fora de 1–365 é erro.
  const rawDays = (req.body || {}).days;
  const days = rawDays === undefined || rawDays === null || rawDays === '' ? 30 : Number(rawDays);
  if (!Number.isInteger(days) || days < 1 || days > 365) return res.status(400).json({ error: 'Dias inválidos (1 a 365).' });
  const acc = await db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Conta não encontrada.' });
  const paidUntil = await grantAccess(acc.id, days);
  res.json({ ok: true, paid_until: paidUntil });
}));

app.post('/api/admin/accounts/:id/exempt', ah(auth), requireAdmin, ah(async (req, res) => {
  const { exempt } = req.body || {};
  const acc = await db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.params.id);
  if (!acc) return res.status(404).json({ error: 'Conta não encontrada.' });
  // O admin não remove a própria isenção: sem ela, se o teste dele
  // já venceu, ele se bloquearia e não conseguiria voltar atrás.
  if (acc.id === req.account.id && !exempt) {
    return res.status(400).json({ error: 'Você não pode remover a sua própria isenção.' });
  }
  await db.prepare('UPDATE accounts SET is_exempt = ? WHERE id = ?').run(exempt ? 1 : 0, acc.id);
  res.json({ ok: true, is_exempt: !!exempt });
}));

// ============================== WEBHOOK DA KIWIFY ==============================
// Liberação automática: quando a Kiwify confirma o pagamento da
// assinatura, ela avisa este endpoint (POST /api/webhooks/kiwify) e
// o app libera o acesso sozinho (+30 dias), sem o admin precisar
// fazer nada. Contrato oficial da Kiwify (docs.kiwify.com.br):
// - POST com JSON no corpo; a Kiwify acrescenta à URL o parâmetro
//   de query `signature` = HMAC-SHA1 (hex minúsculo) do corpo cru,
//   com a chave = token cadastrado no webhook. O token NÃO é enviado
//   na requisição. Sem segredo configurado (KIWIFY_WEBHOOK_SECRET),
//   nenhum aviso é aceito.
// - `webhook_event_type` diz o evento: order_approved (paid),
//   order_rejected (refused), order_refunded (refunded), chargeback
//   (chargedback), subscription_renewed, subscription_late,
//   subscription_canceled, pix_created, billet_created.
// - Na renovação chegam DOIS avisos para o mesmo pedido
//   (order_approved + subscription_renewed) — a liberação vale uma
//   vez por order_id, então o segundo só é registrado.
// - O mesmo evento pode chegar mais de uma vez: a chave
//   order_id + webhook_event_type é única na tabela e protege
//   contra repetição (e contra replay da assinatura, que não tem
//   data nem id de entrega).
// - Resposta 2xx confirma a entrega; outro status faz a Kiwify
//   reenviar. O processamento é só algumas consultas ao banco,
//   então a resposta sai rápido.
// A conta é achada pelo e-mail do comprador igual ao login da
// conta; se não bater, tenta pelo telefone (só dígitos, com ou sem
// o 55 na frente). Sem conta correspondente, o aviso fica registrado
// como 'unmatched' e aparece no painel do admin para liberação
// manual. Reembolso, chargeback e cancelamento só são sinalizados
// para revisão — nunca bloqueiam a conta sozinhos.
function verifyKiwifySignature(req) {
  if (!KIWIFY_WEBHOOK_SECRET) return false;
  const sig = String(req.query.signature || '');
  if (!/^[0-9a-f]{40}$/.test(sig)) return false;
  if (!req.rawBody || !Buffer.isBuffer(req.rawBody)) return false;
  const expected = crypto.createHmac('sha1', KIWIFY_WEBHOOK_SECRET).update(req.rawBody).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Variações do telefone para bater com o login da conta: a Kiwify
// manda o celular com o código do país (+55...), e o login da conta
// pode ter sido criado com ou sem ele.
function phoneCandidates(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (!d) return [];
  const out = [d];
  if (d.length === 13 && d.startsWith('55')) out.push(d.slice(2));
  if (d.length === 12 && d.startsWith('55')) out.push(d.slice(2));
  if (d.length === 11) out.push(`55${d}`);
  if (d.length === 10) out.push(`55${d}`);
  return [...new Set(out)];
}
async function findAccountByContact(email, phone) {
  const em = String(email || '').trim().toLowerCase();
  if (em) {
    const byEmail = await db.prepare('SELECT id, paid_until FROM accounts WHERE login = ?').get(em);
    if (byEmail) return byEmail;
  }
  for (const cand of phoneCandidates(phone)) {
    const byPhone = await db.prepare('SELECT id, paid_until FROM accounts WHERE login = ?').get(cand);
    if (byPhone) return byPhone;
  }
  return null;
}

app.post('/api/webhooks/kiwify', ah(async (req, res) => {
  // Sem segredo configurado não dá para validar nada — recusa tudo.
  if (!KIWIFY_WEBHOOK_SECRET) {
    console.error('[webhook] KIWIFY_WEBHOOK_SECRET não configurado — aviso recusado.');
    return res.status(401).json({ error: 'Não autorizado.' });
  }
  if (!verifyKiwifySignature(req)) {
    return res.status(401).json({ error: 'Não autorizado.' });
  }
  const p = req.body;
  if (!p || typeof p !== 'object' || typeof p.webhook_event_type !== 'string') {
    return res.status(400).json({ error: 'Payload inválido.' });
  }
  const eventType = p.webhook_event_type;
  const orderId = typeof p.order_id === 'string' ? p.order_id : null;
  const subscriptionId = typeof p.subscription_id === 'string' ? p.subscription_id : null;
  const orderStatus = typeof p.order_status === 'string' ? p.order_status : null;
  const productId = p.Product && typeof p.Product.product_id === 'string' ? p.Product.product_id : null;
  const customer = (p.Customer && typeof p.Customer === 'object') ? p.Customer : {};
  const customerName = typeof customer.full_name === 'string' ? customer.full_name : null;
  const customerEmail = typeof customer.email === 'string' ? customer.email : null;
  const customerPhone = typeof customer.mobile === 'string' ? customer.mobile : null;
  const sub = (p.Subscription && typeof p.Subscription === 'object') ? p.Subscription : null;

  const eventKey = `${orderId || subscriptionId || 'sem-pedido'}:${eventType}`;
  // Reserva o evento primeiro: se outro aviso igual já estiver
  // registrado, a chave única barra e o aviso é só uma repetição.
  try {
    await db.prepare(
      `INSERT INTO webhook_events (event_key, order_id, subscription_id, event_type, order_status, product_id, customer_name, customer_email, customer_phone, action, raw_payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?)`
    ).run(eventKey, orderId, subscriptionId, eventType, orderStatus, productId, customerName, customerEmail, customerPhone, JSON.stringify(p));
  } catch (err) {
    const existing = await db.prepare('SELECT id FROM webhook_events WHERE event_key = ?').get(eventKey);
    if (existing) return res.status(200).json({ ok: true, duplicate: true });
    throw err;
  }
  const eventRow = await db.prepare('SELECT id FROM webhook_events WHERE event_key = ?').get(eventKey);

  // Pagamento aprovado da assinatura: order_approved com paid, ou
  // subscription_renewed (só é enviado com o pagamento aprovado).
  const isApproval = (eventType === 'order_approved' && orderStatus === 'paid')
    || (eventType === 'subscription_renewed' && (orderStatus === 'paid' || (sub && sub.status === 'active')));
  // O webhook é configurado no painel só para o produto da
  // assinatura; se o aviso trouxer outro produto, ignora.
  const productOk = !productId || productId === KIWIFY_PRODUCT_ID;

  let action = 'ignored';
  let accountId = null;
  if (isApproval && productOk) {
    const account = await findAccountByContact(customerEmail, customerPhone);
    if (account) {
      // Uma vez por pedido: a renovação manda order_approved E
      // subscription_renewed para o mesmo order_id — se esse pedido
      // já liberou, o segundo aviso só é registrado.
      const alreadyGranted = orderId
        ? await db.prepare(`SELECT id FROM webhook_events WHERE order_id = ? AND action = 'granted'`).get(orderId)
        : null;
      if (alreadyGranted) {
        action = 'ignored';
        accountId = account.id;
      } else {
        await grantAccess(account.id, 30);
        action = 'granted';
        accountId = account.id;
      }
    } else {
      action = 'unmatched';
    }
  } else if (isApproval && !productOk) {
    action = 'ignored';
  } else if (['order_refunded', 'chargeback', 'subscription_canceled'].includes(eventType)) {
    // Reembolso, chargeback e cancelamento: só sinalizar para o
    // admin revisar. Não bloqueiam a conta sozinhos — o período já
    // pago continua valendo até o paid_until.
    const account = await findAccountByContact(customerEmail, customerPhone);
    if (account) accountId = account.id;
    action = 'flagged';
  }
  await db.prepare('UPDATE webhook_events SET account_id = ?, action = ? WHERE id = ?').run(accountId, action, eventRow.id);
  console.log(`[webhook] ${eventType} ${orderId || subscriptionId || ''} -> ${action}${accountId ? ` (conta ${accountId})` : ''}`);
  res.status(200).json({ ok: true, action });
}));

// Avisos da Kiwify para o admin revisar (pagamentos sem conta e
// reembolsos/chargebacks/cancelamentos). Só o admin vê.
app.get('/api/admin/webhook-events', ah(auth), requireAdmin, ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT w.id, w.event_key, w.order_id, w.subscription_id, w.event_type, w.order_status, w.product_id,
           w.customer_name, w.customer_email, w.customer_phone, w.account_id, w.action, w.created_at,
           a.name AS account_name
    FROM webhook_events w LEFT JOIN accounts a ON a.id = w.account_id
    ORDER BY w.id DESC LIMIT 50`).all();
  res.json({ events: rows });
}));

// ============================== PÁGINA PÚBLICA /agendar/<slug> ==============================
app.get('/api/public/:slug', ah(async (req, res) => {
  const account = await db.prepare('SELECT id, name, slug, whatsapp, logo, trial_ends_at, paid_until, is_exempt FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  res.json({
    name: account.name, slug: account.slug, whatsapp: account.whatsapp, logo: account.logo,
    // Conta bloqueada (teste acabou e não pagou): a página mostra
    // "Agendamentos indisponíveis no momento" em vez do formulário.
    blocked: subStatus(account).blocked,
    // Só serviços são agendáveis: produto da tabela de preços não
    // aparece para o cliente agendar (só é vendido no atendimento).
    services: await db.prepare(`SELECT id, name, price, duration_min FROM services WHERE account_id = ? AND active = 1 AND COALESCE(type, 'servico') = 'servico' ORDER BY name`).all(account.id),
    barbers: await db.prepare('SELECT id, name, photo FROM barbers WHERE account_id = ? AND active = 1 ORDER BY name').all(account.id),
  });
}));

// Horários livres de um dia (ocupados e passados ficam bloqueados)
app.get('/api/public/:slug/slots', ah(async (req, res) => {
  const { date, barber_id } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Data inválida.' });
  const account = await db.prepare('SELECT id, trial_ends_at, paid_until, is_exempt FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  if (subStatus(account).blocked) return res.status(403).json({ error: 'Agendamentos indisponíveis no momento.', blocked: true });
  const day = new Date(`${date}T12:00:00`);
  if (day.getDay() === 0) return res.json({ slots: [] }); // domingo: fechado
  const rows = await db.prepare(
    `SELECT time, barber_id FROM appointments WHERE account_id = ? AND date = ? AND status NOT IN ('cancelado','faltou')`
  ).all(account.id, date);
  const barbers = await db.prepare('SELECT id FROM barbers WHERE account_id = ? AND active = 1').all(account.id);
  const isToday = date === todayStr();
  const now = nowHM();
  const slots = ALL_SLOTS.map((time) => {
    let free = !(isToday && time <= now);
    if (free) {
      if (barber_id) {
        free = !rows.some((r) => r.time === time && r.barber_id === Number(barber_id));
      } else if (barbers.length > 0) {
        // sem preferência: livre se pelo menos um barbeiro estiver livre
        free = barbers.some((b) => !rows.some((r) => r.time === time && r.barber_id === b.id));
      } else {
        free = !rows.some((r) => r.time === time);
      }
    }
    return { time, free };
  });
  res.json({ slots });
}));

// Reserva do cliente: entra SÓ na agenda da barbearia do slug
app.post('/api/public/:slug/book', ah(async (req, res) => {
  const { client_name, phone, service_id, barber_id, date, time } = req.body || {};
  const account = await db.prepare('SELECT id, name, whatsapp, trial_ends_at, paid_until, is_exempt FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  if (subStatus(account).blocked) return res.status(403).json({ error: 'Agendamentos indisponíveis no momento.', blocked: true });
  if (!client_name || !String(client_name).trim()) return res.status(400).json({ error: 'Informe seu nome.' });
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  const service = await db.prepare('SELECT * FROM services WHERE id = ? AND account_id = ? AND active = 1').get(service_id, account.id);
  if (!service) return res.status(400).json({ error: 'Serviço inválido.' });
  if (!date || !ALL_SLOTS.includes(time)) return res.status(400).json({ error: 'Data ou horário inválido.' });
  const day = new Date(`${date}T12:00:00`);
  if (day.getDay() === 0) return res.status(400).json({ error: 'Não atendemos aos domingos.' });
  if (date < todayStr() || (date === todayStr() && time <= nowHM())) return res.status(400).json({ error: 'Esse horário já passou.' });

  let barberId = barber_id ? Number(barber_id) : null;
  if (barberId) {
    const b = await db.prepare('SELECT id FROM barbers WHERE id = ? AND account_id = ? AND active = 1').get(barberId, account.id);
    if (!b) return res.status(400).json({ error: 'Barbeiro inválido.' });
  }
  const taken = await db.prepare(
    `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND ${barberId ? 'barber_id = ?' : 'barber_id IS NULL'} AND status NOT IN ('cancelado','faltou')`
  ).get(account.id, date, time, ...(barberId ? [barberId] : []));
  if (taken) return res.status(409).json({ error: 'Esse horário acabou de ser ocupado. Escolha outro.' });
  if (!barberId) {
    // sem preferência: escolhe o primeiro barbeiro livre nesse horário
    const barbers = await db.prepare('SELECT id FROM barbers WHERE account_id = ? AND active = 1').all(account.id);
    for (const b of barbers) {
      const busy = await db.prepare(
        `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND barber_id = ? AND status NOT IN ('cancelado','faltou')`
      ).get(account.id, date, time, b.id);
      if (!busy) { barberId = b.id; break; }
    }
  }

  let client = await db.prepare('SELECT id FROM clients WHERE account_id = ? AND phone = ?').get(account.id, phoneDigits);
  if (!client) {
    const info = await db.prepare('INSERT INTO clients (account_id, name, phone) VALUES (?, ?, ?)').run(account.id, String(client_name).trim(), phoneDigits);
    client = { id: info.lastInsertRowid };
  }
  const clientId = client.id;
  const info = await db.prepare(
    `INSERT INTO appointments (account_id, client_id, service_id, barber_id, date, time, status)
     VALUES (?, ?, ?, ?, ?, ?, 'agendado')`
  ).run(account.id, clientId, service.id, barberId, date, time);
  res.status(201).json({
    ok: true, id: info.lastInsertRowid,
    barbershop: account.name, whatsapp: account.whatsapp,
    service: service.name, date, time,
  });
}));

// "Meus agendamentos": o cliente consulta e desmarca os próprios
// horários usando o celular que informou ao agendar. Sem login —
// a identificação é o telefone, como no agendamento público.
// A busca só devolve os próximos agendamentos (agendado/confirmado)
// daquela barbearia, com o mínimo de campos. O cancelamento só vale
// se o telefone conferir com o do cliente do agendamento.
// Estas duas rotas NÃO são bloqueadas pela assinatura: mesmo com a
// barbearia bloqueada, o cliente pode ver e desmarcar os horários
// que já tinha marcado (só não agenda novos).
app.get('/api/public/:slug/appointments', ah(async (req, res) => {
  const phoneDigits = String(req.query.phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  }
  const account = await db.prepare('SELECT id FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  const today = todayStr();
  const now = nowHM();
  const rows = await db.prepare(`
    SELECT a.id, a.date, a.time, a.status, s.name AS service_name, b.name AS barber_name
    FROM appointments a
    JOIN clients c ON c.id = a.client_id
    JOIN services s ON s.id = a.service_id
    LEFT JOIN barbers b ON b.id = a.barber_id
    WHERE a.account_id = ? AND c.phone = ?
      AND a.status IN ('agendado','confirmado')
      AND (a.date > ? OR (a.date = ? AND a.time > ?))
    ORDER BY a.date, a.time
  `).all(account.id, phoneDigits, today, today, now);
  res.json({ appointments: rows });
}));

app.post('/api/public/:slug/appointments/:id/cancel', ah(async (req, res) => {
  const phoneDigits = String((req.body || {}).phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  }
  const account = await db.prepare('SELECT id FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  const appt = await db.prepare(`
    SELECT a.id, a.date, a.time, a.status, c.phone AS client_phone
    FROM appointments a JOIN clients c ON c.id = a.client_id
    WHERE a.id = ? AND a.account_id = ?
  `).get(req.params.id, account.id);
  // Mensagem genérica: não revelar se o agendamento existe nem se o
  // telefone é de outro cliente.
  if (!appt || appt.client_phone !== phoneDigits) {
    return res.status(404).json({ error: 'Agendamento não encontrado ou telefone não confere.' });
  }
  if (!['agendado', 'confirmado'].includes(appt.status)) {
    return res.status(409).json({ error: 'Esse agendamento já foi cancelado ou concluído.' });
  }
  if (appt.date < todayStr() || (appt.date === todayStr() && appt.time <= nowHM())) {
    return res.status(400).json({ error: 'Esse horário já passou.' });
  }
  await db.prepare("UPDATE appointments SET status = 'cancelado' WHERE id = ?").run(appt.id);
  res.json({ ok: true });
}));

// Página pública de agendamento (HTML único; o slug vem da URL)
app.get('/agendar/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'agendar.html'));
});

app.get('/health', (req, res) => res.json({ ok: true }));

// Erros de rotas async (ex.: banco fora) chegam aqui com JSON,
// em vez de derrubar a requisição sem resposta. O log inclui a rota
// e a consulta (só o texto, sem valores) para o diagnóstico não
// ficar cego, como aconteceu com o erro de agendamento.
app.use((err, req, res, next) => {
  const msg = err && err.message ? err.message : String(err);
  const sql = err && err.sql ? ` | sql: ${err.sql}` : '';
  console.error('[erro]', req.method, req.path, '-', msg + sql);
  if (err && err.stack) console.error(err.stack);
  res.status(500).json({ error: 'Erro interno. Tente novamente.' });
});

// Só sobe depois de o esquema do banco estar pronto (no Postgres, a
// criação das tabelas é async). Quando importado por testes, o
// servidor não sobe sozinho: o teste chama start().
async function start() {
  await dbReady;
  // Contas criadas antes da assinatura ganham a carência de 7 dias;
  // a mais antiga (a do dono) vira isenta e admin.
  await migrateLegacySubscriptions();
  const server = app.listen(PORT, () => {
    console.log(`AgendaBarber na nuvem rodando em http://localhost:${PORT}`);
  });
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[fatal] não foi possível subir o servidor:', err.message);
    process.exit(1);
  });
}

module.exports = { app, start, migrateLegacySubscriptions };
