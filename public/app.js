const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const esc = (v = '') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = d => { if (!d) return '—'; const date = new Date(d); return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(date); };
const relative = d => { if (!d) return 'без даты'; const h = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 3600000)); return h < 1 ? 'только что' : h < 24 ? `${h} ч назад` : `${Math.floor(h/24)} дн назад`; };
const STATUS = { new:'Новый', needs_review:'Уточнить', draft_reply:'Ответ на проверке', handoff:'Передан человеку', replied:'Отвечено' };
const CONTENT_STATUS = { draft:'Черновик', approved:'Одобрено', scheduled:'Запланировано', published:'Опубликовано', failed:'Ошибка' };
let state = { active:'overview', data:null, leadFilter:'all', leadMode:'orders', leadSort:'newest', contentFilter:'all', query:'', selectedAssets:[] };
let toastTimer;

async function api(url, body) {
  const res = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'content-type':'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let data; try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}
function toast(message, error = false) {
  const el = $('#toast'); el.textContent = message; el.classList.toggle('error', error); el.classList.add('visible');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('visible'), 3200);
}
function busy(button, label = 'Подождите…') { const original = button.innerHTML; button.disabled = true; button.innerHTML = `<span class="spinner"></span>${label}`; return () => { button.disabled = false; button.innerHTML = original; }; }
async function reload({ keepModal = false } = {}) { state.data = await api('/api/bootstrap'); state.leadMode = state.data.settings.lead_scan_mode === 'prospects' ? 'prospects' : 'orders'; paint(); if (!keepModal) closeDialogs(); }
function closeDialogs() { for (const d of [$('#lead-dialog'), $('#content-dialog'), $('#generate-dialog')]) if (d.open) d.close(); }
function go(view) { state.active = view; state.query = ''; location.hash = view; state.data ? paint() : reload(); }

function pageHeader(title, subtitle, action = '') {
  return `<div class="page-head"><div><div class="eyebrow">Studio Signal / ${esc(title)}</div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><div class="head-actions">${action}</div></div>`;
}
function btn(text, action, id = '', cls = 'btn') { return `<button class="${cls}" data-action="${esc(action)}" ${id ? `data-id="${esc(id)}"` : ''}>${text}</button>`; }
function badge(status, content = false) {
  const key = content ? status : (status === 'needs_review' || status === 'handoff' ? 'review' : status === 'draft_reply' ? 'reply' : status === 'replied' ? 'done' : status);
  const label = content ? (CONTENT_STATUS[status] || status) : (STATUS[status] || status);
  const cls = content ? status : key;
  return `<span class="status-badge ${esc(cls)}">${esc(label)}</span>`;
}
function leadRow(lead) {
  const name = lead.username ? `@${lead.username}` : 'Пользователь Threads';
  const replyAction = lead.platform === 'threads' && lead.permalink
    ? `<button class="btn btn-small" data-action="compose-reply" data-id="${esc(lead.id)}">Ответить ↗</button>`
    : '↗';
  return `<tr data-lead="${esc(lead.id)}"><td><div class="lead-author"><span class="mini-avatar">${esc((lead.username || 'T')[0].toUpperCase())}</span>${esc(name)}</div></td><td><div class="lead-excerpt">${esc(lead.text)}</div><div class="priority-meta">${esc(lead.platform)} · ${esc(relative(lead.created_at))}</div></td><td><span class="priority-label">${Number(lead.score)} / 100</span></td><td>${badge(lead.status)}</td><td>${esc(lead.budget || '—')}</td><td>${replyAction}</td></tr>`;
}
function overview() {
  const d = state.data, leads = d.leads || [], fresh = leads.filter(x => Date.now() - new Date(x.created_at).getTime() < 86400000).length;
  const awaiting = leads.filter(x => ['new','needs_review','draft_reply'].includes(x.status)).length;
  const week = (d.content || []).filter(x => new Date(x.created_at).getTime() > Date.now() - 7*86400000).length;
  const hot = [...leads].filter(x => !['replied','handoff'].includes(x.status)).sort((a,b) => b.score-a.score).slice(0,4);
  const queue = (d.content || []).filter(x => ['draft','approved','failed'].includes(x.status)).slice(0,3);
  const evt = (d.events || []).slice(0,5);
  const actions = `<button class="btn btn-primary" data-action="scan">⌕ &nbsp;Сканировать Threads</button><button class="btn" data-nav="content">＋ &nbsp;Новый контент</button>`;
  return `${pageHeader('Обзор','Свежие запросы, очередь ответов и контент-план на одной панели.',actions)}
    <div class="grid kpi-grid">
      <article class="kpi-card"><div class="kpi-top">Всего лидов <span class="kpi-icon">◎</span></div><div class="kpi-value">${leads.length}</div><div class="kpi-foot">В локальной базе</div></article>
      <article class="kpi-card"><div class="kpi-top">Новые за 24 часа <span class="kpi-icon">↗</span></div><div class="kpi-value">${fresh}</div><div class="kpi-foot accent">Свежие запросы наверху очереди</div></article>
      <article class="kpi-card"><div class="kpi-top">Нужны действия <span class="kpi-icon">◷</span></div><div class="kpi-value">${awaiting}</div><div class="kpi-foot">Лиды и ответы на проверке</div></article>
      <article class="kpi-card"><div class="kpi-top">Материалы за неделю <span class="kpi-icon">▣</span></div><div class="kpi-value">${week}<span style="font-size:13px;color:#99a3b2"> / 3</span></div><div class="kpi-foot">Ориентир из ТЗ: 3 ролика в неделю</div></article>
    </div>
    <div class="grid overview-columns">
      <section class="panel"><div class="panel-head"><div><h2>Приоритетные лиды</h2><p>Свежесть + явные задача, бюджет и сроки</p></div><button class="text-link" data-nav="leads">Все лиды&nbsp; ↗</button></div>
        ${hot.length ? hot.map(l => `<div class="priority-item" data-lead="${esc(l.id)}"><span class="mini-avatar">${esc((l.username||'T')[0].toUpperCase())}</span><div class="priority-copy"><b>@${esc(l.username || 'thread-user')}</b><p>${esc(l.text)}</p><div class="priority-meta"><span class="score">${Number(l.score)} pts</span><span>${esc(relative(l.created_at))}</span><span>${esc(l.budget || 'бюджет неизвестен')}</span></div></div><span class="priority-arrow">↗</span></div>`).join('') : `<div class="empty-state"><div class="empty-icon">◎</div><b>Лидов пока нет</b><p>Подключите Threads, добавьте поисковые фразы и выполните первый скан.</p><button class="btn btn-primary btn-small" data-nav="settings">Настроить Threads</button></div>`}
      </section>
      <div class="side-stack">
        <section class="panel"><div class="panel-head"><div><h2>Контент на проверке</h2><p>Перед публикацией нужно ваше одобрение</p></div><button class="text-link" data-nav="content">Открыть&nbsp; ↗</button></div>
          ${queue.length ? `<div class="approval-list">${queue.map(c => `<div class="approval-item"><strong>${esc(c.title)}</strong><p>${esc(c.caption || c.hook || 'Добавьте подпись и проверьте сценарий.')}</p><div class="approval-actions">${badge(c.status,true)}<button class="btn btn-small" data-action="edit-content" data-id="${esc(c.id)}">Проверить</button></div></div>`).join('')}</div>` : `<div class="empty-state"><div class="empty-icon">▣</div><b>Очередь свободна</b><p>Создайте концепцию и получите несколько сценариев на выбор.</p></div>`}
        </section>
        <section class="panel"><div class="panel-head"><div><h2>Быстрые действия</h2><p>Следующий шаг в рабочих процессах</p></div></div><div class="quick-actions">
          <button class="quick-action" data-action="scan"><span>⌕</span><b>Искать запросы</b><small>Сканировать ключевые фразы</small></button>
          <button class="quick-action" data-action="generate-week"><span>✳</span><b>Идеи видео на неделю</b><small>Сгенерировать 3 сценария</small></button>
        </div></section>
        <section class="panel"><div class="panel-head"><div><h2>Последние события</h2><p>Локальный журнал действий</p></div><button class="text-link" data-nav="analytics">Подробнее&nbsp; ↗</button></div>
          ${evt.length ? `<div class="activity-list">${evt.map(e => `<div class="activity-row"><span class="activity-mark">${e.kind.includes('error')?'!':'·'}</span><div>${esc(e.detail || e.kind)}<small>${esc(e.kind)} · ${esc(fmt(e.created_at))}</small></div></div>`).join('')}</div>` : `<div class="activity-row">Нет событий — настройте интеграции и запустите скан.</div>`}
        </section>
      </div>
    </div>`;
}

