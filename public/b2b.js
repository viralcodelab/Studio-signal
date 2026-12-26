const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const labels = {candidate:'Ожидает согласия',consented:'Согласие получено',sent:'Отправлено'};
async function api(path, body) {
  const res = await fetch('/api/b2b/' + path, body === undefined ? {} : {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}
async function load() {
  const d = await api('state');
  $('#config').textContent = 'Поиск ' + (d.searchConfigured ? 'настроен' : 'не настроен') + ' · Telegram ' + (d.botConfigured ? (d.botUsername ? '@' + d.botUsername : 'настраивается') : 'не настроен') + '. Ключи задаются в переменных окружения сервера.';
  $('#cap').value = d.cap; $('#enabled').checked = d.enabled;
  $('#summary').textContent = 'Отправлено сегодня ' + d.sentToday + ' · Последний поиск ' + (d.lastScan || 'ещё не запускался');
  $('#message').textContent = d.error || '';
  $('#companies').innerHTML = d.companies.length ? d.companies.map(c => `<article class="b2b-card" data-id="${esc(c.id)}">
    <h3>${esc(c.name)}</h3><p>${esc(c.description)}</p><p><a href="${esc(c.source)}" target="_blank" rel="noopener noreferrer">Источник</a> · ${esc(labels[c.status] || c.status)}</p>
    <label>Публичная ссылка Telegram, после проверки<input class="tg" value="${esc(c.telegram)}" placeholder="https://t.me/..."></label>
    <label>Предложение<textarea class="draft" rows="4">${esc(c.draft)}</textarea></label>
    <div class="b2b-actions"><button class="btn" data-action="generate">Сгенерировать ИИ</button><button class="btn" data-action="save">Сохранить</button></div>
    ${c.inviteUrl ? `<p>Ссылка для приглашения с согласия компании <a href="${esc(c.inviteUrl)}" target="_blank" rel="noopener noreferrer">${esc(c.inviteUrl)}</a></p>` : ''}
  </article>`).join('') : '<p>Компаний пока нет.</p>';
}
async function run(fn, button) {
  if (button) button.disabled = true;
  try { await fn(); } catch(e) { $('#message').textContent = e.message; }
  finally { if (button) button.disabled = false; }
}
$('#save').onclick = e => run(async()=>{ await api('settings',{cap:Number($('#cap').value),enabled:$('#enabled').checked}); await load(); $('#message').textContent='Настройки сохранены.'; },e.target);
$('#scan').onclick = e => run(async()=>{ $('#message').textContent='Поиск…'; const r=await api('scan',{}); await load(); $('#message').textContent='Новых кандидатов: '+r.added; },e.target);
$('#companies').onclick = e => {
  const b=e.target.closest('button[data-action]'); if(!b) return;
  const card=b.closest('[data-id]'), id=card.dataset.id;
  void run(async()=>{
    if(b.dataset.action==='generate') { const r=await api('draft',{id}); card.querySelector('.draft').value=r.draft; }
    else { await api('update',{id,draft:card.querySelector('.draft').value,telegram:card.querySelector('.tg').value}); }
    $('#message').textContent='Предложение сохранено.';
  },b);
};
void run(load);
