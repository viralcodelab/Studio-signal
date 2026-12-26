import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createB2B } from './b2b.mjs';
import { VIDEO_PROSPECT_TERMS, classifyVideoProspect } from './lead-rules.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!process.env[key]) process.env[key] = value;
  }
}
const PORT = Number(process.env.PORT || 4317);
// На Railway биндим на 0.0.0.0, локально — 127.0.0.1
const HOST = process.env.RAILWAY_ENVIRONMENT ? '0.0.0.0' : '127.0.0.1';
// SQLite на persistent volume (Railway: /data, локально: ./data)
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'app.db');
const MEDIA_DIR = path.join(ROOT, 'media');
const WORKFLOW_DIR = path.join(ROOT, 'workflows');
const API_VERSION = process.env.META_API_VERSION || 'v27.0';
const THREADS_GRAPH = process.env.THREADS_GRAPH_URL || 'https://graph.threads.com/v1.0';
const IG_GRAPH = process.env.INSTAGRAM_GRAPH_URL || `https://graph.instagram.com/${API_VERSION}`;
const OPENROUTER_BASE = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const OPENROUTER_DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const APIFY_MONTHLY_BUDGET_USD = 5;
const APIFY_WARNING_USD = 4;
const APIFY_MAX_PER_SCAN_USD = 0.05;
const MOTION_CLIENT_SEARCH_TERMS = [
  'ищу моушн-дизайнера',
  'заказать 3D анимацию',
  'нужна 2D анимация',
  'ищу студию для рекламного ролика',
  'нужен ИИ ролик',
  'анимация для LED экранов',
  'нужна персонажная анимация'
];
const MIN_LEAD_BUDGET_RUB = 30000;
const THREADS_SCAN_TIMEZONE = process.env.THREADS_SCAN_TIMEZONE || 'Europe/Moscow';
const IG_REDIRECT = process.env.INSTAGRAM_REDIRECT_URI || `${APP_URL}/oauth/instagram/callback`;
const THREADS_REDIRECT = process.env.THREADS_REDIRECT_URI || `${APP_URL}/oauth/threads/callback`;

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(WORKFLOW_DIR, { recursive: true });

const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS connections (
    provider TEXT PRIMARY KEY, user_id TEXT NOT NULL, username TEXT,
    token_cipher TEXT NOT NULL, expires_at TEXT, metadata TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, external_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL, username TEXT, text TEXT NOT NULL, permalink TEXT,
    created_at TEXT, status TEXT NOT NULL DEFAULT 'new', score INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '', need TEXT NOT NULL DEFAULT '', budget TEXT NOT NULL DEFAULT '',
    timing TEXT NOT NULL DEFAULT '', reply_draft TEXT NOT NULL DEFAULT '',
    sent_reply TEXT NOT NULL DEFAULT '', auto_reply_attempted_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
    UNIQUE(platform, external_id), UNIQUE(platform, dedupe_key)
  );
  CREATE TABLE IF NOT EXISTS dismissed_leads (
    platform TEXT NOT NULL, external_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
    PRIMARY KEY(platform, external_id), UNIQUE(platform, dedupe_key)
  );
  CREATE TABLE IF NOT EXISTS content (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, concept TEXT NOT NULL DEFAULT '',
    script TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '',
    hook TEXT NOT NULL DEFAULT '', media_path TEXT NOT NULL DEFAULT '', media_url TEXT NOT NULL DEFAULT '',
    platforms TEXT NOT NULL DEFAULT '["threads"]', status TEXT NOT NULL DEFAULT 'draft',
    scheduled_at TEXT, published_at TEXT, external_id TEXT NOT NULL DEFAULT '',
    metadata TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS insights (
    id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, scope TEXT NOT NULL,
    external_id TEXT NOT NULL, content_id TEXT NOT NULL DEFAULT '', metrics TEXT NOT NULL,
    collected_at TEXT NOT NULL, UNIQUE(provider,scope,external_id)
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);
const contentColumns = new Set(db.prepare('PRAGMA table_info(content)').all().map(row => row.name));
if (!contentColumns.has('ai_generated')) db.exec('ALTER TABLE content ADD COLUMN ai_generated INTEGER NOT NULL DEFAULT 0');
const leadColumns = new Set(db.prepare('PRAGMA table_info(leads)').all().map(row => row.name));
if (!leadColumns.has('outcome')) db.exec("ALTER TABLE leads ADD COLUMN outcome TEXT NOT NULL DEFAULT ''");
if (!leadColumns.has('auto_reply_attempted_at')) db.exec("ALTER TABLE leads ADD COLUMN auto_reply_attempted_at TEXT NOT NULL DEFAULT ''");
if (!leadColumns.has('kind')) db.exec("ALTER TABLE leads ADD COLUMN kind TEXT NOT NULL DEFAULT 'orders'");
if (!leadColumns.has('draft_attempted_at')) db.exec("ALTER TABLE leads ADD COLUMN draft_attempted_at TEXT NOT NULL DEFAULT ''");

const secretPath = path.join(ROOT, 'data', '.token-key');
if (!fs.existsSync(secretPath)) fs.writeFileSync(secretPath, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
const tokenKey = fs.readFileSync(secretPath);
function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}
function unseal(value) {
  const [iv, tag, body] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
}

const defaults = {
  lead_scan_mode: 'orders',
  scan_interval_minutes: '480',
  auto_scan: 'true',
  scan_mode: 'interval5',
  scan_time_1: '09:00',
  scan_time_2: '14:00',
  scan_time_3: '19:00',
  scan_timezone: THREADS_SCAN_TIMEZONE,
  auto_reply: 'true',
  auto_reply_daily_cap: '3',
  approval_required: 'true',
  comfy_url: process.env.COMFY_URL || 'http://127.0.0.1:8188',
  comfy_workflow: process.env.COMFY_WORKFLOW || '',
  openai_model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
  public_media_base_url: process.env.PUBLIC_MEDIA_BASE_URL || '',
  brand_brief: '',
  ffmpeg_path: process.env.FFMPEG_PATH || 'ffmpeg',
  // Бренд для рендера
  brand_bg_color: '#0A0A0F',
  brand_bg_gradient: '',
  brand_font_path: '',
  brand_font_size: '72',
  brand_font_color: 'white',
  brand_box_color: '0x000000CC',
  // Недельная генерация
  auto_weekly_content: 'false',
  weekly_concept: 'Рекламный ролик для моушн-студии: быстро, качественно, под ключ',
  // Telegram уведомления
  telegram_bot_token: process.env.TELEGRAM_BOT_TOKEN || '',
  telegram_chat_id: process.env.TELEGRAM_CHAT_ID || ''
};
for (const [k, v] of Object.entries(defaults)) db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k, v);

const oauthStates = new Map();
const lastRefreshAttempt = new Map();
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const stmt = (sql) => db.prepare(sql);
const b2b = createB2B({ db, generateText, addEvent, sendTelegram });
function setting(key) { return stmt('SELECT value FROM settings WHERE key=?').get(key)?.value ?? ''; }
function internalState(key) { return stmt('SELECT value FROM app_state WHERE key=?').get(key)?.value ?? ''; }
function setInternalState(key, value) {
  stmt('INSERT INTO app_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}
function saveSettings(patch) {
  if (Object.hasOwn(patch, 'lead_scan_mode') && !['orders','prospects'].includes(String(patch.lead_scan_mode))) throw new Error('Неизвестный режим поиска.');
  if (Object.hasOwn(patch, 'scan_mode') && !['interval5', 'interval10', 'daily'].includes(String(patch.scan_mode))) throw new Error('Выберите режим сканирования.');
  const scheduleKeys = ['scan_time_1', 'scan_time_2', 'scan_time_3', 'scan_timezone'];
  if (scheduleKeys.some(key => Object.hasOwn(patch, key))) {
    const times = scheduleKeys.slice(0, 3).map(key => String(patch[key] ?? setting(key)));
    if (times.some(time => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) || new Set(times).size !== 3) throw new Error('Укажите три разных времени в формате ЧЧ:ММ.');
    const timezone = String(patch.scan_timezone ?? setting('scan_timezone'));
    try { new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).format(); }
    catch { throw new Error('Укажите корректный часовой пояс, например Europe/Moscow.'); }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in defaults)) continue;
    stmt('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  }
}
if (internalState('threads_scan_interval5_v1') !== 'done') {
  saveSettings({ scan_mode: 'interval5', auto_scan: 'true' });
  setInternalState('threads_scan_interval5_v1', 'done');
}
// Однократно включаем заказанное расписание и меняем старые общие запросы на поиск "монтаж".
if (internalState('threads_video_scan_v1') !== 'done') {
  saveSettings({ auto_scan: 'true', scan_interval_minutes: '480' });
  setInternalState('threads_video_scan_v1', 'done');
}
if (internalState('threads_auto_reply_v1') !== 'done') {
  saveSettings({ auto_reply: 'true', auto_reply_daily_cap: '3' });
  setInternalState('threads_auto_reply_v1', 'done');
}
// Переходим на ручную отправку через Threads Web Intent: ответ остаётся подготовленным,
// а публикацию подтверждает пользователь в Threads. API-автоответ доступен отдельно.
if (internalState('threads_manual_reply_handoff_v1') !== 'done') {
  saveSettings({ auto_reply: 'false' });
  setInternalState('threads_manual_reply_handoff_v1', 'done');
}
function addEvent(kind, detail = '') { stmt('INSERT INTO events(kind,detail,created_at) VALUES(?,?,?)').run(kind, String(detail).slice(0, 1000), now()); }

async function sendTelegram(text, options = {}) {
  const token = String(options.token ?? (setting('telegram_bot_token') || process.env.TELEGRAM_BOT_TOKEN || '')).trim();
  const chatId = String(options.chatId ?? (setting('telegram_chat_id') || process.env.TELEGRAM_CHAT_ID || '')).trim();
  try {
    if (!token || !chatId) throw new Error('Заполните Bot Token и Chat ID.');
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), parse_mode: 'HTML' }),
      signal: AbortSignal.timeout(5000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error(result.description || `Telegram API вернул HTTP ${response.status}`);
  } catch (e) {
    const message = String(e.message || 'Ошибка соединения с Telegram').split(token || '\u0000').join('[скрыто]');
    addEvent('telegram_error', message);
    if (options.throwOnError) throw new Error(message);
  }
}
async function notifyScanError(error) {
  if (error.code === 'APIFY_BUDGET_LIMIT') return;
  const detail = String(error.message || 'Неизвестная ошибка')
    .replaceAll(process.env.APIFY_API_TOKEN || '\u0000', '[скрыто]')
    .replace(/[&<>]/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;' })[ch]).slice(0, 1000);
  await sendTelegram('❌ <b>Ошибка сканирования Threads</b>\n' + detail);
}
async function sendScanSummary(scan, autoReplyResult) {
  if (!scan.added) return;
  const escapeHtml = value => String(value || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
  const leadLines = (scan.newLeads || []).slice(0, 5).map(lead => {
    let url = '';
    try {
      const parsed = new URL(lead.permalink);
      if (parsed.protocol === 'https:' && ['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'].includes(parsed.hostname)) url = parsed.href;
    } catch {}
    const name = escapeHtml(lead.username ? '@' + lead.username : 'Пост Threads');
    return (url ? '<a href="' + escapeHtml(url) + '">' + name + '</a>' : name) + ' — ' + escapeHtml(lead.text.slice(0, 120));
  }).join('\n');
  const autoReplies = typeof autoReplyResult === 'number' ? { sent: autoReplyResult, failed: 0 } : (autoReplyResult || { sent: 0, failed: 0 });
  const rows = qualifiedLeadRows().filter(lead => lead.platform === 'threads');
  const counts = { total: rows.length, awaiting: rows.filter(lead => ['new','needs_review','draft_reply'].includes(lead.status)).length };
  const budgetLine = scan.budget ? `\nApify за цикл: $${scan.budget.spent.toFixed(2)} / $${scan.budget.limit.toFixed(2)}` : '';
await sendTelegram(`📊 <b>Скан Threads завершён</b>\nНовых лидов в этом запуске: ${scan.added}\nВсего лидов в базе: ${counts.total || 0}\nОжидают обработки: ${counts.awaiting || 0}\nНерелевантных постов отсеяно: ${scan.rejected || 0}\nАвтокомментариев отправлено: ${autoReplies.sent}\nОшибок автоотправки: ${autoReplies.failed}${budgetLine}${leadLines ? '\n\n' + leadLines : ''}`);
}
function publicConnection(provider) {
  const c = stmt('SELECT user_id,username,expires_at,updated_at FROM connections WHERE provider=?').get(provider);
  return c ? { connected: true, ...c } : { connected: false };
}

function aiProviderStatus() {
  if (process.env.OPENROUTER_API_KEY) {
    const model = process.env.OPENROUTER_MODEL || OPENROUTER_DEFAULT_MODEL;
    return { configured: true, provider: 'OpenRouter', model, free: model.endsWith(':free') };
  }
  if (process.env.OPENAI_API_KEY) {
    return { configured: true, provider: 'OpenAI', model: process.env.OPENAI_MODEL || setting('openai_model') || 'gpt-4.1-mini', free: false };
  }
  return { configured: false, provider: '', model: '', free: false };
}

function completionText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text || '').join('').trim();
  return '';
}

