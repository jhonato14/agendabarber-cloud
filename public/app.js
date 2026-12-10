// AgendaBarber — painel da barbearia (admin).
let DATA = null;       // dados da conta logada
let ME = null;         // quem entrou: { role: 'owner' | 'barber', account, barber? }
let SECTION = 'home';
let logoData = null;
let barberPhotoStatus = {}; // mensagens do upload de foto, por barbeiro: { msg, color }

const $ = (id) => document.getElementById(id);
const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const todayStr = () => { const d = new Date(); return d.toISOString().slice(0, 10); };
const fmtDate = (iso) => { const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Total do atendimento: serviço base + extras (serviços e produtos).
// A comissão do barbeiro é (serviços × % do barbeiro) + a comissão
// de cada produto vendido (preço × qtd × % do produto). Os totais e
// a comissão já vêm calculados do servidor; o fallback é só segurança.
const apptTotal = (a) => a.total != null ? Number(a.total) : Number(a.service_price || 0);
const apptServiceTotal = (a) => a.service_total != null ? Number(a.service_total) : Number(a.service_price || 0);
const apptCommission = (a) => {
  if (a.commission != null) return Number(a.commission);
  const b = (DATA?.barbers || []).find((bb) => bb.id === a.barber_id);
  const pct = b ? Number(b.commission) || 0 : 0;
  const prodComm = (a.items || []).filter((i) => i.type === 'produto')
    .reduce((s, i) => s + Number(i.price) * Number(i.quantity) * (Number(i.commission_pct) || 0) / 100, 0);
  return apptServiceTotal(a) * pct / 100 + prodComm;
};
// Iniciais do nome (para o círculo quando o barbeiro não tem foto).
const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
// Avatar do barbeiro: foto em círculo grande e visível, ou círculo com
// as iniciais quando não há foto. O tamanho padrão (64px) é o da lista
// da Equipe; na página pública usa-se a variante maior (.lg, 72px).
const barberAvatar = (b, cls) => b.photo
  ? `<img class="avatar ${cls || ''}" src="${b.photo}" alt="Foto de ${esc(b.name)}">`
  : `<span class="avatar ${cls || ''}" aria-hidden="true">${esc(initials(b.name))}</span>`;

// Suporte do app: WhatsApp do dono/vendedor (Jonatas). O número é
// fixo no código porque é o contato de suporte de todas as
// barbearias que assinarem. Abre em nova aba (no celular, o WhatsApp).
const SUPPORT_URL = 'https://wa.me/5585992604568?text=Ol%C3%A1!%20Preciso%20de%20ajuda%20com%20o%20AgendaBarber.';

async function api(path, opts = {}) {
  // cache: 'no-store' — a agenda nunca pode vir de cache do navegador:
  // um agendamento novo feito pela página pública tem que aparecer
  // no painel na próxima leitura, sem sair e entrar de novo.
  const r = await fetch(path, { cache: 'no-store', headers: { 'Content-Type': 'application/json' }, ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    // O erro carrega o status e o flag de bloqueio: quem chama decide
    // o que fazer (ex.: recarregar para mostrar a tela de bloqueio).
    const err = new Error(j.error || 'Erro na operação.');
    err.status = r.status;
    err.blocked = !!j.blocked;
    throw err;
  }
  return j;
}
function errBox(msg) { const e = $('auth-err'); e.textContent = msg; e.style.display = 'block'; $('auth-ok').style.display = 'none'; }
function okBox(msg) { const e = $('auth-ok'); e.textContent = msg; e.style.display = 'block'; $('auth-err').style.display = 'none'; }

// ---------- Página de vendas / acesso ----------
// Quem não está logado vê a página de vendas; o acesso (login ou
// cadastro) aparece quando clica em "Entrar" ou "Testar 7 dias
// grátis". Quem já está logado cai direto no painel, como antes.
function showAuth(tab) {
  $('sales').style.display = 'none';
  $('blocked').style.display = 'none';
  $('auth').style.display = 'flex';
  if (tab) showTab(tab);
  window.scrollTo(0, 0);
}
function showSales() {
  $('auth').style.display = 'none';
  $('blocked').style.display = 'none';
  $('sales').style.display = '';
  window.scrollTo(0, 0);
}
function showTab(tab) {
  $('tab-login').classList.toggle('active', tab === 'login');
  $('tab-signup').classList.toggle('active', tab === 'signup');
  $('form-login').classList.toggle('hidden', tab !== 'login');
  $('form-signup').classList.toggle('hidden', tab !== 'signup');
  $('auth-err').style.display = 'none'; $('auth-ok').style.display = 'none';
}
async function doLogin(e) {
  e.preventDefault();
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ login: $('login-id').value, password: $('login-pass').value }) });
    await enter();
  } catch (err) { errBox(err.message); }
}
async function doSignup(e) {
  e.preventDefault();
  if ($('su-pass').value !== $('su-pass2').value) return errBox('As senhas não conferem.');
  try {
    const j = await api('/api/auth/signup', { method: 'POST', body: JSON.stringify({
      name: $('su-name').value, login: $('su-login').value,
      password: $('su-pass').value, whatsapp: $('su-whats').value,
    }) });
    okBox('Conta criada! Entrando no painel…');
    await enter();
  } catch (err) { errBox(err.message); }
}
async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) {}
  location.reload();
}
async function enter() {
  const j = await api('/api/auth/me');
  ME = j;
  $('sales').style.display = 'none';
  // Conta bloqueada (teste acabou e não pagou): mostra a tela de
  // bloqueio em vez do painel, com o botão de assinar.
  if (j.subscription && j.subscription.blocked) {
    showBlocked(j);
    return;
  }
  $('auth').style.display = 'none';
  $('layout').classList.add('on');
  // Ajuda: a mesma seção dos Ajustes aparece também no fim do Início,
  // junto ao botão de suporte. O HTML dos Ajustes continua sendo a
  // fonte única — aqui só clonamos o cartão para o Início. O cartão
  // mantém a classe owner-only, então o barbeiro não o vê (além de
  // ele cair direto na Agenda e a aba Início ficar escondida).
  const helpSrc = $('help-card');
  const helpSlot = $('help-home-slot');
  if (helpSrc && helpSlot && !helpSlot.firstChild) helpSlot.appendChild(helpSrc.cloneNode(true));
  if (j.role === 'barber') {
    // Visão do barbeiro: só Agenda e Minha comissão (o CSS esconde o resto).
    document.body.classList.add('barber');
    $('who').textContent = `${j.barber.name}\nBarbeiro — ${j.account.name}`;
  } else {
    $('who').textContent = `${j.account.name}\n${j.account.login}`;
  }
  await loadData();
  if (j.role === 'barber') go('agenda');
}
// Tela de bloqueio: teste grátis acabou e a conta não está paga.
// Mostra o preço, o botão de assinar (só se PAYMENT_URL estiver
// configurado no servidor) e o aviso para pagar com o mesmo e-mail
// do cadastro — é ele que identifica o pagamento e libera o acesso
// automaticamente; com outro e-mail, a liberação é manual e demora.
function showBlocked(j) {
  $('auth').style.display = 'none';
  $('sales').style.display = 'none';
  $('layout').classList.remove('on');
  const pay = j.payment_url;
  const login = (j.account && j.account.login) || '';
  const isEmail = login.includes('@');
  $('blocked-body').innerHTML = `
    <h2 style="text-align:center">Seu teste grátis acabou</h2>
    <p style="text-align:center;margin:10px 0">Para continuar usando o AgendaBarber, assine por <b>R$ 27/mês</b>.</p>
    ${pay ? `<a class="btn gold" style="display:block;text-align:center;text-decoration:none;margin:14px 0" href="${esc(pay)}" target="_blank" rel="noopener">Assinar por R$ 27/mês</a>` : ''}
    <a class="btn" style="display:block;text-align:center;text-decoration:none;margin:14px 0" href="${SUPPORT_URL}" target="_blank" rel="noopener">Falar com o suporte no WhatsApp</a>
    ${login ? `<p style="text-align:center;margin:10px 0"><b>${isEmail ? 'Seu e-mail cadastrado' : 'Seu login cadastrado'}:</b> ${esc(login)}</p>` : ''}
    <p class="muted" style="text-align:center"><b>Atenção:</b> pague com o mesmo e-mail do seu cadastro no app — é ele que identifica o pagamento e libera o acesso automaticamente. Se pagar com outro e-mail, a liberação pode demorar (precisa de liberação manual).</p>
    <p class="muted" style="text-align:center;margin-top:10px">Já paguei? Fale com o suporte no WhatsApp para liberar seu acesso.</p>
    <button class="btn ghost" style="width:100%;margin-top:16px" onclick="doLogout()">Sair</button>`;
  $('blocked').style.display = 'flex';
}
let refreshing = false; // refresh em andamento (evita requisições em paralelo)
let lastRefresh = 0;    // instante do último carregamento de dados
async function loadData() {
  DATA = await api('/api/data');
  lastRefresh = Date.now();
  renderAll();
}

