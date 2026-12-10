// Página pública de agendamento: /agendar/<slug>
// Mostra SOMENTE a barbearia do slug. Sem login, sem painel.
const slug = location.pathname.split('/').filter(Boolean).pop();
const $ = (id) => document.getElementById(id);
const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Iniciais do nome (para o círculo quando o barbeiro não tem foto).
const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

let SHOP = null;
let selService = null, selBarber = null, selDate = null, selTime = null;

function err(msg) { const e = $('bk-err'); e.textContent = msg; e.style.display = 'block'; }
function clearErr() { $('bk-err').style.display = 'none'; }

function nextDays() {
  const out = [];
  const d = new Date();
  while (out.length < 14) {
    if (d.getDay() !== 0) {
      out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    }
    d.setDate(d.getDate() + 1);
  }
  return out;
}
function dayLabel(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const wd = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'][dt.getDay()];
  return `${wd} ${d}/${m}`;
}

async function loadShop() {
  const r = await fetch(`/api/public/${slug}`);
  if (!r.ok) { err('Link de agendamento inválido ou barbearia não encontrada.'); $('bk-form').style.display = 'none'; return; }
  SHOP = await r.json();
  // Conta bloqueada (teste acabou e não pagou): o cliente vê só o
  // aviso, sem o formulário de agendamento. "Meus agendamentos"
  // continua funcionando, para o cliente poder desmarcar.
  if (SHOP.blocked) {
    $('shop-head').innerHTML = `
      ${SHOP.logo ? `<img class="logoimg" src="${SHOP.logo}" alt="Logomarca">` : ''}
      <h1>${esc(SHOP.name)}</h1>`;
    $('bk-form').style.display = 'none';
    err('Agendamentos indisponíveis no momento.');
    return;
  }
  $('shop-head').innerHTML = `
    ${SHOP.logo ? `<img class="logoimg" src="${SHOP.logo}" alt="Logomarca">` : ''}
    <h1>${esc(SHOP.name)}</h1>
    <p class="muted">Escolha o serviço, o dia e o horário.</p>`;
  $('svc-list').innerHTML = SHOP.services.map((s) => `
    <button type="button" class="pill" data-svc="${s.id}" onclick="pickService(${s.id})">${esc(s.name)} — ${BRL(s.price)}</button>`).join('')
    || '<p class="muted">Nenhum serviço disponível no momento.</p>';
  // A foto do barbeiro aparece grande e visível (círculo de 72px) ao
  // lado do nome; sem foto, um círculo com as iniciais. "Sem
  // preferência" continua sem foto.
  $('barber-list').innerHTML = `<button type="button" class="pill sel" data-bb="" onclick="pickBarber(null)">Sem preferência</button>` +
    SHOP.barbers.map((b) => `<button type="button" class="pill bb" data-bb="${b.id}" onclick="pickBarber(${b.id})">${b.photo ? `<img class="avatar lg" src="${b.photo}" alt="Foto de ${esc(b.name)}">` : `<span class="avatar lg" aria-hidden="true">${esc(initials(b.name))}</span>`}<span>${esc(b.name)}</span></button>`).join('');
  const days = nextDays();
  selDate = days[0];
  $('day-list').innerHTML = days.map((d, i) => `<button type="button" class="daybtn${i === 0 ? ' sel' : ''}" data-day="${d}" onclick="pickDay('${d}')">${dayLabel(d)}</button>`).join('');
  if (SHOP.services.length) pickService(SHOP.services[0].id);
  await loadSlots();
}
function pickService(id) {
  selService = id;
  document.querySelectorAll('[data-svc]').forEach((b) => b.classList.toggle('sel', Number(b.dataset.svc) === id));
}
function pickBarber(id) {
  selBarber = id;
  document.querySelectorAll('[data-bb]').forEach((b) => b.classList.toggle('sel', (b.dataset.bb === '' ? null : Number(b.dataset.bb)) === id));
  loadSlots();
}
function pickDay(d) {
  selDate = d;
  document.querySelectorAll('[data-day]').forEach((b) => b.classList.toggle('sel', b.dataset.day === d));
  loadSlots();
}
async function loadSlots() {
  if (!selDate) return;
  const q = new URLSearchParams({ date: selDate });
  if (selBarber) q.set('barber_id', selBarber);
  const r = await fetch(`/api/public/${slug}/slots?${q}`);
  const j = await r.json();
  selTime = null;
  $('slot-list').innerHTML = (j.slots || []).map((s) => `
    <button type="button" class="slot ${s.free ? 'free' : 'busy'}" ${s.free ? `onclick="pickTime('${s.time}', this)"` : 'disabled'}>${s.time}</button>`).join('')
    || '<p class="muted">Sem horários neste dia.</p>';
}
function pickTime(t, el) {
  selTime = t;
  document.querySelectorAll('.slot').forEach((b) => b.classList.remove('sel'));
  el.classList.add('sel');
}
async function book() {
  clearErr();
  if (!selService) return err('Escolha um serviço.');
  if (!selDate || !selTime) return err('Escolha o dia e o horário.');
  const name = $('bk-name').value.trim();
  const phone = $('bk-phone').value.replace(/\D/g, '');
  if (!name) return err('Informe seu nome.');
  if (phone.length < 10 || phone.length > 13) return err('Informe um celular válido com DDD.');
  const r = await fetch(`/api/public/${slug}/book`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: name, phone, service_id: selService, barber_id: selBarber, date: selDate, time: selTime }),
  });
  const j = await r.json();
  if (!r.ok) { err(j.error || 'Não foi possível agendar.'); if (r.status === 409) loadSlots(); return; }
  const [y, m, d] = j.date.split('-');
  $('bk-summary').innerHTML = `<b>${esc(j.service)}</b><br>${esc(j.barbershop)}<br>Dia ${d}/${m}/${y} às ${j.time}`;
  const waNum = j.whatsapp ? `55${String(j.whatsapp).replace(/\D/g, '')}` : '';
  const msg = `Olá! Acabei de agendar ${j.service} na ${j.barbershop} para o dia ${d}/${m}/${y} às ${j.time}. Sou ${name}.`;
  $('bk-wa').href = waNum ? `https://wa.me/${waNum}?text=${encodeURIComponent(msg)}` : '#';
  if (!waNum) $('bk-wa').style.display = 'none';
  $('bk-form').style.display = 'none';
  $('bk-done').classList.remove('hidden');
  // Já deixa o celular preenchido em "Meus agendamentos" e mostra o
  // horário que acabou de marcar, com a opção de desmarcar.
  $('my-phone').value = $('bk-phone').value;
  loadMine();
}

