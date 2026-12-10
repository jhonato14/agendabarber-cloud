// Suíte de testes HTTP do AgendaBarber — igual para os dois bancos
// (Postgres emulado com pg-mem e SQLite local). Recebe a base URL de
// um servidor já no ar e devolve quantos testes passaram/falharam.
// Uso: node test/test-pg.js  |  node test/test-sqlite.js
const crypto = require('crypto');

// Segredo do webhook da Kiwify nos testes — o mesmo valor é
// configurado nos runners (test-pg.js, test-sqlite.js e
// test-postgres-real.js) ANTES de o servidor subir, porque o
// servidor lê a variável ao carregar.
const WEBHOOK_SECRET = 'kiwify-webhook-test-secret';
const KIWIFY_PRODUCT_ID = '9befb480-f443-11f1-bf1d-4fa18adb2c8b';
function kiwifySig(rawBody) {
  return crypto.createHmac('sha1', WEBHOOK_SECRET).update(rawBody).digest('hex');
}
// POST no webhook com a assinatura HMAC-SHA1 correta (o corpo cru
// assinado é exatamente a string enviada).
async function postWebhook(base, payload, opts = {}) {
  const raw = JSON.stringify(payload);
  const sig = opts.signature === undefined ? kiwifySig(raw) : opts.signature;
  const res = await fetch(base + '/api/webhooks/kiwify?signature=' + encodeURIComponent(sig || ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw,
  });
  let data = null;
  try { data = await res.json(); } catch { /* sem corpo */ }
  return { status: res.status, data };
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ok - ${name}`); }
  else { failed++; console.log(`  FALHOU - ${name}${extra ? ` (${extra})` : ''}`); }
}

async function api(base, method, path, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* sem corpo */ }
  return { status: res.status, data, setCookie: res.headers.getSetCookie ? res.headers.getSetCookie() : [] };
}
function cookieFrom(res) {
  const c = (res.setCookie || []).find((s) => s.startsWith('ab_session='));
  return c ? c.split(';')[0] : '';
}
// Próxima data que não seja domingo (a API fecha domingo).
function nextOpenDate(daysAhead = 3) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  while (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function runTests(base) {
  console.log(`Testando ${base}`);
  const date = nextOpenDate(3);

  // ---------- 1. Cadastro e login do dono ----------
  let r = await api(base, 'POST', '/api/auth/signup', { name: 'Barbearia Teste', login: 'dono@teste.com', password: 'senha123', whatsapp: '85999999999' });
  check('signup dono -> 201', r.status === 201, `status ${r.status}`);
  const slugA = r.data && r.data.slug;
  check('slug gerado', typeof slugA === 'string' && slugA.length > 0, JSON.stringify(r.data));
  const ownerCookie = cookieFrom(r);
  check('cookie de sessão no signup', !!ownerCookie);

  r = await api(base, 'POST', '/api/auth/signup', { name: 'Outra', login: 'dono@teste.com', password: 'senha123' });
  check('signup com login duplicado -> 409', r.status === 409, `status ${r.status}`);

  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  check('GET /api/data dono -> 200', r.status === 200, `status ${r.status}`);
  check('conta nova começa com 5 serviços padrão', r.data && r.data.services && r.data.services.length === 5, JSON.stringify(r.data && r.data.services && r.data.services.length));
  const degrade = r.data.services.find((s) => s.name === 'Degradê');
  check('serviço Degradê R$ 40 existe', degrade && Number(degrade.price) === 40, JSON.stringify(degrade));

  r = await api(base, 'POST', '/api/auth/login', { login: 'dono@teste.com', password: 'errada' });
  check('login com senha errada -> 401', r.status === 401, `status ${r.status}`);

  // ---------- 2. Equipe e acesso exclusivo do barbeiro ----------
  r = await api(base, 'POST', '/api/barbers', { name: 'João', commission: 40, active: 1 }, ownerCookie);
  check('criar barbeiro João -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const joaoId = r.data && r.data.id;
  r = await api(base, 'POST', '/api/barbers', { name: 'Maria', commission: 50, active: 1 }, ownerCookie);
  check('criar barbeira Maria -> 201', r.status === 201, `status ${r.status}`);
  const mariaId = r.data && r.data.id;

  r = await api(base, 'POST', `/api/barbers/${joaoId}/login`, { login: 'joao@teste.com', password: 'senha123' }, ownerCookie);
  check('criar acesso do João -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'POST', `/api/barbers/${joaoId}/login`, { login: 'outro@teste.com', password: 'senha123' }, ownerCookie);
  check('segundo acesso para o mesmo barbeiro -> 409', r.status === 409, `status ${r.status}`);
  r = await api(base, 'POST', `/api/barbers/${mariaId}/login`, { login: 'dono@teste.com', password: 'senha123' }, ownerCookie);
  check('acesso com login de conta de barbearia -> 409', r.status === 409, `status ${r.status}`);

  r = await api(base, 'POST', '/api/auth/login', { login: 'joao@teste.com', password: 'senha123' });
  check('login do barbeiro -> 200 com role barber', r.status === 200 && r.data && r.data.role === 'barber', `status ${r.status} ${JSON.stringify(r.data)}`);
  const barberCookie = cookieFrom(r);

  r = await api(base, 'GET', '/api/data', undefined, barberCookie);
  check('barbeiro vê /api/data -> 200', r.status === 200, `status ${r.status}`);
  check('barbeiro não vê clientes/serviços/transações', r.data && r.data.clients.length === 0 && r.data.services.length === 0 && r.data.transactions.length === 0, JSON.stringify({ c: r.data.clients.length, s: r.data.services.length }));
  check('barbeiro vê só o próprio cadastro em barbers', r.data && r.data.barbers.length === 1 && r.data.barbers[0].name === 'João', JSON.stringify(r.data.barbers));

  for (const [m, p, b] of [
    ['POST', '/api/services', { name: 'X', price: 1 }],
    ['POST', '/api/barbers', { name: 'X' }],
    ['POST', '/api/clients', { name: 'X' }],
    ['POST', '/api/appointments', { client_name: 'X', service_id: 1, date, time: '10:00' }],
    ['PUT', '/api/settings', { name: 'X' }],
  ]) {
    r = await api(base, m, p, b, barberCookie);
    check(`barbeiro ${m} ${p} -> 403`, r.status === 403, `status ${r.status}`);
  }

  // ---------- 2b. Foto do barbeiro ----------
  // PNG 1x1 válido (foto de teste; no app real a foto é reduzida para
  // no máximo 256px no navegador antes de enviar).
  const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  r = await api(base, 'PUT', `/api/barbers/${joaoId}/photo`, { photo: TINY_PNG }, ownerCookie);
  check('salvar foto do João -> 200', r.status === 200, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const joaoFoto = r.data.barbers.find((b) => b.id === joaoId);
  check('foto do João aparece nos dados da conta', joaoFoto && joaoFoto.photo === TINY_PNG, JSON.stringify(joaoFoto && joaoFoto.photo));
  r = await api(base, 'GET', `/api/public/${slugA}`);
  const pubJoao = r.data.barbers.find((b) => b.id === joaoId);
  const pubMaria = r.data.barbers.find((b) => b.id === mariaId);
  check('foto do João aparece na página pública', pubJoao && pubJoao.photo === TINY_PNG, JSON.stringify(pubJoao));
  check('Maria sem foto aparece sem foto no público', pubMaria && !pubMaria.photo, JSON.stringify(pubMaria));
  r = await api(base, 'PUT', `/api/barbers/${joaoId}/photo`, { photo: TINY_PNG }, barberCookie);
  check('barbeiro trocar foto -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'PUT', '/api/barbers/99999/photo', { photo: TINY_PNG }, ownerCookie);
  check('foto de barbeiro inexistente -> 404', r.status === 404, `status ${r.status}`);
  r = await api(base, 'PUT', `/api/barbers/${joaoId}/photo`, { photo: 'não-é-imagem' }, ownerCookie);
  check('foto inválida (não é data:image) -> 400', r.status === 400, `status ${r.status}`);
  r = await api(base, 'PUT', `/api/barbers/${joaoId}/photo`, { photo: 'x'.repeat(2000001) }, ownerCookie);
  check('foto gigante -> 400', r.status === 400, `status ${r.status}`);
  r = await api(base, 'PUT', `/api/barbers/${joaoId}/photo`, { photo: '' }, ownerCookie);
  check('remover foto -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const joaoSemFoto = r.data.barbers.find((b) => b.id === joaoId);
  check('foto removida volta a vazio', joaoSemFoto && !joaoSemFoto.photo, JSON.stringify(joaoSemFoto && joaoSemFoto.photo));

  // ---------- 3. Novo agendamento sem cadastrar o cliente antes ----------
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const clientsBefore = r.data.clients.length;
  r = await api(base, 'POST', '/api/appointments', { client_name: 'Carlos', service_id: degrade.id, barber_id: joaoId, date, time: '10:00' }, ownerCookie);
  check('agendamento com nome novo e sem telefone -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const apptJoaoId = r.data && r.data.id;
  const carlosId = r.data && r.data.client_id;
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const carlos = r.data.clients.find((c) => c.id === carlosId);
  check('cliente criado sem telefone (phone null)', carlos && (carlos.phone === null || carlos.phone === ''), JSON.stringify(carlos));
  check('clientes cresceu 1', r.data.clients.length === clientsBefore + 1, `${r.data.clients.length} vs ${clientsBefore + 1}`);

  r = await api(base, 'POST', '/api/appointments', { client_name: 'Ana', service_id: degrade.id, date, time: '11:00' }, ownerCookie);
  check('segundo cliente sem telefone -> 201 (UNIQUE com NULL)', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const anaId = r.data && r.data.client_id;

  r = await api(base, 'POST', '/api/appointments', { client_name: 'ana', service_id: degrade.id, date, time: '12:00' }, ownerCookie);
  check('nome igual ignorando maiúsculas reutiliza o cliente', r.status === 201 && r.data.client_id === anaId, `status ${r.status} ${JSON.stringify(r.data)}`);

  r = await api(base, 'POST', '/api/appointments', { client_name: 'Bruno', client_phone: '(85) 98888-7777', service_id: degrade.id, date, time: '13:00' }, ownerCookie);
  check('cliente novo com telefone -> 201', r.status === 201, `status ${r.status}`);
  const brunoId = r.data && r.data.client_id;
  r = await api(base, 'POST', '/api/appointments', { client_name: 'Outro Nome', client_phone: '85988887777', service_id: degrade.id, date, time: '14:00' }, ownerCookie);
  check('telefone existente reutiliza o cliente mesmo com nome diferente', r.status === 201 && r.data.client_id === brunoId, `status ${r.status} ${JSON.stringify(r.data)}`);

  r = await api(base, 'POST', '/api/appointments', { service_id: degrade.id, date, time: '15:00' }, ownerCookie);
  check('agendamento sem nome do cliente -> 400', r.status === 400, `status ${r.status}`);

  r = await api(base, 'POST', '/api/appointments', { client_name: 'Carlos', service_id: degrade.id, barber_id: joaoId, date, time: '10:00' }, ownerCookie);
  check('mesmo barbeiro e horário ocupado -> 409', r.status === 409, `status ${r.status}`);

  // ---------- 4. Barbeiro muda status: só dos próprios ----------
  r = await api(base, 'PUT', `/api/appointments/${apptJoaoId}/status`, { status: 'concluído' }, barberCookie);
  check('barbeiro conclui o próprio agendamento -> 200', r.status === 200, `status ${r.status} ${JSON.stringify(r.data)}`);

  r = await api(base, 'POST', '/api/appointments', { client_name: 'Paulo', service_id: degrade.id, barber_id: mariaId, date, time: '16:00' }, ownerCookie);
  const apptMariaId = r.data && r.data.id;
  r = await api(base, 'PUT', `/api/appointments/${apptMariaId}/status`, { status: 'concluído' }, barberCookie);
  check('barbeiro mudar status de outro barbeiro -> 403', r.status === 403, `status ${r.status}`);

  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const done = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('agendamento do João está concluído com preço do serviço', done && done.status === 'concluído' && Number(done.service_price) === 40, JSON.stringify(done));
  const joao = r.data.barbers.find((b) => b.id === joaoId);
  check('comissão do João é 40% (base do cálculo nomeado)', joao && Number(joao.commission) === 40 && joao.name === 'João', JSON.stringify(joao));
  check('comissão esperada: R$ 40 x 40% = R$ 16,00', Number(done.service_price) * Number(joao.commission) / 100 === 16);

  // ---------- 4b. Itens extras do agendamento ----------
  // O cliente agenda um serviço só; no atendimento, o barbeiro adiciona
  // serviços ou produtos extras. Total = base + extras; comissão =
  // (serviços × % do barbeiro) + comissão de cada produto. O produto
  // adicionado aqui não informa comissão, então vale 0% — por isso a
  // comissão calculada abaixo usa só os serviços.
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'servico', name: 'Pigmentação', price: 20, quantity: 1 }, ownerCookie);
  check('dono adiciona serviço extra -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const itemSvcId = r.data && r.data.id;
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'produto', name: 'Pomada modeladora', price: 30, quantity: 2 }, ownerCookie);
  check('dono adiciona produto extra (qtd 2) -> 201', r.status === 201, `status ${r.status}`);
  const itemProdId = r.data && r.data.id;

  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('agendamento traz os 2 itens extras', aJoao && aJoao.items && aJoao.items.length === 2, JSON.stringify(aJoao && aJoao.items));
  check('total = 40 + 20 + 30x2 = 120', aJoao && Number(aJoao.total) === 120, JSON.stringify(aJoao && aJoao.total));
  check('total de serviços = 40 + 20 = 60', aJoao && Number(aJoao.service_total) === 60, JSON.stringify(aJoao && aJoao.service_total));
  check('total de produtos = 30x2 = 60', aJoao && Number(aJoao.product_total) === 60, JSON.stringify(aJoao && aJoao.product_total));
  check('comissão do João: 60 x 40% = 24 (produto com 0%)', aJoao && Number(aJoao.service_total) * Number(joao.commission) / 100 === 24, JSON.stringify(aJoao && aJoao.service_total));

  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'servico', name: 'Sobrancelha', price: 15, quantity: 1 }, barberCookie);
  check('barbeiro adiciona item no próprio agendamento -> 201', r.status === 201, `status ${r.status}`);
  r = await api(base, 'POST', `/api/appointments/${apptMariaId}/items`, { type: 'servico', name: 'X', price: 10, quantity: 1 }, barberCookie);
  check('barbeiro adiciona item no agendamento de outro -> 403', r.status === 403, `status ${r.status}`);

  for (const [label, body] of [
    ['tipo inválido', { type: 'outro', name: 'X', price: 10, quantity: 1 }],
    ['preço negativo', { type: 'servico', name: 'X', price: -5, quantity: 1 }],
    ['quantidade 0', { type: 'servico', name: 'X', price: 10, quantity: 0 }],
    ['nome vazio', { type: 'servico', name: '', price: 10, quantity: 1 }],
  ]) {
    r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, body, ownerCookie);
    check(`item inválido (${label}) -> 400`, r.status === 400, `status ${r.status}`);
  }

  r = await api(base, 'GET', '/api/data', undefined, barberCookie);
  const aJoaoBarber = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('barbeiro vê itens e total no próprio agendamento', aJoaoBarber && aJoaoBarber.items && aJoaoBarber.items.length === 3 && Number(aJoaoBarber.total) === 135, JSON.stringify(aJoaoBarber && { n: aJoaoBarber.items && aJoaoBarber.items.length, t: aJoaoBarber.total }));

  r = await api(base, 'DELETE', `/api/appointments/${apptJoaoId}/items/${itemProdId}`, undefined, ownerCookie);
  check('dono remove produto extra -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao2 = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('após remover o produto: total 75, serviços 75, produtos 0', aJoao2 && Number(aJoao2.total) === 75 && Number(aJoao2.service_total) === 75 && Number(aJoao2.product_total) === 0, JSON.stringify(aJoao2 && { t: aJoao2.total, s: aJoao2.service_total, p: aJoao2.product_total }));

  r = await api(base, 'POST', `/api/appointments/${apptMariaId}/items`, { type: 'produto', name: 'Shampoo', price: 25, quantity: 1 }, ownerCookie);
  check('dono adiciona item no agendamento da Maria -> 201', r.status === 201, `status ${r.status}`);
  const itemMariaId = r.data && r.data.id;
  r = await api(base, 'DELETE', `/api/appointments/${apptMariaId}/items/${itemMariaId}`, undefined, barberCookie);
  check('barbeiro remove item do agendamento de outro -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'DELETE', `/api/appointments/${apptMariaId}/items/${itemMariaId}`, undefined, ownerCookie);
  check('dono remove item da Maria -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'DELETE', `/api/appointments/${apptMariaId}/items/${itemMariaId}`, undefined, ownerCookie);
  check('remover item já removido -> 404', r.status === 404, `status ${r.status}`);
  r = await api(base, 'DELETE', `/api/appointments/99999/items/${itemSvcId}`, undefined, ownerCookie);
  check('remover item de agendamento inexistente -> 404', r.status === 404, `status ${r.status}`);

  // Agendamento cancelado: não aceita mudar os itens.
  r = await api(base, 'POST', '/api/appointments', { client_name: 'Cance', service_id: degrade.id, date, time: '18:30' }, ownerCookie);
  check('agendamento para teste de cancelado -> 201', r.status === 201, `status ${r.status}`);
  const apptCancelId = r.data && r.data.id;
  r = await api(base, 'PUT', `/api/appointments/${apptCancelId}/status`, { status: 'cancelado' }, ownerCookie);
  check('cancelar agendamento -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'POST', `/api/appointments/${apptCancelId}/items`, { type: 'servico', name: 'X', price: 10, quantity: 1 }, ownerCookie);
  check('adicionar item em agendamento cancelado -> 409', r.status === 409, `status ${r.status}`);
  r = await api(base, 'DELETE', `/api/appointments/${apptCancelId}/items/${itemSvcId}`, undefined, ownerCookie);
  check('remover item em agendamento cancelado -> 409', r.status === 409, `status ${r.status}`);

  // ---------- 4c. Produtos com comissão própria ----------
  // Produto na tabela de preços tem comissão em %; ao adicionar o
  // produto no atendimento, a % vem da tabela mas pode ser ajustada
  // na hora da venda; produto avulso começa em 0%. Comissão do
  // barbeiro = (serviços × % dele) + soma da comissão de cada produto.
  // Estado do agendamento do João ao entrar aqui (fim da 4b): base
  // Degradê R$ 40 + Pigmentação R$ 20 + Sobrancelha R$ 15 = serviços
  // R$ 75, produtos R$ 0, total R$ 75.
  r = await api(base, 'POST', '/api/services', { name: 'Pomada modeladora', price: 30, type: 'produto', commission_pct: 10, duration_min: 0 }, ownerCookie);
  check('criar produto Pomada com 10% de comissão -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const pomadaId = r.data && r.data.id;
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const pomada = r.data.services.find((s) => s.id === pomadaId);
  check('produto aparece na tabela com tipo produto e 10%', pomada && pomada.type === 'produto' && Number(pomada.commission_pct) === 10, JSON.stringify(pomada));

  r = await api(base, 'POST', '/api/services', { name: 'X', price: 1, type: 'invalido' }, ownerCookie);
  check('tipo inválido na tabela -> 400', r.status === 400, `status ${r.status}`);
  r = await api(base, 'POST', '/api/services', { name: 'Y', price: 1, type: 'produto', commission_pct: 101 }, ownerCookie);
  check('comissão 101% na tabela -> 400', r.status === 400, `status ${r.status}`);
  r = await api(base, 'POST', '/api/services', { name: 'Z', price: 1, type: 'produto', commission_pct: -5 }, ownerCookie);
  check('comissão negativa na tabela -> 400', r.status === 400, `status ${r.status}`);

  // Serviço não tem comissão própria: qualquer valor enviado é ignorado.
  r = await api(base, 'PUT', `/api/services/${degrade.id}`, { name: 'Degradê', price: 40, duration_min: 40, active: 1, type: 'servico', commission_pct: 50 }, ownerCookie);
  check('editar serviço com comissão 50% -> 200 (valor ignorado)', r.status === 200, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const degrade2 = r.data.services.find((s) => s.id === degrade.id);
  check('serviço continua com comissão 0%', degrade2 && Number(degrade2.commission_pct) === 0, JSON.stringify(degrade2));

  // Dono edita a comissão do produto na tabela (15%); barbeiro não pode.
  r = await api(base, 'PUT', `/api/services/${pomadaId}`, { commission_pct: 15 }, ownerCookie);
  check('dono muda comissão do produto para 15% -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const pomada15 = r.data.services.find((s) => s.id === pomadaId);
  check('comissão do produto agora é 15%', pomada15 && Number(pomada15.commission_pct) === 15, JSON.stringify(pomada15));
  r = await api(base, 'PUT', `/api/services/${pomadaId}`, { commission_pct: 20 }, barberCookie);
  check('barbeiro editar comissão do produto -> 403', r.status === 403, `status ${r.status}`);

  // Produto não é agendável: não aparece na página pública.
  r = await api(base, 'GET', `/api/public/${slugA}`);
  check('página pública não lista o produto como agendável', r.status === 200 && !(r.data.services || []).some((s) => s.name === 'Pomada modeladora'), JSON.stringify(r.data && r.data.services && r.data.services.map((s) => s.name)));

  // Produto da tabela: a comissão vem da tabela (15% agora).
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'produto', name: 'Pomada modeladora', price: 30, quantity: 2, commission_pct: 15 }, ownerCookie);
  check('dono adiciona pomada (qtd 2, 15%) -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao3 = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('comissão do produto: 30x2 x 15% = 9', aJoao3 && Number(aJoao3.product_commission) === 9, JSON.stringify(aJoao3 && aJoao3.product_commission));
  check('comissão total: 75 x 40% + 9 = 39', aJoao3 && Number(aJoao3.commission) === 39, JSON.stringify(aJoao3 && aJoao3.commission));
  check('total agora é 75 + 60 = 135', aJoao3 && Number(aJoao3.total) === 135, JSON.stringify(aJoao3 && aJoao3.total));

  // Ajuste na hora da venda: comissão diferente da tabela (20%).
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'produto', name: 'Pomada modeladora', price: 30, quantity: 1, commission_pct: 20 }, ownerCookie);
  check('pomada com comissão ajustada para 20% -> 201', r.status === 201, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao4 = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('comissão total: 39 + 30 x 20% = 45', aJoao4 && Number(aJoao4.commission) === 45, JSON.stringify(aJoao4 && aJoao4.commission));

  // Produto avulso com comissão.
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'produto', name: 'Shampoo avulso', price: 25, quantity: 1, commission_pct: 10 }, ownerCookie);
  check('produto avulso com 10% -> 201', r.status === 201, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao5 = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('comissão total: 45 + 25 x 10% = 47.5', aJoao5 && Number(aJoao5.commission) === 47.5, JSON.stringify(aJoao5 && aJoao5.commission));
  check('total: 135 + 30 + 25 = 190', aJoao5 && Number(aJoao5.total) === 190, JSON.stringify(aJoao5 && aJoao5.total));

  // Serviço extra com comissão enviada: o servidor ignora (0%).
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'servico', name: 'Barba terapia', price: 25, quantity: 1, commission_pct: 50 }, ownerCookie);
  check('serviço extra com comissão 50% -> 201 (valor ignorado)', r.status === 201, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const aJoao6 = r.data.appointments.find((a) => a.id === apptJoaoId);
  const barbaTerapia = aJoao6 && aJoao6.items.find((i) => i.name === 'Barba terapia');
  check('serviço extra fica com comissão 0%', barbaTerapia && Number(barbaTerapia.commission_pct) === 0, JSON.stringify(barbaTerapia));
  check('comissão total: 100 x 40% + 17.5 = 57.5', aJoao6 && Number(aJoao6.commission) === 57.5, JSON.stringify(aJoao6 && aJoao6.commission));

  // Itens antigos, sem comissão informada, valem 0%.
  const oldItems = aJoao6 && aJoao6.items.filter((i) => ['Pigmentação', 'Sobrancelha'].includes(i.name));
  check('itens antigos de serviço têm comissão 0%', oldItems && oldItems.length === 2 && oldItems.every((i) => Number(i.commission_pct) === 0), JSON.stringify(oldItems));

  // Validação da comissão no item.
  for (const [label, body] of [
    ['comissão 101%', { type: 'produto', name: 'X', price: 10, quantity: 1, commission_pct: 101 }],
    ['comissão negativa', { type: 'produto', name: 'X', price: 10, quantity: 1, commission_pct: -1 }],
  ]) {
    r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, body, ownerCookie);
    check(`item com ${label} -> 400`, r.status === 400, `status ${r.status}`);
  }

  // Barbeiro adiciona produto com comissão no próprio agendamento e
  // vê a comissão dele já com o produto incluído.
  r = await api(base, 'POST', `/api/appointments/${apptJoaoId}/items`, { type: 'produto', name: 'Cera', price: 20, quantity: 1, commission_pct: 5 }, barberCookie);
  check('barbeiro adiciona produto com 5% no próprio agendamento -> 201', r.status === 201, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, barberCookie);
  const aJoaoBarber2 = r.data.appointments.find((a) => a.id === apptJoaoId);
  check('barbeiro vê comissão 57.5 + 20 x 5% = 58.5', aJoaoBarber2 && Number(aJoaoBarber2.commission) === 58.5, JSON.stringify(aJoaoBarber2 && aJoaoBarber2.commission));
  check('barbeiro vê o total 215 + 20 = 235', aJoaoBarber2 && Number(aJoaoBarber2.total) === 235, JSON.stringify(aJoaoBarber2 && aJoaoBarber2.total));

  // ---------- 5. Página pública: slots, reserva e cancelamento ----------
  r = await api(base, 'GET', `/api/public/${slugA}`);
  check('página pública da barbearia -> 200', r.status === 200 && r.data && r.data.services.length === 5, `status ${r.status}`);
  r = await api(base, 'GET', `/api/public/${slugA}/slots?date=${date}`);
  check('slots do dia retornam 09:00-18:30', r.status === 200 && r.data.slots.length === 20 && r.data.slots[0].time === '09:00', `status ${r.status} n=${r.data && r.data.slots && r.data.slots.length}`);
  const slot10 = r.data.slots.find((s) => s.time === '10:00');
  check('slot 10:00 livre sem preferência (Maria está livre)', slot10 && slot10.free === true, JSON.stringify(slot10));
  r = await api(base, 'GET', `/api/public/${slugA}/slots?date=${date}&barber_id=${joaoId}`);
  const slot10Joao = r.data.slots.find((s) => s.time === '10:00');
  check('slot 10:00 ocupado para o João (agendamento dele)', slot10Joao && slot10Joao.free === false, JSON.stringify(slot10Joao));

  // domingo: encontra o próximo domingo
  const dSun = new Date();
  while (dSun.getDay() !== 0) dSun.setDate(dSun.getDate() + 1);
  const sunday = `${dSun.getFullYear()}-${String(dSun.getMonth() + 1).padStart(2, '0')}-${String(dSun.getDate()).padStart(2, '0')}`;
  r = await api(base, 'GET', `/api/public/${slugA}/slots?date=${sunday}`);
  check('domingo retorna 0 slots', r.status === 200 && r.data.slots.length === 0, `n=${r.data && r.data.slots && r.data.slots.length}`);
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Dom', phone: '85911112222', service_id: degrade.id, date: sunday, time: '10:00' });
  check('reserva no domingo -> 400', r.status === 400, `status ${r.status}`);

  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Cliente Pub', phone: '(85) 97777-6666', service_id: degrade.id, barber_id: joaoId, date, time: '17:00' });
  check('reserva pública -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  const pubApptId = r.data && r.data.id;
  // Regressão do bug "agendamento novo não aparece no painel":
  // o dado chega ao servidor — um GET /api/data logo após a reserva
  // pública já tem que trazer o agendamento (o problema era a tela
  // do painel não recarregar, não o banco).
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  check('GET /api/data após reserva pública já traz o agendamento', r.status === 200 && (r.data.appointments || []).some((a) => a.id === pubApptId), `status ${r.status} n=${r.data && r.data.appointments && r.data.appointments.length}`);
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Outro', phone: '85955554444', service_id: degrade.id, barber_id: joaoId, date, time: '17:00' });
  check('reserva no mesmo horário/barbeiro -> 409', r.status === 409, `status ${r.status}`);

  // Regressão: reserva pública SEM preferência (barbeiro NULL).
  // O Postgres real rejeita `? IS NULL` sem contexto de tipo
  // ("could not determine data type of parameter $5") e o agendamento
  // quebrava com erro 500; o pg-mem é tolerante e não detectou.
  // Sem preferência, o conflito usa `barber_id IS NULL` sem parâmetro.
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Sem Pref 1', phone: '85966667777', service_id: degrade.id, date, time: '18:00' });
  check('reserva pública sem preferência -> 201', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Sem Pref 2', phone: '85966668888', service_id: degrade.id, date, time: '18:00' });
  check('segunda reserva sem preferência no mesmo horário -> 201 (outro barbeiro livre)', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Sem Pref 3', phone: '85966669999', service_id: degrade.id, date, time: '18:00' });
  check('terceira reserva sem preferência -> 201 (sem barbeiro livre, fica sem barbeiro)', r.status === 201, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'POST', `/api/public/${slugA}/book`, { client_name: 'Sem Pref 4', phone: '85966660000', service_id: degrade.id, date, time: '18:00' });
  check('quarta reserva sem preferência no mesmo horário -> 409 (conflito com barbeiro NULL)', r.status === 409, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const at18 = (r.data.appointments || []).filter((a) => a.date === date && a.time === '18:00');
  check('três agendamentos às 18:00: João, Maria e um sem barbeiro', at18.length === 3 && at18.filter((a) => a.barber_id === joaoId).length === 1 && at18.filter((a) => a.barber_id === mariaId).length === 1 && at18.filter((a) => a.barber_id === null || a.barber_id === undefined).length === 1, JSON.stringify(at18.map((a) => a.barber_id)));

  r = await api(base, 'GET', `/api/public/${slugA}/appointments?phone=85977776666`);
  check('Meus agendamentos lista a reserva pública', r.status === 200 && r.data.appointments.length === 1 && r.data.appointments[0].id === pubApptId, `status ${r.status} ${JSON.stringify(r.data)}`);
  check('Meus agendamentos não expõe o telefone', r.data.appointments[0] && !('phone' in r.data.appointments[0]) && !('client_phone' in r.data.appointments[0]), JSON.stringify(r.data.appointments[0]));

  r = await api(base, 'POST', `/api/public/${slugA}/appointments/${pubApptId}/cancel`, { phone: '85900001111' });
  check('cancelar com telefone errado -> 404', r.status === 404, `status ${r.status}`);
  r = await api(base, 'POST', `/api/public/${slugA}/appointments/${pubApptId}/cancel`, { phone: '85977776666' });
  check('cancelar com telefone certo -> 200', r.status === 200, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', `/api/public/${slugA}/appointments?phone=85977776666`);
  check('após cancelar, a lista fica vazia', r.status === 200 && r.data.appointments.length === 0, JSON.stringify(r.data));
  r = await api(base, 'POST', `/api/public/${slugA}/appointments/${pubApptId}/cancel`, { phone: '85977776666' });
  check('cancelar de novo -> 409', r.status === 409, `status ${r.status}`);
  r = await api(base, 'GET', `/api/public/${slugA}/slots?date=${date}`);
  const slot17 = r.data.slots.find((s) => s.time === '17:00');
  check('horário cancelado volta a ficar livre', slot17 && slot17.free === true, JSON.stringify(slot17));
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  const cancelled = r.data.appointments.find((a) => a.id === pubApptId);
  check('painel mostra o agendamento como cancelado', cancelled && cancelled.status === 'cancelado', JSON.stringify(cancelled));

  // ---------- 6. Ajustes / logomarca ----------
  r = await api(base, 'PUT', '/api/settings', { logo: 'data:image/png;base64,AAAABBBB' }, ownerCookie);
  check('salvar logomarca -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, ownerCookie);
  check('logomarca aparece nos dados da conta', r.data.account && r.data.account.logo === 'data:image/png;base64,AAAABBBB', JSON.stringify(r.data.account && r.data.account.logo));
  r = await api(base, 'PUT', '/api/settings', { logo: 'x'.repeat(2000001) }, ownerCookie);
  check('logomarca gigante -> 400', r.status === 400, `status ${r.status}`);

  // ---------- 7. Isolamento entre barbearias ----------
  r = await api(base, 'POST', '/api/auth/signup', { name: 'Barbearia Teste', login: 'dono2@teste.com', password: 'senha123' });
  check('segunda barbearia com mesmo nome -> 201 com slug diferente', r.status === 201 && r.data.slug !== slugA, `status ${r.status} ${JSON.stringify(r.data)}`);
  const slugB = r.data && r.data.slug;
  const ownerBCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/data', undefined, ownerBCookie);
  check('barbearia B começa limpa (sem clientes/agendamentos de A)', r.status === 200 && r.data.clients.length === 0 && r.data.appointments.length === 0, `clients=${r.data.clients.length} appts=${r.data.appointments.length}`);
  r = await api(base, 'GET', `/api/public/${slugB}/appointments?phone=85977776666`);
  check('telefone de A não lista nada em B', r.status === 200 && r.data.appointments.length === 0, JSON.stringify(r.data));

  // ---------- 8. Assinatura: teste de 7 dias, bloqueio e liberação ----------
  // Contas pré-existentes (criadas pelos runners antes do servidor
  // subir): admin@teste.com (Régua Máxima, a mais antiga — isenta e
  // admin na migração), vencida@teste.com (teste vencido, bloqueada),
  // pagavencida@teste.com (pago vencido, bloqueada) e
  // pagafutura@teste.com (paga até o futuro, liberada). O barbeiro
  // Zé (ze@teste.com) é da conta vencida.
  r = await api(base, 'GET', '/api/auth/me', undefined, ownerCookie);
  check('conta nova (dono) está em teste de 7 dias', r.status === 200 && r.data.subscription && r.data.subscription.status === 'teste' && r.data.subscription.days_left === 7, JSON.stringify(r.data && r.data.subscription));
  check('conta nova tem trial_ends_at', r.data && r.data.account && !!r.data.account.trial_ends_at, JSON.stringify(r.data && r.data.account));

  // Conta isenta: nunca bloqueia.
  r = await api(base, 'POST', '/api/auth/login', { login: 'admin@teste.com', password: 'senha123' });
  check('login do admin (Régua Máxima) -> 200', r.status === 200 && r.data.role === 'owner', `status ${r.status}`);
  const adminCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/auth/me', undefined, adminCookie);
  check('conta do dono é isenta e admin', r.status === 200 && r.data.subscription.status === 'isento' && r.data.account.is_admin, JSON.stringify(r.data && { s: r.data.subscription, a: r.data.account && r.data.account.is_admin }));
  r = await api(base, 'GET', '/api/data', undefined, adminCookie);
  check('conta isenta acessa /api/data -> 200', r.status === 200, `status ${r.status}`);

  // Conta com teste vencido: o dono entra (para ver a tela de
  // bloqueio), mas o painel e a API ficam bloqueados.
  r = await api(base, 'POST', '/api/auth/login', { login: 'vencida@teste.com', password: 'senha123' });
  check('login do dono de conta vencida -> 200 (vê a tela de bloqueio)', r.status === 200, `status ${r.status}`);
  const vencidaCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/auth/me', undefined, vencidaCookie);
  check('conta vencida está bloqueada', r.status === 200 && r.data.subscription && r.data.subscription.blocked === true && r.data.subscription.status === 'bloqueado', JSON.stringify(r.data && r.data.subscription));
  r = await api(base, 'GET', '/api/data', undefined, vencidaCookie);
  check('conta vencida: /api/data -> 403 com blocked', r.status === 403 && r.data && r.data.blocked === true, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'POST', '/api/appointments', { client_name: 'X', service_id: degrade.id, date, time: '10:00' }, vencidaCookie);
  check('conta vencida: criar agendamento -> 403', r.status === 403, `status ${r.status}`);

  // Barbeiro de conta bloqueada: nem o login passa.
  r = await api(base, 'POST', '/api/auth/login', { login: 'ze@teste.com', password: 'senha123' });
  check('barbeiro de conta bloqueada: login -> 403', r.status === 403 && r.data && r.data.blocked === true, `status ${r.status} ${JSON.stringify(r.data)}`);

  // Conta paga vencida: bloqueada; conta paga até o futuro: liberada.
  r = await api(base, 'POST', '/api/auth/login', { login: 'pagavencida@teste.com', password: 'senha123' });
  const pagaVencidaCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/data', undefined, pagaVencidaCookie);
  check('conta com pagamento vencido: /api/data -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'POST', '/api/auth/login', { login: 'pagafutura@teste.com', password: 'senha123' });
  const pagaFuturaCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/auth/me', undefined, pagaFuturaCookie);
  check('conta paga até o futuro está liberada (status pago)', r.status === 200 && r.data.subscription && r.data.subscription.status === 'pago' && r.data.subscription.blocked === false, JSON.stringify(r.data && r.data.subscription));
  r = await api(base, 'GET', '/api/data', undefined, pagaFuturaCookie);
  check('conta paga: /api/data -> 200', r.status === 200, `status ${r.status}`);

  // Página pública de conta bloqueada: indisponível.
  r = await api(base, 'GET', '/api/public/barbearia-vencida');
  check('página pública de conta bloqueada traz blocked: true', r.status === 200 && r.data && r.data.blocked === true, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', '/api/public/barbearia-vencida/slots?date=' + date);
  check('slots de conta bloqueada -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'POST', '/api/public/barbearia-vencida/book', { client_name: 'X', phone: '85911112222', service_id: 1, date, time: '10:00' });
  check('reserva em conta bloqueada -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'GET', '/api/public/barbearia-paga');
  check('página pública de conta paga não está bloqueada', r.status === 200 && r.data && r.data.blocked === false, `status ${r.status} ${JSON.stringify(r.data)}`);

  // Admin: só ele vê e usa as assinaturas.
  r = await api(base, 'GET', '/api/admin/accounts', undefined, ownerCookie);
  check('dono sem admin: listar assinaturas -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'GET', '/api/admin/accounts', undefined, barberCookie);
  check('barbeiro: listar assinaturas -> 403', r.status === 403, `status ${r.status}`);
  r = await api(base, 'GET', '/api/admin/accounts', undefined, adminCookie);
  check('admin lista as contas -> 200', r.status === 200 && Array.isArray(r.data.accounts) && r.data.accounts.length >= 5, `status ${r.status} n=${r.data && r.data.accounts && r.data.accounts.length}`);
  const vencidaAcc = (r.data.accounts || []).find((a) => a.login === 'vencida@teste.com');
  const pagaFuturaAcc = (r.data.accounts || []).find((a) => a.login === 'pagafutura@teste.com');
  const pagaVencidaAcc = (r.data.accounts || []).find((a) => a.login === 'pagavencida@teste.com');
  check('lista mostra a vencida como bloqueada', vencidaAcc && vencidaAcc.subscription && vencidaAcc.subscription.status === 'bloqueado', JSON.stringify(vencidaAcc && vencidaAcc.subscription));
  check('lista mostra a paga futura como paga', pagaFuturaAcc && pagaFuturaAcc.subscription && pagaFuturaAcc.subscription.status === 'pago', JSON.stringify(pagaFuturaAcc && pagaFuturaAcc.subscription));

  // Admin libera a vencida por +30 dias: ela volta a usar o app, e
  // o barbeiro dela também volta a entrar.
  r = await api(base, 'POST', `/api/admin/accounts/${vencidaAcc.id}/extend`, { days: 30 }, adminCookie);
  check('admin libera vencida +30 dias -> 200', r.status === 200 && r.data && !!r.data.paid_until, `status ${r.status} ${JSON.stringify(r.data)}`);
  const paidUntilVencida = r.data && r.data.paid_until;
  check('paid_until liberado é ~30 dias à frente', paidUntilVencida && Math.abs(new Date(paidUntilVencida).getTime() - (Date.now() + 30 * 24 * 3600 * 1000)) < 60 * 1000, paidUntilVencida);
  r = await api(base, 'GET', '/api/data', undefined, vencidaCookie);
  check('conta liberada: /api/data -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'POST', '/api/auth/login', { login: 'ze@teste.com', password: 'senha123' });
  check('barbeiro da conta liberada entra -> 200', r.status === 200 && r.data.role === 'barber', `status ${r.status}`);
  r = await api(base, 'GET', '/api/public/barbearia-vencida');
  check('página pública da conta liberada não está bloqueada', r.status === 200 && r.data && r.data.blocked === false, `status ${r.status}`);

  // Estender de novo parte do vencimento atual (não de hoje): quem
  // renova antes não perde os dias que já tinha.
  r = await api(base, 'POST', `/api/admin/accounts/${vencidaAcc.id}/extend`, { days: 30 }, adminCookie);
  const paidUntil2 = r.data && r.data.paid_until;
  check('segunda liberação soma 30 dias ao vencimento atual', paidUntil2 && Math.abs(new Date(paidUntil2).getTime() - (new Date(paidUntilVencida).getTime() + 30 * 24 * 3600 * 1000)) < 60 * 1000, `${paidUntil2} vs ${paidUntilVencida}`);
  // E a paga futura: estender soma ao paid_until dela também.
  const oldPaid = pagaFuturaAcc.paid_until;
  r = await api(base, 'POST', `/api/admin/accounts/${pagaFuturaAcc.id}/extend`, { days: 30 }, adminCookie);
  check('estender conta paga soma 30 dias ao paid_until dela', r.status === 200 && r.data.paid_until && Math.abs(new Date(r.data.paid_until).getTime() - (new Date(oldPaid).getTime() + 30 * 24 * 3600 * 1000)) < 60 * 1000, `${r.data && r.data.paid_until} vs ${oldPaid}`);

  // Isenção: admin marca a paga vencida como isenta (libera) e
  // depois remove (volta a bloquear). A própria isenção do admin
  // não pode ser removida por ele mesmo.
  r = await api(base, 'POST', `/api/admin/accounts/${pagaVencidaAcc.id}/exempt`, { exempt: true }, adminCookie);
  check('admin marca paga vencida como isenta -> 200', r.status === 200 && r.data.is_exempt === true, `status ${r.status} ${JSON.stringify(r.data)}`);
  r = await api(base, 'GET', '/api/data', undefined, pagaVencidaCookie);
  check('conta isenta: /api/data -> 200', r.status === 200, `status ${r.status}`);
  r = await api(base, 'POST', `/api/admin/accounts/${pagaVencidaAcc.id}/exempt`, { exempt: false }, adminCookie);
  check('admin remove a isenção -> 200', r.status === 200 && r.data.is_exempt === false, `status ${r.status}`);
  r = await api(base, 'GET', '/api/data', undefined, pagaVencidaCookie);
  check('sem isenção, a conta volta a bloquear -> 403', r.status === 403, `status ${r.status}`);
  const adminAcc = (await api(base, 'GET', '/api/admin/accounts', undefined, adminCookie)).data.accounts.find((a) => a.login === 'admin@teste.com');
  r = await api(base, 'POST', `/api/admin/accounts/${adminAcc.id}/exempt`, { exempt: false }, adminCookie);
  check('admin não remove a própria isenção -> 400', r.status === 400, `status ${r.status}`);
  r = await api(base, 'POST', '/api/admin/accounts/99999/extend', { days: 30 }, adminCookie);
  check('estender conta inexistente -> 404', r.status === 404, `status ${r.status}`);
  r = await api(base, 'POST', `/api/admin/accounts/${vencidaAcc.id}/extend`, { days: 0 }, adminCookie);
  check('estender com 0 dias -> 400', r.status === 400, `status ${r.status}`);

  // ---------- 9. Webhook da Kiwify: liberação automática ----------
  // A assinatura é HMAC-SHA1 do corpo cru com o token; sem ela, 401.
  // Conta nova para o webhook (login por e-mail) e outra por telefone.
  r = await api(base, 'POST', '/api/auth/signup', { name: 'Barbearia Webhook', login: 'webhook@teste.com', password: 'senha123', whatsapp: '85988887777' });
  check('conta webhook criada', r.status === 201, `status ${r.status}`);
  const webhookCookie = cookieFrom(r);
  r = await api(base, 'POST', '/api/auth/signup', { name: 'Barbearia Fone', login: '85977776666', password: 'senha123' });
  check('conta por telefone criada', r.status === 201, `status ${r.status}`);

  const order1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const basePayload = (over = {}) => ({
    webhook_event_type: 'order_approved',
    order_id: order1,
    order_status: 'paid',
    payment_method: 'pix',
    Product: { product_id: KIWIFY_PRODUCT_ID, product_name: 'AgendaBarber — Assinatura Mensal' },
    Customer: { full_name: 'Dona Webhook', email: 'webhook@teste.com', mobile: '+5585988887777' },
    ...over,
  });

  // Sem assinatura ou com assinatura errada: 401, sem liberar nada.
  let w = await postWebhook(base, basePayload(), { signature: '' });
  check('webhook sem assinatura -> 401', w.status === 401, `status ${w.status}`);
  w = await postWebhook(base, basePayload(), { signature: '0000000000000000000000000000000000000000' });
  check('webhook com assinatura errada -> 401', w.status === 401, `status ${w.status}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  check('conta webhook continua em teste após 401', r.status === 200 && r.data.subscription && r.data.subscription.status === 'teste', JSON.stringify(r.data && r.data.subscription));

  // Payload inválido (sem webhook_event_type): 400.
  w = await postWebhook(base, { order_id: order1 });
  check('webhook sem webhook_event_type -> 400', w.status === 400, `status ${w.status}`);

  // Pagamento pendente/recusado: registrado, sem liberar.
  w = await postWebhook(base, basePayload({ webhook_event_type: 'pix_created', order_id: 'bbbbbbbb-0000-4000-8000-000000000002', order_status: 'waiting_payment' }));
  check('pix gerado -> 200 sem liberar', w.status === 200 && w.data && w.data.action === 'ignored', `status ${w.status} ${JSON.stringify(w.data)}`);
  w = await postWebhook(base, basePayload({ webhook_event_type: 'order_rejected', order_id: 'bbbbbbbb-0000-4000-8000-000000000003', order_status: 'refused' }));
  check('compra recusada -> 200 sem liberar', w.status === 200 && w.data && w.data.action === 'ignored', `status ${w.status} ${JSON.stringify(w.data)}`);

  // Produto diferente: ignorado, sem liberar.
  w = await postWebhook(base, basePayload({ order_id: 'bbbbbbbb-0000-4000-8000-000000000004', Product: { product_id: 'produto-outro', product_name: 'Outro' } }));
  check('produto diferente -> 200 ignorado', w.status === 200 && w.data && w.data.action === 'ignored', `status ${w.status} ${JSON.stringify(w.data)}`);

  // Pagamento aprovado: libera a conta por 30 dias.
  w = await postWebhook(base, basePayload());
  check('compra aprovada -> 200 liberando', w.status === 200 && w.data && w.data.action === 'granted', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  check('conta webhook liberada (status pago)', r.status === 200 && r.data.subscription && r.data.subscription.status === 'pago', JSON.stringify(r.data && r.data.subscription));
  const paidUntil1 = r.data && r.data.subscription && r.data.subscription.paid_until;
  check('paid_until liberado é ~30 dias à frente', paidUntil1 && Math.abs(new Date(paidUntil1).getTime() - (Date.now() + 30 * 24 * 3600 * 1000)) < 60 * 1000, paidUntil1);

  // Mesmo aviso de novo: 200 como duplicata, sem estender de novo.
  w = await postWebhook(base, basePayload());
  check('mesmo aviso de novo -> 200 duplicata', w.status === 200 && w.data && w.data.duplicate === true, `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  check('duplicata não estende de novo', r.data && r.data.subscription && r.data.subscription.paid_until === paidUntil1, `${r.data && r.data.subscription && r.data.subscription.paid_until} vs ${paidUntil1}`);

  // Renovação: subscription_renewed com pedido novo soma 30 dias ao
  // vencimento atual; o order_approved do MESMO pedido não soma de novo.
  const order2 = 'aaaaaaaa-0000-4000-8000-000000000002';
  w = await postWebhook(base, basePayload({
    webhook_event_type: 'subscription_renewed', order_id: order2, subscription_id: 'sub-0001',
    Subscription: { id: 'sub-0001', status: 'active' },
  }));
  check('renovação -> 200 liberando', w.status === 200 && w.data && w.data.action === 'granted', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  const paidUntilWeb2 = r.data && r.data.subscription && r.data.subscription.paid_until;
  check('renovação soma 30 dias ao vencimento atual', paidUntilWeb2 && Math.abs(new Date(paidUntilWeb2).getTime() - (new Date(paidUntil1).getTime() + 30 * 24 * 3600 * 1000)) < 60 * 1000, `${paidUntilWeb2} vs ${paidUntil1}`);
  w = await postWebhook(base, basePayload({ order_id: order2, subscription_id: 'sub-0001' }));
  check('order_approved do mesmo pedido da renovação não estende', w.status === 200 && w.data && w.data.action === 'ignored', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  check('paid_until não mudou com o segundo aviso do pedido', r.data && r.data.subscription && r.data.subscription.paid_until === paidUntilWeb2, `${r.data && r.data.subscription && r.data.subscription.paid_until} vs ${paidUntilWeb2}`);

  // Comprador sem conta: registrado como pendente para o admin.
  w = await postWebhook(base, basePayload({
    order_id: 'cccccccc-0000-4000-8000-000000000001',
    Customer: { full_name: 'Sem Conta', email: 'semconta@teste.com', mobile: '+5585911112222' },
  }));
  check('pagamento sem conta -> 200 unmatched', w.status === 200 && w.data && w.data.action === 'unmatched', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/admin/webhook-events', undefined, adminCookie);
  check('admin vê os avisos do webhook', r.status === 200 && Array.isArray(r.data.events) && r.data.events.length > 0, `status ${r.status} n=${r.data && r.data.events && r.data.events.length}`);
  const unmatched = (r.data.events || []).find((e) => e.action === 'unmatched');
  check('aviso sem conta aparece com e-mail do comprador', unmatched && unmatched.customer_email === 'semconta@teste.com', JSON.stringify(unmatched));
  r = await api(base, 'GET', '/api/admin/webhook-events', undefined, ownerCookie);
  check('dono sem admin: listar avisos -> 403', r.status === 403, `status ${r.status}`);

  // Correspondência por telefone: o e-mail não bate, mas o celular
  // (com +55 na frente) é o login da conta por telefone.
  w = await postWebhook(base, basePayload({
    order_id: 'dddddddd-0000-4000-8000-000000000001',
    Customer: { full_name: 'Dona Fone', email: 'outro@email.com', mobile: '+5585977776666' },
  }));
  check('pagamento casa por telefone -> 200 liberando', w.status === 200 && w.data && w.data.action === 'granted', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'POST', '/api/auth/login', { login: '85977776666', password: 'senha123' });
  const foneCookie = cookieFrom(r);
  r = await api(base, 'GET', '/api/auth/me', undefined, foneCookie);
  check('conta por telefone liberada (status pago)', r.status === 200 && r.data.subscription && r.data.subscription.status === 'pago', JSON.stringify(r.data && r.data.subscription));

  // Reembolso e chargeback: sinalizados para revisão, sem bloquear.
  w = await postWebhook(base, basePayload({
    webhook_event_type: 'order_refunded', order_id: order1, order_status: 'refunded',
  }));
  check('reembolso -> 200 sinalizado', w.status === 200 && w.data && w.data.action === 'flagged', `status ${w.status} ${JSON.stringify(w.data)}`);
  w = await postWebhook(base, basePayload({
    webhook_event_type: 'chargeback', order_id: 'eeeeeeee-0000-4000-8000-000000000001', order_status: 'chargedback',
  }));
  check('chargeback -> 200 sinalizado', w.status === 200 && w.data && w.data.action === 'flagged', `status ${w.status} ${JSON.stringify(w.data)}`);
  r = await api(base, 'GET', '/api/auth/me', undefined, webhookCookie);
  check('reembolso/chargeback não bloqueiam sozinhos', r.status === 200 && r.data.subscription && r.data.subscription.status === 'pago', JSON.stringify(r.data && r.data.subscription));
  r = await api(base, 'GET', '/api/admin/webhook-events', undefined, adminCookie);
  const flagged = (r.data.events || []).filter((e) => e.action === 'flagged');
  check('admin vê reembolso e chargeback sinalizados', flagged.length >= 2, `n=${flagged.length}`);

  // Botão de suporte: o link do WhatsApp do dono está no painel
  // (topo) e no JS da tela de bloqueio, com o número certo.
  const homeHtml = await (await fetch(base + '/')).text();
  check('página inicial traz o link de suporte do WhatsApp', homeHtml.includes('wa.me/5585992604568'), 'sem wa.me/5585992604568 na página inicial');
  const appJs = await (await fetch(base + '/app.js')).text();
  check('app.js traz o link de suporte do WhatsApp', appJs.includes('wa.me/5585992604568'), 'sem wa.me/5585992604568 no app.js');

  console.log(`\nResultado: ${passed} passaram, ${failed} falharam`);
  return failed;
}

module.exports = { runTests };