async function generateText(prompt, maxTokens) {
  if (process.env.GROQ_API_KEY) {
    const isScriptGen = maxTokens > 1000 || prompt.includes('JSON-массив') || prompt.includes('сценари');
    const body = {
      model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.3
    };
    if (!isScriptGen) body.response_format = { type: 'json_object' };
    const result = await fetchJSON('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify(body)
    }, 60_000);
    const out = completionText(result.choices?.[0]?.message?.content);
    if (!out) throw new Error('Groq не вернул текст. Проверьте лимиты и модель.');
    return out;
  }
  if (process.env.OPENROUTER_API_KEY) {
    const result = await fetchJSON(`${OPENROUTER_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL || OPENROUTER_DEFAULT_MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        reasoning: { effort: 'low', exclude: true }
      })
    }, 120_000);
    const out = completionText(result.choices?.[0]?.message?.content);
    if (!out) throw new Error('OpenRouter не вернул текст. Проверьте лимиты и выбранную модель.');
    return out;
  }
  if (process.env.OPENAI_API_KEY) {
    const result = await fetchJSON('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: process.env.OPENAI_MODEL || setting('openai_model') || 'gpt-4.1-mini', input: prompt, max_output_tokens: maxTokens })
    });
    const out = result.output_text || result.output?.flatMap(x => x.content || []).find(x => x.type === 'output_text')?.text;
    if (!out) throw new Error('OpenAI не вернул текст');
    return out.trim();
  }
  throw new Error('Настройте OPENROUTER_API_KEY или OPENAI_API_KEY в локальном .env.');
}
function tokenFor(provider) {
  const c = stmt('SELECT token_cipher FROM connections WHERE provider=?').get(provider);
  if (!c) throw new Error(`${provider} не подключён`);
  return unseal(c.token_cipher);
}
function storeConnection(provider, userId, username, accessToken, expiresIn, metadata = {}) {
  const expiresAt = expiresIn ? new Date(Date.now() + Number(expiresIn) * 1000).toISOString() : null;
  stmt(`INSERT INTO connections(provider,user_id,username,token_cipher,expires_at,metadata,updated_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(provider) DO UPDATE SET user_id=excluded.user_id,username=excluded.username,
    token_cipher=excluded.token_cipher,expires_at=excluded.expires_at,metadata=excluded.metadata,updated_at=excluded.updated_at`)
    .run(provider, String(userId), username || '', seal(accessToken), expiresAt, JSON.stringify(metadata), now());
}

async function fetchJSON(url, options = {}, timeoutMs = 45_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 1500) }; }
  if (!response.ok || data?.error) {
    const msg = data?.error?.message || data?.error_description || data?.message || `HTTP ${response.status}`;
    throw new Error(msg);
  }
  return data;
}
async function getApifyMonthlyUsage(apiToken) {
  const report = await fetchJSON('https://api.apify.com/v2/users/me/usage/monthly', {
    headers: { authorization: `Bearer ${apiToken}` }
  });
  const data = report.data || report;
  const spent = Number(data.totalUsageCreditsUsdAfterVolumeDiscount);
  if (!Number.isFinite(spent)) throw new Error('Apify не вернул текущий расход аккаунта; скан остановлен, чтобы не превысить бюджет.');
  const cycleStart = data.usageCycle?.startAt || '';
  setInternalState('apify_usage_usd', spent.toFixed(4));
  setInternalState('apify_usage_cycle_start_at', cycleStart);
  if (spent >= APIFY_WARNING_USD) {
    const cycle = cycleStart || new Date().toISOString().slice(0, 7);
    if (internalState('apify_warning_cycle') !== cycle && (setting('telegram_bot_token') || process.env.TELEGRAM_BOT_TOKEN) && (setting('telegram_chat_id') || process.env.TELEGRAM_CHAT_ID)) {
      try {
        await sendTelegram(`⚠️ <b>Расход Apify достиг $${APIFY_WARNING_USD.toFixed(2)}</b>\nПотрачено $${spent.toFixed(2)} из $${APIFY_MONTHLY_BUDGET_USD.toFixed(2)} за расчётный цикл.`, { throwOnError: true });
        setInternalState('apify_warning_cycle', cycle);
      } catch { /* Повторим уведомление при следующей проверке расхода. */ }
    }
  }
  return { spent, cycleStart };
}
function paramsForm(obj) { return new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])); }
function graphUrl(base, endpoint, query = {}) {
  const url = new URL(`${base}/${endpoint.replace(/^\//, '')}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') url.searchParams.set(key, value);
  return url;
}
async function graphPost(base, endpoint, fields, accessToken) {
  const body = paramsForm({ ...fields, access_token: accessToken });
  return fetchJSON(`${base}/${endpoint.replace(/^\//, '')}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
}
async function graphGet(base, endpoint, fields, accessToken) {
  return fetchJSON(graphUrl(base, endpoint, { ...fields, access_token: accessToken }));
}
function normalizeText(s) { return String(s || '').toLocaleLowerCase('ru').replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' '); }
function rubleBudget(text) {
  const body = String(text || '').replace(/\u00a0/g, ' ');
  const amounts = /(\d{1,3}(?: \d{3})+|\d+(?:[.,]\d+)?)\s*(тыс\.?|тысяч(?:а|и)?|[кk])?\s*(?:[–—-]\s*(\d{1,3}(?: \d{3})+|\d+(?:[.,]\d+)?)\s*(тыс\.?|тысяч(?:а|и)?|[кk])?\s*)?(₽|руб(?:лей|ля|ль)?\.?|р\.?(?!\p{L})|RUB)(?!\p{L})/giu;
  const value = (n, unit) => Number(n.replace(/ /g, '').replace(/([.,])(\d{3})$/, '$2').replace(',', '.')) * (unit ? 1000 : 1);
  const found = [];
  for (const match of body.matchAll(amounts)) {
    const before = body.slice(Math.max(0, match.index - 35), match.index);
    if (/(?:до|не\s+более|максимум)\s*$/iu.test(before)) continue;
    if (/^\s*(?:за\s+(?:секунд|минут|час|кадр)|\/(?:сек|мин|час|кадр))/iu.test(body.slice(match.index + match[0].length))) continue;
    const minimum = value(match[1], match[2] || match[4]);
    if (Number.isFinite(minimum) && minimum > 0) found.push({ minimum, label: match[0].trim(), explicit: /бюджет|выдел|смет|за\s+проект/iu.test(before) });
  }
  return found.find(x => x.explicit) || found[0] || null;
}
function isVideoEditingRequest(text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!body) return false;
  const videoService = /(?:моушн|моушен|motion\s*(?:design|animation)|(?:2d|3d|2д|3д)[\s-]*(?:анимац|мульт|моушн|моушен)|персонажн\w*\s+анимац|(?:ии|ai)[\s-]*(?:ролик|видео|анимац)|(?:ролик|видео|анимац).{0,35}(?:ии\b|нейросет|led|л[еэ]д)|(?:led|л[еэ]д)[\s-]*(?:экран|панел)|рекламн\w*\s+(?:ролик|анимац)|видеоролик|видеомонтаж|монтаж\s+(?:видео|ролик|рилс|reels)|(?:видео|ролик|рилс|reels|shorts)\s+(?:для|на|под))/iu.test(body);
  const buyerIntent = /(?:ищу|ищем|нужен|нужна|нужно|нужны|требуется|требуются|заказать|закажу|куплю|ищет|посоветуйте|кто\s+(?:может|умеет|сделает|смонтирует)|есть\s+задач|ищем\s+(?:исполнител|подрядчик|специалист|студию|команду))/iu.test(body);
  const sellerPromo = /(?:ищу\s+(?:заказ(?:ы|ов)?|клиент(?:а|ов)?|работу)|принимаю\s+заказ|беру\s+заказ|ищу\s+клиентов|пакет(?:ы)?\s+reels|мой\s+прайс|портфолио|услуги\s+(?:монтажа|анимации)|(?:монтирую|смонтирую|делаю|создаю)\s+(?:видео|ролики|reels|рилс|анимаци)|монтаж\s+от\s+\d|от\s+\d[\d\s]*(?:₽|руб|р\b).{0,50}(?:ролик|reels|монтаж)|кому\s+(?:нужен|нужна|нужно|нужны).{0,90}(?:пишите|напишите|обращайтесь))/iu.test(body);
  const unrelated = /(?:ваканси|зарплат|ищу\s+работу|резюме|курсы?|обучени|репетитор|экзамен|сдам\s+квартир|сниму\s+квартир|ищу\s+(?:мужа|жену|спонсор)|познаком(?:иться|люсь)|гипсокартон|ремонт\s+квартир|строительств|монтаж\s+(?:мебел|окон|двер|кухн|кондиционер|сантехн|электрик)|сборк[аеи]\s+мебел)/iu.test(body);
  return videoService && buyerIntent && !sellerPromo && !unrelated && (rubleBudget(body)?.minimum || 0) >= MIN_LEAD_BUDGET_RUB;
}
function extractQualification(text, timestamp) {
  const t = text.toLocaleLowerCase('ru');
  const ageHours = Math.max(0, (Date.now() - new Date(timestamp || now()).getTime()) / 3_600_000);
  const freshness = Math.max(0, Math.round(25 - ageHours / 4));
  const needMatch = text.match(/(?:нужен|нужна|нужно|ищу|интересует|требуется|хочу|посоветуйте|подскажите|кто\s+(?:может|умеет))\s+[^.!?\n]{2,100}/iu);
  const budgetMatch = rubleBudget(text);
  const timingMatch = text.match(/(?:срочно|сегодня|на этой неделе|на следующей неделе|через\s+недел|в течение\s+\d+\s*(?:дн|нед|мес)|до\s+(?:конца|\d|понедельник|вторник|среды|четверга|пятницы|субботы|воскресенья|пн|вт|ср|чт|пт|сб|вс)|к\s+\d{1,2})[^.!?\n]*/iu);
  let score = freshness;
  if (needMatch) score += 25;
  if (budgetMatch) score += 25;
  if (timingMatch) score += 25;
  if (/подрядчик|специалист|услуга|заказать|стоимость|коммерческ|клиент/i.test(t)) score += 10;
  score = Math.min(100, score);
  const missing = [];
  if (!needMatch) missing.push('задача неясна');
  if (!budgetMatch) missing.push('бюджет не указан');
  if (!timingMatch) missing.push('сроки не указаны');
  return { score, need: needMatch?.[0] || '', budget: budgetMatch?.label || '', timing: timingMatch?.[0] || '', reason: `${freshness ? 'свежий пост' : 'старый пост'}; ${missing.length ? `уточнить: ${missing.join(', ')}` : 'задача, бюджет и сроки указаны'}`, needsHuman: missing.length > 0 };
}
function addLead(item, platform = 'threads', kind = 'orders') {
  const text = item.text || '';
  const dedupe = crypto.createHash('sha256').update(`${String(item.username || '').toLowerCase()}|${normalizeText(text)}`).digest('hex');
  const q = extractQualification(text, item.timestamp);
  if (stmt('SELECT 1 FROM dismissed_leads WHERE platform=? AND (external_id=? OR dedupe_key=?)').get(platform, String(item.id || ''), dedupe)) return { added: false, status: 'dismissed' };
  const id = uuid();
  const sensitive = /медицин|лечени|диагноз|болезн|кредит|ипотек|долг|инвести|юрид|адвокат|преступлен|судеб|психолог|насили|дискримин|увольн|пособи/i.test(text);
  const prospect = kind === 'prospects' ? classifyVideoProspect(text) : null;
  if (kind === 'prospects' && !prospect) return { added: false, status: 'rejected' };
  const status = kind === 'prospects' || q.needsHuman || sensitive ? 'needs_review' : 'new';
  const reason = prospect?.reason || (sensitive ? `${q.reason}; чувствительная тема — проверка человеком` : q.reason);
  const score = prospect?.score ?? q.score;
  const result = stmt(`INSERT OR IGNORE INTO leads(id,platform,external_id,dedupe_key,username,text,permalink,created_at,status,score,reason,need,budget,timing,updated_at,kind)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, platform, String(item.id || id), dedupe, item.username || '', text,
      item.permalink || '', item.timestamp || now(), status, score, reason, prospect ? 'Предложить рекламное видео' : q.need, prospect ? '' : q.budget, prospect ? '' : q.timing, now(), kind);
  return result.changes ? { added: true, status, score } : { added: false, status: 'duplicate' };
}
function qualifiedLeadRows() {
  return stmt("SELECT * FROM leads ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,score DESC,created_at DESC")
    .all().filter(lead => lead.kind === 'prospects' ? Boolean(classifyVideoProspect(lead.text)) : isVideoEditingRequest(lead.text))
    .map(lead => ({ ...lead, budget: lead.kind === 'prospects' ? '' : rubleBudget(lead.text)?.label || '' }));
}

async function exchangeThreads(code) {
  const clientId = process.env.THREADS_APP_ID;
  const clientSecret = process.env.THREADS_APP_SECRET;
  if (!clientId || !clientSecret) throw new Error('В .env не заполнены THREADS_APP_ID и THREADS_APP_SECRET');
  const short = await fetchJSON('https://graph.threads.com/oauth/access_token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: paramsForm({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: THREADS_REDIRECT, code })
  });
  let token = short.access_token;
  let expiry = short.expires_in || 3600;
  try {
    const long = await fetchJSON(graphUrl('https://graph.threads.com', 'access_token', {
      grant_type: 'th_exchange_token', client_secret: clientSecret, access_token: token
    }));
    if (long.access_token) { token = long.access_token; expiry = long.expires_in || 5_184_000; }
  } catch (e) { addEvent('token_exchange_note', e.message); }
  const me = await graphGet(THREADS_GRAPH, 'me', { fields: 'id,username' }, token);
  storeConnection('threads', me.id || short.user_id, me.username, token, expiry, { scopes: short.permissions || [] });
  addEvent('threads_connected', me.username || me.id);
}

async function exchangeInstagram(code) {
  const clientId = process.env.INSTAGRAM_APP_ID;
  const clientSecret = process.env.INSTAGRAM_APP_SECRET;
  if (!clientId || !clientSecret) throw new Error('В .env не заполнены INSTAGRAM_APP_ID и INSTAGRAM_APP_SECRET');
  const short = await fetchJSON('https://api.instagram.com/oauth/access_token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: paramsForm({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: IG_REDIRECT, code })
  });
  let token = short.access_token;
  let expiry = short.expires_in || 5_184_000;
  try {
    const long = await fetchJSON(graphUrl('https://graph.instagram.com', 'access_token', {
      grant_type: 'ig_exchange_token', client_secret: clientSecret, access_token: token
    }));
    if (long.access_token) { token = long.access_token; expiry = long.expires_in || 5_184_000; }
  } catch (e) { addEvent('instagram_token_note', e.message); }
  const me = await graphGet(IG_GRAPH, 'me', { fields: 'user_id,username' }, token);
  storeConnection('instagram', me.user_id || me.id || short.user_id, me.username, token, expiry, {});
  addEvent('instagram_connected', me.username || me.user_id || 'Instagram');
}

async function refreshLongLivedTokens() {
  for (const provider of ['threads', 'instagram']) {
    const c = stmt('SELECT token_cipher,expires_at FROM connections WHERE provider=?').get(provider);
    if (!c || !c.expires_at || new Date(c.expires_at).getTime() - Date.now() > 7 * 86400_000) continue;
    if (Date.now() - (lastRefreshAttempt.get(provider) || 0) < 6 * 3600_000) continue;
    lastRefreshAttempt.set(provider, Date.now());
    try {
      const base = provider === 'threads' ? 'https://graph.threads.com' : 'https://graph.instagram.com';
      const grant = provider === 'threads' ? 'th_refresh_token' : 'ig_refresh_token';
      const data = await fetchJSON(graphUrl(base, 'refresh_access_token', { grant_type: grant, access_token: unseal(c.token_cipher) }));
      if (data.access_token) stmt('UPDATE connections SET token_cipher=?,expires_at=?,updated_at=? WHERE provider=?')
        .run(seal(data.access_token), new Date(Date.now() + (data.expires_in || 5_184_000) * 1000).toISOString(), now(), provider);
      addEvent('token_refreshed', provider);
    } catch (e) { addEvent('token_refresh_error', `${provider}: ${e.message}`); }
  }
}

let apifyScanInProgress = false;
async function scanThreads() {
  if (apifyScanInProgress) throw new Error('Сканирование уже выполняется. Дождитесь его завершения.');
  const apiToken = process.env.APIFY_API_TOKEN;
  if (!apiToken) throw new Error('Добавьте APIFY_API_TOKEN в .env (или Railway Variables) и перезапустите приложение');
  apifyScanInProgress = true;
  try {
    const mode = setting('lead_scan_mode') === 'prospects' ? 'prospects' : 'orders';
    const terms = mode === 'prospects' ? VIDEO_PROSPECT_TERMS : MOTION_CLIENT_SEARCH_TERMS;
    let total = 0, duplicates = 0, rejected = 0;
    const newLeads = [];
    const ownThreads = stmt('SELECT user_id,username FROM connections WHERE provider=?').get('threads');
    const ownUsername = String(ownThreads?.username || '').replace(/^@/, '').toLocaleLowerCase('en');
    // Сверяемся со всем расходом Apify за текущий биллинговый цикл, включая
    // ручные запуски в Console. Резервируем максимум на один поиск.
    const before = await getApifyMonthlyUsage(apiToken);
    const remaining = Math.max(0, APIFY_MONTHLY_BUDGET_USD - before.spent);
    const chargeCap = Math.floor(Math.min(APIFY_MAX_PER_SCAN_USD, remaining) * 100) / 100;
    if (chargeCap < 0.01) {
      const error = new Error(`Месячный лимит Apify почти исчерпан: $${before.spent.toFixed(2)} из $${APIFY_MONTHLY_BUDGET_USD.toFixed(2)}.`);
      error.code = 'APIFY_BUDGET_LIMIT';
      error.cycle = before.cycleStart || new Date().toISOString().slice(0, 7);
      throw error;
    }

    const since = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    let response;
    try {
      response = await fetchJSON('https://api.apify.com/v2/acts/ownscraper~threads-scraper/run-sync-get-dataset-items?' + new URLSearchParams({ maxTotalChargeUsd: chargeCap.toFixed(2), maxItems: '20', format: 'json' }), {
        method: 'POST', headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ keywords: terms, maxPostsPerKeyword: 8, sort: 'recent', since })
      }, 240_000);
    } finally {
      // Актуальный отчёт учитывает фактическое списание. Если Apify временно
      // недоступен, следующий запуск всё равно перепроверит лимит перед стартом.
      try { await getApifyMonthlyUsage(apiToken); }
      catch { setInternalState('apify_usage_usd', Math.min(APIFY_MONTHLY_BUDGET_USD, before.spent + chargeCap).toFixed(4)); }
    }

    const results = Array.isArray(response) ? response : [];
    for (const post of results) {
      if (post?.type !== 'post') continue;
      const body = String(post.text || '').trim();
      const username = post.authorUsername || '';
      const id = String(post.id || '').trim();
      if (!id || !body) continue;
      const authorId = String(post.authorId || '').trim();
      const normalizedAuthor = String(username).replace(/^@/, '').toLocaleLowerCase('en');
      if ((ownThreads?.user_id && authorId === String(ownThreads.user_id)) || (ownUsername && normalizedAuthor === ownUsername)) { rejected++; continue; }
      if (mode === 'prospects' ? !classifyVideoProspect(body) : !isVideoEditingRequest(body)) { rejected++; continue; }
      const inserted = addLead({ id, text: body, username, permalink: post.url || '', timestamp: post.createdAt || now() }, 'threads', mode);
      if (inserted.added) {
        total++;
        newLeads.push({ username, permalink: post.url || '', text: body });
      } else duplicates++;
    }
    addEvent('threads_scan', `Режим: ${mode}; новых: ${total}; дублей: ${duplicates}; отфильтровано: ${rejected}; запросов: ${terms.length}`);
    const spent = Number(internalState('apify_usage_usd') || before.spent);
    return { added: total, newLeads, duplicates, rejected, searched: terms.length, keyword: mode === 'prospects' ? 'предложить видео' : 'заказы для моушн-студии', budget: { limit: APIFY_MONTHLY_BUDGET_USD, spent, remaining: Math.max(0, APIFY_MONTHLY_BUDGET_USD - spent) } };
  } finally {
    apifyScanInProgress = false;
  }
}