// ---------- Meus agendamentos: ver e desmarcar com o celular ----------
let MY_APPTS = [];
function fmtDateLong(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const wd = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'][dt.getDay()];
  return `${wd}, ${d}/${m}/${y}`;
}
async function loadMine() {
  const phone = $('my-phone').value.replace(/\D/g, '');
  const errEl = $('my-err');
  errEl.style.display = 'none';
  $('my-empty').textContent = '';
  $('my-list').innerHTML = '';
  MY_APPTS = [];
  if (phone.length < 10 || phone.length > 13) {
    errEl.textContent = 'Informe um celular válido com DDD.';
    errEl.style.display = 'block';
    return;
  }
  const r = await fetch(`/api/public/${slug}/appointments?phone=${phone}`);
  const j = await r.json();
  if (!r.ok) {
    errEl.textContent = j.error || 'Não foi possível buscar seus agendamentos.';
    errEl.style.display = 'block';
    return;
  }
  MY_APPTS = j.appointments || [];
  if (!MY_APPTS.length) {
    $('my-empty').textContent = 'Nenhum agendamento futuro encontrado para esse celular nesta barbearia.';
    return;
  }
  $('my-list').innerHTML = MY_APPTS.map((a) => `
    <div class="my-item">
      <div>
        <b>${esc(fmtDateLong(a.date))} às ${esc(a.time)}</b><br>
        <span class="muted">${esc(a.service_name)}${a.barber_name ? ' • ' + esc(a.barber_name) : ''}</span>
        <span class="badge b-${a.status}">${a.status === 'confirmado' ? 'Confirmado' : 'Agendado'}</span>
      </div>
      <button class="btn danger sm" onclick="cancelMine(${a.id})">Desmarcar</button>
    </div>`).join('');
}
async function cancelMine(id) {
  const a = MY_APPTS.find((x) => x.id === id);
  if (!a) return;
  if (!confirm(`Desmarcar o agendamento de ${fmtDateLong(a.date)} às ${a.time} (${a.service_name})?`)) return;
  const phone = $('my-phone').value.replace(/\D/g, '');
  const r = await fetch(`/api/public/${slug}/appointments/${id}/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  const j = await r.json();
  if (!r.ok) {
    const errEl = $('my-err');
    errEl.textContent = j.error || 'Não foi possível desmarcar.';
    errEl.style.display = 'block';
    return;
  }
  await loadMine();
  loadSlots(); // o horário liberado volta a aparecer livre
}
loadShop();
