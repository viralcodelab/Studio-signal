# Деплой Studio Signal на Railway (за 15 минут)

## 1. Подготовка репозитория
```bash
cd C:\Users\Wqrning01\Documents\Codex\2026-12-08\new-chat\outputs\studio-signal
git init
git add .
git commit -m "Studio Signal MVP"
```

## 2. Создание проекта на Railway
1. Зайдите на https://railway.app → **New Project** → **Deploy from GitHub repo**
2. Подключите GitHub, выберите репозиторий
3. Railway автоматически определит Node.js (есть `package.json`)

## 3. Добавление Volume для SQLite (КРИТИЧНО!)
В настройках проекта (Settings → Volumes):
- **Add Volume** → Mount Path: `/data` → Size: **1 GB** (достаточно)
- Это сохранит `app.db`, токены, логи между редеплоями

## 4. Переменные окружения (Variables)
Добавьте в **Variables** (по одной строке, без кавычек):

| Variable | Value | Примечание |
|----------|-------|------------|
| `PORT` | `4317` | Railway подставит свой, но оставим для совместимости |
| `APP_URL` | `https://ВАШ-ПРОЕКТ.railway.app` | **Ваш Railway домен** (после первого деплоя узнаете) |
| `OPENROUTER_API_KEY` | `sk-or-v1-...` | Ключ из OpenRouter |
| `OPENROUTER_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b:free` | Бесплатная модель |
| `THREADS_APP_ID` | `1234567890123456` | Из Meta Developers |
| `THREADS_APP_SECRET` | `xxxxxxxx...` | Из Meta Developers |
| `THREADS_REDIRECT_URI` | `https://ВАШ-ПРОЕКТ.railway.app/oauth/threads/callback` | **Точно так же в Meta App Settings** |
| `INSTAGRAM_APP_ID` | `1234567890123456` | Для Reels (опционально) |
| `INSTAGRAM_APP_SECRET` | `xxxxxxxx...` | Для Reels |
| `INSTAGRAM_REDIRECT_URI` | `https://ВАШ-ПРОЕКТ.railway.app/oauth/instagram/callback` | В Meta App Settings |
| `PUBLIC_MEDIA_BASE_URL` | `https://ВАШ-ПРОЕКТ.railway.app` | **Для Instagram Reels — публичный URL видео** |
| `META_API_VERSION` | `v27.0` | |

> ⚠️ **Важно**: `APP_URL`, `THREADS_REDIRECT_URI`, `INSTAGRAM_REDIRECT_URI`, `PUBLIC_MEDIA_BASE_URL` должны указывать на **один и тот же домен** (`https://xxx.railway.app`). После первого деплоя скопируйте реальный домен из Railway → Settings → Domains и обновите эти 4 переменные.

## 5. Настройка Meta App (Threads + Instagram)
В https://developers.facebook.com/apps/ → ваше приложение:

**Threads API:**
- Use case: Threads API
- Redirect Callback URLs: `https://ВАШ-ПРОЕКТ.railway.app/oauth/threads/callback`
- Permissions: `threads_basic`, `threads_keyword_search`, `threads_manage_replies`, `threads_content_publish`, `threads_manage_insights`
- App Roles → Testers: добавьте свой Threads профиль

**Instagram (для Reels):**
- Add Product: Instagram API with Instagram Login
- Valid OAuth Redirect URIs: `https://ВАШ-ПРОЕКТ.railway.app/oauth/instagram/callback`
- Permissions: `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_insights`
- Требование: **Professional (Business/Creator) Instagram аккаунт**

## 6. Первый деплой и проверка
1. Railway соберёт и запустит → получите домен `https://xxx.railway.app`
2. Обновите 4 переменные (см. пункт 4) с реальным доменом → **Redeploy**
3. Откройте `https://xxx.railway.app` → должен открыться интерфейс
4. **Интеграции** → Подключить Threads → OAuth через Meta
5. Настройте ключевые фразы в настройках → **Сканировать**
6. Проверьте: **Обзор** → лиды появляются, скор считается
7. **Контент** → **Сгенерировать 3 идеи на неделю** → ждите ~30-60 сек (бесплатная модель медленная)
8. Откройте карточку → **Рендерить по сценарию** → MP4 создастся
9. **Одобрить и опубликовать** → выберите Threads (+ Instagram если подключен)

## 7. Что работает в демо
| Функция | Статус |
|---------|--------|
| Сканирование Threads по фразам | ✅ (только свои посты без App Review) |
| Квалификация лидов (задача/бюджет/срок) | ✅ |
| ИИ-черновики ответов (Nemotron) | ✅ |
| Ручная отправка комментария в Threads | ✅ |
| Генерация 3 сценариев за раз | ✅ |
| Рендер MP4 по сценарию (FFmpeg drawtext) | ✅ |
| Недельный автогенератор (Пн/Ср/Пт 10:00) | ✅ (вкл. в настройках) |
| Публикация в Threads (видео/текст) | ✅ |
| Публикация Instagram Reels | ✅ (требует Pro аккаунт + PUBLIC_MEDIA_BASE_URL) |
| Аналитика лидов (outcome: contacted/quoted/deal/junk) | ✅ |

## 8. Известные ограничения демо
- **Threads поиск**: без App Review ищет только свои посты тестового аккаунта
- **Instagram Reels**: нужен Professional аккаунт + App Review для `instagram_business_content_publish`
- **Бесплатная модель OpenRouter**: медленная (30-120 сек), иногда таймауты — увеличьте timeout в настройках если нужно
- **Автоответы**: выключены по умолчанию, включайте осторожно (лимит 1/день для начала)
- **DM в Threads**: нет официального API — бот отвечает только в публичных тредах

## 9. Команды для локальной разработки
```bash
# Установка FFmpeg (Windows)
# Скачайте с https://www.gyan.dev/ffmpeg/builds/ → добавьте в PATH

# Локальный запуск
start.cmd
# или
powershell -ExecutionPolicy Bypass -File start.ps1

# Панель: http://localhost:4317
```

## 10. Полезные ссылки
- Railway Docs: https://docs.railway.app/
- Meta Threads API: https://developers.facebook.com/documentation/threads
- OpenRouter Models: https://openrouter.ai/models
- FFmpeg Windows: https://www.gyan.dev/ffmpeg/builds/