async function draftReply(lead) {
  const brief = setting('brand_brief');
  if (lead.kind === 'prospects') {
    const fallback = /пекарн|кофейн|десерт|клубник|шоколад|торт/iu.test(lead.text)
      ? 'Добрый день! Увидели вашу публикацию о продукте. Мы делаем рекламные 2D/3D и ИИ-ролики для бизнеса. Можем предложить идею короткого видео для ваших соцсетей. Интересно посмотреть примеры?'
      : 'Добрый день! Мы создаём рекламные 2D/3D и ИИ-ролики. Для вашего проекта можно придумать короткое промовидео. Будет интересно посмотреть примеры?';
    if (!aiProviderStatus().configured) return fallback;
    const prompt = `Напиши один короткий комментарий на русском от моушн-студии к публикации бизнеса. Естественно поздоровайся, упомяни конкретный продукт или открытие из поста, предложи одну уместную идею рекламного видео и спроси, интересно ли посмотреть реальные примеры. Услуги студии: 2D/3D motion, ИИ-видео, LED и персонажная анимация. Не обещай рост продаж, число заказов и сроки. Не выдумывай кейсы, цены и факты. До 260 символов. Бриф: ${brief || 'моушн-студия'}. Пост: ${lead.text}`;
    const out = await generateText(prompt, 140);
    if (!out) throw new Error('ИИ не вернул текст ответа');
    return out.trim().replace(/^"|"$/g, '').slice(0, 500);
  }
  if (!aiProviderStatus().configured) {
    const qualification = extractQualification(lead.text, lead.created_at);
    const options = !qualification.budget
      ? ['Здравствуйте! Поможем с видеомонтажом. Какой формат ролика и бюджет вы рассматриваете? Напишите нам в личные сообщения — обсудим задачу.', 'Здравствуйте! Мы занимаемся монтажом видео. Подскажите, пожалуйста, какой объём работы и бюджет планируете? Можно написать нам в личку.']
      : !qualification.timing
        ? ['Здравствуйте! Можем обсудить монтаж ролика. К какому сроку он вам нужен? Напишите нам в личные сообщения — уточним детали.', 'Здравствуйте! Подскажите, пожалуйста, к какой дате нужен готовый ролик? Будем рады обсудить задачу в личке.']
        : ['Здравствуйте! Мы занимаемся видеомонтажом. Напишите нам в личные сообщения — обсудим стиль и детали ролика.', 'Здравствуйте! Готовы обсудить ваш ролик. Напишите нам в личку, чтобы подобрать формат и договориться о деталях.'];
    const hash = crypto.createHash('sha256').update(String(lead.external_id || lead.id)).digest().readUInt32BE(0);
    return options[hash % options.length];
  }
  const recentReplies = stmt("SELECT sent_reply FROM leads WHERE sent_reply<>'' ORDER BY updated_at DESC LIMIT 8").all().map(row => row.sent_reply).filter(Boolean);
  const prompt = `Составь короткий естественный ответ-комментарий на русском к посту Threads от моушн-студии, которая делает видеомонтаж. Вежливо предложи написать нам в личные сообщения, чтобы обсудить работу. Не утверждай, что знаешь бюджет, сроки или детали, если этого нет в посте. Если информации не хватает, задай один конкретный вопрос. Без давления и спама. Не копируй формулировки предыдущих ответов. До 240 символов.\nКонтекст бренда: ${brief || 'моушн-студия, видеомонтаж и анимация'}\nНе повторяй эти недавние комментарии: ${recentReplies.join(' | ') || 'пока нет'}\nПост: ${lead.text}`;
  const out = await generateText(prompt, 120);
  if (!out) throw new Error('ИИ не вернул текст ответа');
  return out.trim().replace(/^"|"$/g, '').slice(0, 500);
}