function leadsPage() {
  const all = state.data.leads || [];
  const filtered = all.filter(l => (l.kind || 'orders') === state.leadMode && (state.leadFilter === 'all' || (state.leadFilter === 'open' && ['new','needs_review','draft_reply'].includes(l.status)) || (state.leadFilter === 'review' && ['needs_review','handoff'].includes(l.status)) || (state.leadFilter === 'done' && l.status === 'replied')) && (!state.query || `${l.username} ${l.text} ${l.need}`.toLowerCase().includes(state.query.toLowerCase())));
  filtered.sort((a,b) => state.leadSort === 'oldest' ? new Date(a.created_at) - new Date(b.created_at)
    : state.leadSort === 'score-desc' ? Number(b.score || 0) - Number(a.score || 0)
    : state.leadSort === 'score-asc' ? Number(a.score || 0) - Number(b.score || 0)
    : new Date(b.created_at) - new Date(a.created_at));
  const tabs = [['all','Все'],['open','Активные'],['review','На уточнении'],['done','Отвеченные']];
  return `${pageHeader('Лиды','Поиск по фразам, приоритет свежих запросов, дедупликация и проверка ответа.',`<button class="btn" data-action="add-lead">＋ Тестовый лид</button><button class="btn btn-primary" data-action="scan">⌕ Сканировать</button>`)}
    <div class="lead-mode-picker"><div class="filters" aria-label="Тип поиска">
      <button class="filter-tab ${state.leadMode==='orders'?'active':''}" data-lead-mode="orders">Заказы</button>
      <button class="filter-tab ${state.leadMode==='prospects'?'active':''}" data-lead-mode="prospects">Предложить видео</button>
    </div><small>${state.leadMode==='orders'?'Люди ищут подрядчика, бюджет от 30 000 ₽.':'Бизнесы с публикациями о продуктах, открытиях и акциях. Интерес и бюджет нужно уточнить.'} Выбранный режим используется и при автосканировании.</small></div>
    <section class="panel"><div class="toolbar"><div class="filters">${tabs.map(([k,t])=>`<button class="filter-tab ${state.leadFilter===k?'active':''}" data-filter="${k}">${t}</button>`).join('')}</div><div class="toolbar-controls"><label class="sort-label" for="lead-sort">Сортировать</label><select class="sort-select" id="lead-sort"><option value="newest" ${state.leadSort==='newest'?'selected':''}>Сначала новые</option><option value="oldest" ${state.leadSort==='oldest'?'selected':''}>Сначала старые</option><option value="score-desc" ${state.leadSort==='score-desc'?'selected':''}>Приоритет: высокий → низкий</option><option value="score-asc" ${state.leadSort==='score-asc'?'selected':''}>Приоритет: низкий → высокий</option></select><input class="search-input" id="lead-search" type="search" aria-label="Поиск по лидам" placeholder="Поиск по тексту или автору…" value="${esc(state.query)}"></div></div>
      ${filtered.length ? `<div class="lead-table-wrap"><table class="lead-table"><thead><tr><th>Автор</th><th>Пост</th><th>Приоритет</th><th>Статус</th><th>Бюджет</th><th></th></tr></thead><tbody>${filtered.map(leadRow).join('')}</tbody></table></div>` : `<div class="empty-state"><div class="empty-icon">⌕</div><b>В этом режиме лидов пока нет</b><p>Нажмите «Сканировать», чтобы найти новые публикации.</p></div>`}
    </section>`;
}

