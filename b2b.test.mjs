import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createB2B } from './b2b.mjs';

test('поиск, дедупликация и отправка только после Start', async () => {
  const db = new DatabaseSync(':memory:');
  const oldFetch = globalThis.fetch;
  const oldSearch = process.env.BRAVE_SEARCH_API_KEY;
  const oldBot = process.env.B2B_TELEGRAM_BOT_TOKEN;
  process.env.BRAVE_SEARCH_API_KEY = 'test';
  process.env.B2B_TELEGRAM_BOT_TOKEN = 'test';
  let updates = [], sent = [];
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    if (u.includes('api.search.brave.com')) return Response.json({web:{results:[
      {url:'https://example.com/',title:'Агентство',description:'Контакт https://t.me/exampleagency'}
    ]}});
    if (u.endsWith('/getMe')) return Response.json({ok:true,result:{username:'test_b2b_bot'}});
    if (u.endsWith('/getUpdates')) return Response.json({ok:true,result:updates.splice(0)});
    if (u.endsWith('/sendMessage')) { sent.push(JSON.parse(options.body)); return Response.json({ok:true,result:{}}); }
    throw new Error('Неожиданный запрос');
  };
  try {
    const app = createB2B({db,generateText:async()=> 'Текст',addEvent:()=>{},sendTelegram:async()=>{}});
    assert.equal((await app.handle('POST','/api/b2b/scan',{})).added, 1);
    assert.equal((await app.handle('POST','/api/b2b/scan',{})).added, 0);
    app.start();
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(sent.length,0);
    const invite = db.prepare('SELECT invite FROM b2b_companies').get().invite;
    updates.push({update_id:1,message:{chat:{id:123,type:'private'},text:'/start '+invite}});
    // Запускаем следующий экземпляр обработчика с тем же состоянием.
    const second = createB2B({db,generateText:async()=> 'Текст',addEvent:()=>{},sendTelegram:async()=>{}});
    second.start();
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(sent.length,1);
    assert.equal(sent[0].chat_id,'123');
    assert.equal(db.prepare('SELECT status FROM b2b_companies').get().status,'sent');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldSearch === undefined) delete process.env.BRAVE_SEARCH_API_KEY; else process.env.BRAVE_SEARCH_API_KEY = oldSearch;
    if (oldBot === undefined) delete process.env.B2B_TELEGRAM_BOT_TOKEN; else process.env.B2B_TELEGRAM_BOT_TOKEN = oldBot;
    db.close();
  }
});