async function autoReplyQualifiedLeads() {
  if (setting('lead_scan_mode') === 'prospects') return { sent: 0, failed: 0 };
  const ownThreads = stmt('SELECT user_id,username FROM connections WHERE provider=?').get('threads');
  if (setting('auto_reply') !== 'true' || !ownThreads) return { sent: 0, failed: 0 };
  const ownUsername = String(ownThreads.username || '').replace(/^@/, '').toLocaleLowerCase('en');
  const cap = Math.max(1, Math.min(3, Number(setting('auto_reply_daily_cap')) || 3));
  const since = new Date(Date.now() - 86400_000).toISOString();
  const freshSince = new Date(Date.now() - 48 * 3600_000).toISOString();
  let sent = Number(stmt("SELECT COUNT(*) n FROM leads WHERE platform='threads' AND status='replied' AND updated_at>=?").get(since)?.n || 0);
  let thisRun = 0, failed = 0;
  const candidates = stmt(`SELECT * FROM leads WHERE kind='orders' AND platform='threads' AND status IN ('new','needs_review') AND score>=25 AND created_at>=?
    AND length(auto_reply_attempted_at)=0 ORDER BY score DESC,created_at DESC LIMIT 30`).all(freshSince);
  for (const lead of candidates) {
    if (sent >= cap || thisRun >= 1) break;
    const leadUsername = String(lead.username || '').replace(/^@/, '').toLocaleLowerCase('en');
    if (ownUsername && leadUsername === ownUsername) {
      stmt("UPDATE leads SET auto_reply_attempted_at=?,reason=reason || '; собственные публикации исключены из автоответа',updated_at=? WHERE id=?").run(now(), now(), lead.id);
      continue;
    }
    if (!/^\d+$/.test(String(lead.external_id || '')) || !isVideoEditingRequest(lead.text)) continue;
    const attemptedAt = now();
    const claimed = stmt("UPDATE leads SET auto_reply_attempted_at=? WHERE id=? AND length(auto_reply_attempted_at)=0").run(attemptedAt, lead.id);
    if (!claimed.changes) continue;
    if (lead.username && stmt("SELECT 1 FROM leads WHERE platform='threads' AND status='replied' AND lower(username)=lower(?) AND updated_at>=? LIMIT 1").get(lead.username, since)) {
      stmt("UPDATE leads SET reason=reason || '; этому автору уже отвечали за последние сутки',updated_at=? WHERE id=?").run(now(), lead.id);
      continue;
    }
    if (/медицин|лечени|диагноз|болезн|кредит|ипотек|долг|инвести|юрид|адвокат|преступлен|судеб|психолог|насили|дискримин|увольн|пособи/i.test(lead.text)) {
      stmt("UPDATE leads SET status='needs_review',reason=reason || '; сложная тема — нужна проверка человеком',updated_at=? WHERE id=?").run(now(), lead.id);
      continue;
    }
    try {
      const reply = await draftReply(lead);
      const sentPost = await createThreadsText(reply, lead.external_id);
      stmt("UPDATE leads SET status='replied',reply_draft=?,sent_reply=?,updated_at=? WHERE id=?").run(reply, reply, now(), lead.id);
      addEvent('auto_reply_sent', `@${lead.username || 'Threads user'}; reply ${sentPost.id}`);
      sent++; thisRun++;
    } catch (e) {
      failed++;
      stmt("UPDATE leads SET status='needs_review',reason=reason || '; автоответ не отправлен — нужна проверка',updated_at=? WHERE id=?").run(now(), lead.id);
      addEvent('auto_reply_error', `@${lead.username || lead.id}: ${e.message}`);
    }
  }
  return { sent: thisRun, failed };
}

// Подготавливаем черновики для потенциальных клиентов. Публикация остаётся за оператором.
let prospectDraftBusy = false;
async function prepareProspectDraft() {
  if (prospectDraftBusy) return;
  const lead = stmt("SELECT * FROM leads WHERE kind='prospects' AND reply_draft='' AND draft_attempted_at='' ORDER BY score DESC,created_at DESC LIMIT 1").get();
  if (!lead) return;
  prospectDraftBusy = true;
  stmt('UPDATE leads SET draft_attempted_at=? WHERE id=?').run(now(), lead.id);
  try {
    const reply = await draftReply(lead);
    stmt("UPDATE leads SET reply_draft=?,status='draft_reply',updated_at=? WHERE id=? AND reply_draft=''").run(reply, now(), lead.id);
    addEvent('prospect_drafted', lead.username);
  } catch (error) {
    addEvent('prospect_draft_error', error.message);
  } finally { prospectDraftBusy = false; }
}
setInterval(() => { void prepareProspectDraft(); }, 30_000).unref();

async function createThreadsText(text, replyTo) {
  if (Buffer.byteLength(text, 'utf8') > 500) throw new Error('Ответ длиннее лимита Threads — сократите до 500 UTF-8 байт.');
  if (replyTo && !/^\d+$/.test(String(replyTo))) throw new Error('Не удалось ответить: у исходной публикации нет числового Threads ID. Просканируйте её заново через Apify.');
  const token = tokenFor('threads');
  const connection = stmt('SELECT user_id FROM connections WHERE provider=?').get('threads');
  const container = await graphPost(THREADS_GRAPH, `${connection.user_id}/threads`, {
    media_type: 'TEXT', text, auto_publish_text: 'true', ...(replyTo ? { reply_to_id: replyTo } : {})
  }, token);
  return { id: container.id, permalink: container.permalink || '' };
}

function saveInsight(provider, scope, externalId, metrics, contentId = '') {
  stmt(`INSERT INTO insights(provider,scope,external_id,content_id,metrics,collected_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(provider,scope,external_id) DO UPDATE SET metrics=excluded.metrics,collected_at=excluded.collected_at,content_id=excluded.content_id`)
    .run(provider, scope, String(externalId), contentId, JSON.stringify(metrics), now());
}
function metricsMap(data) {
  const result = {};
  for (const item of data || []) {
    if (item.total_value?.value !== undefined) result[item.name] = item.total_value.value;
    else if (item.link_total_values) result[item.name] = item.link_total_values.reduce((sum, x) => sum + Number(x.value || 0), 0);
    else if (item.values) result[item.name] = item.values.reduce((sum, x) => sum + Number(x.value || 0), 0);
  }
  return result;
}
async function refreshInsights() {
  const result = { threads: null, posts: 0, errors: [] };
  if (!stmt('SELECT 1 FROM connections WHERE provider=?').get('threads')) throw new Error('Сначала подключите Threads аккаунт.');
  const token = tokenFor('threads');
  const account = stmt('SELECT user_id FROM connections WHERE provider=?').get('threads');
  const until = Math.floor(Date.now() / 1000);
  const since = until - 7 * 86400;
  const profile = await graphGet(THREADS_GRAPH, `${account.user_id}/threads_insights`, {
    metric: 'views,likes,replies,reposts,quotes,clicks', since: String(since), until: String(until)
  }, token);
  const follower = await graphGet(THREADS_GRAPH, `${account.user_id}/threads_insights`, { metric: 'followers_count' }, token);
  result.threads = { ...metricsMap(profile.data), ...metricsMap(follower.data), period_days: 7 };
  saveInsight('threads', 'account', account.user_id, result.threads);
  const posts = stmt("SELECT id,external_id,metadata FROM content WHERE status='published'").all();
  for (const post of posts) {
    let ids = {}; try { ids = JSON.parse(post.external_id || '{}'); } catch {}
    const external = ids.threads?.id || ids.threads;
    if (!external) continue;
    try {
      const postInsights = await graphGet(THREADS_GRAPH, `${external}/insights`, { metric: 'views,likes,replies,reposts,quotes' }, token);
      const values = metricsMap(postInsights.data); saveInsight('threads', 'post', external, values, post.id); result.posts++;
    } catch (e) { result.errors.push(`${external}: ${e.message}`); }
  }
  addEvent('insights_refreshed', `${result.posts} Threads posts; ${result.errors.length} errors`);
  return result;
}

