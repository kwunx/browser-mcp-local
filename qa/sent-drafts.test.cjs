const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {launch} = require('./launch.cjs');
const {setupDrawer,CHAT_URL} = require('./drawer-helpers.cjs');

test('已确认协议草稿跨页恢复原问题，其他草稿保持原样', {timeout:30000}, async t => {
  const h = await setupDrawer(t), owner = await h.open('读取本地文件，列出文件名');
  await h.grant(owner,'directory');
  await h.page.locator('details summary').filter({hasText:'读取本地文件，列出文件名'}).waitFor();
  const sent = await h.page.evaluate(()=>window.sent[0]);
  const page = await h.context.newPage();await page.goto(CHAT_URL);
  // The app restores this draft without a trusted user input event.
  await page.evaluate(text=>{document.querySelector('textarea').value=text;},sent);
  await page.waitForFunction(()=>document.querySelector('textarea').value==='读取本地文件，列出文件名');
  await page.locator('textarea').fill(sent);await page.waitForTimeout(1000);
  assert.equal(await page.locator('textarea').inputValue(),sent,'even a known protocol is preserved when the user pasted it intentionally');
  const unknown = '{"version":1,"taskId":"unconfirmed","requestId":"r1","ok":true}';
  await page.locator('textarea').fill(unknown);
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('textarea').inputValue(),unknown,'unknown protocol drafts are preserved');
  await page.locator('textarea').fill('请帮我核对这份普通草稿');await page.waitForTimeout(700);
  assert.equal(await page.locator('textarea').inputValue(),'请帮我核对这份普通草稿');
});

test('草稿存储仅保留限量、限时、按来源隔离的指纹',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  await context.route('https://chatgpt.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>draft cache fixture</p>'}));
  const page=await context.newPage();await page.goto('https://chatgpt.com/');
  await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/sent-drafts.js')});
  const report=await page.evaluate(async()=>{
    const hash='a'.repeat(64),origin='https://chatgpt.com';
    await SentDrafts.run(origin,hash,true);
    const own=await SentDrafts.run(origin,hash,false),other=await SentDrafts.run('https://other.invalid',hash,false);
    for(let i=0;i<130;i++)await SentDrafts.run(origin,i.toString(16).padStart(64,'0'),true);
    const rows=await new Promise((resolve,reject)=>{
      const request=indexedDB.open('workspace-sent-drafts',1);
      request.onsuccess=()=>{const read=request.result.transaction('fingerprints').objectStore('fingerprints').getAll();read.onsuccess=()=>resolve(read.result);read.onerror=()=>reject(read.error);};
    });
    const oldNow=Date.now;Date.now=()=>oldNow()+25*60*60*1000;
    const expired=await SentDrafts.run(origin,'0'.repeat(64),false);Date.now=oldNow;
    return {own,other,expired,rows};
  });
  assert.equal(report.own,true);assert.equal(report.other,false);assert.equal(report.expired,false);assert.equal(report.rows.length,128);
  for(const row of report.rows)assert.deepEqual(Object.keys(row).sort(),['expires','key']);
});