// Recarrega os dados da conta do servidor e redesenha a tela.
// Causa do bug: o painel só carregava os dados no login e depois de
// ações feitas dentro dele. Um agendamento feito pela página pública
// caía no banco, mas a tela continuava mostrando o DATA antigo —
// só aparecia depois de sair e entrar de novo. Agora a agenda busca
// os dados de novo sempre que é aberta, quando a janela volta ao
// foco e a cada 30 s enquanto estiver aberta.
async function refreshData() {
  if (!ME || refreshing) return;
  if (Date.now() - lastRefresh < 15000) return; // dados frescos: não busca de novo
  refreshing = true;
  try {
    DATA = await api('/api/data');
    lastRefresh = Date.now();
    renderAll();
  } catch (e) {
    // A conta pode ter sido bloqueada no meio da sessão (o teste
    // venceu): recarrega para mostrar a tela de bloqueio.
    if (e && e.blocked) { location.reload(); return; }
    // Sem sessão ou sem rede: mantém os dados atuais na tela.
  } finally {
    refreshing = false;
  }
}
// Refresh automático "seguro": não roda enquanto o usuário digita
// em algum campo (para não apagar o que ele está escrevendo), nem
// com um modal aberto, nem na aba Ajustes (onde os campos são
// preenchidos a partir dos dados e seriam apagados).
function autoRefresh() {
  if (!DATA || !ME || SECTION === 'ajustes') return;
  if ($('modal').classList.contains('on')) return;
  const el = document.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
  refreshData();
}