async function publishContent(row, provider) {
  const platforms = JSON.parse(row.platforms || '[]');
  if (!platforms.includes(provider)) return { skipped: true };
  const mediaUrl = row.media_url || (row.media_path && setting('public_media_base_url')
    ? `${setting('public_media_base_url').replace(/\/$/, '')}/media/${encodeURIComponent(path.basename(row.media_path))}` : '');
  if (provider === 'threads') {
    const token = tokenFor('threads');
    const c = stmt('SELECT user_id FROM connections WHERE provider=?').get('threads');
    if (mediaUrl) {
      const type = mediaUrl.match(/\.(mp4|mov|webm)(?:\?|$)/i) ? 'VIDEO' : 'IMAGE';
      const container = await graphPost(THREADS_GRAPH, `${c.user_id}/threads`, { media_type: type, text: row.caption, [`${type.toLowerCase()}_url`]: mediaUrl, ...(row.ai_generated ? { is_made_with_ai: 'true' } : {}) }, token);
      const publishAfter = Date.now() + 30_000;
      if (type === 'VIDEO') {
        let status = 'IN_PROGRESS';
        for (let i = 0; i < 24; i++) {
          const delay = Math.min(5000, Math.max(1000, publishAfter - Date.now()));
          await new Promise(r => setTimeout(r, delay));
          const check = await graphGet(THREADS_GRAPH, container.id, { fields: 'status,error_message' }, token);
          status = check.status || 'FINISHED';
          if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`Threads video processing: ${check.error_message || status}`);
          if (Date.now() >= publishAfter && status !== 'IN_PROGRESS') break;
        }
        if (status === 'IN_PROGRESS') throw new Error('Threads продолжает обрабатывать видео; попробуйте опубликовать ещё раз позже.');
      } else await new Promise(r => setTimeout(r, Math.max(0, publishAfter - Date.now())));
      const published = await graphPost(THREADS_GRAPH, `${c.user_id}/threads_publish`, { creation_id: container.id }, token);
      return { id: published.id || container.id };
    }
    const text = row.caption || row.script || row.title;
    const container = await graphPost(THREADS_GRAPH, `${c.user_id}/threads`, { media_type: 'TEXT', text, auto_publish_text: 'true', ...(row.ai_generated ? { is_made_with_ai: 'true' } : {}) }, token);
    const result = container?.id ? container : await createThreadsText(text);
    return { id: result.id };
  }
  if (provider === 'instagram') {
    const token = tokenFor('instagram');
    const c = stmt('SELECT user_id FROM connections WHERE provider=?').get('instagram');
    if (!mediaUrl || !/^https:\/\//i.test(mediaUrl)) throw new Error('Для публикации в Instagram нужен публичный HTTPS URL видео/Reels. Укажите его в карточке контента или задайте публичный media base URL.');
    const isVideo = /\.(mp4|mov|webm)(?:\?|$)/i.test(mediaUrl);
    if (!isVideo) throw new Error('Сейчас Instagram публикация настроена для видео/Reels.');
    const container = await graphPost(IG_GRAPH, `${c.user_id}/media`, { media_type: 'REELS', video_url: mediaUrl, caption: row.caption || '' }, token);
    let status = 'IN_PROGRESS';
    for (let i = 0; i < 12 && status === 'IN_PROGRESS'; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const info = await graphGet(IG_GRAPH, container.id, { fields: 'status_code' }, token);
      status = info.status_code;
      if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`Instagram media processing: ${status}`);
    }
    const published = await graphPost(IG_GRAPH, `${c.user_id}/media_publish`, { creation_id: container.id }, token);
    return { id: published.id };
  }
  throw new Error(`Неизвестная платформа: ${provider}`);
}

async function publishSelected(row, platforms) {
  let published = {}; try { published = JSON.parse(row.external_id || '{}'); } catch {}
  for (const platform of platforms) {
    if (published[platform]?.id || published[platform]) continue;
    const result = await publishContent({ ...row, platforms: JSON.stringify(platforms) }, platform);
    published[platform] = result;
    stmt('UPDATE content SET external_id=?,updated_at=? WHERE id=?').run(JSON.stringify(published), now(), row.id);
  }
  return published;
}

