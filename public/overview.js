export function renderOverview({ state, esc, relative, fmt, badge, pageHeader }) {
  const d = state.data, leads = d.leads || [];
  const orders = leads.filter(l => (l.kind || 'orders') === 'orders');
  const prospects = leads.filter(l => l.kind === 'prospects');
  const pending = leads.filter(l => ['new','needs_review','draft_reply'].includes(l.status));
  const list = rows => {
    if (!rows.length) return '<div class="empty-state"><div class="empty-icon">◎</div><b>Записей пока нет</b><p>Запустите поиск в разделе «Лиды».</p></div>';
    return '<div class="overview-lead-list" tabindex="0">' + [...rows].sort((a,b) => new Date(b.created_at)-new Date(a.created_at)).map(l =>
      `<button class="overview-lead-row" data-lead="${esc(l.id)}">
        <span class="mini-avatar">${esc((l.username || 'T')[0].toUpperCase())}</span>
        <span class="overview-lead-copy"><b>@${esc(l.username || 'thread-user')}</b><span class="overview-lead-text">${esc(l.text)}</span>
          ${l.kind === 'prospects' && l.reply_draft ? `<span class="overview-lead-text"><b>Предложение</b> ${esc(l.reply_draft)}</span>` : ''}
          <span class="priority-meta"><span>${esc(relative(l.created_at))}</span><span>${esc(l.kind === 'prospects' ? 'Бюджет неизвестен' : l.budget || 'Бюджет не указан')}</span></span>
        </span>${badge(l.status)}
      </button>`).join('') + '</div>';
  };
  const card = (title, subtitle, rows) => `<section class="panel">
    <div class="panel-head"><div><h2>${title} <span class="overview-count">${rows.length}</span></h2><p>${subtitle}</p></div></div>
    ${list(rows)}</section>`;
  const queue = (d.content || []).filter(x => ['draft','approved','failed'].includes(x.status)).slice(0,3);
  const events = (d.events || []).slice(0,5);
  return `${pageHeader('Обзор','Все лиды, заказы и предложения видео в одном месте.',
    '<button class="btn btn-primary" data-action="scan">⌕ &nbsp;Сканировать Threads</button><button class="btn" data-nav="content">＋ &nbsp;Новый контент</button>')}
    <div class="grid kpi-grid">
      <article class="kpi-card"><div class="kpi-top">Все лиды <span class="kpi-icon">◎</span></div><div class="kpi-value">${leads.length}</div><div class="kpi-foot">Все записи в базе</div></article>
      <article class="kpi-card"><div class="kpi-top">Заказы <span class="kpi-icon">↗</span></div><div class="kpi-value">${orders.length}</div><div class="kpi-foot">Запросы на услуги студии</div></article>
      <article class="kpi-card"><div class="kpi-top">Предложения видео <span class="kpi-icon">▣</span></div><div class="kpi-value">${prospects.length}</div><div class="kpi-foot">Потенциальные клиенты</div></article>
      <article class="kpi-card"><div class="kpi-top">Нужны действия <span class="kpi-icon">◷</span></div><div class="kpi-value">${pending.length}</div><div class="kpi-foot">На проверке и в работе</div></article>
    </div>
    <div class="overview-lead-heading"><h2>Все лиды</h2><button class="text-link" data-nav="leads">Открыть раздел лидов ↗</button></div>
    <div class="overview-lead-grid">
      ${card('Заказы','Компании и люди, которые ищут подрядчика',orders)}
      ${card('Предложения видео','Бизнесы для персонального предложения',prospects)}
    </div>
    <div class="overview-bottom">
      <section class="panel"><div class="panel-head"><div><h2>Контент на проверке</h2><p>Материалы для одобрения</p></div><button class="text-link" data-nav="content">Открыть ↗</button></div>
      ${queue.length ? queue.map(c => `<div class="approval-item"><strong>${esc(c.title)}</strong><p>${esc(c.caption || c.hook || '')}</p><button class="btn btn-small" data-action="edit-content" data-id="${esc(c.id)}">Проверить</button></div>`).join('') : '<div class="empty-state"><b>Очередь свободна</b></div>'}</section>
      <section class="panel"><div class="panel-head"><div><h2>Последние события</h2><p>Журнал действий</p></div><button class="text-link" data-nav="analytics">Подробнее ↗</button></div>
      ${events.length ? events.map(e => `<div class="activity-row"><div>${esc(e.detail || e.kind)}<small>${esc(fmt(e.created_at))}</small></div></div>`).join('') : '<div class="activity-row">Событий пока нет.</div>'}</section>
    </div>`;
}
