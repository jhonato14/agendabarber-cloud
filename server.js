// AgendaBarber na nuvem — servidor Express + SQLite.
// Multi-tenant: cada conta é uma barbearia; todos os dados são
// isolados por account_id. Cobrança (R$ 27/mês) NÃO está aqui:
// a integração de pagamentos entra depois.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, seedAccount } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' })); // folga para envio de logomarca (o cliente já reduz a imagem antes de enviar)
app.use(express.static(path.join(__dirname, 'public')));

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
function uniqueSlug(name) {
  const base = slugify(name);
  let slug = base;
  let n = 2;
  while (db.prepare('SELECT 1 FROM accounts WHERE slug = ?').get(slug)) {
    slug = `${base}-${n++}`;
  }
  return slug;
}

// ---------- Sessões (tabela sessions, cookie httpOnly, 30 dias) ----------
function createSession(accountId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, account_id, expires_at) VALUES (?, ?, ?)').run(token, accountId, expires);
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
function auth(req, res, next) {
  const token = parseCookies(req).ab_session;
  if (!token) return res.status(401).json({ error: 'Não autenticado.' });
  const sess = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!sess || new Date(sess.expires_at) < new Date()) {
    if (sess) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
  }
  const account = db.prepare('SELECT id, name, slug, login, whatsapp, logo FROM accounts WHERE id = ?').get(sess.account_id);
  if (!account) return res.status(401).json({ error: 'Conta não encontrada.' });
  req.account = account;
  req.sessionToken = token;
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
app.post('/api/auth/signup', (req, res) => {
  const { name, login, password, whatsapp } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Informe o nome da barbearia.' });
  if (!isValidLogin(login)) return res.status(400).json({ error: 'Informe um e-mail válido ou um celular com DDD.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  const norm = normalizeLogin(login);
  if (db.prepare('SELECT 1 FROM accounts WHERE login = ?').get(norm)) {
    return res.status(409).json({ error: 'Já existe uma conta com esse e-mail ou celular.' });
  }
  const slug = uniqueSlug(name);
  const info = db.prepare(
    'INSERT INTO accounts (name, slug, login, password_hash, whatsapp) VALUES (?, ?, ?, ?, ?)'
  ).run(String(name).trim(), slug, norm, hashPassword(password), String(whatsapp || '').trim());
  seedAccount(info.lastInsertRowid);
  const token = createSession(info.lastInsertRowid);
  setSessionCookie(res, token);
  res.status(201).json({ ok: true, slug });
});

app.post('/api/auth/login', (req, res) => {
  const { login, password } = req.body || {};
  const norm = normalizeLogin(login);
  const account = db.prepare('SELECT * FROM accounts WHERE login = ?').get(norm);
  if (!account || !verifyPassword(String(password || ''), account.password_hash)) {
    return res.status(401).json({ error: 'E-mail/celular ou senha incorretos.' });
  }
  const token = createSession(account.id);
  setSessionCookie(res, token);
  res.json({ ok: true, slug: account.slug });
});

app.post('/api/auth/logout', auth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
  res.clearCookie('ab_session', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/auth/me', auth, (req, res) => res.json({ account: req.account }));

app.put('/api/auth/password', auth, (req, res) => {
  const { current, next } = req.body || {};
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.account.id);
  if (!verifyPassword(String(current || ''), account.password_hash)) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  if (!next || next.length < 6) return res.status(400).json({ error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.account.id);
  res.json({ ok: true });
});

// ============================== DADOS DA CONTA ==============================
// Tudo filtrado por account_id: uma conta nunca vê dados de outra.
app.get('/api/data', auth, (req, res) => {
  const id = req.account.id;
  const q = (sql) => db.prepare(sql).all(id);
  res.json({
    account: req.account,
    services: q('SELECT * FROM services WHERE account_id = ? ORDER BY name'),
    barbers: q('SELECT * FROM barbers WHERE account_id = ? ORDER BY name'),
    clients: q('SELECT * FROM clients WHERE account_id = ? ORDER BY name'),
    appointments: q(`SELECT a.*, c.name AS client_name, c.phone AS client_phone,
      s.name AS service_name, s.price AS service_price, b.name AS barber_name
      FROM appointments a JOIN clients c ON c.id = a.client_id
      JOIN services s ON s.id = a.service_id
      LEFT JOIN barbers b ON b.id = a.barber_id
      WHERE a.account_id = ? ORDER BY a.date DESC, a.time DESC`),
    transactions: q('SELECT * FROM transactions WHERE account_id = ? ORDER BY date DESC, id DESC'),
  });
});

function crud(table, fields) {
  const cols = fields.join(', ');
  const marks = fields.map(() => '?').join(', ');
  const sets = fields.map((f) => `${f} = ?`).join(', ');
  return {
    create: (req, res) => {
      const vals = fields.map((f) => req.body[f] ?? null);
      const info = db.prepare(`INSERT INTO ${table} (account_id, ${cols}) VALUES (?, ${marks})`).run(req.account.id, ...vals);
      res.status(201).json({ ok: true, id: info.lastInsertRowid });
    },
    update: (req, res) => {
      const vals = fields.map((f) => req.body[f] ?? null);
      const info = db.prepare(`UPDATE ${table} SET ${sets} WHERE id = ? AND account_id = ?`).run(...vals, req.params.id, req.account.id);
      if (!info.changes) return res.status(404).json({ error: 'Não encontrado.' });
      res.json({ ok: true });
    },
    remove: (req, res) => {
      const info = db.prepare(`DELETE FROM ${table} WHERE id = ? AND account_id = ?`).run(req.params.id, req.account.id);
      if (!info.changes) return res.status(404).json({ error: 'Não encontrado.' });
      res.json({ ok: true });
    },
  };
}
const servicesApi = crud('services', ['name', 'price', 'duration_min', 'active']);
const barbersApi = crud('barbers', ['name', 'commission', 'active']);
const clientsApi = crud('clients', ['name', 'phone']);
const transactionsApi = crud('transactions', ['type', 'description', 'amount', 'date', 'category']);

app.post('/api/services', auth, servicesApi.create);
app.put('/api/services/:id', auth, servicesApi.update);
app.delete('/api/services/:id', auth, servicesApi.remove);
app.post('/api/barbers', auth, barbersApi.create);
app.put('/api/barbers/:id', auth, barbersApi.update);
app.delete('/api/barbers/:id', auth, barbersApi.remove);
app.post('/api/clients', auth, clientsApi.create);
app.put('/api/clients/:id', auth, clientsApi.update);
app.delete('/api/clients/:id', auth, clientsApi.remove);
app.post('/api/transactions', auth, transactionsApi.create);
app.put('/api/transactions/:id', auth, transactionsApi.update);
app.delete('/api/transactions/:id', auth, transactionsApi.remove);

// Agendamentos (criação pelo painel; cliente agenda pela rota pública).
// O painel pode enviar client_id (legado) ou client_name + client_phone:
// se o nome/telefone já for de um cliente existente, ele é reutilizado;
// senão o cliente é criado na hora — não precisa cadastrar antes.
// O agendamento continua vinculado a um client_id, então o JOIN de
// /api/data não muda.
function resolveClient(accountId, body) {
  if (body.client_id) {
    const c = db.prepare('SELECT id FROM clients WHERE id = ? AND account_id = ?').get(Number(body.client_id), accountId);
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
    client = db.prepare('SELECT id FROM clients WHERE account_id = ? AND phone = ?').get(accountId, phoneDigits);
  }
  if (!client) {
    client = db.prepare('SELECT id FROM clients WHERE account_id = ? AND LOWER(name) = LOWER(?)').get(accountId, name);
  }
  if (client) {
    // Cliente achado pelo nome e agora veio telefone: completa o cadastro.
    if (phoneDigits) {
      db.prepare("UPDATE clients SET phone = ? WHERE id = ? AND (phone IS NULL OR phone = '')").run(phoneDigits, client.id);
    }
    return { id: client.id };
  }
  const info = db.prepare('INSERT INTO clients (account_id, name, phone) VALUES (?, ?, ?)')
    .run(accountId, name, phoneDigits || null);
  return { id: info.lastInsertRowid };
}

app.post('/api/appointments', auth, (req, res) => {
  const { service_id, barber_id, date, time, status, notes } = req.body || {};
  if (!service_id || !date || !time) return res.status(400).json({ error: 'Serviço, data e hora são obrigatórios.' });
  const resolved = resolveClient(req.account.id, req.body || {});
  if (resolved.error) return res.status(400).json({ error: resolved.error });
  const client_id = resolved.id;
  const busy = db.prepare(
    `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND barber_id IS ? AND status NOT IN ('cancelado','faltou')`
  ).get(req.account.id, date, time, barber_id || null);
  if (busy && barber_id) return res.status(409).json({ error: 'Esse barbeiro já tem um agendamento nesse horário.' });
  const info = db.prepare(
    `INSERT INTO appointments (account_id, client_id, service_id, barber_id, date, time, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.account.id, client_id, service_id, barber_id || null, date, time, status || 'agendado', notes || '');
  res.status(201).json({ ok: true, id: info.lastInsertRowid, client_id });
});

app.put('/api/appointments/:id/status', auth, (req, res) => {
  const { status } = req.body || {};
  const valid = ['agendado', 'confirmado', 'concluído', 'faltou', 'cancelado'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  const info = db.prepare('UPDATE appointments SET status = ? WHERE id = ? AND account_id = ?').run(status, req.params.id, req.account.id);
  if (!info.changes) return res.status(404).json({ error: 'Agendamento não encontrado.' });
  res.json({ ok: true });
});

app.delete('/api/appointments/:id', auth, (req, res) => {
  const info = db.prepare('DELETE FROM appointments WHERE id = ? AND account_id = ?').run(req.params.id, req.account.id);
  if (!info.changes) return res.status(404).json({ error: 'Agendamento não encontrado.' });
  res.json({ ok: true });
});

// Ajustes da barbearia (nome, WhatsApp, logomarca em base64)
app.put('/api/settings', auth, (req, res) => {
  const { name, whatsapp, logo } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'Informe o nome da barbearia.' });
  if (logo !== undefined && logo && logo.length > 2_000_000) return res.status(400).json({ error: 'A logomarca é muito grande (máx. ~1,5 MB).' });
  const sets = [];
  const vals = [];
  if (name !== undefined) { sets.push('name = ?'); vals.push(String(name).trim()); }
  if (whatsapp !== undefined) { sets.push('whatsapp = ?'); vals.push(String(whatsapp).trim()); }
  if (logo !== undefined) { sets.push('logo = ?'); vals.push(logo || ''); }
  if (sets.length) db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, req.account.id);
  res.json({ ok: true });
});

// ============================== PÁGINA PÚBLICA /agendar/<slug> ==============================
app.get('/api/public/:slug', (req, res) => {
  const account = db.prepare('SELECT id, name, slug, whatsapp, logo FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  res.json({
    name: account.name, slug: account.slug, whatsapp: account.whatsapp, logo: account.logo,
    services: db.prepare('SELECT id, name, price, duration_min FROM services WHERE account_id = ? AND active = 1 ORDER BY name').all(account.id),
    barbers: db.prepare('SELECT id, name FROM barbers WHERE account_id = ? AND active = 1 ORDER BY name').all(account.id),
  });
});

// Horários livres de um dia (ocupados e passados ficam bloqueados)
app.get('/api/public/:slug/slots', (req, res) => {
  const { date, barber_id } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Data inválida.' });
  const account = db.prepare('SELECT id FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  const day = new Date(`${date}T12:00:00`);
  if (day.getDay() === 0) return res.json({ slots: [] }); // domingo: fechado
  const rows = db.prepare(
    `SELECT time, barber_id FROM appointments WHERE account_id = ? AND date = ? AND status NOT IN ('cancelado','faltou')`
  ).all(account.id, date);
  const barbers = db.prepare('SELECT id FROM barbers WHERE account_id = ? AND active = 1').all(account.id);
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
});

// Reserva do cliente: entra SÓ na agenda da barbearia do slug
app.post('/api/public/:slug/book', (req, res) => {
  const { client_name, phone, service_id, barber_id, date, time } = req.body || {};
  const account = db.prepare('SELECT id, name, whatsapp FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  if (!client_name || !String(client_name).trim()) return res.status(400).json({ error: 'Informe seu nome.' });
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  const service = db.prepare('SELECT * FROM services WHERE id = ? AND account_id = ? AND active = 1').get(service_id, account.id);
  if (!service) return res.status(400).json({ error: 'Serviço inválido.' });
  if (!date || !ALL_SLOTS.includes(time)) return res.status(400).json({ error: 'Data ou horário inválido.' });
  const day = new Date(`${date}T12:00:00`);
  if (day.getDay() === 0) return res.status(400).json({ error: 'Não atendemos aos domingos.' });
  if (date < todayStr() || (date === todayStr() && time <= nowHM())) return res.status(400).json({ error: 'Esse horário já passou.' });

  let barberId = barber_id ? Number(barber_id) : null;
  if (barberId) {
    const b = db.prepare('SELECT id FROM barbers WHERE id = ? AND account_id = ? AND active = 1').get(barberId, account.id);
    if (!b) return res.status(400).json({ error: 'Barbeiro inválido.' });
  }
  const taken = db.prepare(
    `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND barber_id IS ? AND status NOT IN ('cancelado','faltou')`
  ).get(account.id, date, time, barberId);
  if (taken) return res.status(409).json({ error: 'Esse horário acabou de ser ocupado. Escolha outro.' });
  if (!barberId) {
    // sem preferência: escolhe o primeiro barbeiro livre nesse horário
    const barbers = db.prepare('SELECT id FROM barbers WHERE account_id = ? AND active = 1').all(account.id);
    for (const b of barbers) {
      const busy = db.prepare(
        `SELECT 1 FROM appointments WHERE account_id = ? AND date = ? AND time = ? AND barber_id = ? AND status NOT IN ('cancelado','faltou')`
      ).get(account.id, date, time, b.id);
      if (!busy) { barberId = b.id; break; }
    }
  }

  const client = db.prepare('SELECT id FROM clients WHERE account_id = ? AND phone = ?').get(account.id, phoneDigits)
    || db.prepare('INSERT INTO clients (account_id, name, phone) VALUES (?, ?, ?)').run(account.id, String(client_name).trim(), phoneDigits);
  const clientId = client.id || client.lastInsertRowid;
  const info = db.prepare(
    `INSERT INTO appointments (account_id, client_id, service_id, barber_id, date, time, status)
     VALUES (?, ?, ?, ?, ?, ?, 'agendado')`
  ).run(account.id, clientId, service.id, barberId, date, time);
  res.status(201).json({
    ok: true, id: info.lastInsertRowid,
    barbershop: account.name, whatsapp: account.whatsapp,
    service: service.name, date, time,
  });
});

// "Meus agendamentos": o cliente consulta e desmarca os próprios
// horários usando o celular que informou ao agendar. Sem login —
// a identificação é o telefone, como no agendamento público.
// A busca só devolve os próximos agendamentos (agendado/confirmado)
// daquela barbearia, com o mínimo de campos. O cancelamento só vale
// se o telefone conferir com o do cliente do agendamento.
app.get('/api/public/:slug/appointments', (req, res) => {
  const phoneDigits = String(req.query.phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  }
  const account = db.prepare('SELECT id FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  const today = todayStr();
  const now = nowHM();
  const rows = db.prepare(`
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
});

app.post('/api/public/:slug/appointments/:id/cancel', (req, res) => {
  const phoneDigits = String((req.body || {}).phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    return res.status(400).json({ error: 'Informe um celular válido com DDD.' });
  }
  const account = db.prepare('SELECT id FROM accounts WHERE slug = ?').get(req.params.slug);
  if (!account) return res.status(404).json({ error: 'Barbearia não encontrada.' });
  const appt = db.prepare(`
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
  db.prepare("UPDATE appointments SET status = 'cancelado' WHERE id = ?").run(appt.id);
  res.json({ ok: true });
});

// Página pública de agendamento (HTML único; o slug vem da URL)
app.get('/agendar/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'agendar.html'));
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`AgendaBarber na nuvem rodando em http://localhost:${PORT}`);
});