async function runComfyPrompt(prompt, negativePrompt = '') {
  const comfyUrl = setting('comfy_url').replace(/\/$/, '');
  const flow = setting('comfy_workflow');
  if (!flow) throw new Error('Импортируйте API workflow ComfyUI в разделе Контент.');
    const workflow = JSON.parse(fs.readFileSync(path.join(WORKFLOW_DIR, flow), 'utf8'));
  let promptText = JSON.stringify(workflow);
  promptText = promptText.replaceAll('{{PROMPT}}', () => prompt).replaceAll('{{NEGATIVE_PROMPT}}', () => negativePrompt).replaceAll('{{SEED}}', String(crypto.randomInt(1, 2_000_000_000)));
  const submitted = await fetchJSON(`${comfyUrl}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: JSON.parse(promptText), client_id: uuid() }) });
  const id = submitted.prompt_id;
  if (!id) throw new Error('ComfyUI не вернул prompt_id');
  addEvent('comfy_queued', id);
  for (let i = 0; i < 90; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const history = await fetchJSON(`${comfyUrl}/history/${encodeURIComponent(id)}`);
    const entry = history[id];
    if (!entry?.outputs) continue;
    const files = [];
    for (const output of Object.values(entry.outputs)) for (const key of ['videos', 'gifs', 'images']) for (const f of (output[key] || [])) files.push(f);
    if (!files.length) continue;
    const f = files[0];
    const view = new URL(`${comfyUrl}/view`);
    view.searchParams.set('filename', f.filename); view.searchParams.set('subfolder', f.subfolder || ''); view.searchParams.set('type', f.type || 'output');
    const response = await fetch(view, { signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error('Не удалось забрать output из ComfyUI');
    const ext = path.extname(f.filename || '') || '.mp4';
    const dest = path.join(MEDIA_DIR, `${id}${ext}`);
    fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
    addEvent('comfy_ready', path.basename(dest));
    return { promptId: id, path: path.relative(ROOT, dest).replaceAll('\\', '/'), file: path.basename(dest) };
  }
  throw new Error('ComfyUI пока не завершил задачу. Проверьте очередь в ComfyUI и повторите проверку позже.');
}

async function generateScripts(concept, count = 3) {
  const requested = Math.min(3, Math.max(1, Number(count) || 3));
  const brand = setting('brand_brief') || 'экспертный спокойный тон';
  const format = 'Каждая идея: title, hook (до 12 слов), script (вертикальный ролик 20–35 секунд, 4–6 коротких сцен с таймингами, кадрами и репликами), caption (до 450 символов), visual_prompt (визуальное описание для генератора видео), platforms (массив threads и/или instagram).';
  const prompt = `Ты контент-редактор моушн-компании. Создай РОВНО ${requested} самостоятельных, заметно разных рекламных идей для вертикальных видео на русском языке. ${format} Будь лаконичен, чтобы уместить все идеи. Верни только JSON-массив ровно из ${requested} объектов, без вступления и пояснений. Не объединяй идеи в один объект. Не выдумывай факты; тон бренда: ${brand}. Исходная задача: ${concept}`;
  const output = await generateText(prompt, 3200);
  if (!output) throw new Error('ИИ не вернул сценарий');
  let rows = scriptRowsFromOutput(output);
  if (!rows.length) throw new Error('ИИ вернул сценарий в неожиданном формате. Попробуйте ещё раз.');
  if (rows.length < requested) {
    const remaining = requested - rows.length;
    const existing = rows.map((row, i) => `${i + 1}. ${modelText(row.title) || modelText(row.script).slice(0, 180)}`).join('\n');
    const followup = `Создай ровно ${remaining} ДОПОЛНИТЕЛЬНЫХ, самостоятельных рекламных идей для вертикальных роликов для моушн-компании. ${format} Коротко и предметно. Верни только JSON-массив ровно из ${remaining} объектов. Не повторяй и не перефразируй уже созданные идеи:\n${existing}\nБриф: ${brand}\nЗадача: ${concept}`;
    try { rows = rows.concat(scriptRowsFromOutput(await generateText(followup, 2200))); } catch {}
  }
  return rows.slice(0, requested).map((item, index) => {
    const row = typeof item === 'string' ? { script: item } : item;
    const platforms = Array.isArray(row.platforms) ? row.platforms.filter(value => ['threads', 'instagram'].includes(String(value).toLowerCase())) : [];
    return {
      title: modelText(row.title) || `Идея ${index + 1}`,
      hook: modelText(row.hook),
      script: modelText(row.script || row.scenes || row.storyboard),
      caption: modelText(row.caption || row.post_text),
      visual_prompt: modelText(row.visual_prompt),
      platforms: platforms.length ? [...new Set(platforms.map(value => String(value).toLowerCase()))] : ['threads']
    };
  });
}

function scriptRowsFromOutput(output) {
  const parsed = parseModelJson(output);
  const rows = Array.isArray(parsed) ? parsed : (parsed?.ideas || parsed?.variations || parsed?.items || parsed?.scenarios || [parsed]);
  return Array.isArray(rows) ? rows.filter(item => item && (typeof item === 'object' || typeof item === 'string')) : [];
}

function modelText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item, index) => {
    const text = modelText(item);
    return text ? `${index + 1}. ${text}` : '';
  }).filter(Boolean).join('\n');
  if (typeof value === 'object') return Object.entries(value).map(([key, item]) => {
    const text = modelText(item);
    return text ? `${key}: ${text}` : '';
  }).filter(Boolean).join('\n');
  return '';
}

function parseModelJson(text) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); } catch {}
  for (let start = 0; start < clean.length; start++) {
    if (clean[start] !== '[' && clean[start] !== '{') continue;
    const stack = [];
    let quoted = false, escaped = false;
    for (let end = start; end < clean.length; end++) {
      const char = clean[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') { quoted = true; continue; }
      if (char === '[' || char === '{') stack.push(char);
      else if (char === ']' || char === '}') {
        const opening = stack.pop();
        if (!opening || (opening === '[' && char !== ']') || (opening === '{' && char !== '}')) break;
        if (!stack.length) {
          try { return JSON.parse(clean.slice(start, end + 1)); } catch { break; }
        }
      }
    }
  }
  throw new Error('ИИ вернул сценарии в неожиданном формате. Повторите генерацию.');
}

async function renderVideo(inputPaths, outputName) {
  const ffmpeg = setting('ffmpeg_path') || 'ffmpeg';
  const output = path.join(MEDIA_DIR, outputName);
  const args = ['-y'];
  for (const item of inputPaths) {
    const absolute = path.resolve(MEDIA_DIR, item);
    if (!absolute.startsWith(path.resolve(MEDIA_DIR) + path.sep) || !fs.existsSync(absolute)) throw new Error('Не найден загруженный медиафайл');
    const ext = path.extname(absolute).toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) args.push('-loop', '1', '-t', '5', '-i', absolute);
    else args.push('-i', absolute);
  }
  const filters = inputPaths.map((_, i) => `[${i}:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`).join(';');
  const concat = inputPaths.map((_, i) => `[v${i}]`).join('') + `concat=n=${inputPaths.length}:v=1:a=0[outv]`;
  args.push('-filter_complex', `${filters};${concat}`, '-map', '[outv]', '-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart', output);
  await execFileAsync(ffmpeg, args, { timeout: 240_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return path.relative(ROOT, output).replaceAll('\\', '/');
}

/**
 * Парсит структурированный сценарий (JSON из ИИ) и строит FFmpeg filter_complex
 * для вертикального ролика 1080x1920 с титрами по сценам.
 * Ожидаемый формат script (строка или объект):
 * {
 *   scenes: [
 *     { start: 0, end: 3, text: "Товар в клик за 5 сек", visual: "phone_screen" },
 *     { start: 3, end: 7, text: "Никаких форм", visual: "checkbox_animation" },
 *     ...
 *   ]
 * }
 * Или строка с разметкой: "Сцена 1 (0-3с): Текст ... | Визуал: ..."
 */
function parseScriptToScenes(script) {
  if (!script) return [];
  // Если уже объект/массив
  if (typeof script === 'object') {
    if (Array.isArray(script)) return script;
    if (Array.isArray(script.scenes)) return script.scenes;
    if (Array.isArray(script.scenes)) return script.scenes;
  }
  // Парсинг текстового формата
  const scenes = [];
  const lines = String(script).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    // Формат: "Сцена 1 (0-3с): Текст ... | Визуал: ..."
    const m = line.match(/(?:сцена\s*\d+\s*)?[\(\[](\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*[сc]?[\)\]]\s*:\s*([^|]+)(?:\s*\|\s*визуал\s*:\s*(.+))?/i);
    if (m) {
      scenes.push({
        start: parseFloat(m[1]),
        end: parseFloat(m[2]),
        text: m[3].trim(),
        visual: m[4]?.trim() || ''
      });
      continue;
    }
    // Альтернативный: "0-3: Текст"
    const m2 = line.match(/^(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*:\s*(.+)$/);
    if (m2) {
      scenes.push({
        start: parseFloat(m2[1]),
        end: parseFloat(m2[2]),
        text: m2[3].trim(),
        visual: ''
      });
    }
  }
  // Фоллбек: если ничего не распарсилось — одна сцена на весь текст
  if (!scenes.length && typeof script === 'string') {
    scenes.push({ start: 0, end: 30, text: script.slice(0, 500), visual: '' });
  }
  return scenes;
}

function buildDrawTextFilter(text, start, end, opts = {}) {
  const {
    fontSize = 72,
    fontColor = 'white',
    boxColor = '0x000000AA',
    x = '(w-text_w)/2',
    y = '(h-text_h)/2',
    fontFile = ''
  } = opts;
  const enable = `enable='between(t,${start},${end})'`;
  const font = fontFile ? `fontfile='${fontFile.replace(/'/g, "\\'")}'` : '';
  const box = `box=1:boxcolor=${boxColor}:boxborderw=24`;
  const escText = String(text).replace(/'/g, "\\'").replace(/:/g, "\\:");
  return `drawtext=${font}${font ? ':' : ''}text='${escText}':fontsize=${fontSize}:fontcolor=${fontColor}:${box}:x=${x}:y=${y}:${enable}`;
}

async function renderScriptToVideo(script, outputName, brandAssets = {}) {
  const ffmpeg = setting('ffmpeg_path') || 'ffmpeg';
  const output = path.join(MEDIA_DIR, outputName);
  const scenes = parseScriptToScenes(script);
  if (!scenes.length) throw new Error('Сценарий пуст или не распознан');

  // Фон: градиент или цвет (без внешних файлов)
  const bgColor = brandAssets.bgColor || '#0A0A0F';
  const bgGrad = brandAssets.bgGradient || 'color=0x0A0A0F:size=1080x1920:rate=30';

  const args = ['-y', '-f', 'lavfi', '-i', bgGrad];
  const filterParts = [];
  let lastLabel = '0:v';

  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const dur = Math.max(0.5, sc.end - sc.start);
    const label = `v${i}`;
    // Текст сцены
    const fontFile = brandAssets.fontPath || '';
    const drawText = buildDrawTextFilter(sc.text, 0, dur, {
      fontSize: brandAssets.fontSize || 72,
      fontColor: brandAssets.fontColor || 'white',
      boxColor: brandAssets.boxColor || '0x000000CC',
      fontFile
    });
    filterParts.push(`[${lastLabel}]trim=duration=${dur},setpts=PTS-STARTPTS,${drawText}[${label}]`);
    lastLabel = label;
  }

  // Конкатенация всех сцен
  const concatInputs = scenes.map((_, i) => `[v${i}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${scenes.length}:v=1:a=0[outv]`);

  args.push('-filter_complex', filterParts.join(';'));
  args.push('-map', '[outv]', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-r', '30', output);

  await execFileAsync(ffmpeg, args, { timeout: 300_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return path.relative(ROOT, output).replaceAll('\\', '/');
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
async function readBody(req, cap = 40 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > cap) throw new Error('Файл слишком большой'); chunks.push(chunk); }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}
function redirect(res, pathName) { res.writeHead(302, { location: pathName }); res.end(); }
function oauthReturn(status) { return new URL(`/?oauth=${encodeURIComponent(status)}`, APP_URL).toString(); }
function cleanContent(row) { return { ...row, platforms: JSON.parse(row.platforms || '[]'), metadata: JSON.parse(row.metadata || '{}') }; }
function contentRow(id) { const r = stmt('SELECT * FROM content WHERE id=?').get(id); if (!r) throw new Error('Карточка контента не найдена'); return r; }

async function api(req, res, url) {
  const route = url.pathname;
  if (route.startsWith('/api/b2b/')) {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const result = await b2b.handle(req.method, route, body);
    return json(res, 200, result);
  }
  if (req.method === 'GET' && route === '/health') {
    return json(res, 200, { ok: true, timestamp: new Date().toISOString(), uptime: process.uptime() });
  }
  if (req.method === 'GET' && route === '/api/bootstrap') {
    const settingObj = Object.fromEntries(stmt('SELECT key,value FROM settings').all().map(r => [r.key, r.value]));
    const apifySpent = Number(internalState('apify_usage_usd') || 0);
    const allQualifiedLeads = qualifiedLeadRows();
    const leadRows = allQualifiedLeads.slice(0, 200);
    const contentRows = stmt('SELECT * FROM content ORDER BY updated_at DESC LIMIT 100').all().map(cleanContent);
    const counts = { total: allQualifiedLeads.length, open: allQualifiedLeads.filter(lead => ['new','needs_review','draft_reply'].includes(lead.status)).length, replied: allQualifiedLeads.filter(lead => lead.status === 'replied').length };
    const events = stmt('SELECT * FROM events ORDER BY id DESC LIMIT 8').all();
    const insightRows = stmt('SELECT * FROM insights ORDER BY collected_at DESC').all().map(x => ({ ...x, metrics: JSON.parse(x.metrics) }));
    return json(res, 200, { settings: settingObj, apifyBudget: { limit: APIFY_MONTHLY_BUDGET_USD, spent: apifySpent, remaining: Math.max(0, APIFY_MONTHLY_BUDGET_USD - apifySpent), cycleStart: internalState('apify_usage_cycle_start_at'), schedule: ['scan_time_1', 'scan_time_2', 'scan_time_3'].map(setting), timezone: setting('scan_timezone') }, threads: publicConnection('threads'), instagram: publicConnection('instagram'), leads: leadRows, content: contentRows, counts, events, insights: insightRows, callbacks: { threads: THREADS_REDIRECT, instagram: IG_REDIRECT }, integrations: { ai: aiProviderStatus(), apifyConfigured: Boolean(process.env.APIFY_API_TOKEN), comfy: setting('comfy_url'), ffmpeg: setting('ffmpeg_path') } });
  }
  if (req.method === 'POST' && route === '/api/settings') { saveSettings(await readBody(req)); addEvent('settings_updated'); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && route === '/api/telegram/test') {
    const body = await readBody(req);
    await sendTelegram('🧪 <b>Тестовое сообщение от Studio Signal</b>\nБот подключен и работает!', {
      token: body.token, chatId: body.chatId, throwOnError: true
    });
    if (body.token !== undefined && body.chatId !== undefined) {
      saveSettings({ telegram_bot_token: String(body.token).trim(), telegram_chat_id: String(body.chatId).trim() });
    }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && route === '/api/auth/threads') {
    if (!process.env.THREADS_APP_ID) throw new Error('Сначала укажите THREADS_APP_ID и THREADS_APP_SECRET в .env');
    const state = crypto.randomBytes(24).toString('base64url');
    oauthStates.set(state, { provider: 'threads', expires: Date.now() + 10 * 60_000 });
    const auth = new URL('https://threads.com/oauth/authorize');
    auth.search = paramsForm({ client_id: process.env.THREADS_APP_ID, redirect_uri: THREADS_REDIRECT, scope: 'threads_basic,threads_keyword_search,threads_manage_replies,threads_content_publish,threads_manage_insights', response_type: 'code', state });
    return redirect(res, auth.toString());
  }
  if (req.method === 'GET' && route === '/api/auth/instagram') {
    if (!process.env.INSTAGRAM_APP_ID) throw new Error('Сначала укажите INSTAGRAM_APP_ID и INSTAGRAM_APP_SECRET в .env');
    const state = crypto.randomBytes(24).toString('base64url'); oauthStates.set(state, { provider: 'instagram', expires: Date.now() + 10 * 60_000 });
    const auth = new URL('https://www.instagram.com/oauth/authorize');
    auth.search = paramsForm({ client_id: process.env.INSTAGRAM_APP_ID, redirect_uri: IG_REDIRECT, scope: 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights', response_type: 'code', state, enable_fb_login: '0', force_authentication: '1' });
    return redirect(res, auth.toString());
  }
  if (req.method === 'POST' && route === '/api/auth/disconnect') { const { provider } = await readBody(req); stmt('DELETE FROM connections WHERE provider=?').run(provider); addEvent('disconnected', provider); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && route === '/api/threads/scan') {
    await readBody(req);
    const result = await scanThreads().catch(async error => {
      addEvent('scan_error', error.message);
      await notifyScanError(error);
      throw error;
    });
    const autoReplyResult = await autoReplyQualifiedLeads().catch(error => {
      addEvent('auto_reply_error', error.message);
      return { sent: 0, failed: 1 };
    });
    result.autoReplies = autoReplyResult.sent;
    result.autoReplyErrors = autoReplyResult.failed;
    await sendScanSummary(result, autoReplyResult);
    return json(res, 200, result);
  }
  if (req.method === 'POST' && route === '/api/analytics/refresh') return json(res, 200, await refreshInsights());
  if (req.method === 'POST' && route === '/api/leads/import') {
    const body = await readBody(req); const result = addLead({ id: `manual-${uuid()}`, text: body.text || '', username: body.username || 'sample', permalink: body.permalink || '', timestamp: body.timestamp || now() }, 'manual');
    return json(res, 201, result);
  }
  if (req.method === 'POST' && route === '/api/leads/draft') {
    const { id } = await readBody(req); const lead = stmt('SELECT * FROM leads WHERE id=?').get(id); if (!lead) throw new Error('Лид не найден');
    const reply = await draftReply(lead); stmt("UPDATE leads SET reply_draft=?,status='draft_reply',updated_at=? WHERE id=?").run(reply, now(), id); addEvent('reply_drafted', lead.username);
    return json(res, 200, { reply });
  }
  if (req.method === 'POST' && route === '/api/leads/followup') {
    const { id, incoming } = await readBody(req);
    const lead = stmt('SELECT * FROM leads WHERE id=?').get(id);
    if (!lead || lead.kind !== 'prospects') throw new Error('Карточка предложения не найдена.');
    const question = String(incoming || '').trim().slice(0, 1500);
    if (!question) throw new Error('Вставьте ответ клиента.');
    const fallback = 'Добрый день! Спасибо за интерес. Можем показать подходящие примеры работ. Подскажите, какой продукт и формат видео вас интересуют?';
    let reply = fallback;
    if (aiProviderStatus().configured) {
      reply = await generateText('Напиши короткий ответ потенциальному клиенту с учётом его сообщения. Предложи обсудить задачу в личке. Не придумывай ссылки, кейсы, цены или гарантии. Если просят примеры и конкретных кейсов нет, предложи подобрать примеры. До 240 символов. Бриф: ' + setting('brand_brief') + '. Пост: ' + lead.text + '. Сообщение клиента: ' + question, 120);
    }
    return json(res, 200, { reply: reply.trim().slice(0, 500) });
  }
  if (req.method === 'POST' && route === '/api/leads/update') {
    const b = await readBody(req); stmt('UPDATE leads SET status=?,need=?,budget=?,timing=?,outcome=?,updated_at=? WHERE id=?').run(b.status, b.need || '', b.budget || '', b.timing || '', b.outcome || '', now(), b.id); return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && route === '/api/leads/delete') {
    const { id } = await readBody(req);
    const lead = stmt('SELECT platform,external_id,dedupe_key FROM leads WHERE id=?').get(id);
    if (!lead) throw new Error('Лид не найден');
    db.exec('BEGIN');
    try {
      stmt('INSERT OR IGNORE INTO dismissed_leads(platform,external_id,dedupe_key) VALUES(?,?,?)').run(lead.platform, lead.external_id, lead.dedupe_key);
      stmt('DELETE FROM leads WHERE id=?').run(id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    addEvent('lead_deleted');
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && route === '/api/leads/send') {
    const { id, reply } = await readBody(req); const lead = stmt('SELECT * FROM leads WHERE id=?').get(id); if (!lead) throw new Error('Лид не найден');
    if (!reply?.trim()) throw new Error('Сначала подготовьте и проверьте текст ответа');
    if (lead.platform !== 'threads') throw new Error('Отправка поддержана для лидов Threads');
    const sent = await createThreadsText(reply.trim(), lead.external_id);
    stmt("UPDATE leads SET status='replied',sent_reply=?,updated_at=? WHERE id=?").run(reply.trim(), now(), id);
    addEvent('reply_sent', `@${lead.username || 'пользователь'}; id ${sent.id}`);
    return json(res, 200, { ok: true, id: sent.id });
  }
  if (req.method === 'POST' && route === '/api/ai/scripts') {
    const { concept, count } = await readBody(req); if (!concept?.trim()) throw new Error('Напишите идею ролика');
    const items = await generateScripts(concept, count || 3);
    const created = [];
    for (const item of items.slice(0, 3)) {
      const id = uuid(); const stamp = now(); const title = String(item.title || 'Новый ролик').slice(0, 150);
      stmt(`INSERT INTO content(id,title,concept,script,caption,hook,platforms,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'draft',?,?)`).run(id, title, concept, item.script || '', item.caption || '', item.hook || '', JSON.stringify(item.platforms || ['threads']), stamp, stamp);
      created.push({ id, ...item });
    }
    addEvent('scripts_generated', `${created.length} сценария(ев)`); return json(res, 201, { items: created });
  }
  if (req.method === 'POST' && route === '/api/content/create') {
    const b = await readBody(req); const id = uuid(); const stamp = now();
    stmt(`INSERT INTO content(id,title,concept,script,caption,hook,platforms,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'draft',?,?)`).run(id, b.title || 'Новая идея', '', '', '', '', JSON.stringify(['threads']), stamp, stamp);
    return json(res, 201, { id });
  }
  if (req.method === 'POST' && route === '/api/content/update') {
    const b = await readBody(req); const platforms = Array.isArray(b.platforms) ? b.platforms : ['threads'];
    stmt('UPDATE content SET title=?,concept=?,script=?,caption=?,hook=?,media_url=?,platforms=?,ai_generated=?,updated_at=? WHERE id=?')
      .run(b.title || '', b.concept || '', b.script || '', b.caption || '', b.hook || '', b.media_url || '', JSON.stringify(platforms), b.ai_generated ? 1 : 0, now(), b.id);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && route === '/api/content/approve') {
    const { id } = await readBody(req); stmt("UPDATE content SET status='approved',updated_at=? WHERE id=?").run(now(), id); addEvent('content_approved', id); return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && route === '/api/content/upload') {
    const b = await readBody(req); if (!b.name || !b.data) throw new Error('Не передан файл');
    const name = path.basename(String(b.name)).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(-100);
    const ext = path.extname(name).toLowerCase();
    if (!['.mp4','.mov','.webm','.jpg','.jpeg','.png','.webp'].includes(ext)) throw new Error('Этот формат файла не поддерживается');
    const buffer = Buffer.from(String(b.data).replace(/^data:[^,]*;base64,/, ''), 'base64');
    if (buffer.length > 28 * 1024 * 1024) throw new Error('Локальная загрузка ограничена 28 МБ');
    const filename = `${uuid()}${ext}`; fs.writeFileSync(path.join(MEDIA_DIR, filename), buffer, { flag: 'wx' });
    return json(res, 201, { filename, size: buffer.length });
  }
  if (req.method === 'POST' && route === '/api/content/render') {
    const b = await readBody(req); if (!b.assets?.length) throw new Error('Загрузите как минимум один файл');
    const filename = `render-${uuid()}.mp4`; const mediaPath = await renderVideo(b.assets, filename);
    if (b.id) stmt('UPDATE content SET media_path=?,updated_at=? WHERE id=?').run(mediaPath, now(), b.id);
    addEvent('video_rendered', filename); return json(res, 200, { media_path: mediaPath, filename });
  }
  if (req.method === 'POST' && route === '/api/content/comfy') {
    const b = await readBody(req); if (!b.id) throw new Error('Сначала сохраните карточку');
    const row = contentRow(b.id); const result = await runComfyPrompt(`${row.hook}\n${row.concept}\n${row.script}`, 'low quality, watermark, distorted text');
    stmt('UPDATE content SET media_path=?,ai_generated=1,updated_at=? WHERE id=?').run(result.path, now(), b.id);
    return json(res, 200, result);
  }
  if (req.method === 'POST' && route === '/api/content/render-script') {
    const b = await readBody(req); if (!b.id) throw new Error('Сначала сохраните карточку');
    const row = contentRow(b.id);
    if (!row.script?.trim()) throw new Error('В карточке нет сценария для рендера');
    const brand = {
      bgColor: setting('brand_bg_color') || '#0A0A0F',
      bgGradient: setting('brand_bg_gradient') || '',
      fontPath: setting('brand_font_path') || '',
      fontSize: Number(setting('brand_font_size') || 72),
      fontColor: setting('brand_font_color') || 'white',
      boxColor: setting('brand_box_color') || '0x000000CC'
    };
    const filename = `script-${uuid()}.mp4`;
    const mediaPath = await renderScriptToVideo(row.script, filename, brand);
    stmt('UPDATE content SET media_path=?,ai_generated=1,updated_at=? WHERE id=?').run(mediaPath, now(), b.id);
    addEvent('video_rendered', filename);
    return json(res, 200, { media_path: mediaPath, filename });
  }
  if (req.method === 'POST' && route === '/api/content/schedule') {
    const b = await readBody(req); const date = new Date(b.scheduled_at); if (!Number.isFinite(date.getTime()) || date.getTime() < Date.now() + 30_000) throw new Error('Выберите время публикации позже чем через 30 секунд');
    const current = contentRow(b.id); if (!['approved', 'scheduled'].includes(current.status)) throw new Error('Сначала проверьте и одобрите этот материал');
    const platforms = Array.isArray(b.platforms) ? b.platforms : [];
    if (!platforms.length) throw new Error('Выберите хотя бы одну платформу');
    stmt("UPDATE content SET status='scheduled',scheduled_at=?,platforms=?,updated_at=? WHERE id=?").run(date.toISOString(), JSON.stringify(platforms), now(), b.id);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && route === '/api/content/publish') {
    const { id, platforms } = await readBody(req); const row = contentRow(id); const chosen = Array.isArray(platforms) && platforms.length ? platforms : JSON.parse(row.platforms || '[]');
    if (!['approved', 'scheduled', 'failed'].includes(row.status)) throw new Error('Сначала проверьте и одобрите этот материал');
    if (!chosen.length) throw new Error('Сначала выберите платформы');
    const results = await publishSelected(row, chosen);
    stmt("UPDATE content SET status='published',published_at=?,updated_at=? WHERE id=?").run(now(), now(), id);
    addEvent('content_published', `${row.title} → ${chosen.join(', ')}`);
    return json(res, 200, { results });
  }
  if (req.method === 'POST' && route === '/api/content/delete') { const { id } = await readBody(req); stmt('DELETE FROM content WHERE id=?').run(id); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && route === '/api/workflow/import') {
    const b = await readBody(req); let flow;
    if (b.workflow) flow = b.workflow;
    else if (b.data) flow = JSON.parse(Buffer.from(b.data.replace(/^data:[^,]*;base64,/, ''), 'base64').toString('utf8'));
    if (!flow || typeof flow !== 'object' || Array.isArray(flow)) throw new Error('Неверный API workflow JSON');
    const filename = 'workflow.json'; fs.writeFileSync(path.join(WORKFLOW_DIR, filename), JSON.stringify(flow), { flag: 'w' });
    saveSettings({ comfy_workflow: filename }); return json(res, 200, { ok: true, filename });
  }
  if (req.method === 'GET' && route.startsWith('/media/')) {
    const file = path.resolve(MEDIA_DIR, path.basename(route.slice('/media/'.length)));
    if (!file.startsWith(path.resolve(MEDIA_DIR) + path.sep) || !fs.existsSync(file)) return json(res, 404, { error: 'Файл не найден' });
    const types = { '.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp' };
    res.writeHead(200, { 'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': fs.statSync(file).size, 'cache-control': 'no-store' }); fs.createReadStream(file).pipe(res); return;
  }
  return json(res, 404, { error: 'Маршрут не найден' });
}

async function scheduledWorker() {
  try {
    const rows = stmt("SELECT * FROM content WHERE status='scheduled' AND scheduled_at<=?").all(now());
    for (const row of rows) {
      try {
        const platforms = JSON.parse(row.platforms || '[]');
        await publishSelected(row, platforms);
        stmt("UPDATE content SET status='published',published_at=?,updated_at=? WHERE id=?").run(now(), now(), row.id);
        addEvent('content_published', `${row.title} → ${platforms.join(', ')}`);
      } catch (e) { stmt("UPDATE content SET status='failed',metadata=?,updated_at=? WHERE id=?").run(JSON.stringify({ error: e.message }), now(), row.id); addEvent('publish_error', `${row.title}: ${e.message}`); }
    }
  } catch (e) { addEvent('worker_error', e.message); }
}
setInterval(() => { void scheduledWorker(); void refreshLongLivedTokens(); }, 60_000).unref();
function currentThreadsScanSlot(date = new Date()) {
  if (setting('scan_mode') === 'interval5') {
    return 'interval5|' + Math.floor(date.getTime() / 300_000);
  }
  if (setting('scan_mode') === 'interval10') {
    return 'interval10|' + Math.floor(date.getTime() / 600_000);
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: setting('scan_timezone'), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(part => [part.type, part.value]));
  const time = `${parts.hour}:${parts.minute}`;
  if (!['scan_time_1', 'scan_time_2', 'scan_time_3'].some(key => setting(key) === time)) return '';
  return `${setting('scan_timezone')}|${parts.year}-${parts.month}-${parts.day}T${time}`;
}
setInterval(() => {
  const slot = currentThreadsScanSlot();
  if (setting('auto_scan') !== 'true' || !process.env.APIFY_API_TOKEN || !slot || internalState('last_auto_scan_slot') === slot || apifyScanInProgress) return;
  setInternalState('last_auto_scan_slot', slot);
  void scanThreads()
    .then(result => {
      return autoReplyQualifiedLeads().catch(error => {
        addEvent('auto_reply_error', error.message);
        return { sent: 0, failed: 1 };
      }).then(autoReplyResult => {
        return sendScanSummary(result, autoReplyResult);
      });
    })
    .catch(e => {
      if (e.code === 'APIFY_BUDGET_LIMIT') {
        if (internalState('apify_limit_cycle') !== e.cycle) {
          setInternalState('apify_limit_cycle', e.cycle);
          addEvent('auto_scan_budget_limit', e.message);
        }
        return;
      }
      addEvent('auto_scan_error', e.message);
      void notifyScanError(e);
    });
}, 15_000).unref();

/** Недельный генератор контента: Пн/Ср/Пт в 10:00 локального времени */
let lastWeeklyGen = 0;
setInterval(() => {
  const now = new Date();
  const day = now.getDay(); // 0=Вс, 1=Пн, 3=Ср, 5=Пт
  const hour = now.getHours();
  const minute = now.getMinutes();
  const isTargetDay = [1, 3, 5].includes(day);
  const isTargetTime = hour === 10 && minute < 5; // окно 10:00-10:04
  const key = `${now.toISOString().slice(0, 10)}-${day}`;
  if (!isTargetDay || !isTargetTime || lastWeeklyGen === key) return;
  if (setting('auto_weekly_content') !== 'true') return;
  if (!stmt('SELECT 1 FROM connections WHERE provider=?').get('threads')) return;
  lastWeeklyGen = key;
  const concept = setting('weekly_concept') || 'Рекламный ролик для моушн-студии: быстро, качественно, под ключ';
  void generateScripts(concept, 3)
    .then(items => {
      const stamp = new Date().toISOString();
      for (const item of items.slice(0, 3)) {
        const id = uuid();
        const title = String(item.title || 'Новый ролик').slice(0, 150);
        stmt(`INSERT INTO content(id,title,concept,script,caption,hook,platforms,status,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,'draft',?,?)`).run(id, title, concept, item.script || '', item.caption || '', item.hook || '', JSON.stringify(item.platforms || ['threads']), stamp, stamp);
      }
      addEvent('weekly_content_generated', `${items.length} сценариев создано`);
      // Авто-рендер и одобрение (отключено до утверждения шаблона)
      /*
      return Promise.all(items.slice(0, 3).map(async (item, idx) => {
        const id = stmt('SELECT id FROM content WHERE concept=? AND script=? ORDER BY created_at DESC LIMIT 1').get(concept, item.script || '')?.id;
        if (!id) return;
        try {
          const brand = {
            bgColor: setting('brand_bg_color') || '#0A0A0F',
            bgGradient: setting('brand_bg_gradient') || '',
            fontPath: setting('brand_font_path') || '',
            fontSize: Number(setting('brand_font_size') || 72),
            fontColor: setting('brand_font_color') || 'white',
            boxColor: setting('brand_box_color') || '0x000000CC'
          };
          const filename = `weekly-${uuid()}.mp4`;
          const mediaPath = await renderScriptToVideo(item.script || '', filename, brand);
          stmt('UPDATE content SET media_path=?,ai_generated=1,status=\'approved\',updated_at=? WHERE id=?').run(mediaPath, new Date().toISOString(), id);
          addEvent('weekly_video_rendered', filename);
        } catch (e) {
          addEvent('weekly_render_error', e.message);
        }
      }));
      */
    })
    .catch(e => addEvent('weekly_gen_error', e.message));
}, 60_000).unref();

const mime = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.json':'application/json; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/oauth/threads/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state'); const record = oauthStates.get(state); oauthStates.delete(state);
      if (!record || record.provider !== 'threads' || record.expires < Date.now()) return redirect(res, oauthReturn('threads_error'));
      if (url.searchParams.get('error')) return redirect(res, oauthReturn('threads_denied'));
      await exchangeThreads(url.searchParams.get('code')); return redirect(res, oauthReturn('threads_ok'));
    }
    if (url.pathname === '/oauth/instagram/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state'); const record = oauthStates.get(state); oauthStates.delete(state);
      if (!record || record.provider !== 'instagram' || record.expires < Date.now()) return redirect(res, oauthReturn('instagram_error'));
      if (url.searchParams.get('error')) return redirect(res, oauthReturn('instagram_denied'));
      await exchangeInstagram(url.searchParams.get('code')); return redirect(res, oauthReturn('instagram_ok'));
    }
    if (url.pathname.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = path.resolve(MEDIA_DIR, path.basename(decodeURIComponent(url.pathname.slice('/media/'.length))));
      if (!file.startsWith(path.resolve(MEDIA_DIR) + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
      const types = { '.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp' };
      res.writeHead(200, { 'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': fs.statSync(file).size, 'cache-control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res); return;
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      return json(res, 200, { ok: true, timestamp: new Date().toISOString(), uptime: process.uptime() });
    }
    if (url.pathname === '/privacy' && req.method === 'GET') {
      const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Политика конфиденциальности — Studio Signal</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 800px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #1a1a1a; }
    h1 { color: #0A0A0F; border-bottom: 2px solid #0066FF; padding-bottom: 10px; }
    h2 { margin-top: 30px; color: #333; }
    a { color: #0066FF; }
    .meta { color: #666; font-size: 0.9em; margin-bottom: 30px; }
    ul { padding-left: 20px; }
    li { margin-bottom: 8px; }
    .contact { background: #f5f5f5; padding: 20px; border-radius: 8px; margin-top: 30px; }
  </style>
</head>
<body>
  <h1>Политика конфиденциальности Studio Signal</h1>
  <p class="meta">Последнее обновление: ${new Date().toLocaleDateString('ru-RU')}</p>

  <h2>1. Какие данные мы собираем</h2>
  <p>Приложение обрабатывает только данные, необходимые для работы с Threads API и генерации контента:</p>
  <ul>
    <li><strong>Threads данные:</strong> публичные посты, комментарии, username, user ID — только из открытых источников или с вашего согласия через OAuth.</li>
    <li><strong>Токены доступа:</strong> OAuth токены Meta (Threads/Instagram) хранятся зашифрованно (AES-256-GCM) в локальной SQLite базе.</li>
    <li><strong>Лиды:</strong> текст постов, контактные данные, бюджет, сроки — для квалификации и передачи оператору.</li>
    <li><strong>Генерируемый контент:</strong> сценарии, подписи, медиафайлы — хранятся локально до публикации.</li>
  </ul>

  <h2>2. Как используются данные</h2>
  <ul>
    <li>Поиск и квалификация лидов в Threads по ключевым фразам.</li>
    <li>Генерация ИИ-ответов и сценариев через Groq/OpenRouter (только текст, без персональных данных).</li>
    <li>Публикация контента в Threads/Instagram от вашего имени (только после вашего одобрения).</li>
    <li>Аналитика: статистика лидов, конверсия, метрики постов.</li>
  </ul>

  <h2>3. Хранение и безопасность</h2>
  <ul>
    <li>SQLite база данных (<code>/data/app.db</code>) — на persistent volume (Railway Volume).</li>
    <li>OAuth токены зашифрованы AES-256-GCM (ключ в <code>/data/.token-key</code>).</li>
    <li>Медиафайлы в папке <code>/media</code> — только ваши загрузки и сгенерированные ролики.</li>
    <li>Никакие данные не передаются третьим лицам, кроме Meta API (Threads/Instagram) и ИИ-провайдеров (Groq/OpenRouter) для генерации текста.</li>
  </ul>

  <h2>4. Ваши права</h2>
  <ul>
    <li>Отозвать доступ: в панели «Интеграции» → «Отключить аккаунт» (токены удаляются).</li>
    <li>Удалить данные: кнопка «Удалить» в карточке лида/контента.</li>
    <li>Экспорт: все данные доступны в панели для копирования.</li>
  </ul>

  <h2>5. Сторонние сервисы</h2>
  <ul>
    <li><strong>Meta (Threads/Instagram API):</strong> публикация, поиск, инсайты — по их <a href="https://developers.facebook.com/policy/" target="_blank">политике</a>.</li>
    <li><strong>Groq (llama-3.1-8b-instant):</strong> генерация текста — по <a href="https://groq.com/privacy/" target="_blank">политике Groq</a>.</li>
    <li><strong>OpenRouter (резерв):</strong> генерация текста — по <a href="https://openrouter.ai/privacy" target="_blank">политике OpenRouter</a>.</li>
    <li><strong>Telegram Bot API:</strong> уведомления — по <a href="https://core.telegram.org/bots/privacy" target="_blank">политике Telegram</a>.</li>
  </ul>

  <h2>6. Куки и отслеживание</h2>
  <p>Приложение не использует куки для трекинга, рекламы или аналитики. Только сессионные куки для OAuth (state параметр).</p>

  <div class="contact">
    <h2>Контакты</h2>
    <p>Вопросы по конфиденциальности: через панель Studio Signal или email, указанный в Meta App Settings.</p>
    <p>Домен приложения: <a href="${process.env.APP_URL || 'https://studio-signal-production.up.railway.app'}" target="_blank">${process.env.APP_URL || 'https://studio-signal-production.up.railway.app'}</a></p>
    <p>Privacy Policy URL для Meta: <code>${process.env.APP_URL || 'https://studio-signal-production.up.railway.app'}/privacy</code></p>
  </div>
</body>
</html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return json(res, 403, { error: 'Origin не разрешён' });
      return await api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Метод не поддерживается' });
    const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const file = path.resolve(ROOT, 'public', `.${requested}`);
    if (!file.startsWith(path.resolve(ROOT, 'public') + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  } catch (error) {
    addEvent('error', error.message);
    if (res.headersSent) { res.end(); return; }
    const isApi = req.url?.startsWith('/api/');
    if (isApi) return json(res, 400, { error: error.message });
    redirect(res, oauthReturn('error'));
  }
});

server.listen(PORT, HOST, () => {
  b2b.start();
  console.log(`Studio Signal ready at ${APP_URL}`);
  console.log('Локальная панель привязана к 127.0.0.1. Настройте .env перед подключением аккаунтов.');
});