function contentPage() {
  const all = state.data.content || [];
  const filtered = all.filter(c => state.contentFilter === 'all' || c.status === state.contentFilter);
  return `${pageHeader('Контент-студия','Сценарии, сборка вертикального видео, очередь одобрения и публикации.',`<button class="btn btn-primary" data-action="generate-week">✳ Сгенерировать 3 идеи на неделю</button><button class="btn" data-action="new-content">＋ Новая идея</button>`)}
    <section class="panel"><div class="toolbar"><div class="filters">${[['all','Все материалы'],['draft','Черновики'],['approved','Одобрены'],['scheduled','Запланированы'],['published','Опубликованы']].map(([k,t])=>`<button class="filter-tab ${state.contentFilter===k?'active':''}" data-content-filter="${k}">${t}</button>`).join('')}</div><span class="field-help">Публикация выполняется только после явного одобрения</span></div>
      ${filtered.length ? `<div class="grid content-grid">${filtered.map(c => `<article class="content-card"><div class="content-thumb ${c.media_path?'has-video':''}">${c.media_path?.match(/\.(mp4|mov|webm)$/i) ? `<video src="/media/${encodeURIComponent(c.media_path.split('/').pop())}" muted preload="metadata"></video>` : c.media_path ? `<img src="/media/${encodeURIComponent(c.media_path.split('/').pop())}" alt="Медиафайл ${esc(c.title)}">` : '<span class="play-mark"></span>'}</div><div class="content-body"><div class="content-title-row"><h3>${esc(c.title)}</h3>${badge(c.status,true)}</div><p>${esc(c.caption || c.hook || c.script || c.concept || 'Откройте карточку, чтобы добавить сценарий и подпись.')}</p><div class="content-foot"><div class="platform-dots">${(c.platforms||[]).map(p => `<span class="platform-pill">${p==='instagram'?'Instagram':'Threads'}</span>`).join('')}</div><div class="content-actions"><button class="btn btn-small" data-action="edit-content" data-id="${esc(c.id)}">Открыть</button></div></div></div></article>`).join('')}</div>` : `<div class="empty-state"><div class="empty-icon">▣</div><b>${all.length ? 'Материалов в этом фильтре нет' : 'Подготовьте идеи на неделю'}</b><p>${all.length ? 'Выберите другой статус.' : 'Опишите услугу и цель роликов — ИИ предложит три сценария на выбор.'}</p>${all.length ? '' : '<button class="btn btn-primary btn-small" data-action="generate-week">Сгенерировать 3 идеи</button>'}</div>`}
    </section>`;
}

function analyticsPage() {
  const leads = state.data.leads || [], content = state.data.content || [], published = content.filter(x => x.status === 'published').length;
  const accountInsight = (state.data.insights || []).find(x => x.provider === 'threads' && x.scope === 'account');
  const metrics = accountInsight?.metrics || {};
  const statuses = [['Новый',leads.filter(x=>x.status==='new').length],['Нужно уточнить',leads.filter(x=>x.status==='needs_review').length],['Передан человеку',leads.filter(x=>x.status==='handoff').length],['Отвечено',leads.filter(x=>x.status==='replied').length]];
  const max = Math.max(1,...statuses.map(x=>x[1]));
  const action = state.data.threads.connected ? '<button class="btn btn-primary" data-action="refresh-insights">Обновить метрики Threads ↻</button>' : '';
  return `${pageHeader('Аналитика',accountInsight?`Данные Threads API · обновлено ${fmt(accountInsight.collected_at)}.`:'Очередь и метрики публикаций. Подключите Threads, чтобы запросить аналитику аккаунта.',action)}
    <div class="grid kpi-grid"><article class="kpi-card"><div class="kpi-top">Показы профиля Threads <span class="kpi-icon">◉</span></div><div class="kpi-value">${metrics.views ?? '—'}</div><div class="kpi-foot">Threads Insights API</div></article><article class="kpi-card"><div class="kpi-top">Лайки <span class="kpi-icon">♡</span></div><div class="kpi-value">${metrics.likes ?? '—'}</div><div class="kpi-foot">Threads Insights API</div></article><article class="kpi-card"><div class="kpi-top">Ответы / репосты <span class="kpi-icon">↗</span></div><div class="kpi-value">${metrics.replies ?? '—'} / ${metrics.reposts ?? '—'}</div><div class="kpi-foot">Threads Insights API</div></article><article class="kpi-card"><div class="kpi-top">Подписчики Threads <span class="kpi-icon">＋</span></div><div class="kpi-value">${metrics.followers_count ?? '—'}</div><div class="kpi-foot">Текущее значение</div></article></div>
    <div class="grid overview-columns"><section class="panel"><div class="panel-head"><div><h2>Статусы лидов</h2><p>Все лиды в локальной базе</p></div></div><div class="bar-list">${statuses.map(([label,n])=>`<div class="bar-row"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round(n/max*100)}%"></div></div><b>${n}</b></div>`).join('')}</div></section><section class="panel"><div class="panel-head"><div><h2>Опубликованный контент</h2><p>${published} материалов в панели</p></div></div>${published?`<div class="bar-list">${content.filter(x=>x.status==='published').slice(0,5).map(c=>{const insight=(state.data.insights||[]).find(i=>i.provider==='threads'&&i.scope==='post'&&i.content_id===c.id);return `<div class="bar-row"><span title="${esc(c.title)}">${esc(c.title.slice(0,20))}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.min(100,Number(insight?.metrics?.views||0)/10)}%"></div></div><b>${insight?.metrics?.views??'—'}</b></div>`}).join('')}</div>`:'<div class="empty-state"><b>Пока нет публикаций</b><p>После публикации контента обновите Insights, чтобы получить метрики по материалам.</p></div>'}<div style="height:10px"></div><div class="callout">Threads Insights возвращает показатели аккаунта и собственных публикаций. Доступность метрик зависит от разрешений и типов постов.</div></section></div>`;
}

function settingsPage() {
  const d = state.data, s = d.settings || {}, th = d.threads, ig = d.instagram, ai = d.integrations.ai || {}, budget = d.apifyBudget || {limit:5,spent:0,remaining:5,schedule:['09:00','15:00','21:00'],timezone:'Europe/Warsaw'};
  return `${pageHeader('Интеграции','Подключения, поиск запросов, параметры генерации и безопасный запуск.')}
    <div class="grid integration-grid">
      <article class="integration-card"><div class="integration-head"><div class="integration-brand"><div class="integration-logo">@</div><div><h3>Threads</h3><p>Переход к ответу и API-функции</p></div></div><span class="integration-status ${th.connected?'connected':''}">${th.connected?`Подключено · @${esc(th.username)}`:'API не подключён'}</span></div><p>Поиск постов выполняет Apify. Кнопка ответа открывает нужный пост в Threads с готовым текстом; для этого OAuth не нужен. Подключение API требуется для автопубликации контента, автоответов и аналитики.</p><div class="callout">OAuth Redirect URI: <span class="code-inline">${esc(d.callbacks.threads)}</span></div><div style="height:10px"></div>${th.connected?'<button class="btn btn-danger btn-small" data-action="disconnect" data-id="threads">Отключить Threads API</button>':'<button class="btn btn-primary btn-small" data-action="connect" data-id="threads">Подключить Threads API</button>'}</article>
      <article class="integration-card"><div class="integration-head"><div class="integration-brand"><div class="integration-logo ig">◎</div><div><h3>Instagram</h3><p>Публикация Reels через Instagram Login</p></div></div><span class="integration-status ${ig.connected?'connected':''}">${ig.connected?`Подключено · @${esc(ig.username)}`:'Не подключено'}</span></div><p>Нужен профессиональный аккаунт Instagram и разрешение на публикацию контента. Видео при публикации должно иметь публичный HTTPS URL.</p><div class="callout">Redirect URI: <span class="code-inline">${esc(d.callbacks.instagram)}</span></div><div style="height:10px"></div>${ig.connected?'<button class="btn btn-danger btn-small" data-action="disconnect" data-id="instagram">Отключить аккаунт</button>':'<button class="btn btn-primary btn-small" data-action="connect" data-id="instagram">Подключить Instagram</button>'}</article>
    </div>
    <div class="grid overview-columns">
      <div class="left-stack">
      <section class="panel"><div class="panel-head"><div><h2>Мониторинг лидов</h2><p>Поисковые фразы и регулярность сканирования</p></div><button class="btn btn-primary btn-small" data-action="save-settings">Сохранить</button></div><div class="form-grid">
        <div class="form-field full"><label>Что ищет бот</label><div class="callout">Заказы на ИИ-ролики, 2D и 3D анимацию, моушн-дизайн, персонажную анимацию и видео для LED-экранов. В лиды попадают запросы с указанным бюджетом от 30 000 ₽. Объявления исполнителей и посты без подходящего бюджета отсекаются.</div></div>
        <div class="form-field full"><label>Расход и расписание Apify</label><div class="callout ${d.integrations.apifyConfigured?'':'warning'}">API-токен: ${d.integrations.apifyConfigured?'настроен':'не настроен'}. В этом расчётном месяце: $${Number(budget.spent||0).toFixed(2)} из $${Number(budget.limit||5).toFixed(2)}. Остаток: $${Number(budget.remaining||0).toFixed(2)}. Автосканирование: каждые 5 минут, один поиск за запуск, максимум $0.05 за скан.</div></div>
        <div class="form-field full"><label>Частота сканирования</label><div class="callout">Каждые 5 минут. Telegram уведомляет о новых лидах и один раз при расходе $4 за расчётный цикл. Лимит Apify $5.</div></div>
        <div class="form-field"><label for="reply-daily-cap">Лимит автоответов в сутки</label><input class="input" id="reply-daily-cap" type="number" min="1" max="3" value="${esc(s.auto_reply_daily_cap||3)}"><small>Не больше 1 комментария за скан и 3 за сутки.</small></div>
        <div class="form-field"><label for="media-base">Публичный HTTPS адрес для медиа</label><input class="input" id="media-base" type="url" placeholder="https://media.example.com" value="${esc(s.public_media_base_url||'')}"><small>Нужен Meta для видео. Можно настроить хранилище/CDN или HTTPS-туннель.</small></div>
        <div class="form-field full"><label for="brand-brief">Бриф бренда для ИИ</label><textarea class="input" id="brand-brief" rows="3" placeholder="Услуги, аудитория, тон общения, география, факты, которых нельзя обещать…">${esc(s.brand_brief||'')}</textarea></div>