// ---------- Navegação ----------
function go(sec) {
  SECTION = sec;
  document.querySelectorAll('aside nav button, .tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.sec === sec));
  document.querySelectorAll('main section').forEach((s) => s.classList.toggle('hidden', s.id !== `sec-${sec}`));
  $('page-title').textContent = { home: 'Início', agenda: 'Agenda', clientes: 'Clientes', servicos: 'Serviços', equipe: 'Equipe', caixa: 'Caixa', relatorios: 'Relatórios', comissao: 'Minha comissão', ajustes: 'Ajustes' }[sec];
  renderAll();
  // Ao abrir a Agenda, busca os dados de novo: agendamentos feitos
  // pela página pública aparecem na hora, sem sair e entrar de novo.
  if (sec === 'agenda') refreshData();
  // Ao abrir os Ajustes, carrega a lista de assinaturas (só o admin vê).
  if (sec === 'ajustes') loadAdminAccounts();
}

// ---------- Indicativo de rolagem lateral nas tabelas ----------
// Mostra o degradê e o aviso "Arraste para o lado" só quando a tabela
// realmente transborda; o degradê some quando chega ao fim da rolagem.
function markScrollables() {
  document.querySelectorAll('.scrollwrap').forEach((w) => {
    const sc = w.querySelector('.scroller');
    if (!sc) return;
    if (!sc.dataset.scrollInit) {
      sc.dataset.scrollInit = '1';
      sc.addEventListener('scroll', markScrollables, { passive: true });
    }
    const over = sc.scrollWidth > sc.clientWidth + 4;
    w.classList.toggle('overflows', over);
    w.classList.toggle('at-end', sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 4);
  });
}
window.addEventListener('resize', markScrollables);

// Agenda sempre atualizada: recarrega a cada 30 s enquanto a aba
// Agenda estiver aberta e visível, e sempre que a janela voltar
// ao foco ou ficar visível de novo (ex.: o dono volta do WhatsApp
// ou da página de agendamento). O autoRefresh() protege digitação,
// modal aberto e a aba Ajustes.
setInterval(() => { if (SECTION === 'agenda' && document.visibilityState === 'visible') autoRefresh(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) autoRefresh(); });
window.addEventListener('focus', autoRefresh);

// ---------- Link de agendamento ----------
function bookingUrl() { return `${location.origin}/agendar/${DATA.account.slug}`; }
function linkBlockHTML() {
  return `<h3>Link de agendamento</h3>
    <p class="muted">Compartilhe com seus clientes e nas redes sociais. O cliente abre <b>somente</b> a página de agendamento da sua barbearia — e o agendamento dele aparece aqui, no seu painel.</p>
    <code>${esc(bookingUrl())}</code>
    <div class="row">
      <button class="btn gold" onclick="copyLink()">Copiar link</button>
      <button class="btn" onclick="shareLink()">Compartilhar</button>
      <button class="btn ghost" onclick="window.open(bookingUrl(), '_blank')">Abrir página do cliente</button>
    </div>`;
}
async function copyLink() {
  const url = bookingUrl();
  try { await navigator.clipboard.writeText(url); alert('Link copiado!'); }
  catch (e) { prompt('Copie o link:', url); }
}
async function shareLink() {
  const url = bookingUrl();
  const text = `Agende seu horário na ${DATA.account.name}: ${url}`;
  if (navigator.share) { try { await navigator.share({ title: DATA.account.name, text, url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const wa = `https://wa.me/?text=${encodeURIComponent(text)}`;
  openShareSheet(url, text, wa);
}
function openShareSheet(url, text, wa) {
  $('modal-box').innerHTML = `<h2>Compartilhar link</h2>
    <div class="grid" style="margin-top:12px">
      <a class="btn" style="text-align:center;text-decoration:none" target="_blank" href="${wa}">WhatsApp</a>
      <a class="btn ghost" style="text-align:center;text-decoration:none" target="_blank" href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}">Facebook</a>
      <a class="btn ghost" style="text-align:center;text-decoration:none" target="_blank" href="https://www.instagram.com/">Instagram (cole o link na bio ou no story)</a>
      <button class="btn ghost" onclick="copyLink();closeModal()">Copiar link</button>
      <button class="btn danger" onclick="closeModal()">Fechar</button>
    </div>`;
  $('modal').classList.add('on');
}
function closeModal() { $('modal').classList.remove('on'); }
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

// ---------- WhatsApp ----------
function waNumber(phone) { const d = String(phone || '').replace(/\D/g, ''); return d.length >= 10 ? `55${d}` : d; }
function waConfirm(a) {
  const msg = `Olá, ${a.client_name}! Confirmando seu horário na ${DATA.account.name}: ${a.service_name} no dia ${fmtDate(a.date)} às ${a.time}${a.barber_name ? ` com ${a.barber_name}` : ''}. Pode confirmar?`;
  window.open(`https://wa.me/${waNumber(a.client_phone)}?text=${encodeURIComponent(msg)}`, '_blank');
}
function waRemind(a) {
  const msg = `Olá, ${a.client_name}! Lembrete do seu horário na ${DATA.account.name}: ${a.service_name} hoje (${fmtDate(a.date)}) às ${a.time}${a.barber_name ? ` com ${a.barber_name}` : ''}. Te esperamos!`;
  window.open(`https://wa.me/${waNumber(a.client_phone)}?text=${encodeURIComponent(msg)}`, '_blank');
}

// ---------- Render ----------
function statusBadge(s) { return `<span class="badge b-${s}">${s}</span>`; }
function apptActions(a) {
  return `<div class="row">
    ${a.status === 'agendado' ? `<button class="btn sm" onclick="setStatus(${a.id},'confirmado')">Confirmar</button>` : ''}
    ${a.status === 'confirmado' ? `<button class="btn sm gold" onclick="setStatus(${a.id},'concluído')">Concluir</button>` : ''}
    ${['agendado', 'confirmado'].includes(a.status) ? `<button class="btn sm ghost" onclick="setStatus(${a.id},'faltou')">Faltou</button>
    <button class="btn sm danger" onclick="setStatus(${a.id},'cancelado')">Cancelar</button>` : ''}
    <button class="btn sm" onclick="openApptItems(${a.id})">Itens</button>
    <button class="btn sm ghost" onclick='waConfirm(${JSON.stringify(a).replace(/'/g, '&#39;')})'>Confirmar no WhatsApp</button>
    <button class="btn sm ghost" onclick='waRemind(${JSON.stringify(a).replace(/'/g, '&#39;')})'>Lembrete no WhatsApp</button>
  </div>`;
}
function apptTable(list) {
  if (!list.length) return '<p class="muted">Nenhum agendamento.</p>';
  return `<table><thead><tr><th>Data</th><th>Hora</th><th>Cliente</th><th>Serviço</th><th>Barbeiro</th><th>Total</th><th>Status</th><th>Ações</th></tr></thead><tbody>${
    list.map((a) => `<tr><td>${fmtDate(a.date)}</td><td>${a.time}</td><td>${esc(a.client_name)}<br><span class="muted">${esc(a.client_phone)}</span></td><td>${esc(a.service_name)}<br><span class="muted">${BRL(a.service_price)}</span></td><td>${esc(a.barber_name || '—')}</td><td>${BRL(apptTotal(a))}${(a.items && a.items.length) ? `<br><span class="muted">+ ${a.items.length} ${a.items.length > 1 ? 'itens' : 'item'}</span>` : ''}</td><td>${statusBadge(a.status)}</td><td>${apptActions(a)}</td></tr>`).join('')
  }</tbody></table>`;
}
function renderAll() {
  if (!DATA) return;
  const a = DATA.account;
  $('brand-box').innerHTML = a.logo ? `<img class="logoimg" src="${a.logo}" alt="Logomarca">` : `<b>${esc(a.name)}</b>`;
  $('link-home').innerHTML = linkBlockHTML();
  $('link-agenda').innerHTML = linkBlockHTML();
  $('link-settings').innerHTML = linkBlockHTML();

  // Aviso do teste grátis no topo do Início (só quem está no teste
  // vê; isento e pago não veem nada). Lembra de assinar com o mesmo
  // e-mail do cadastro, para a liberação ser automática.
  const sub = ME && ME.subscription;
  $('trial-banner').innerHTML = (sub && sub.status === 'teste')
    ? `<div class="trial-banner">Teste grátis: ${sub.days_left} dia${sub.days_left === 1 ? '' : 's'} restante${sub.days_left === 1 ? '' : 's'} — ao assinar, use o mesmo e-mail do cadastro.</div>`
    : '';

  // Início
  const today = todayStr();
  const todays = DATA.appointments.filter((x) => x.date === today && !['cancelado', 'faltou'].includes(x.status));
  const done = DATA.appointments.filter((x) => x.status === 'concluído');
  const monthRev = DATA.transactions.filter((t) => t.type === 'income' && t.date.startsWith(today.slice(0, 7))).reduce((s, t) => s + t.amount, 0);
  $('stats').innerHTML = `
    <div class="card stat"><b>${todays.length}</b><span>Agendamentos hoje</span></div>
    <div class="card stat"><b>${DATA.appointments.filter((x) => x.status === 'agendado' || x.status === 'confirmado').length}</b><span>Aguardando atendimento</span></div>
    <div class="card stat"><b>${BRL(monthRev)}</b><span>Entradas no mês</span></div>
    <div class="card stat"><b>${DATA.clients.length}</b><span>Clientes</span></div>`;
  $('today-list').innerHTML = apptTable(todays.sort((x, y) => x.time.localeCompare(y.time)));

  // Agenda: nome e telefone digitados; o datalist sugere os clientes
  // já cadastrados e, ao escolher um nome, o telefone completa sozinho.
  $('ap-clients-name').innerHTML = DATA.clients.map((c) => `<option value="${esc(c.name)}" label="${esc(c.phone || '')}"></option>`).join('');
  $('ap-clients-phone').innerHTML = DATA.clients.filter((c) => c.phone).map((c) => `<option value="${esc(c.phone)}" label="${esc(c.name)}"></option>`).join('');
  $('ap-service').innerHTML = DATA.services.filter((s) => s.active && (s.type || 'servico') === 'servico').map((s) => `<option value="${s.id}">${esc(s.name)} — ${BRL(s.price)}</option>`).join('');
  $('ap-barber').innerHTML = `<option value="">Sem preferência</option>` + DATA.barbers.filter((b) => b.active).map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
  if (!$('ap-date').value) $('ap-date').value = today;
  const upcoming = DATA.appointments.filter((x) => x.date >= today).sort((x, y) => (x.date + x.time).localeCompare(y.date + y.time)).slice(0, 50);
  $('agenda-list').innerHTML = apptTable(upcoming);

  // Clientes
  $('clients-list').innerHTML = DATA.clients.length ? `<table><thead><tr><th>Nome</th><th>Celular</th><th></th></tr></thead><tbody>${
    DATA.clients.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.phone)}</td><td><button class="btn sm danger" onclick="delItem('clients',${c.id})">Excluir</button></td></tr>`).join('')
  }</tbody></table>` : '<p class="muted">Nenhum cliente ainda. Clientes que agendam pelo link aparecem aqui automaticamente.</p>';

  // Serviços e produtos da tabela de preços: o produto tem comissão
  // própria em % (editável na linha, só o dono vê essa aba); o serviço
  // não tem comissão própria — a comissão do serviço é a % do barbeiro.
  $('services-list').innerHTML = `<table><thead><tr><th>Item</th><th>Tipo</th><th>Preço</th><th>Comissão do produto</th><th>Duração</th><th>Ativo</th><th></th></tr></thead><tbody>${
    DATA.services.map((s) => {
      const isProd = (s.type || 'servico') === 'produto';
      return `<tr><td>${esc(s.name)}</td><td>${isProd ? 'Produto' : 'Serviço'}</td><td>${BRL(s.price)}</td><td>${isProd
        ? `<input type="number" min="0" max="100" step="1" value="${Number(s.commission_pct) || 0}" id="svc-comm-${s.id}" style="width:64px" aria-label="Comissão de ${esc(s.name)} em %"> % <button class="btn sm" onclick="saveServiceCommission(${s.id})">Salvar</button>`
        : '<span class="muted">—</span>'}</td><td>${isProd ? '<span class="muted">—</span>' : `${s.duration_min} min`}</td><td>${s.active ? 'Sim' : 'Não'}</td><td><button class="btn sm danger" onclick="delItem('services',${s.id})">Excluir</button></td></tr>`;
    }).join('')
  }</tbody></table>`;

  // Equipe: cada barbeiro pode ter um acesso exclusivo (só agenda e
  // comissão dele). O dono cria o acesso, troca a senha ou remove.
  // A foto do barbeiro aparece em círculo grande e visível, com
  // botão para trocar e remover — ela aparece para o cliente na
  // escolha do barbeiro, na página de agendamento.
  $('team-list').innerHTML = DATA.barbers.length ? `<table><thead><tr><th>Foto</th><th>Barbeiro</th><th>Comissão</th><th>Acesso</th><th>Ativo</th><th></th></tr></thead><tbody>${
    DATA.barbers.map((b) => {
      const st = barberPhotoStatus[b.id];
      return `<tr><td><div class="avatar-cell">${barberAvatar(b)}
        <div class="row"><button class="btn sm" onclick="$('bp-${b.id}').click()">Trocar foto</button>${b.photo ? `<button class="btn sm ghost" onclick="removeBarberPhoto(${b.id})">Remover</button>` : ''}</div>
        <input type="file" accept="image/*" id="bp-${b.id}" style="display:none" onchange="previewBarberPhoto(event, ${b.id})">
        <div class="muted" id="bps-${b.id}"${st && st.color ? ` style="color:${st.color}"` : ''}>${st ? esc(st.msg) : ''}</div>
      </div></td><td>${esc(b.name)}</td><td>${b.commission}%</td><td>${b.access_login ? esc(b.access_login) : '<span class="muted">Sem acesso</span>'}</td><td>${b.active ? 'Sim' : 'Não'}</td><td><div class="row">${
      b.access_login
        ? `<button class="btn sm" onclick="openBarberAccess(${b.id}, true)">Trocar senha</button><button class="btn sm ghost" onclick="removeBarberAccess(${b.id})">Remover acesso</button>`
        : `<button class="btn sm" onclick="openBarberAccess(${b.id}, false)">Criar acesso</button>`
    }<button class="btn sm danger" onclick="delItem('barbers',${b.id})">Excluir</button></div></td></tr>`;
    }).join('')
  }</tbody></table>` : '<p class="muted">Nenhum barbeiro cadastrado.</p>';

  // Caixa
  const month = today.slice(0, 7);
  const inc = DATA.transactions.filter((t) => t.type === 'income' && t.date.startsWith(month)).reduce((s, t) => s + t.amount, 0);
  const exp = DATA.transactions.filter((t) => t.type === 'expense' && t.date.startsWith(month)).reduce((s, t) => s + t.amount, 0);
  // Comissão: (serviços × % do barbeiro) + comissão de cada produto
  // vendido. O valor já vem calculado do servidor em cada agendamento.
  const comm = DATA.appointments.filter((x) => x.status === 'concluído' && x.date.startsWith(month) && x.barber_id)
    .reduce((s, x) => s + apptCommission(x), 0);
  // Comissão nomeada por barbeiro, para identificar de quem é cada valor.
  const commByBarber = DATA.barbers.map((b) => {
    const list = DATA.appointments.filter((x) => x.status === 'concluído' && x.date.startsWith(month) && x.barber_id === b.id);
    return { name: b.name, pct: b.commission, count: list.length, value: list.reduce((s, x) => s + apptCommission(x), 0) };
  }).filter((c) => c.count > 0);
  $('cash-summary').innerHTML = `<div class="grid c3">
    <div class="stat"><b>${BRL(inc)}</b><span>Entradas no mês</span></div>
    <div class="stat"><b>${BRL(exp)}</b><span>Saídas no mês</span></div>
    <div class="stat"><b>${BRL(inc - exp)}</b><span>Saldo no mês</span></div>
    <div class="stat"><b>${BRL(comm)}</b><span>Comissões a pagar no mês (serviços + produtos com comissão)</span></div></div>
    <h3 style="margin:14px 0 6px">Comissão por barbeiro — no mês</h3>
    ${commByBarber.length
      ? commByBarber.map((c) => `<p style="margin-bottom:4px">Comissão de ${esc(c.name)} (${c.pct}%): <b>${BRL(c.value)}</b> — ${c.count} atendimento${c.count > 1 ? 's' : ''} concluído${c.count > 1 ? 's' : ''}</p>`).join('')
      : '<p class="muted">Nenhuma comissão no mês.</p>'}`;
  $('tx-list').innerHTML = DATA.transactions.length ? `<table><thead><tr><th>Data</th><th>Descrição</th><th>Tipo</th><th>Valor</th><th></th></tr></thead><tbody>${
    DATA.transactions.map((t) => `<tr><td>${fmtDate(t.date)}</td><td>${esc(t.description)}</td><td>${t.type === 'income' ? 'Entrada' : 'Saída'}</td><td>${BRL(t.amount)}</td><td><button class="btn sm danger" onclick="delItem('transactions',${t.id})">Excluir</button></td></tr>`).join('')
  }</tbody></table>` : '<p class="muted">Nenhum lançamento.</p>';

  // Relatórios
  // Relatórios: o faturamento de um atendimento concluído é o total
  // (serviço base + extras); a comissão é (serviços × % do barbeiro)
  // + a comissão de cada produto vendido.
  const rev = done.reduce((s, x) => s + apptTotal(x), 0);
  const perBarber = DATA.barbers.map((b) => {
    const list = done.filter((x) => x.barber_id === b.id);
    return `<tr><td>${esc(b.name)}</td><td>${list.length}</td><td>${BRL(list.reduce((s, x) => s + apptTotal(x), 0))}</td><td>${BRL(list.reduce((s, x) => s + apptCommission(x), 0))}</td></tr>`;
  }).join('');
  const topSvc = {};
  done.forEach((x) => { topSvc[x.service_name] = (topSvc[x.service_name] || 0) + 1; });
  $('report').innerHTML = `
    <div class="grid c3">
      <div class="stat"><b>${done.length}</b><span>Atendimentos concluídos</span></div>
      <div class="stat"><b>${BRL(rev)}</b><span>Faturamento (concluídos)</span></div>
      <div class="stat"><b>${done.length ? BRL(rev / done.length) : BRL(0)}</b><span>Ticket médio</span></div>
    </div>
    <h3 style="margin:16px 0 8px">Por barbeiro</h3>
    <table><thead><tr><th>Barbeiro</th><th>Atendimentos</th><th>Faturamento</th><th>Comissão do barbeiro</th></tr></thead><tbody>${perBarber || '<tr><td colspan="4" class="muted">Sem dados.</td></tr>'}</tbody></table>
    <h3 style="margin:16px 0 8px">Serviços mais feitos</h3>
    <table><thead><tr><th>Serviço</th><th>Quantidade</th></tr></thead><tbody>${Object.entries(topSvc).sort((a, b) => b[1] - a[1]).map(([n, q]) => `<tr><td>${esc(n)}</td><td>${q}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">Sem dados.</td></tr>'}</tbody></table>`;

  // Minha comissão (visão do barbeiro: só os próprios atendimentos
  // concluídos; a comissão aparece sempre com o nome dele).
  const me = DATA.barbers[0];
  if (me) {
    const myDone = DATA.appointments.filter((x) => x.status === 'concluído');
    const myMonth = myDone.filter((x) => x.date.startsWith(today.slice(0, 7)));
    const commOf = (list) => list.reduce((s, x) => s + apptCommission(x), 0);
    const revOf = (list) => list.reduce((s, x) => s + apptTotal(x), 0);
    $('my-commission').innerHTML = `
      <h2>Comissão de ${esc(me.name)}</h2>
      <p class="muted" style="margin-bottom:14px">Você recebe ${me.commission}% sobre cada serviço concluído e a comissão de cada produto que você vender.</p>
      <div class="grid c3">
        <div class="stat"><b>${myMonth.length}</b><span>Atendimentos concluídos no mês</span></div>
        <div class="stat"><b>${BRL(revOf(myMonth))}</b><span>Faturamento dos seus serviços no mês</span></div>
        <div class="stat"><b>${BRL(commOf(myMonth))}</b><span>Comissão de ${esc(me.name)} no mês</span></div>
        <div class="stat"><b>${BRL(commOf(myDone))}</b><span>Comissão de ${esc(me.name)} no total</span></div>
      </div>
      <h3 style="margin:16px 0 8px">Seus atendimentos concluídos</h3>
      ${myDone.length ? `<div class="scrollwrap"><div class="scroller"><table><thead><tr><th>Data</th><th>Cliente</th><th>Serviço</th><th>Valor</th><th>Comissão de ${esc(me.name)}</th></tr></thead><tbody>${
        myDone.sort((x, y) => (y.date + y.time).localeCompare(x.date + x.time)).map((x) => `<tr><td>${fmtDate(x.date)}</td><td>${esc(x.client_name)}</td><td>${esc(x.service_name)}</td><td>${BRL(apptTotal(x))}</td><td>${BRL(apptCommission(x))}</td></tr>`).join('')
      }</tbody></table></div><div class="swipe-hint">Arraste para o lado →</div></div>` : '<p class="muted">Nenhum atendimento concluído ainda.</p>'}`;
  }

  // Ajustes
  $('st-name').value = a.name;
  $('st-whats').value = a.whatsapp || '';
  $('account-info').textContent = a.login ? `Logado como ${a.login} — link da sua barbearia: ${bookingUrl()}` : '';
  $('logo-preview').innerHTML = a.logo ? `<img class="logoimg" src="${a.logo}" alt="Logomarca atual">` : '';
  logoData = null;
  // Assinaturas (só o admin vê o cartão; a lista vem de loadAdminAccounts).
  renderAdminAccounts();
  markScrollables();
}

// ---------- Ações ----------
async function setStatus(id, status) {
  await api(`/api/appointments/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) });
  await loadData();
}
async function delItem(kind, id) {
  if (!confirm('Excluir este item?')) return;
  try {
    await api(`/api/${kind}/${id}`, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

// ---------- Itens extras do atendimento ----------
// O cliente agenda um serviço só; no atendimento, o barbeiro abre
// "Itens" no agendamento e adiciona serviços ou produtos extras
// (ex.: o cliente agendou o corte e levou uma pomada). O total do
// atendimento já vem calculado do servidor e aparece no modal e na
// lista da agenda. O barbeiro só vê/adiciona itens nos próprios
// agendamentos; o dono, em qualquer um.
let editingApptId = null;
function openApptItems(id) {
  const a = (DATA?.appointments || []).find((x) => x.id === id);
  if (!a) return;
  editingApptId = id;
  renderApptItemsModal(a);
}
function renderApptItemsModal(a) {
  const blocked = ['cancelado', 'faltou'].includes(a.status);
  const items = a.items || [];
  // Comissão por item: serviço usa a % do barbeiro; produto mostra a
  // % dele e o valor que o barbeiro ganha naquela venda.
  const itemComm = (it) => it.type === 'produto'
    ? `${Number(it.commission_pct) || 0}% — ${BRL(Number(it.price) * Number(it.quantity) * (Number(it.commission_pct) || 0) / 100)}`
    : '<span class="muted">% do barbeiro</span>';
  $('modal-box').innerHTML = `<h2>Itens do atendimento</h2>
    <p class="muted">${esc(a.client_name)} — ${esc(a.service_name)} — ${fmtDate(a.date)} às ${a.time} ${statusBadge(a.status)}</p>
    <table><thead><tr><th>Item</th><th>Tipo</th><th>Qtd.</th><th>Preço</th><th>Comissão</th><th></th></tr></thead><tbody>
      <tr><td>${esc(a.service_name)}</td><td>Serviço</td><td>1</td><td>${BRL(a.service_price)}</td><td><span class="muted">% do barbeiro</span></td><td><span class="muted">base</span></td></tr>
      ${items.map((it) => `<tr><td>${esc(it.name)}</td><td>${it.type === 'servico' ? 'Serviço' : 'Produto'}</td><td>${it.quantity}</td><td>${BRL(it.price * it.quantity)}</td><td>${itemComm(it)}</td><td>${blocked ? '' : `<button class="btn sm danger" onclick="removeApptItem(${it.id})">Remover</button>`}</td></tr>`).join('')}
    </tbody></table>
    <p style="margin-top:10px"><b>Total do atendimento: ${BRL(apptTotal(a))}</b><br><span class="muted">Comissão do barbeiro neste atendimento: ${BRL(apptCommission(a))}</span></p>
    ${blocked
      ? `<p class="muted">Agendamento ${a.status}: não dá para adicionar itens.</p><div class="row" style="margin-top:14px"><button class="btn ghost" onclick="closeModal()">Fechar</button></div>`
      : `<h3 style="margin-top:14px">Adicionar item</h3>
    <form onsubmit="addApptItem(event)">
      <label>Item da tabela de preços (opcional)</label>
      <select id="ai-source" onchange="fillApptItemFromService()">
        <option value="">Avulso — digitar nome e preço</option>
        ${DATA.services.filter((s) => s.active).map((s) => `<option value="${s.id}">${esc(s.name)} — ${BRL(s.price)}${(s.type || 'servico') === 'produto' ? ' (Produto)' : ''}</option>`).join('')}
      </select>
      <div class="grid c2" style="margin-top:8px">
        <div><label>Tipo</label><select id="ai-type" onchange="toggleApptItemCommission()"><option value="servico">Serviço</option><option value="produto">Produto</option></select></div>
        <div><label>Quantidade</label><input id="ai-qty" type="number" min="1" step="1" value="1" required></div>
      </div>
      <label>Nome do item</label><input id="ai-name" required placeholder="Ex.: Pigmentação, Pomada modeladora">
      <label>Preço (R$)</label><input id="ai-price" type="number" min="0" step="0.01" required placeholder="0,00">
      <div id="ai-comm-wrap" style="display:none"><label>Comissão do produto (%) — o barbeiro ganha essa % sobre a venda</label><input id="ai-comm" type="number" min="0" max="100" step="1" value="0"></div>
      <div class="row" style="margin-top:14px"><button class="btn">Adicionar</button><button type="button" class="btn ghost" onclick="closeModal()">Fechar</button></div>
    </form>`}`;
  $('modal').classList.add('on');
}
// O campo de comissão só aparece para produto: serviço extra usa a
// % do barbeiro e não tem comissão própria.
function toggleApptItemCommission() {
  const wrap = $('ai-comm-wrap');
  if (wrap) wrap.style.display = $('ai-type').value === 'produto' ? '' : 'none';
}
// Escolher um item da tabela preenche nome, preço e tipo; o barbeiro
// pode ajustar o preço na hora se precisar (ex.: desconto). Produto da
// tabela já traz a comissão % cadastrada — também ajustável na hora.
// O barbeiro logado não recebe a tabela (visão restrita), então para
// ele só existe a opção avulsa, com a comissão começando em 0%.
function fillApptItemFromService() {
  const id = Number($('ai-source').value);
  if (!id) { $('ai-comm').value = 0; toggleApptItemCommission(); return; }
  const s = (DATA?.services || []).find((x) => x.id === id);
  if (!s) return;
  $('ai-name').value = s.name;
  $('ai-price').value = s.price;
  $('ai-type').value = (s.type || 'servico') === 'produto' ? 'produto' : 'servico';
  if (s.type === 'produto') $('ai-comm').value = Number(s.commission_pct) || 0;
  toggleApptItemCommission();
}
async function addApptItem(e) {
  e.preventDefault();
  const id = editingApptId;
  try {
    await api(`/api/appointments/${id}/items`, { method: 'POST', body: JSON.stringify({
      type: $('ai-type').value,
      name: $('ai-name').value.trim(),
      price: Number($('ai-price').value),
      quantity: Number($('ai-qty').value),
      commission_pct: $('ai-type').value === 'produto' ? Number($('ai-comm').value || 0) : 0,
    }) });
    await loadData();
    const a = (DATA?.appointments || []).find((x) => x.id === id);
    if (a) renderApptItemsModal(a);
  } catch (err) { alert(err.message); }
}
async function removeApptItem(itemId) {
  if (!confirm('Remover este item?')) return;
  const id = editingApptId;
  try {
    await api(`/api/appointments/${id}/items/${itemId}`, { method: 'DELETE' });
    await loadData();
    const a = (DATA?.appointments || []).find((x) => x.id === id);
    if (a) renderApptItemsModal(a);
  } catch (err) { alert(err.message); }
}
// ---------- Acesso exclusivo do barbeiro (só o dono gerencia) ----------
function openBarberAccess(id, hasLogin) {
  const b = (DATA?.barbers || []).find((x) => x.id === id);
  if (!b) return;
  $('modal-box').innerHTML = `<h2>${hasLogin ? 'Trocar senha' : 'Criar acesso'} — ${esc(b.name)}</h2>
    <p class="muted" style="margin:8px 0">Esse acesso só permite ver a agenda e a comissão de ${esc(b.name)}. Não dá acesso a clientes, caixa, relatórios nem ajustes.</p>
    <form onsubmit="saveBarberAccess(event, ${b.id}, ${hasLogin})">
      ${hasLogin
        ? `<p><b>Login:</b> ${esc(b.access_login || '')}</p>`
        : `<label>E-mail ou celular (será o login do barbeiro)</label><input id="ba-login" required placeholder="voce@email.com ou (11) 99999-9999" autocomplete="off">`}
      <label>${hasLogin ? 'Nova senha (mín. 6 caracteres)' : 'Senha (mín. 6 caracteres)'}</label>
      <input id="ba-pass" type="password" required minlength="6" placeholder="Crie uma senha" autocomplete="new-password">
      <div class="row" style="margin-top:14px"><button class="btn">${hasLogin ? 'Trocar senha' : 'Criar acesso'}</button><button type="button" class="btn ghost" onclick="closeModal()">Cancelar</button></div>
    </form>`;
  $('modal').classList.add('on');
}
async function saveBarberAccess(e, id, hasLogin) {
  e.preventDefault();
  try {
    if (hasLogin) {
      await api(`/api/barbers/${id}/login`, { method: 'PUT', body: JSON.stringify({ password: $('ba-pass').value }) });
      alert('Senha do acesso alterada!');
    } else {
      await api(`/api/barbers/${id}/login`, { method: 'POST', body: JSON.stringify({ login: $('ba-login').value, password: $('ba-pass').value }) });
      alert('Acesso criado! O barbeiro já pode entrar com esse login e senha.');
    }
    closeModal();
    await loadData();
  } catch (err) { alert(err.message); }
}
async function removeBarberAccess(id) {
  const b = (DATA?.barbers || []).find((x) => x.id === id);
  if (!b || !confirm(`Remover o acesso de ${b.name}? Ele não vai mais conseguir entrar.`)) return;
  try {
    await api(`/api/barbers/${id}/login`, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}
function fillApPhone() {
  const name = $('ap-client-name').value.trim().toLowerCase();
  if (!name) return;
  const c = (DATA?.clients || []).find((x) => x.name.toLowerCase() === name);
  if (c && c.phone && !$('ap-client-phone').value) $('ap-client-phone').value = c.phone;
}
async function createAppointment(e) {
  e.preventDefault();
  try {
    await api('/api/appointments', { method: 'POST', body: JSON.stringify({
      client_name: $('ap-client-name').value.trim(),
      client_phone: $('ap-client-phone').value.replace(/\D/g, ''),
      service_id: Number($('ap-service').value),
      barber_id: $('ap-barber').value ? Number($('ap-barber').value) : null,
      date: $('ap-date').value, time: $('ap-time').value, notes: $('ap-notes').value,
    }) });
    $('ap-client-name').value = ''; $('ap-client-phone').value = ''; $('ap-notes').value = '';
    await loadData();
  } catch (err) { alert(err.message); }
}
async function createClient(e) {
  e.preventDefault();
  try {
    await api('/api/clients', { method: 'POST', body: JSON.stringify({ name: $('cl-name').value, phone: $('cl-phone').value.replace(/\D/g, '') }) });
    $('cl-name').value = ''; $('cl-phone').value = '';
    await loadData();
  } catch (err) { alert(err.message); }
}
async function createService(e) {
  e.preventDefault();
  const type = $('sv-type').value;
  try {
    await api('/api/services', { method: 'POST', body: JSON.stringify({
      name: $('sv-name').value,
      price: Number($('sv-price').value),
      duration_min: type === 'produto' ? 0 : Number($('sv-dur').value),
      type,
      commission_pct: type === 'produto' ? Number($('sv-comm').value || 0) : 0,
      active: 1,
    }) });
    $('sv-name').value = ''; $('sv-price').value = ''; $('sv-dur').value = 30; $('sv-comm').value = 0;
    await loadData();
  } catch (err) { alert(err.message); }
}
// No formulário de Serviços: produto não tem duração e tem comissão
// própria em %; serviço tem duração e usa a % do barbeiro.
function toggleServiceForm() {
  const isProd = $('sv-type').value === 'produto';
  $('sv-dur-wrap').style.display = isProd ? 'none' : '';
  $('sv-comm-wrap').style.display = isProd ? '' : 'none';
}
// Edição da comissão do produto na tabela de preços (só o dono vê
// essa aba). Envia todos os campos do item: o servidor mescla com o
// que já existe, mas o corpo completo evita apagar qualquer campo.
async function saveServiceCommission(id) {
  const s = (DATA?.services || []).find((x) => x.id === id);
  if (!s) return;
  const cp = Number($(`svc-comm-${id}`).value);
  if (!Number.isFinite(cp) || cp < 0 || cp > 100) return alert('Comissão inválida: use um valor de 0 a 100%.');
  try {
    await api(`/api/services/${id}`, { method: 'PUT', body: JSON.stringify({
      name: s.name, price: s.price, duration_min: s.duration_min, type: s.type, commission_pct: cp, active: s.active,
    }) });
    await loadData();
  } catch (err) { alert(err.message); }
}
async function createBarber(e) {
  e.preventDefault();
  try {
    await api('/api/barbers', { method: 'POST', body: JSON.stringify({ name: $('bb-name').value, commission: Number($('bb-comm').value), active: 1 }) });
    $('bb-name').value = ''; $('bb-comm').value = 40;
    await loadData();
  } catch (err) { alert(err.message); }
}
async function createTx(e) {
  e.preventDefault();
  try {
    await api('/api/transactions', { method: 'POST', body: JSON.stringify({ type: $('tx-type').value, date: $('tx-date').value, description: $('tx-desc').value, amount: Number($('tx-amount').value), category: '' }) });
    $('tx-desc').value = ''; $('tx-amount').value = '';
    await loadData();
  } catch (err) { alert(err.message); }
}
function previewLogo(e) {
  const f = e.target.files[0];
  const status = $('logo-status');
  const setStatus = (msg, color) => { if (status) { status.textContent = msg; status.style.color = color || ''; } };
  if (!f) return;
  if (!f.type || !f.type.startsWith('image/')) { setStatus('Escolha um arquivo de imagem.', 'red'); e.target.value = ''; return; }
  setStatus('Carregando logomarca…');
  const r = new FileReader();
  r.onerror = () => setStatus('Não consegui ler essa imagem. Tente outra.', 'red');
  r.onload = () => {
    const img = new Image();
    img.onerror = () => setStatus('Não consegui abrir essa imagem. Tente outra.', 'red');
    img.onload = async () => {
      try {
        // Foto de celular é grande demais para enviar como está (2–5 MB):
        // reduz para no máximo 512px e comprime, para o envio sempre caber.
        const MAX = 512;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        const isPng = f.type === 'image/png'; // PNG mantém a transparência
        const dataUrl = cv.toDataURL(isPng ? 'image/png' : 'image/jpeg', 0.85);
        logoData = dataUrl;
        $('logo-preview').innerHTML = `<img class="logoimg" src="${dataUrl}" alt="Prévia">`;
        // Envia na hora: não espera o botão "Salvar dados".
        setStatus('Enviando logomarca…');
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ logo: dataUrl }) });
        logoData = null;
        if (DATA) {
          DATA.account.logo = dataUrl;
          $('brand-box').innerHTML = `<img class="logoimg" src="${dataUrl}" alt="Logomarca">`;
          $('logo-preview').innerHTML = `<img class="logoimg" src="${dataUrl}" alt="Logomarca atual">`;
        }
        setStatus('Logomarca salva! Ela já aparece no app e na página de agendamento.', 'green');
      } catch (err) {
        setStatus('Não consegui salvar a logomarca: ' + err.message, 'red');
      } finally {
        e.target.value = ''; // permite escolher o mesmo arquivo de novo
      }
    };
    img.src = r.result;
  };
  r.readAsDataURL(f);
}
async function saveSettings(e) {
  e.preventDefault();
  try {
    const body = { name: $('st-name').value, whatsapp: $('st-whats').value.replace(/\D/g, '') };
    if (logoData) body.logo = logoData;
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
    alert('Dados salvos!');
    await loadData();
  } catch (err) { alert(err.message); }
}
// Foto do barbeiro: mesmo padrão da logomarca — valida que é imagem,
// reduz para no máximo 256px (a foto aparece grande, em círculo, mas
// o arquivo enviado é pequeno) e envia na hora, sem depender de outro
// botão salvar. A mensagem de status fica na linha do barbeiro.
function previewBarberPhoto(e, barberId) {
  const f = e.target.files[0];
  const status = $(`bps-${barberId}`);
  const setStatus = (msg, color) => {
    barberPhotoStatus[barberId] = { msg, color: color || '' };
    if (status) { status.textContent = msg; status.style.color = color || ''; }
  };
  if (!f) return;
  if (!f.type || !f.type.startsWith('image/')) { setStatus('Escolha um arquivo de imagem.', 'red'); e.target.value = ''; return; }
  setStatus('Carregando foto…');
  const r = new FileReader();
  r.onerror = () => setStatus('Não consegui ler essa imagem. Tente outra.', 'red');
  r.onload = () => {
    const img = new Image();
    img.onerror = () => setStatus('Não consegui abrir essa imagem. Tente outra.', 'red');
    img.onload = async () => {
      try {
        // Foto de celular é grande demais para enviar como está (2–5 MB):
        // reduz para no máximo 256px e comprime, para o envio sempre caber.
        const MAX = 256;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        const isPng = f.type === 'image/png'; // PNG mantém a transparência
        const dataUrl = cv.toDataURL(isPng ? 'image/png' : 'image/jpeg', 0.85);
        setStatus('Enviando foto…');
        await api(`/api/barbers/${barberId}/photo`, { method: 'PUT', body: JSON.stringify({ photo: dataUrl }) });
        const b = (DATA?.barbers || []).find((x) => x.id === barberId);
        if (b) b.photo = dataUrl;
        setStatus('Foto salva! Ela já aparece na página de agendamento.', 'green');
        renderAll();
      } catch (err) {
        setStatus('Não consegui salvar a foto: ' + err.message, 'red');
      } finally {
        e.target.value = ''; // permite escolher o mesmo arquivo de novo
      }
    };
    img.src = r.result;
  };
  r.readAsDataURL(f);
}
async function removeBarberPhoto(id) {
  if (!confirm('Remover a foto deste barbeiro?')) return;
  try {
    await api(`/api/barbers/${id}/photo`, { method: 'PUT', body: JSON.stringify({ photo: '' }) });
    const b = (DATA?.barbers || []).find((x) => x.id === id);
    if (b) b.photo = '';
    barberPhotoStatus[id] = { msg: 'Foto removida.', color: '' };
    renderAll();
  } catch (err) { alert(err.message); }
}
async function changePassword(e) {
  e.preventDefault();
  try {
    await api('/api/auth/password', { method: 'PUT', body: JSON.stringify({ current: $('pw-cur').value, next: $('pw-new').value }) });
    alert('Senha alterada!');
    $('pw-cur').value = ''; $('pw-new').value = '';
  } catch (err) { alert(err.message); }
}

// ---------- Assinaturas (só o admin) ----------
// Lista todas as contas do app com o status da assinatura; o admin
// libera quem pagou (+30 dias) ou marca uma conta como isenta. A
// lista carrega ao abrir os Ajustes e depois de cada ação — o
// refresh automático não roda nos Ajustes, então nada apaga a lista.
let ADMIN_ACCOUNTS = null;
function subLabel(a) {
  const s = a.subscription || {};
  if (s.status === 'isento') return 'Isenta';
  if (s.status === 'pago') return `Pago até ${fmtDate(String(s.paid_until || '').slice(0, 10))}`;
  if (s.status === 'teste') return `Em teste até ${fmtDate(String(s.trial_ends_at || '').slice(0, 10))}`;
  return 'Bloqueado';
}
function renderAdminAccounts() {
  const card = $('admin-subs-card');
  if (!card) return;
  const isAdmin = ME && ME.account && ME.account.is_admin;
  card.style.display = isAdmin ? '' : 'none';
  if (!isAdmin) return;
  const list = ADMIN_ACCOUNTS;
  $('admin-subs-list').innerHTML = list === null
    ? '<p class="muted">Carregando assinaturas…</p>'
    : list.length ? `<table><thead><tr><th>Barbearia</th><th>Contato</th><th>Status</th><th>Ações</th></tr></thead><tbody>${
      list.map((a) => `<tr><td>${esc(a.name)}${a.is_admin ? ' <span class="muted">(admin)</span>' : ''}</td><td>${esc(a.login)}${a.whatsapp ? `<br><span class="muted">${esc(a.whatsapp)}</span>` : ''}</td><td>${subLabel(a)}</td><td><div class="row">
        <button class="btn sm" onclick="adminExtend(${a.id})">Liberar +30 dias</button>
        ${a.is_exempt
          ? (a.id === ME.account.id ? '' : `<button class="btn sm ghost" onclick="adminExempt(${a.id}, false)">Remover isenção</button>`)
          : `<button class="btn sm ghost" onclick="adminExempt(${a.id}, true)">Marcar como isento</button>`}
      </div></td></tr>`).join('')
    }</tbody></table>` : '<p class="muted">Nenhuma conta.</p>';
  markScrollables();
}
async function loadAdminAccounts() {
  if (!ME || !ME.account || !ME.account.is_admin) return;
  try {
    const j = await api('/api/admin/accounts');
    ADMIN_ACCOUNTS = j.accounts || [];
  } catch (e) {
    ADMIN_ACCOUNTS = [];
  }
  renderAdminAccounts();
  loadAdminWebhooks();
}
async function adminExtend(id) {
  if (!confirm('Liberar o acesso desta conta por mais 30 dias?')) return;
  try {
    const j = await api(`/api/admin/accounts/${id}/extend`, { method: 'POST', body: JSON.stringify({ days: 30 }) });
    alert(`Acesso liberado até ${fmtDate(String(j.paid_until).slice(0, 10))}.`);
    await loadAdminAccounts();
  } catch (err) { alert(err.message); }
}
async function adminExempt(id, exempt) {
  if (!confirm(exempt ? 'Marcar esta conta como isenta (nunca bloqueia)?' : 'Remover a isenção desta conta?')) return;
  try {
    await api(`/api/admin/accounts/${id}/exempt`, { method: 'POST', body: JSON.stringify({ exempt }) });
    await loadAdminAccounts();
  } catch (err) { alert(err.message); }
}

// ---------- Avisos de pagamento da Kiwify (só o admin) ----------
// Pagamentos aprovados sem conta encontrada e reembolsos,
// chargebacks e cancelamentos para revisar. Carrega junto com a
// lista de assinaturas; o resto dos avisos (ex.: pix gerado) não
// aparece aqui porque não precisa de ação.
let ADMIN_WEBHOOKS = null;
function webhookLabel(w) {
  if (w.action === 'unmatched') return 'Pagamento sem conta encontrada';
  if (w.event_type === 'order_refunded') return 'Reembolso — revisar';
  if (w.event_type === 'chargeback') return 'Chargeback — revisar';
  if (w.event_type === 'subscription_canceled') return 'Assinatura cancelada — revisar';
  return w.event_type;
}
function renderAdminWebhooks() {
  const el = $('admin-webhook-list');
  if (!el) return;
  const list = (ADMIN_WEBHOOKS || []).filter((w) => w.action === 'unmatched' || w.action === 'flagged');
  el.innerHTML = list.length ? `<table><thead><tr><th>Data</th><th>Aviso</th><th>Comprador</th><th>Pedido</th></tr></thead><tbody>${
    list.map((w) => `<tr><td>${esc(String(w.created_at || '').slice(0, 10))}</td><td>${esc(webhookLabel(w))}${w.account_name ? `<br><span class="muted">${esc(w.account_name)}</span>` : ''}</td><td>${esc(w.customer_name || '')}${w.customer_email ? `<br>${esc(w.customer_email)}` : ''}${w.customer_phone ? `<br>${esc(w.customer_phone)}` : ''}</td><td class="muted">${esc(String(w.order_id || w.subscription_id || '').slice(0, 8))}</td></tr>`).join('')
  }</tbody></table>` : '<p class="muted">Nenhum aviso pendente.</p>';
  markScrollables();
}
async function loadAdminWebhooks() {
  if (!ME || !ME.account || !ME.account.is_admin) return;
  try {
    const j = await api('/api/admin/webhook-events');
    ADMIN_WEBHOOKS = j.events || [];
  } catch (e) {
    ADMIN_WEBHOOKS = [];
  }
  renderAdminWebhooks();
}

// ---------- Início ----------
(async () => {
  try { await enter(); } catch (e) { showSales(); /* sem sessão: fica na página de vendas */ }
  const d = $('tx-date'); if (d) d.value = todayStr();
})();
