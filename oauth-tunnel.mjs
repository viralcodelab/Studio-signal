import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const envText = fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
const appPortFromFile = envText.match(/^\s*PORT\s*=\s*(\d+)\s*$/m)?.[1];
const APP_PORT = Number(process.env.PORT || appPortFromFile || 4317);
const RELAY_PORT = Number(process.env.OAUTH_RELAY_PORT || 4318);
const ALLOWED_PATHS = new Set(['/oauth/threads/callback', '/oauth/instagram/callback']);

const relay = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { res.writeHead(400); res.end('Bad request'); return; }

  if (req.method !== 'GET' || !ALLOWED_PATHS.has(url.pathname)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('Not found');
    return;
  }

  const upstream = http.request({
    hostname: '127.0.0.1',
    port: APP_PORT,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: { host: `localhost:${APP_PORT}`, 'x-forwarded-proto': 'https' }
  }, response => {
    res.writeHead(response.statusCode || 502, response.headers);
    response.pipe(res);
  });

  upstream.on('error', error => {
    console.error(`OAuth callback relay error: ${error.message}`);
    if (res.headersSent) { res.end(); return; }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('The local Studio Signal app is not running.');
  });
  upstream.end();
});

relay.listen(RELAY_PORT, '127.0.0.1', () => {
  console.log(`OAuth callback relay listening at http://127.0.0.1:${RELAY_PORT}`);
  console.log('Only GET requests to the Threads and Instagram OAuth callback paths are forwarded.');
  console.log('Press Ctrl+C to stop the relay.');
});
