import crypto from 'node:crypto';

const queries = [
  '"рекламное агентство" "t.me" 3D анимация',
  '"видеопродакшен" "t.me" рекламные ролики',
  '"event агентство" "t.me" LED экраны',
  '"креативное агентство" "t.me" моушн дизайн'
];
const day = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
const dayStart = () => new Date(day() + 'T00:00:00+03:00').toISOString();
const fallback = 'Здравствуйте! Мы создаём рекламные ролики, 2D/3D-анимацию и контент для LED-экранов. Если у вас есть подходящий проект, будем рады обсудить задачу и показать релевантные работы.';

export function createB2B({ db, generateText, addEvent, sendTelegram }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS b2b_companies (
      id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', telegram TEXT NOT NULL DEFAULT '',
      draft TEXT NOT NULL DEFAULT '', invite TEXT UNIQUE NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'candidate',
      created_at TEXT NOT NULL, sent_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS b2b_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const q = sql => db.prepare(sql);
  const get = key => q('SELECT value FROM b2b_state WHERE key=?').get(key)?.value || '';
  const put = (key, value) => q('INSERT INTO b2b_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  const token = () => process.env.B2B_TELEGRAM_BOT_TOKEN || '';
  const searchKey = () => process.env.BRAVE_SEARCH_API_KEY || '';
  const cap = () => Math.min(30, Math.max(20, Number(get('cap')) || 25));
  let busy = false, polling = false;
  const stamp = () => new Date().toISOString();
  function row(id) {
    const r = q('SELECT * FROM b2b_companies WHERE id=?').get(String(id));
    if (!r) throw new Error('Компания не найдена.');
    return r;
  }
  async function telegram(method, body) {
    if (!token()) throw new Error('Настройте B2B_TELEGRAM_BOT_TOKEN.');
    let response;
    try {
      response = await fetch('https://api.telegram.org/bot' + token() + '/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
      });
    } catch { throw new Error('Telegram недоступен.'); }
    const data = await response.json();
    if (!data.ok) throw new Error('Telegram отклонил запрос: ' + String(data.description || response.status).slice(0, 180));
    return data.result;
  }
  function publicState() {
    const bot = get('bot_username');
    return {
      searchConfigured: Boolean(searchKey()), botConfigured: Boolean(token()), botUsername: bot,
      enabled: get('enabled') === 'true', cap: cap(), lastScan: get('last_scan'),
      error: get('error'), sentToday: q("SELECT count(*) n FROM b2b_companies WHERE sent_at>=?").get(dayStart()).n,
      companies: q('SELECT * FROM b2b_companies ORDER BY created_at DESC LIMIT 300').all().map(r => ({
        ...r, chat_id: undefined, invite: undefined,
        inviteUrl: bot ? 'https://t.me/' + bot + '?start=' + r.invite : ''
      }))
    };
  }
  async function discover() {
    if (busy) throw new Error('Поиск уже выполняется.');
    if (!searchKey()) throw new Error('Добавьте BRAVE_SEARCH_API_KEY в переменные окружения.');
    busy = true;
    let added = 0;
    try {
      for (const query of queries) {
        const url = new URL('https://api.search.brave.com/res/v1/web/search');
        url.search = new URLSearchParams({ q: query, count: '20', search_lang: 'ru' });
        const response = await fetch(url, { headers: { 'X-Subscription-Token': searchKey(), Accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
        if (!response.ok) throw new Error('Поиск вернул HTTP ' + response.status);
        const data = await response.json();
        for (const item of data.web?.results || []) {
          if (added >= cap()) break;
          let source;
          try { const u = new URL(item.url); if (!['https:', 'http:'].includes(u.protocol)) continue; u.hash = ''; source = u.href; } catch { continue; }
          const description = String(item.description || '').replace(/<[^>]*>/g, '').slice(0, 1200);
          const candidate = (source + ' ' + description).match(/https?:\/\/t\.me\/[a-zA-Z][a-zA-Z0-9_]{4,31}\b/i)?.[0] || '';
          if (!candidate) continue;
          const title = String(item.title || new URL(source).hostname).replace(/<[^>]*>/g, '').slice(0, 180);
          const result = q(`INSERT OR IGNORE INTO b2b_companies(id,source,name,description,telegram,draft,invite,created_at)
            VALUES(?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(), source, title, description, candidate, fallback, crypto.randomBytes(18).toString('base64url'), stamp());
          added += Number(result.changes);
        }
        if (added >= cap()) break;
      }
      put('last_scan', day()); put('error', '');
      addEvent('b2b_scan', 'Новых кандидатов: ' + added);
      if (added) await sendTelegram('🏢 B2B-поиск завершён. Новых кандидатов: ' + added + '. Проверьте раздел B2B на сайте.');
      return { added };
    } catch (e) { put('error', e.message); throw e; }
    finally { busy = false; }
  }
  async function poll() {
    if (!token() || polling) return;
    polling = true;
    try {
      if (!get('bot_username')) {
        const me = await telegram('getMe', {});
        put('bot_username', me.username);
      }
      const updates = await telegram('getUpdates', { offset: Number(get('offset')) || 0, timeout: 0, allowed_updates: ['message'] });
      for (const update of updates) {
        const m = update.message;
        const invite = m?.chat?.type === 'private' && typeof m.text === 'string' && m.text.match(/^\/start(?:@\w+)? ([A-Za-z0-9_-]+)$/)?.[1];
        if (invite) {
          const company = q('SELECT * FROM b2b_companies WHERE invite=?').get(invite);
          if (company && company.status === 'candidate') {
            q("UPDATE b2b_companies SET chat_id=?,status='consented' WHERE id=?").run(String(m.chat.id), company.id);
          }
        }
        put('offset', update.update_id + 1);
      }
      const count = q("SELECT count(*) n FROM b2b_companies WHERE sent_at>=?").get(dayStart()).n;
      const ready = q("SELECT * FROM b2b_companies WHERE status='consented' ORDER BY created_at LIMIT ?").all(Math.max(0, cap() - count));
      for (const company of ready) {
        let draft = company.draft || fallback;
        if (draft === fallback) {
          try {
            const generated = await generateText('Напиши короткое персональное предложение от моушн-студии на русском. Услуги: 2D/3D motion, AI-ролики, LED, персонажная анимация. Используй только подтверждённые факты, не выдумывай кейсы, цены и потребности. Компания: ' + company.name + '. Описание из поиска: ' + company.description, 350);
            if (generated?.trim()) draft = generated.trim().slice(0, 3500);
          } catch { /* При недоступности ИИ используем сохранённый базовый текст. */ }
          q('UPDATE b2b_companies SET draft=? WHERE id=?').run(draft, company.id);
        }
        await telegram('sendMessage', { chat_id: company.chat_id, text: draft });
        q("UPDATE b2b_companies SET status='sent',sent_at=? WHERE id=?").run(stamp(), company.id);
        addEvent('b2b_sent', company.name);
      }
    } catch (e) { put('error', e.message); }
    finally { polling = false; }
  }
  async function handle(method, route, body) {
    if (method === 'GET' && route === '/api/b2b/state') return publicState();
    if (method !== 'POST') throw new Error('Метод не поддерживается.');
    if (route === '/api/b2b/settings') {
      const n = Number(body.cap);
      if (!Number.isInteger(n) || n < 20 || n > 30) throw new Error('Лимит должен быть от 20 до 30.');
      put('cap', n); put('enabled', body.enabled === true ? 'true' : 'false');
      return { ok: true };
    }
    if (route === '/api/b2b/scan') return discover();
    if (route === '/api/b2b/draft') {
      const company = row(body.id);
      const draft = await generateText('Напиши короткое деловое предложение от моушн-студии на русском. Услуги: 2D/3D motion, AI-ролики, LED, персонажная анимация. Используй только подтверждённые факты, не выдумывай кейсы и цены. Данные компании: ' + company.name + '. Описание: ' + company.description, 350);
      q('UPDATE b2b_companies SET draft=? WHERE id=?').run(draft.slice(0, 3500), company.id);
      return { draft };
    }
    if (route === '/api/b2b/update') {
      const company = row(body.id);
      const draft = String(body.draft || '').trim().slice(0, 3500);
      const telegramUrl = String(body.telegram || '').trim();
      if (!draft || (telegramUrl && !/^https:\/\/t\.me\/[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(telegramUrl))) throw new Error('Проверьте текст и ссылку Telegram.');
      q('UPDATE b2b_companies SET draft=?,telegram=? WHERE id=?').run(draft, telegramUrl, company.id);
      return { ok: true };
    }
    throw new Error('Маршрут не найден.');
  }
  function start() {
    const tick = () => {
      void poll();
      if (get('enabled') === 'true' && searchKey() && get('last_attempt') !== day()) {
        put('last_attempt', day());
        void discover().catch(e => addEvent('b2b_scan_error', e.message));
      }
    };
    tick(); setInterval(tick, 15000).unref();
  }
  return { handle, start };
}