</div><div style="height:9px"></div><div class="toggle-row"><div class="toggle-copy"><b>Автоматически сканировать Threads</b><small>Каждые 5 минут. Перед каждым запуском сверяется месячный расход Apify; при лимите сканы останавливаются.</small></div><input class="switch" id="auto-scan" type="checkbox" ${s.auto_scan==='true'?'checked':''} aria-label="Автоматическое сканирование"></div><div class="toggle-row"><div class="toggle-copy"><b>Автоматически публиковать комментарии через API</b><small>Только под свежими постами других пользователей, которые ищут исполнителя именно для видеомонтажа. Требует Threads API и разрешения Meta. Максимум 1 комментарий за скан и 3 в сутки; неясные и чувствительные случаи не отправляются.</small></div><input class="switch" id="auto-reply" type="checkbox" ${s.auto_reply==='true'?'checked':''} aria-label="Автоматические комментарии"></div><div class="toggle-row"><div class="toggle-copy"><b>Проверять контент перед публикацией</b><small>Это ограничение встроено в процесс и не отключается настройкой.</small></div><input class="switch" type="checkbox" checked disabled aria-label="Проверка контента обязательна"></div></section>
                <section class="panel"><div class="panel-head"><div><h2>Telegram-уведомления</h2><p>При новых лидах и достижении $4 расхода Apify</p></div></div>
          <div class="form-grid">
            <div class="form-field"><label for="telegram-bot-token">Bot Token</label><input class="input" id="telegram-bot-token" type="password" value="${esc(s.telegram_bot_token||'')}" placeholder="123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ"><small>Получите у @BotFather → /newbot</small></div>
            <div class="form-field"><label for="telegram-chat-id">Chat ID</label><input class="input" id="telegram-chat-id" value="${esc(s.telegram_chat_id||'')}" placeholder="123456789"><small>Напишите боту /start, затем откройте https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates → найдите chat.id</small></div>
          </div>
          <div class="toggle-row"><div class="toggle-copy"><b>Тестовое сообщение</b><small>Проверить, что бот работает</small></div><button class="btn btn-small" id="test-telegram" type="button">📨 Отправить тест</button></div>
          <div style="height:12px"></div><button class="btn btn-small" data-action="save-settings">Сохранить Telegram</button></section>
      </div>
      <div class="side-stack">
        <section class="panel"><div class="panel-head"><div><h2>Провайдеры контента</h2><p>Локальные параметры процесса</p></div></div><div class="form-field"><label>${ai.configured?esc(ai.provider):'ИИ для сценариев и ответов'}</label><div class="callout ${ai.configured?(ai.free?'warning':'success'):'warning'}">${ai.configured?`Подключено: ${esc(ai.model)}.`:'Ключ не настроен. Добавьте OPENROUTER_API_KEY в локальный .env.'}</div><small>Ключ хранится только на сервере и не передаётся в браузер.</small>${ai.free?'<div style="height:9px"></div><div class="callout warning">Бесплатный endpoint OpenRouter предупреждает не отправлять персональные или конфиденциальные данные: запросы могут записываться.</div>':''}</div><div style="height:13px"></div><div class="form-field"><label for="comfy-url">ComfyUI URL</label><input class="input" id="comfy-url" value="${esc(s.comfy_url||'http://127.0.0.1:8188')}" placeholder="http://127.0.0.1:8188"></div><div style="height:12px"></div><div class="form-field"><label>ComfyUI API workflow</label><div class="file-drop"><input id="workflow-file" type="file" accept=".json,application/json"><small>Export (API) workflow JSON из ComfyUI. Поддерживаются маркеры {{PROMPT}}, {{NEGATIVE_PROMPT}}, {{SEED}}.</small></div><div class="field-help">${s.comfy_workflow?'Workflow импортирован: '+esc(s.comfy_workflow):'Workflow не импортирован'}</div></div><div style="height:12px"></div><div class="form-field"><label for="ffmpeg-path">FFmpeg executable</label><input class="input" id="ffmpeg-path" value="${esc(s.ffmpeg_path||'ffmpeg')}" placeholder="ffmpeg"></div><div style="height:12px"></div><button class="btn btn-small" data-action="save-settings">Сохранить параметры</button></section>



        <section class="panel"><div class="panel-head"><div><h2>Недельная автогенерация</h2><p>Пн/Ср/Пт в 10:00 — 3 ролика автоматически</p></div></div>
          <div class="form-field full"><label for="weekly-concept">Тема/бриф для генерации</label><textarea class="input" id="weekly-concept" rows="2" placeholder="Рекламный ролик для моушн-студии: быстро, качественно, под ключ">${esc(s.weekly_concept||'Рекламный ролик для моушн-студии: быстро, качественно, под ключ')}</textarea></div>
          <div class="toggle-row"><div class="toggle-copy"><b>Включить недельную генерацию</b><small>Каждый Пн/Ср/Пт в 10:00 создаёт 3 сценария, рендерит MP4 и ставит на одобрение.</small></div><input class="switch" id="auto-weekly" type="checkbox" ${s.auto_weekly_content==='true'?'checked':''} aria-label="Недельная генерация"></div>
          <div style="height:12px"></div><button class="btn btn-small" data-action="save-settings">Сохранить расписание</button></section>



      </div>
    </div>`;
}

function paint() {
  const view = state.active;
  const titles = { overview:'Обзор', leads:'Лиды', content:'Контент', analytics:'Аналитика', settings:'Интеграции' };
  $('#top-title').textContent = titles[view] || 'Обзор';
  $$('.nav-item').forEach(x => x.classList.toggle('active', x.dataset.view === view));
  $('#nav-leads-count').textContent = String((state.data.leads || []).filter(l => ['new','needs_review','draft_reply'].includes(l.status)).length);
  const connected = state.data.threads.connected || state.data.instagram.connected;
  const mini = $('#connection-mini'); mini.classList.toggle('connected', connected); mini.innerHTML = `<span class="connection-dot"></span><span>${connected ? 'Аккаунт подключён' : 'Аккаунты не подключены'}</span>`;
  const views = { overview, leads:leadsPage, content:contentPage, analytics:analyticsPage, settings:settingsPage };
  $('#app-view').innerHTML = (views[view] || overview)();
}

function showNoticeFromQuery() {
  const key = new URLSearchParams(location.search).get('oauth'); if (!key) return;
  const labels = { threads_ok:'Threads аккаунт подключён.', instagram_ok:'Instagram аккаунт подключён.', threads_denied:'Вход Threads отменён.', instagram_denied:'Вход Instagram отменён.', threads_error:'Не удалось подключить Threads — проверьте настройки Meta.', instagram_error:'Не удалось подключить Instagram — проверьте настройки Meta.', error:'OAuth завершился ошибкой. Проверьте конфигурацию.' };
  if (labels[key]) { const n = $('#notice'); n.hidden = false; n.textContent = labels[key]; if (key.endsWith('_ok')) n.classList.add('callout','success'); history.replaceState({}, '', location.pathname + location.hash); }
}

async function openLead(id) {
  const lead = state.data.leads.find(l => l.id === id); if (!lead) return;
  const dialog = $('#lead-dialog');
  const outcomes = ['','contacted','quoted','deal','junk'];
  const outcomeLabels = {'':'— не задано','contacted':'Связались','quoted':'Запрос цены / КП','deal':'Сделка','junk':'Нецелевой'};
  dialog.innerHTML = `<div class="modal-head"><div><div class="eyebrow">Карточка лида · ${esc(relative(lead.created_at))}</div><h2>@${esc(lead.username||'thread-user')}</h2><p>${esc(lead.platform)} · приоритет ${Number(lead.score)}/100</p></div><button class="modal-close" data-close="lead-dialog" aria-label="Закрыть">×</button></div>
    <div class="modal-body"><div class="detail-meta">${badge(lead.status)}<span class="platform-badge">${esc(lead.reason)}</span>${lead.permalink?`<a class="platform-badge" href="${esc(lead.permalink)}" target="_blank" rel="noreferrer">Открыть исходный пост ↗</a>`:''}</div><div class="detail-text">${esc(lead.text)}</div><div style="height:14px"></div><div class="form-grid"><div class="form-field"><label for="lead-need">Задача</label><input id="lead-need" class="input" value="${esc(lead.need)}" placeholder="Уточнить, что требуется"></div><div class="form-field"><label for="lead-budget">Бюджет</label><input id="lead-budget" class="input" value="${esc(lead.budget)}" placeholder="Не делать предположений"></div><div class="form-field"><label for="lead-timing">Сроки</label><input id="lead-timing" class="input" value="${esc(lead.timing)}" placeholder="Когда нужна услуга"></div><div class="form-field"><label for="lead-status">Дальнейшее действие</label><select id="lead-status" class="input"><option value="new" ${lead.status==='new'?'selected':''}>Оставить активным</option><option value="needs_review" ${lead.status==='needs_review'?'selected':''}>Нужно уточнить</option><option value="handoff" ${lead.status==='handoff'?'selected':''}>Передать человеку</option></select></div><div class="form-field"><label for="lead-outcome">Результат (для аналитики)</label><select id="lead-outcome" class="input">${outcomes.map(v=>`<option value="${v}" ${lead.outcome===v?'selected':''}>${outcomeLabels[v]}</option>`).join('')}</select></div><div class="form-field full"><label for="lead-reply">Черновик комментария</label><textarea id="lead-reply" class="input" rows="3" placeholder="Создайте ответ и проверьте тон перед отправкой">${esc(lead.reply_draft || '')}</textarea><small>Для лида, где не хватает задачи, бюджета или сроков, задайте уточнение либо передайте человеку. Ответ отправляется только по нажатию кнопки.</small></div></div></div>
    <div class="modal-footer"><button class="btn btn-small" data-action="save-lead" data-id="${esc(lead.id)}">Сохранить карточку</button><div class="modal-actions"><button class="btn btn-small" data-action="handoff-lead" data-id="${esc(lead.id)}">Передать человеку</button><button class="btn btn-small" data-action="draft-reply" data-id="${esc(lead.id)}">Сгенерировать ответ</button>${lead.kind==='prospects'? `<button class="btn btn-small" data-action="followup" data-id="${esc(lead.id)}">Ответ на интерес</button>`:''}<button class="btn btn-primary btn-small" data-action="compose-reply" data-id="${esc(lead.id)}">Открыть ответ в Threads ↗</button></div></div>`;
  const deleteButton = document.createElement('button');
  deleteButton.className = 'btn btn-danger btn-small';
  deleteButton.textContent = 'Удалить лид';
  deleteButton.dataset.action = 'delete-lead';
  deleteButton.dataset.id = lead.id;
  dialog.querySelector('.modal-footer').prepend(deleteButton);
  dialog.showModal();
}

async function openContent(id) {
  const c = state.data.content.find(x => x.id === id); if (!c) return;
  state.selectedAssets = [];
  const d = $('#content-dialog');
  d.innerHTML = `<div class="modal-head"><div><div class="eyebrow">Карточка контента · ${badge(c.status,true)}</div><h2>Редактор материала</h2><p>Проверьте факты, формулировки и медиа до публикации.</p></div><button class="modal-close" data-close="content-dialog" aria-label="Закрыть">×</button></div>
    <div class="modal-body"><div class="form-grid"><div class="form-field full"><label for="c-title">Название</label><input id="c-title" class="input" value="${esc(c.title)}"></div><div class="form-field full"><label for="c-concept">Идея и цель</label><textarea id="c-concept" class="input" rows="2">${esc(c.concept)}</textarea></div><div class="form-field full"><label for="c-hook">Хук ролика</label><input id="c-hook" class="input" value="${esc(c.hook)}"></div><div class="form-field full"><label for="c-script">Сценарий / раскадровка</label><textarea id="c-script" class="input" rows="7">${esc(c.script)}</textarea></div><div class="form-field full"><label for="c-caption">Подпись к публикации</label><textarea id="c-caption" class="input" rows="3">${esc(c.caption)}</textarea></div><div class="form-field"><label>Каналы</label><div><label class="platform-badge"><input id="platform-threads" type="checkbox" ${c.platforms.includes('threads')?'checked':''}> Threads</label> <label class="platform-badge"><input id="platform-instagram" type="checkbox" ${c.platforms.includes('instagram')?'checked':''}> Instagram</label></div></div><div class="form-field"><label for="c-media-url">Публичный HTTPS URL медиа</label><input id="c-media-url" class="input" type="url" value="${esc(c.media_url)}" placeholder="https://…/video.mp4"><small>Для Meta медиа должно открываться публично. Настройте media base URL в интеграциях.</small></div><div class="form-field full"><label><input id="c-ai-generated" type="checkbox" ${c.ai_generated?'checked':''}> ИИ-сгенерированное видео/изображение — отметить в Threads</label></div><div class="form-field full"><label>Локальные медиа для сборки в вертикальный ролик (9:16)</label><div class="file-drop"><input id="asset-files" type="file" multiple accept="video/mp4,video/quicktime,video/webm,image/jpeg,image/png,image/webp"><small>Загрузки до 28 МБ на файл. Несколько фото/клипов собираются в MP4 через FFmpeg.</small><div id="asset-list" class="field-help"></div></div></div><div class="form-field full"><div class="callout ${c.media_path?'success':''}">${c.media_path?`Текущий файл: <a href="/media/${encodeURIComponent(c.media_path.split('/').pop())}" target="_blank" rel="noreferrer">${esc(c.media_path.split('/').pop())} ↗</a>`:'Видео не собрано. Можно загрузить свои клипы или сгенерировать через ComfyUI.'}</div></div></div></div>
    <div class="modal-footer"><button class="btn btn-danger btn-small" data-action="delete-content" data-id="${esc(c.id)}">Удалить</button><div class="modal-actions"><button class="btn btn-small" data-action="render-video" data-id="${esc(c.id)}">Собрать MP4 (файлы)</button><!-- <button class="btn btn-small" data-action="render-script" data-id="${esc(c.id)}">Рендерить по сценарию</button> (отключено) --><button class="btn btn-small" data-action="comfy-video" data-id="${esc(c.id)}">Генерировать ComfyUI</button><button class="btn btn-small" data-action="save-content" data-id="${esc(c.id)}">Сохранить</button><button class="btn btn-small" data-action="approve-content" data-id="${esc(c.id)}">Одобрить</button><button class="btn btn-small" data-action="schedule-content" data-id="${esc(c.id)}">Запланировать</button><button class="btn btn-primary btn-small" data-action="publish-content" data-id="${esc(c.id)}">Одобрить и опубликовать ↗</button></div></div>`;
  d.showModal();
}

async function saveContent(id) {
  const platforms = [$('#platform-threads')?.checked && 'threads', $('#platform-instagram')?.checked && 'instagram'].filter(Boolean);
  await api('/api/content/update', { id, title:$('#c-title').value, concept:$('#c-concept').value, hook:$('#c-hook').value, script:$('#c-script').value, caption:$('#c-caption').value, media_url:$('#c-media-url').value, platforms, ai_generated:$('#c-ai-generated').checked });
  await reload({keepModal:true});
  return state.data.content.find(x => x.id === id);
}
async function saveLead(id) {
  await api('/api/leads/update', { id, need:$('#lead-need').value, budget:$('#lead-budget').value, timing:$('#lead-timing').value, status:$('#lead-status').value, outcome:$('#lead-outcome').value });
  await reload({keepModal:true});
  return state.data.leads.find(l => l.id === id);
}

async function handleAction(el) {
  const action = el.dataset.action, id = el.dataset.id;
  if (action === 'scan') {
    const done = busy(el, 'Сканирую…');
    try { const r = await api('/api/threads/scan', {}); await reload(); toast(`Скан «${r.keyword}»: ${r.added} подходящих лидов; комментариев отправлено: ${r.autoReplies}, ошибок: ${r.autoReplyErrors}. Расход Apify: $${r.budget.spent.toFixed(2)}/$${r.budget.limit.toFixed(2)}.`); }
    catch(e){ toast(e.message, true); } finally{done();}
  } else if (action === 'delete-lead') {
    if (!confirm('Удалить лид? Он больше не появится при повторном сканировании.')) return;
    try { await api('/api/leads/delete',{id}); await reload(); toast('Лид удалён.'); } catch(e) { toast(e.message,true); }
  } else if (action === 'add-lead') {
    const text = prompt('Вставьте текст тестового поста (локальный лид, без отправки в Threads):'); if (!text?.trim()) return;
    try { await api('/api/leads/import',{text}); await reload(); toast('Тестовый лид добавлен. У него нет ID исходного поста для отправки ответа.'); } catch(e){toast(e.message,true);}
  } else if (action === 'draft-reply') {
    const done = busy(el,'Готовлю…'); try { const r=await api('/api/leads/draft',{id}); $('#lead-reply').value=r.reply; toast('Черновик готов. Проверьте его перед отправкой.'); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'followup') {
    const incoming=prompt('Вставьте сообщение клиента, например «Есть примеры ваших работ?»'); if(!incoming?.trim()) return;
    const done=busy(el,'Готовлю…'); try { const r=await api('/api/leads/followup',{id,incoming}); $('#lead-reply').value=r.reply; toast('Черновик ответа на интерес готов.'); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'save-lead') {
    try { await saveLead(id); toast('Карточка сохранена.'); } catch(e){toast(e.message,true);}
  } else if (action === 'handoff-lead') {
    try { await api('/api/leads/update',{id,need:$('#lead-need').value,budget:$('#lead-budget').value,timing:$('#lead-timing').value,status:'handoff'}); await reload(); toast('Лид передан человеку.'); } catch(e){toast(e.message,true);}
  } else if (action === 'send-reply') {
    const reply=$('#lead-reply').value.trim(); if (!reply) return toast('Сначала создайте или напишите ответ.',true);
    if (!confirm('Отправить этот комментарий от подключённого Threads аккаунта?')) return;
    const done=busy(el,'Отправляю…'); try { await saveLead(id); await api('/api/leads/send',{id,reply}); await reload(); toast('Комментарий опубликован в Threads.'); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'compose-reply') {
    const lead = state.data.leads.find(item => item.id === id);
    if (!lead?.permalink) return toast('У лида нет ссылки на исходный пост Threads.', true);
    const match = lead.permalink.match(/\/(?:@[^/]+\/)?post\/([^/?#]+)/i) || lead.permalink.match(/\/t\/([^/?#]+)/i);
    if (!match) return toast('Не удалось получить код поста из ссылки. Откройте исходный пост и ответьте вручную.', true);
    const textarea = $('#lead-reply');
    let reply = textarea?.value.trim() || lead.reply_draft || '';
    const done = busy(el, 'Готовлю ответ…');
    try {
      if (!reply) {
        const generated = await api('/api/leads/draft', { id });
        reply = generated.reply;
        if (textarea) textarea.value = reply;
      }
      if (!reply) throw new Error('Не удалось подготовить текст ответа.');
      const intent = new URL('https://www.threads.com/intent/post');
      intent.searchParams.set('reply_post_shortcode', match[1]);
      intent.searchParams.set('text', reply);
      location.assign(intent.toString());
    } catch (e) { toast(e.message, true); }
    finally { done(); }
  } else if (action === 'new-content') {
    try { const r=await api('/api/content/create',{title:'Новая идея'}); await reload(); await openContent(r.id); } catch(e){toast(e.message,true);}
  } else if (action === 'generate-week') {
    $('#generate-dialog').showModal(); $('#generate-concept').focus();
  } else if (action === 'edit-content') { await openContent(id); }
  else if (action === 'save-content') {
    try { await saveContent(id); toast('Материал сохранён как черновик.'); } catch(e){toast(e.message,true);}
  } else if (action === 'approve-content') {
    try { await saveContent(id); await api('/api/content/approve',{id}); await reload(); toast('Материал одобрен.'); } catch(e){toast(e.message,true);}
  } else if (action === 'publish-content') {
    if (!confirm('Одобрить и опубликовать материал в выбранных каналах?')) return;
    const done=busy(el,'Публикую…'); try { await saveContent(id); await api('/api/content/approve',{id}); await api('/api/content/publish',{id}); await reload(); toast('Материал опубликован.'); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'schedule-content') {
    const c=await saveContent(id); if (!c.platforms.length) return toast('Выберите канал публикации.',true);
    const when=prompt('Время публикации в формате YYYY-MM-DDTHH:mm (локальное время):',new Date(Date.now()+3600_000).toISOString().slice(0,16)); if (!when) return;
    try { await api('/api/content/approve',{id}); await api('/api/content/schedule',{id,scheduled_at:new Date(when).toISOString(),platforms:c.platforms}); await reload(); toast('Одобрено и добавлено в расписание.'); } catch(e){toast(e.message,true);}
  } else if (action === 'delete-content') {
    if (!confirm('Удалить эту карточку контента?')) return;
    try { await api('/api/content/delete',{id}); await reload(); toast('Карточка удалена.'); } catch(e){toast(e.message,true);}
  } else if (action === 'render-video') {
    const done=busy(el,'Собираю MP4…'); try { const r=await api('/api/content/render',{id,assets:state.selectedAssets}); await reload({keepModal:true}); toast(`Готово: ${r.filename}`); } catch(e){toast(e.message,true);} finally{done();}
  } /* else if (action === 'render-script') {
    const done=busy(el,'Рендерю по сценарию…'); try { await saveContent(id); const r=await api('/api/content/render-script',{id}); await reload({keepModal:true}); $('#c-ai-generated').checked=true; toast(`Готово: ${r.filename}`); } catch(e){toast(e.message,true);} finally{done();}
  } */ else if (action === 'comfy-video') {
    const done=busy(el,'Задача в ComfyUI…'); try { await saveContent(id); const r=await api('/api/content/comfy',{id}); await reload({keepModal:true}); $('#c-ai-generated').checked=true; toast(`ComfyUI готов: ${r.file}`); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'refresh-insights') {
    const done=busy(el,'Запрашиваю…'); try { const r=await api('/api/analytics/refresh',{}); await reload(); toast(`Метрики обновлены. Постов: ${r.posts}${r.errors.length?`; ошибок: ${r.errors.length}`:''}`); } catch(e){toast(e.message,true);} finally{done();}
  } else if (action === 'save-settings') {
    const patch={
      auto_scan:$('#auto-scan')?.checked?'true':'false',
      auto_reply:$('#auto-reply')?.checked?'true':'false',
      auto_reply_daily_cap:$('#reply-daily-cap')?.value || state.data.settings.auto_reply_daily_cap,
      public_media_base_url:$('#media-base')?.value ?? state.data.settings.public_media_base_url,
      brand_brief:$('#brand-brief')?.value ?? state.data.settings.brand_brief,
      comfy_url:$('#comfy-url')?.value ?? state.data.settings.comfy_url,
      ffmpeg_path:$('#ffmpeg-path')?.value ?? state.data.settings.ffmpeg_path,
      // Бренд
      brand_bg_color:$('#brand-bg-color')?.value ?? state.data.settings.brand_bg_color,
      brand_bg_gradient:$('#brand-bg-gradient')?.value ?? state.data.settings.brand_bg_gradient,
      brand_font_path:$('#brand-font-path')?.value ?? state.data.settings.brand_font_path,
      brand_font_size:$('#brand-font-size')?.value ?? state.data.settings.brand_font_size,
      brand_font_color:$('#brand-font-color')?.value ?? state.data.settings.brand_font_color,
      brand_box_color:$('#brand-box-color')?.value ?? state.data.settings.brand_box_color,
      // Недельная генерация
      auto_weekly_content:$('#auto-weekly')?.checked?'true':'false',
      weekly_concept:$('#weekly-concept')?.value ?? state.data.settings.weekly_concept,
      // Telegram
      telegram_bot_token:$('#telegram-bot-token')?.value ?? state.data.settings.telegram_bot_token,
      telegram_chat_id:$('#telegram-chat-id')?.value ?? state.data.settings.telegram_chat_id
    };
    try { await api('/api/settings',patch); await reload(); toast('Настройки сохранены.'); } catch(e){toast(e.message,true);}
  } else if (action === 'connect') {
    location.href=id==='threads'?'/api/auth/threads':'/api/auth/instagram';
  } else if (action === 'disconnect') {
    if (!confirm('Отключить аккаунт? Сохранённые данные лидов и контента останутся.')) return;
    try { await api('/api/auth/disconnect',{provider:id}); await reload(); toast('Аккаунт отключён.'); } catch(e){toast(e.message,true);}
  }
}

document.addEventListener('click', async e => {
  const mode=e.target.closest('[data-lead-mode]'); if(mode){
    if(mode.dataset.leadMode===state.leadMode) return;
    try { await api('/api/settings',{lead_scan_mode:mode.dataset.leadMode}); state.data.settings.lead_scan_mode=mode.dataset.leadMode; state.leadMode=mode.dataset.leadMode; state.leadFilter='all'; state.query=''; paint(); } catch(err){toast(err.message,true);}
    return;
  }
  const close=e.target.closest('[data-close]'); if(close){$("#"+close.dataset.close).close();return;}
  const nav=e.target.closest('[data-nav], .nav-item'); if(nav){e.preventDefault();go(nav.dataset.nav||nav.dataset.view);$('#sidebar').classList.remove('open');return;}
  const filter=e.target.closest('[data-filter]'); if(filter){state.leadFilter=filter.dataset.filter;paint();return;}
  const cfilter=e.target.closest('[data-content-filter]'); if(cfilter){state.contentFilter=cfilter.dataset.contentFilter;paint();return;}
  const act=e.target.closest('[data-action]'); if(act){await handleAction(act);return;}
  const lead=e.target.closest('[data-lead]'); if(lead){await openLead(lead.dataset.lead);return;}
  if (e.target.id === 'test-telegram') {
    const btn = e.target;
    const done = busy(btn, 'Отправляю…');
    try {
      const token = $('#telegram-bot-token').value.trim(), chatId = $('#telegram-chat-id').value.trim();
      await api('/api/telegram/test', { token, chatId });
      state.data.settings.telegram_bot_token = token;
      state.data.settings.telegram_chat_id = chatId;
      toast('Сообщение отправлено, настройки Telegram сохранены.');
    } catch (err) { toast(err.message, true); }
    finally { done(); }
  }
});
$('#generate-form').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.currentTarget;
  if (!form.reportValidity()) return;
  const submitButton = e.submitter || $('button[type="submit"]', form);
  const done = busy(submitButton, 'Генерирую…');
  try {
    const formData = new FormData(form);
    const result = await api('/api/ai/scripts', { concept:String(formData.get('concept') || '').trim(), count:3 });
    $('#generate-dialog').close();
    state.active = 'content'; state.contentFilter = 'all'; location.hash = 'content';
    await reload();
    const total = result.items?.length || 0;
    toast(total === 3 ? 'Готово: созданы 3 идеи. Проверьте их в разделе «Контент».' : `ИИ подготовил ${total} из 3 идей. Они сохранены в «Контенте»; попробуйте сгенерировать недостающие позже.`, total !== 3);
  } catch (error) { toast(error.message, true); }
  finally { done(); }
});
document.addEventListener('input', e => {
  if(e.target.id==='lead-search'){state.query=e.target.value;const pos=e.target.selectionStart;paint();const input=$('#lead-search');input?.focus();input?.setSelectionRange(pos,pos);}
});
document.addEventListener('change', async e => {
  if(e.target.id==='lead-sort'){state.leadSort=e.target.value;paint();return;}
  if(e.target.id==='asset-files'){
    const files=[...e.target.files]; const list=$('#asset-list'); if(list) list.textContent=files.length?`Загрузка ${files.length} файла(ов)…`:'';
    try { state.selectedAssets=[]; for(const file of files){ if(file.size>28*1024*1024) throw new Error(`${file.name}: файл больше 28 МБ`); const data=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=no;r.readAsDataURL(file)}); const result=await api('/api/content/upload',{name:file.name,data}); state.selectedAssets.push(result.filename); } if(list) list.textContent=state.selectedAssets.length?`Загружено: ${files.map(x=>x.name).join(', ')}`:''; toast('Медиа загружены локально.'); } catch(err){ if(list) list.textContent=''; toast(err.message,true); }
  }
  if(e.target.id==='workflow-file'&&e.target.files?.[0]){
    try { const file=e.target.files[0]; const raw=await file.text(); await api('/api/workflow/import',{workflow:JSON.parse(raw)}); await reload(); toast('ComfyUI workflow импортирован.'); } catch(err){toast(err.message,true);}
  }
});
$('#mobile-menu').addEventListener('click',()=>$('#sidebar').classList.toggle('open'));
for(const dialog of [$('#lead-dialog'),$('#content-dialog')]) dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()});
window.addEventListener('hashchange',()=>{const v=location.hash.slice(1);if(['overview','leads','content','analytics','settings'].includes(v)&&v!==state.active){state.active=v;paint()}});

try { const initial=location.hash.slice(1); if(['overview','leads','content','analytics','settings'].includes(initial)) state.active=initial; await reload(); showNoticeFromQuery(); } catch(e){ $('#app-view').innerHTML=`<section class="panel"><h1>Не удалось загрузить Studio Signal</h1><p>${esc(e.message)}</p><button class="btn btn-primary" onclick="location.reload()">Повторить</button></section>`; }
