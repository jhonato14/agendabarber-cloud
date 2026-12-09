// Página pública de agendamento: /agendar/<slug>
// Mostra SOMENTE a barbearia do slug. Sem login, sem painel.
const slug = location.pathname.split('/').filter(Boolean).pop();
const $ = (id) => document.getElementById(id);
const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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
  $('shop-head').innerHTML = `
    ${SHOP.logo ? `<img class="logoimg" src="${SHOP.logo}" alt="Logomarca">` : ''}
    <h1 style="color:var(--green)">${esc(SHOP.name)}</h1>
    <p class="muted">Escolha o serviço, o dia e o horário.</p>`;
  $('svc-list').innerHTML = SHOP.services.map((s) => `
    <button type="button" class="pill" data-svc="${s.id}" onclick="pickService(${s.id})">${esc(s.name)} — ${BRL(s.price)}</button>`).join('')
    || '<p class="muted">Nenhum serviço disponível no momento.</p>';
  $('barber-list').innerHTML = `<button type="button" class="pill sel" data-bb="" onclick="pickBarber(null)">Sem preferência</button>` +
    SHOP.barbers.map((b) => `<button type="button" class="pill" data-bb="${b.id}" onclick="pickBarber(${b.id})">${esc(b.name)}</button>`).join('');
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
}
loadShop();
