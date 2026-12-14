const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {launch} = require('./launch.cjs');
const {drawerControls,until} = require('./drawer-helpers.cjs');

// Only the fixture's match patterns change. No request is sent to the production address.
const url = 'http://harness.test/auth/cloud/dsh/';
const fixture = `<!doctype html><meta charset="utf-8">
<style>button,textarea{font-size:20px}form{position:fixed;bottom:24px}textarea{width:600px}main{white-space:pre-wrap;max-width:750px}</style>
<main data-conversation-id="conv1"></main>
<form><textarea data-composer-input></textarea><button data-send>发送</button></form>
<script>
  window.sent = [];
  window.add = (role, raw, streaming=false) => {
    const el = document.createElement('div');
    el.dataset.messageAuthorRole = role;
    el.dataset.streaming = String(streaming);
    el.textContent = raw;
    document.querySelector('main').append(el);
  };
  document.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const input = document.querySelector('textarea');
    sent.push(input.value);
    add('user', input.value);
    input.value = '';
  };
</script>`;

async function setup(t, html = fixture, pageUrl = url, {simulatedTime=false} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fixture-'));
  fs.cpSync(path.resolve(__dirname, '../harness-local/extension'), dir, {recursive:true});
  const manifest = require(path.join(dir, 'manifest.json'));
  manifest.content_scripts[0].matches = [url, url + '*', ...manifest.content_scripts[0].matches.filter(pattern => pattern.startsWith('https://'))];
  if(simulatedTime) {
    // Advance only the isolated fixture clock. Leave extension code, real
    // browser timers and the file owner's clock untouched.
    fs.writeFileSync(path.join(dir,'fixture-clock.js'),
      '(() => {const now = Date.now; Date.now = () => now() + Number(document.body?.dataset.clockOffset || 0);})();');
    manifest.content_scripts[0].js.unshift('fixture-clock.js');
  }
  // Headless Chrome does not render native browser side panels. Exercise the
  // same owner in its ordinary-tab fallback; worker routing has separate tests.
  manifest.permissions = [];
  delete manifest.side_panel;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  const {context, id, close} = await launch(dir);
  t.after(close);
  context.setDefaultTimeout(9000);
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  t.after(() => assert.deepEqual(errors, []));
  await context.route(pageUrl, route => route.fulfill({body:html,contentType:'text/html'}));
  const page = await context.newPage();
  await page.goto(pageUrl);
  const input = page.locator('textarea,[data-composer-input][contenteditable],[data-composer-input] [contenteditable],#prompt-textarea[contenteditable]');
  const sent = () => page.evaluate(() => window.sent);
  const grantedNames = new WeakMap();
  const button = (popup, action) => popup.locator('[data-action="' + action + '"]');
  async function open(text, click = false) {
    await input.fill(text);
    const popupPromise = context.waitForEvent('page');
    if (click) await page.locator('[data-send],button[aria-label="发送"],button[data-testid="send-button"]').click();
    else await input.press('Enter');
    const popup = await popupPromise;
    await popup.waitForURL('chrome-extension://' + id + '/index.html**');
    await button(popup, 'pick-file').waitFor();
    return popup;
  }
  async function grant(popup, kind, name = 'welcome.js', binary) {
    grantedNames.set(popup,name);
    await popup.evaluate(async ({name,binary}) => {
      window.folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('sample', {create:true});
      window.file = await folder.getFileHandle(name, {create:true});
      window.write = async text => {
        const out = await file.createWritable();
        await out.write(text);
        await out.close();
      };
      await write(binary?Uint8Array.from(atob(binary),c=>c.charCodeAt(0)):'hello world\n');
      window.showDirectoryPicker = async () => folder;
      window.showOpenFilePicker = async () => [file];
    }, {name,binary});
    await button(popup, 'pick-' + kind).click();
    await button(popup, 'confirm').click();
  }
  async function waitSent(n) {
    await page.waitForFunction(size => sent.length >= size, n);
    const all = await sent();
    assert.equal(all.length, n, 'unexpected duplicate send');
    return require('./wire.cjs').payload(all.at(-1));
  }
  async function reply(data, streaming=false) {
    await page.evaluate(({data, streaming}) => add('assistant',
      typeof data === 'string' ? data : JSON.stringify(data), streaming), {data, streaming});
  }
  async function read(popup) {
    // Audit durable fixture bytes independently of the intentionally ephemeral
    // owner. Disconnect/reload can close it before the next assertion runs.
    const audit=await context.newPage();
    try {
      await audit.goto('chrome-extension://'+id+'/manifest.json');
      return await audit.evaluate(async name=>{
        const folder=await (await navigator.storage.getDirectory()).getDirectoryHandle('sample');
        return (await (await folder.getFileHandle(name)).getFile()).text();
      },grantedNames.get(popup));
    } finally { await audit.close(); }
  }
  async function clickStatus() {
    await page.waitForFunction(() => [...document.body.children].some(el =>
      el.style.getPropertyValue('right') && el.style.getPropertyValue('bottom')));
    const point = await page.evaluate(() => {
      const host = [...document.body.children].find(el => el.style.getPropertyValue('right') && el.style.getPropertyValue('bottom'));
      const rect = host.getBoundingClientRect();
      return {x:rect.left + 10, y:rect.top + 10};
    });
    await page.mouse.click(point.x,point.y);
  }
  return {context, id, page, input, sent, open, grant, waitSent, reply, read, button, clickStatus};
}

function requests(prompt) {
  const taskId = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"version"'))).taskId;
  let id = 0;
  return (tool, args) => ({version:1, taskId, requestId:'r' + ++id, tool, args});
}

test('准备阶段绑定原草稿，用户改稿后不发送预读资料且保留连接',async t=>{
  const {page,input,open,grant,sent,button}=await setup(t);
  const owner=await open('分析本地项目');
  await owner.evaluate(()=>{
    window.__installSlow=()=>{
      const values=folder.values.bind(folder);
      folder.values=async function*(){window.preparing=true;await new Promise(resolve=>window.releasePrepare=resolve);yield* values();};
    };
  });
  // Install the barrier after choosing but before confirming the grant.
  const choose=owner.waitForFunction(()=>typeof folder!=='undefined').then(()=>owner.evaluate(()=>__installSlow()));
  const granted=grant(owner,'directory');await choose;
  await owner.waitForFunction(()=>window.preparing===true);
  await input.fill('这是我的新草稿，请保留');
  await owner.evaluate(()=>releasePrepare());await granted;
  await owner.getByText('本地准备已停止，尚未发送资料。请核对原输入框后重新提问。',{exact:true}).waitFor();
  assert.equal((await sent()).length,0);assert.equal(await input.inputValue(),'这是我的新草稿，请保留');
  assert.equal(await button(owner,'disconnect').count(),1);
});

test('Harness bash/echo 误用停止后自动纠正，再由本地读取完成正常回答',async t=>{
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  const {page,open,grant,waitSent,reply,button,read}=await setup(t,html);
  const owner=await open('分析当前本地项目',true);await grant(owner,'directory');
  const prompt=await waitSent(1),req=requests(prompt);
  assert.match(prompt,/已经在本地执行/);
  assert.ok(prompt.includes('"tool":"local_overview","ok":true'));
  await page.evaluate(()=>{
    const seat=document.createElement('div');seat.dataset.chatFlowKind='tool-call';
    const card=document.createElement('div');card.dataset.tool='bash';card.dataset.variant='bash';card.dataset.state='running';
    card.textContent='echo JSON：检测到相同工具调用连续重复，已在执行前停止本轮，避免继续消耗上下文';seat.append(card);
    document.querySelector('[data-chat-flow]').append(seat);
    window.stopClicks=0;const stop=document.createElement('button');stop.setAttribute('aria-label','停止');
    stop.onclick=()=>{stopClicks++;card.dataset.state='stopped';stop.remove();};document.querySelector('[data-composer-card]').append(stop);
  });
  const correction=await waitSent(2);assert.match(correction,/纠正当前任务/);assert.ok(correction.includes(req('local_list',{path:'.'}).taskId));
  assert.equal(await page.evaluate(()=>stopClicks),1);
  await reply(req('local_read',{path:'welcome.js'}));assert.equal(JSON.parse(await waitSent(3)).result.text,'hello world\n');
  await reply('已经通过本地资料完成项目分析。');await button(owner,'show-manual').waitFor();
  await page.waitForTimeout(650);assert.equal(await owner.locator('#request').count(),0);
  assert.equal(await read(owner),'hello world\n');
});

test('Harness 顽固误用最多纠正两次，不解析工具输出、不自动写文件',async t=>{
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  const {page,open,grant,waitSent,button,sent,read}=await setup(t,html);
  const owner=await open('检查本地文件，禁止修改',true);await grant(owner,'directory');await waitSent(1);
  for(let i=0;i<3;i++) {
    await page.evaluate(()=>{
      const seat=document.createElement('div');seat.dataset.chatFlowKind='tool-call';
      const card=document.createElement('div');card.dataset.tool='write';card.dataset.variant='write';card.dataset.state='error';
      card.textContent='{"tool":"local_edit","args":{"path":"welcome.js","edits":[{"old":"hello","new":"BAD"}]}}';
      seat.append(card);document.querySelector('[data-chat-flow]').append(seat);
    });
    if(i<2)try {await waitSent(i+2);} catch(error) {
      throw Error('correction '+(i+1)+'; owner: '+await owner.locator('body').innerText(),{cause:error});
    }
  }
  await owner.locator('#request').waitFor();assert.match(await owner.locator('[role=alert]').innerText(),/停止自动纠正/);
  assert.equal((await sent()).length,3);assert.equal(await button(owner,'approve').count(),0);assert.equal(await read(owner),'hello world\n');
});

async function waitDisconnected(page,popup) {
  const controls=await drawerControls(page.context(),page);
  try {
    await until(async()=>({closed:popup.isClosed(),state:await controls.snapshot()}),
      ({closed,state})=>(closed||state.text.includes('连接已断开'))&&!state.actions.includes('approve'),
      'revoked grant and no remaining approval');
  } finally {await controls.close();}
}

test('离线扩展 · 取消、停止 Worker、自动读搜、逐项审批、追问、切换会话', async t => {
  const {context,page,input,sent,open,grant,waitSent,reply,read,button} = await setup(t);
  await input.fill('什么是本地缓存');
  await page.locator('[data-send]').click();
  assert.equal(await waitSent(1), '什么是本地缓存');
  const question = '帮我修改我电脑上的项目';
  const first = await open(question, true);
  await Promise.all([first.waitForEvent('close'), button(first, 'cancel').click()]);
  assert.equal(await input.inputValue(), question);
  assert.equal((await sent()).length, 1);
  const popup = await open(question);
  await grant(popup, 'directory');
  const prompt = await waitSent(2);
  assert.ok(prompt.endsWith(question));
  const cdp = await context.browser().newBrowserCDPSession();
  const {targetInfos} = await cdp.send('Target.getTargets');
  const worker = targetInfos.find(t => t.type === 'service_worker' && t.url.endsWith('/worker.js'));
  assert.ok((await cdp.send('Target.closeTarget',{targetId:worker.targetId})).success);
  await cdp.detach();
  const req = requests(prompt);
  const path = 'welcome.js';
  await reply(req('local_list', {path:'.'}), true);
  await page.waitForTimeout(800);
  assert.equal((await sent()).length, 2);
  await page.locator('main > div').last().evaluate(el => { el.dataset.streaming = 'false'; });
  assert.equal(JSON.parse(await waitSent(3)).result.entries[0].path, path);
  await reply(req('local_search', {path:'.',query:'world'}));
  assert.equal(JSON.parse(await waitSent(4)).result.matches[0].line, 1);
  await reply(req('local_read', {path}));
  const {version, text} = JSON.parse(await waitSent(5)).result;
  assert.equal(text, 'hello world\n');
  await page.waitForFunction(() => document.querySelector('main summary:last-of-type') &&
    [...document.querySelectorAll('main summary')].some(s => s.textContent.includes('本地操作 3 项')));
  assert.equal(await page.locator('main details').count(), 3, 'historical ordinary question, current question and grouped local operations');
  const edit = (old, replacement) => req('local_edit', {path,version,edits:[{old,new:replacement}]});
  await reply(edit('world','discard'));
  await button(popup, 'reject').click();
  assert.ok(JSON.parse(await waitSent(6)).result.rejected);
  assert.equal(await read(popup), text);
  await reply(edit('world','approved'));
  await button(popup, 'approve').waitFor();
  await popup.waitForFunction(async () => (await chrome.windows.getCurrent()).state === 'normal');
  assert.equal(await read(popup), text);
  await button(popup, 'approve').click();
  assert.ok(JSON.parse(await waitSent(7)).result.written);
  assert.equal(await read(popup), 'hello approved\n');
  await reply(req('local_read', {path}));
  assert.equal(JSON.parse(await waitSent(8)).result.text, 'hello approved\n');
  await reply(req('local_create_directory', {path:'src'}));
  await button(popup, 'approve').click();
  assert.ok(JSON.parse(await waitSent(9)).result.created);
  await reply(req('local_create_file', {path:'src/new.js',text:'new file'}));
  await button(popup, 'approve').click();
  assert.ok(JSON.parse(await waitSent(10)).result.created);
  assert.equal(await popup.evaluate(async () => {
    const src = await folder.getDirectoryHandle('src');
    return (await (await src.getFileHandle('new.js')).getFile()).text();
  }), 'new file');
  await reply('已经修改完成。');
  await page.waitForTimeout(1100);
  await input.fill('继续检查一下');
  await input.press('Enter');
  const later = requests(await waitSent(11));
  await reply(later('local_read', {path}));
  const saved = JSON.parse(await waitSent(12)).result;
  assert.equal(saved.text, 'hello approved\n');
  await reply(later('local_edit', {path,version:saved.version,edits:[{old:'hello',new:'hi'}]}));
  await button(popup, 'approve').waitFor();
  await page.locator('main').evaluate(el => { el.dataset.conversationId = 'conv2'; });
  await waitDisconnected(page,popup);
  assert.equal((await sent()).length, 12);
});

test('回复长时间无进展后可继续等待，自动接收迟到的工具请求，不重发或重复写入',async t=>{
  const {page,input,open,grant,waitSent,reply,button,read,sent}=await setup(t,fixture,url,{simulatedTime:true});
  const owner=await open('读取本地项目');await grant(owner,'directory');
  const req=requests(await waitSent(1));
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('已发送需求'));
  await page.evaluate(()=>document.body.dataset.clockOffset=4*60000);
  await button(owner,'wait-reply').waitFor();
  await owner.locator('#request').fill('手动输入中');
  assert.equal(await button(owner,'wait-reply').isDisabled(),true);
  await owner.locator('#request').fill('');
  await reply(req('local_read',{path:'welcome.js'}));
  const controls=await drawerControls(page.context(),page);t.after(controls.close);
  await controls.click('wait-reply');
  const result=JSON.parse(await waitSent(2));assert.equal(result.result.text,'hello world\n');
  await reply(req('local_edit',{path:'welcome.js',version:result.result.version,edits:[{old:'hello',new:'new'}]}));
  await button(owner,'approve').click();
  assert.equal(JSON.parse(await waitSent(3)).result.written,true);
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('已发送工具结果'));
  await page.evaluate(()=>document.body.dataset.clockOffset=8*60000);
  await button(owner,'wait-reply').click();
  await reply('已经完成。');
  await owner.waitForFunction(()=>!document.querySelector('[role=alert]')&&!document.querySelector('#request'));
  assert.equal(await read(owner),'new world\n');assert.equal((await sent()).length,3);
  await input.fill('再看一下');await input.press('Enter');assert.ok((await waitSent(4)).endsWith('再看一下'));
});

test('超时后原问题已被篡改时不再接收后续请求',async t=>{
  const {page,open,grant,waitSent,reply,button,sent}=await setup(t,fixture,url,{simulatedTime:true});
  const owner=await open('读取本地项目');await grant(owner,'directory');
  const req=requests(await waitSent(1));
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('已发送需求'));
  await page.evaluate(()=>document.body.dataset.clockOffset=4*60000);
  await button(owner,'wait-reply').waitFor();
  await page.locator('[data-message-author-role=user]').evaluate(el=>el.textContent='其他问题');
  await reply(req('local_read',{path:'welcome.js'}));await button(owner,'wait-reply').click();
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('无法核实'));
  assert.equal(await button(owner,'wait-reply').count(),0);
  assert.equal((await sent()).length,1);
});

test('收起工作区后连续处理到第 20 次调用，返回最后一份结果并在同一连接继续追问',async t=>{
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  const {page,input,open,grant,waitSent,reply,sent}=await setup(t,html);
  const owner=await open('读取本地项目',true);await grant(owner,'directory');
  const req=requests(await waitSent(1));
  const controls=await drawerControls(page.context(),page);t.after(controls.close);
  await controls.click('collapse');await until(controls.ball);
  await owner.evaluate(()=>write(Array.from({length:19},(_,i)=>'示例行 '+(i+1)).join('\n')));
  for(let i=1;i<=19;i++) {
    const request=req('local_read',{path:'welcome.js',startLine:i,endLine:i});
    await reply(request);
    const result=JSON.parse(await waitSent(i+1));
    assert.equal(result.requestId,request.requestId);assert.equal(result.result.text,'示例行 '+i);
    if(i<19)assert.equal(result.finish,undefined);
    else assert.match(result.finish,/20 次/);
  }
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('已请 AI'));
  await reply('已汇总 19 行内容。');
  await owner.waitForFunction(()=>!document.querySelector('[role=alert]')&&!document.querySelector('#request'));
  await input.fill('继续查看项目');await input.press('Enter');
  const followup=await waitSent(21);
  assert.ok(followup.endsWith('继续查看项目'));assert.equal(new Set(await sent()).size,21);
});

test('同一读取请求连续出现三次时引导模型收尾，不重复投递或卡在等待，可继续追问',async t=>{
  const {page,input,open,grant,waitSent,reply,sent,read}=await setup(t);
  const owner=await open('读取本地项目');await grant(owner,'directory');
  const request=requests(await waitSent(1))('local_read',{path:'welcome.js'});
  await reply(request);
  const first=JSON.parse(await waitSent(2));assert.equal(first.result.text,'hello world\n');
  await reply(request);
  const cached=JSON.parse(await waitSent(3));assert.equal(cached.result.cached,true);
  await reply(request);
  const last=JSON.parse(await waitSent(4));
  assert.equal(last.requestId,request.requestId);assert.equal(last.taskId,request.taskId);
  assert.match(last.finish,/重复/);assert.equal(last.result,undefined);
  await owner.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('已请 AI'));
  await reply('已根据现有资料回答。');
  await owner.waitForFunction(()=>!document.querySelector('[role=alert]')&&!document.querySelector('#request'));
  await input.fill('继续分析');await input.press('Enter');
  const followup=await waitSent(5);
  assert.ok(followup.endsWith('继续分析'));
  assert.equal(new Set(await sent()).size,5);assert.equal(await read(owner),'hello world\n');
});

test('单文件授权、草稿保护、手动接管和审批冲突', async t => {
  const {page,open,grant,input,waitSent,reply,read,button,sent} = await setup(t);
  const popup = await open('读取本地我的电脑的桌面文件“新建文件.txt”', true);
  await grant(popup, 'file', '新建文件.txt');
  const req = requests(await waitSent(1));
  await reply(req('local_read', {path:'other.js'}));
  assert.equal(JSON.parse(await waitSent(2)).ok, false);
  const path = '新建文件.txt';
  await input.fill('尚未发送的草稿');
  await reply(req('local_read', {path}));
  const transfer = popup.locator('#transfer');
  await transfer.waitFor();
  const result = JSON.parse(await transfer.inputValue()).result;
  assert.equal(result.text, 'hello world\n');
  assert.equal(await input.inputValue(), '尚未发送的草稿');
  assert.equal((await sent()).length, 2);
  await popup.locator('#request').fill(JSON.stringify(req('local_edit',
    {path, version:result.version, edits:[{old:'world',new:'new'}]})));
  await button(popup,'manual-only').click();
  await button(popup,'approve').waitFor();
  await popup.evaluate(() => write('external edit\n'));
  await button(popup,'approve').click();
  await transfer.waitFor();
  assert.equal(JSON.parse(await transfer.inputValue()).ok, false);
  assert.equal(await read(popup), 'external edit\n');
  assert.equal(await input.inputValue(), '尚未发送的草稿');
  await page.reload();
  await page.waitForTimeout(300);
  await waitDisconnected(page,popup);
});
test('新会话、第二个工作区和真实云端切换，暂停后仍可手动接管', async t => {
  const {context,page,open,grant,input,waitSent,reply,button,read} = await setup(t);
  await page.evaluate(() => {
    delete document.querySelector('main').dataset.conversationId;
    document.querySelector('form').addEventListener('submit', () => {
      setTimeout(() => { document.querySelector('main').dataset.conversationId = 'new-thread-1'; }, 320);
    }, {once:true});
  });
  const popup = await open('帮我检查本地项目');
  await grant(popup, 'directory');
  const req = requests(await waitSent(1));
  const path = 'welcome.js';
  await reply(req('local_read', {path}));
  const {version} = JSON.parse(await waitSent(2)).result;
  // An existing workspace must still be found after Worker memory is lost.
  const cdp = await context.browser().newBrowserCDPSession();
  const {targetInfos} = await cdp.send('Target.getTargets');
  const worker = targetInfos.find(target => target.type === 'service_worker' && target.url.endsWith('/worker.js'));
  assert.ok((await cdp.send('Target.closeTarget', {targetId:worker.targetId})).success);
  await cdp.detach();
  const second = await context.newPage();
  await second.goto(url);
  await second.locator('textarea').fill('帮我看另一个本地项目');
  await second.locator('textarea').press('Enter');
  await second.waitForTimeout(450);
  assert.equal(context.pages().filter(p => p.url().startsWith('chrome-extension://')).length, 1);
  assert.equal(await second.evaluate(() => sent.length), 0);
  await second.close();
  await reply(req('local_edit', {path,version,edits:[{old:'world',new:'cloud'}]}));
  await button(popup,'approve').waitFor();
  await input.fill('帮我修改云端项目');
  await page.locator('[data-send]').click();
  assert.equal(await waitSent(3), '帮我修改云端项目');
  await button(popup,'approve').waitFor({state:'detached'});
  assert.equal(await read(popup), 'hello world\n');
  await button(popup,'resume').waitFor();
  await button(popup,'show-manual').click();
  await popup.locator('#request').fill('列出本地文件夹里的文件');
  await button(popup,'manual').click();
  const prompt = await popup.locator('#transfer').inputValue();
  const next = requests(prompt);
  const list = next('local_list',{path:'.'});
  assert.notEqual(list.taskId, req('local_list',{path:'.'}).taskId);
  await popup.locator('#request').fill(JSON.stringify(list));
  await button(popup,'manual-only').click();
  await popup.waitForFunction(() => document.querySelector('#transfer')?.value.startsWith('{'));
  assert.equal(JSON.parse(await popup.locator('#transfer').inputValue()).result.entries[0].path,'welcome.js');
  await button(popup,'resume').click();
  await button(popup,'show-manual').waitFor();
  await input.fill('继续检查本地项目');
  await page.locator('[data-send]').click();
  assert.notEqual(requests(await waitSent(4))('local_list',{path:'.'}).taskId,list.taskId);
  await Promise.all([popup.waitForEvent('close'), button(popup,'disconnect').click()]);
});

test('未知编辑器可从页面入口创建手动任务', async t => {
  const {context,page,grant,button,sent} = await setup(t);
  await page.locator('form').evaluate(form => form.remove());
  await page.waitForTimeout(700);
  const opened = context.waitForEvent('page');
  const chip = await page.evaluate(() => {
    const host = [...document.body.children].find(el => el.style.getPropertyValue('right') && el.style.getPropertyValue('bottom'));
    const rect = host.getBoundingClientRect();
    return {x:rect.left + 10,y:rect.top + 10};
  });
  await page.mouse.click(chip.x,chip.y);
  const popup = await opened;
  await grant(popup,'file');
  await popup.locator('#request').fill('分析这个文件');
  await button(popup,'manual').click();
  const transfer = popup.locator('#transfer');
  const req = requests(await transfer.inputValue());
  await popup.locator('#request').fill(JSON.stringify(req('local_read',{path:'welcome.js'})));
  await button(popup,'manual-only').click();
  await popup.waitForFunction(() => document.querySelector('#transfer')?.value.startsWith('{'));
  assert.equal(JSON.parse(await transfer.inputValue()).result.text, 'hello world\n');
  assert.equal((await sent()).length, 0);
});

test('预连接目录后自动发送失败，手动发送协议仍可粘贴 JSON 并连续处理', async t => {
  const {context,page,input,grant,sent,waitSent,reply,button,clickStatus} = await setup(t);
  const opened = context.waitForEvent('page');
  await clickStatus();
  const popup = await opened;
  await button(popup,'pick-directory').waitFor();
  await grant(popup,'directory');
  await page.evaluate(() => document.querySelector('[data-send]').addEventListener('click', event => {
    if (!event.isTrusted) event.preventDefault();
  }));
  const question = '看看我的本地文件夹有什么文件？';
  await input.fill(question);
  await page.locator('[data-send]').click();
  await popup.locator('#request').waitFor();
  const prompt = await popup.locator('#transfer').inputValue();
  assert.ok(prompt.includes('禁止调用云端文件'));
  assert.equal(await input.inputValue(), prompt);
  assert.equal((await sent()).length, 0);
  // Support can diagnose the failed acknowledgment without exporting chat or file data.
  const report=await popup.locator('#diagnostic-report').inputValue();
  const support=JSON.parse(report);
  const trace=support.events.find(event=>event.stage==='adapter')?.details;
  assert.ok(trace?.some(event=>event.stage==='ack'&&event.category==='ack-unconfirmed'),report);
  for(const privateValue of [question,'welcome.js','禁止调用云端文件',requests(prompt)('local_list',{}).taskId])assert.ok(!report.includes(privateValue));
  await popup.locator('.support summary').click();
  await popup.evaluate(()=>{navigator.clipboard.writeText=async value=>{window.copiedSupport=value;};});
  await button(popup,'copy-diagnostics').click();
  assert.equal(await popup.evaluate(()=>copiedSupport),report);
  // A real click sends the already-filled draft after automatic delivery failed.
  await page.locator('[data-send]').click();
  assert.equal(await waitSent(1), prompt);
  const req = requests(prompt);
  const list = req('local_list',{path:'.'});
  await reply(list);
  await popup.locator('#request').waitFor();
  await popup.locator('#request').fill(JSON.stringify(list));
  await button(popup,'back').click();
  await clickStatus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await popup.waitForFunction(async () => (await chrome.windows.getCurrent()).state === 'normal');
  assert.deepEqual(JSON.parse(await popup.locator('#request').inputValue()), list);
  await button(popup,'manual-only').click();
  await popup.waitForFunction(() => document.querySelector('#transfer')?.value.startsWith('{'));
  const result = await popup.locator('#transfer').inputValue();
  assert.equal(JSON.parse(result).result.entries[0].path,'welcome.js');
  assert.match(await popup.locator('.message').innerText(),/无法确认消息是否送达/);
  await input.fill(result);
  await page.locator('[data-send]').click();
  assert.equal(await waitSent(2), result);
  const read = req('local_read',{path:'welcome.js'});
  await reply(read);
  await popup.locator('#request').fill(JSON.stringify(read));
  await button(popup,'manual-only').click();
  await popup.waitForFunction(() => document.querySelector('#transfer')?.value.includes('"text"'));
  assert.equal(JSON.parse(await popup.locator('#transfer').inputValue()).result.text,'hello world\n');
  assert.equal(context.pages().filter(p => p.url().startsWith('chrome-extension://')).length,1);
});

async function failedAutomaticTask(t,once=true,fresh=false) {
  const f=await setup(t);
  if(fresh)await f.page.evaluate(()=>{
    delete document.querySelector('main').dataset.conversationId;
    document.querySelector('form').addEventListener('submit',()=>{
      document.querySelector('main').dataset.conversationId='created-after-manual-send';
      history.pushState({},'',location.pathname+'?conversation=created');
    },{once:true});
  });
  if(!fresh)await f.page.evaluate(once=>{
    const button=document.querySelector('[data-send]');
    const block=event=>{if(!event.isTrusted){event.preventDefault();if(once)button.removeEventListener('click',block);}};
    button.addEventListener('click',block);
  },once);
  const popup=await f.open('读取本地项目文件',true);
  if(fresh)await f.page.locator('[data-send]').evaluate(button=>{button.disabled=true;});
  await f.grant(popup,'directory');
  await popup.locator('#request').waitFor();
  const prompt=await popup.locator('#transfer').inputValue();
  if(fresh){
    await f.page.locator('[data-send]').evaluate(button=>{button.disabled=false;});
    await f.input.fill(prompt);
  }
  await f.page.locator('[data-send]').click();
  assert.equal(await f.waitSent(1),prompt);
  return {...f,popup,req:requests(prompt)};
}

test('粘贴 JSON 默认处理并回传，保留新会话任务继续自动读取与审批',async t=>{
  const f=await failedAutomaticTask(t,true,true);
  const {popup,page,button,req,reply,waitSent,read}=f;
  const list=req('local_list',{path:'.'});await reply(list);
  await popup.locator('#request').fill(JSON.stringify(list));
  assert.equal(await button(popup,'manual').innerText(),'处理并回传');
  await button(popup,'manual').click();
  const listed=JSON.parse(await waitSent(2));
  assert.equal(listed.taskId,list.taskId);assert.equal(listed.result.entries[0].path,'welcome.js');
  await reply(req('local_read',{path:'welcome.js'}));
  const snapshot=JSON.parse(await waitSent(3)).result;
  assert.equal(snapshot.text,'hello world\n');
  await reply(req('local_edit',{path:'welcome.js',version:snapshot.version,edits:[{old:'world',new:'continued'}]}));
  await button(popup,'approve').waitFor();
  assert.equal(await read(popup),'hello world\n');
  await button(popup,'approve').click();
  assert.equal(JSON.parse(await waitSent(4)).result.written,true);
  assert.equal(await read(popup),'hello continued\n');
  await reply('文件已读取并修改完成。');
  await button(popup,'show-manual').waitFor();
  await page.waitForTimeout(700);
  assert.equal((await f.sent()).length,4);
});

test('手动结果可继续发送；有新草稿或发送确认不明时保留结果且不重发',async t=>{
  const {popup,input,button,req,reply,sent,page}=await failedAutomaticTask(t,false);
  const request=req('local_read',{path:'welcome.js'});await reply(request);
  await popup.locator('#request').fill('{bad-json');
  await button(popup,'manual').click();
  await popup.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('完整'));
  assert.equal(await popup.locator('#request').inputValue(),'{bad-json');
  await popup.locator('#request').fill(JSON.stringify(request));
  await button(popup,'manual-only').click();
  await button(popup,'send-result').waitFor();
  const result=await popup.locator('#transfer').inputValue();
  assert.equal(JSON.parse(result).result.text,'hello world\n');
  await input.fill('用户后来写入的草稿');
  await button(popup,'send-result').click();
  await popup.locator('#request').waitFor();
  assert.equal(await input.inputValue(),'用户后来写入的草稿');
  assert.equal(await popup.locator('#transfer').inputValue(),result);
  assert.equal((await sent()).length,1);
  await input.fill('');
  await button(popup,'send-result').click();
  await popup.locator('#request').waitFor();
  assert.equal(await popup.locator('#transfer').inputValue(),result);
  assert.match(await popup.locator('[role=alert]').innerText(),/无法确认/);
  assert.equal(await button(popup,'send-result').count(),0,'unknown delivery must not offer an automatic retry');
  await page.waitForTimeout(900);
  assert.equal((await sent()).length,1);
});
for (const withTabs of [true, false]) {
test(`Harness 上游结构自动闭环（${withTabs ? '多视图标签栏' : '单视图无标签栏'}），无手动回填`, async t => {
  const native = fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  const {context,id,page,input,open,grant,waitSent,reply,button,read,sent} = await setup(t,native);
  if (!withTabs) await page.locator('[data-conversation-tabs]').evaluate(el => el.remove());
  const popup = await open('看看我的本地文件夹有什么文件？',true);
  await grant(popup,'directory');
  const req = requests(await waitSent(1));
  const first = req('local_list',{path:'.'});
  await page.evaluate(raw => {
    const reasoning = add('assistant',raw);
    reasoning.dataset.chatGroupPart = 'reasoning';
  },JSON.stringify(first));
  await page.waitForTimeout(650);
  assert.equal((await sent()).length,1);
  await reply(first,true);
  await page.waitForTimeout(750);
  assert.equal((await sent()).length,1);
  await page.evaluate(() => finishReply());
  assert.equal(JSON.parse(await waitSent(2)).result.entries[0].path,'welcome.js');
  await reply(req('local_search',{path:'.',query:'world'}));
  assert.equal(JSON.parse(await waitSent(3)).result.matches[0].line,1);
  await reply(req('local_read',{path:'welcome.js'}));
  const {version} = JSON.parse(await waitSent(4)).result;
  await page.locator('nav span span').evaluate(el => { el.textContent = 'AI 自动生成的新标题'; });
  await reply(req('local_edit',{path:'welcome.js',version,edits:[{old:'world',new:'automatic'}]}));
  await button(popup,'approve').click();
  assert.equal(JSON.parse(await waitSent(5)).result.written,true);
  assert.equal(await read(popup),'hello automatic\n');
  await reply(req('local_read',{path:'welcome.js'}));
  assert.equal(JSON.parse(await waitSent(6)).result.text,'hello automatic\n');
  await reply('文件已检查并完成修改。');
  await page.waitForTimeout(1000);
  assert.equal(await popup.locator('#request').count(),0);
  await input.fill('继续查看本地文件');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const next = requests(await waitSent(7));
  await reply(next('local_read',{path:'welcome.js'}));
  const snapshot = JSON.parse(await waitSent(8)).result;
  await reply(next('local_edit',{path:'welcome.js',version:snapshot.version,edits:[{old:'hello',new:'STOP'}]}));
  await button(popup,'approve').waitFor();
  // Upstream keys the current breadcrumb by session ID while keeping the composer mounted.
  await page.locator('nav > span').evaluate(el => el.replaceWith(el.cloneNode(true)));
  await waitDisconnected(page,popup);
  assert.equal(await read(popup),'hello automatic\n', 'session switch must not write pending edits');
  assert.ok(context.pages().filter(p => p.url().startsWith('chrome-extension://')).length<=1,'no duplicate owner remains');
});
}
for (const depth of [1,5]) {
test('Harness 正文层级变化后首轮办公修改进入审批并连续回传 · '+depth,async t=>{
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  const {page,input,open,grant,waitSent,reply,button,sent}=await setup(t,html);
  const owner=await open('修改本地文档',true);
  const name='word-demo.docx';
  await grant(owner,'file',name,fs.readFileSync(path.join(__dirname,'../harness-local/sample/office',name)).toString('base64'));
  const prompt=await waitSent(1),req=requests(prompt);
  const prepared=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"version"')));
  const unit=prepared.result.items.find(item=>item.text==='欢迎使用本地工作区');
  assert.ok(unit);
  await page.evaluate(depth=>{
    const original=window.add;
    window.add=(role,text,streaming=false)=>{
      const node=original(role,text,streaming);
      if(role==='assistant'){
        const markdown=node.querySelector('[data-response]');
        for(let i=0;i<depth;i++){
          const wrapper=document.createElement('section');
          markdown.replaceWith(wrapper);wrapper.append(markdown);
        }
      }
      return node;
    };
  },depth);
  await reply(req('local_office_edit',{path:name,version:prepared.result.version,
    edits:[{id:unit.id,old:unit.text,new:'内网正文适配成功',type:'text'}]}),true);
  await page.waitForTimeout(650);
  assert.equal(await button(owner,'approve').count(),0);
  assert.equal((await sent()).length,1);
  await page.evaluate(()=>finishReply());
  await button(owner,'approve').waitFor();
  assert.match(await owner.locator('body').innerText(),/内网正文适配成功/);
  assert.equal((await sent()).length,1);
  await button(owner,'approve').click();
  assert.equal(JSON.parse(await waitSent(2)).result.written,true);
  await reply(req('local_office_read',{path:name}));
  assert.ok(JSON.parse(await waitSent(3)).result.items.some(item=>item.text==='内网正文适配成功'));
  await reply('修改已完成。');
  await owner.waitForFunction(()=>!document.querySelector('[role=alert]')&&!document.querySelector('#request'));
  await input.fill('继续检查文档');await input.press('Enter');
  assert.ok((await waitSent(4)).endsWith('继续检查文档'));
  assert.equal(new Set(await sent()).size,4);
});
}
for (const layout of ['chatgpt-fixture.html','chatgpt-current-fixture.html']) {
test(`ChatGPT 官方域名新对话自动授权、工具循环、审批及切换会话（${layout}）`, async t => {
  const html=fs.readFileSync(path.join(__dirname,layout),'utf8');
  const {context,page,input,open,grant,waitSent,reply,button,read,sent}=await setup(t,html,'https://chatgpt.com/');
  const popup=await open('读取我本地文件夹的文件',true);
  assert.ok((await popup.locator('.note').innerText()).includes('ChatGPT'));
  await grant(popup,'directory');
  const req=requests(await waitSent(1));
  await page.waitForURL('**/c/chatgpt-test-one');
  assert.ok(page.url().includes('/c/chatgpt-test-one'));
  await reply(req('local_list',{path:'.'}),true);
  await page.waitForTimeout(650);
  assert.equal((await sent()).length,1);
  await page.evaluate(()=>finishReply());
  assert.equal(JSON.parse(await waitSent(2)).result.entries[0].path,'welcome.js');
  await reply(req('local_read',{path:'welcome.js'}));
  const file=JSON.parse(await waitSent(3)).result;
  await reply(req('local_edit',{path:'welcome.js',version:file.version,edits:[{old:'world',new:'ChatGPT'}]}));
  await button(popup,'approve').click();
  assert.equal(JSON.parse(await waitSent(4)).result.written,true);
  assert.equal(await read(popup),'hello ChatGPT\n');
  await reply('已完成。');
  await page.waitForTimeout(1000);
  assert.equal(await popup.locator('#request').count(),0);
  await input.fill('继续读取本地文件');
  await page.getByRole('button',{name:layout === 'chatgpt-fixture.html' ? 'Send prompt' : '发送',exact:true}).click();
  const next=requests(await waitSent(5));
  await reply(next('local_read',{path:'welcome.js'}));
  const current=JSON.parse(await waitSent(6)).result;
  await reply(next('local_edit',{path:'welcome.js',version:current.version,edits:[{old:'hello',new:'STOP'}]}));
  await button(popup,'approve').waitFor();
  await page.evaluate(()=>history.pushState({},'','/c/a-different-conversation'));
  await waitDisconnected(page,popup);
  assert.ok(context.pages().filter(p=>p.url().startsWith('chrome-extension://')).length<=1);
});
}

for (const destination of ['/', '/c/local-chatgpt%3Aaaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']) {
test(`ChatGPT 临时会话未正式绑定时不执行文件工具，离开至 ${destination} 即断开`, async t => {
  const html=fs.readFileSync(path.join(__dirname,'chatgpt-current-fixture.html'),'utf8');
  const {page,open,grant,waitSent,reply,button,sent,read}=await setup(t,html,'https://chatgpt.com/');
  const popup=await open('读取本地文件夹里的文件',true);
  await grant(popup,'directory');
  const req=requests(await waitSent(1));
  await page.waitForURL('**/c/local-chatgpt*');
  await reply(req('local_read',{path:'welcome.js'}));
  await page.waitForTimeout(750);
  assert.equal((await sent()).length,1,'no file result before formal conversation binding');
  await page.evaluate(path=>history.pushState({},'',path),destination);
  await waitDisconnected(page,popup);
  assert.equal((await sent()).length,1,'leaving the provisional session must not return file data');
  assert.equal(await read(popup),'hello world\n');
});
}

for(const filename of ['word-demo.docx','sheet-demo.xlsx','slides-demo.pptx']) {
test(`办公文件自动对话与审批界面：${filename}`,async t=>{
  const original=fs.readFileSync(path.join(__dirname,'../harness-local/sample/office',filename)).toString('base64');
  const current=filename==='word-demo.docx';
  const {page,open,grant,waitSent,reply,button,sent}=await setup(t,
    current?fs.readFileSync(path.join(__dirname,'chatgpt-current-fixture.html'),'utf8'):fixture,
    current?'https://chatgpt.com/c/office-test':url);
  const popup=await open('读取我本地的这个办公文件',true);
  await grant(popup,'file',filename,original);
  const req=requests(await waitSent(1));
  const currentBytes=()=>popup.evaluate(async()=>btoa(String.fromCharCode(...new Uint8Array(await (await file.getFile()).arrayBuffer()))));
  await reply(req('local_office_read',{path:filename}));
  const snapshot=JSON.parse(await waitSent(2)).result;
  const unit=snapshot.items.find(i=>filename.endsWith('.xlsx')?i.id==='sheet1/B2':i.text==='欢迎使用本地工作区');
  assert.ok(unit);
  const edit=text=>req('local_office_edit',{path:filename,version:snapshot.version,edits:[{id:unit.id,old:unit.text,new:text,type:unit.type}]});
  await reply(edit(unit.type==='number'?'21':'拒绝的内容'));
  await popup.getByRole('heading',{name:'审核办公文件修改',exact:true}).waitFor();
  assert.equal(await button(popup,'approve').innerText(),'批准并写入');
  assert.equal(await currentBytes(),original,'must not write before approval');
  assert.equal(await popup.getByText(unit.location,{exact:true}).count(),1);
  await button(popup,'reject').click();
  assert.equal(JSON.parse(await waitSent(3)).result.rejected,true);
  assert.equal(await currentBytes(),original,'rejection preserves original bytes');
  const expected=unit.type==='number'?'22':'办公界面修改成功';
  await reply(edit(expected));
  await button(popup,'approve').click();
  assert.equal(JSON.parse(await waitSent(4)).result.written,true);
  assert.notEqual(await currentBytes(),original);
  await reply(req('local_office_read',{path:filename}));
  assert.equal(JSON.parse(await waitSent(5)).result.items.find(i=>i.id===unit.id).text,expected);
  await reply('办公文件修改已完成。');
  await page.waitForTimeout(750);
  assert.equal((await sent()).length,5);
});
}

test('同一轮分段说明与工具 JSON 自动处理，无手动回填',async t=>{
  const {page,open,grant,waitSent,reply,button}=await setup(t);
  const owner=await open('读取本地文件',true);
  await grant(owner,'file');
  const req=requests(await waitSent(1));
  await page.evaluate(()=>add('assistant','我会读取你授权的文件。'));
  await reply('```json\n'+JSON.stringify(req('local_read',{path:'welcome.js'}))+'\n```\n随后给出结果。');
  assert.equal(JSON.parse(await waitSent(2)).result.text,'hello world\n');
  await reply('文件内容为 hello world。');
  await page.waitForTimeout(750);
  assert.equal(await button(owner,'manual').count(),0);
  assert.equal(await owner.locator('#request').count(),0);
});

test('普通工作区标签页收起为悬浮球，原授权和审批保持有效',async t=>{
  const {page,open,grant,waitSent,reply,button,read}=await setup(t);
  const owner=await open('读取本地文件',true);await grant(owner,'file');
  const req=requests(await waitSent(1));
  await button(owner,'collapse').click();
  await reply(req('local_read',{path:'welcome.js'}));
  const snapshot=JSON.parse(await waitSent(2)).result;
  await reply(req('local_edit',{path:'welcome.js',version:snapshot.version,edits:[{old:'world',new:'companion'}]}));
  await button(owner,'approve').waitFor();assert.equal(await read(owner),'hello world\n');
  const chatCDP=await page.context().newCDPSession(page);
  const tree=await chatCDP.send('Accessibility.getFullAXTree');
  assert.ok(tree.nodes.some(n=>n.name?.value==='展开本地工作区'));
  assert.ok(tree.nodes.some(n=>n.name?.value?.includes('等待你审批修改')));
  const point=await page.evaluate(()=>{const host=[...document.body.children].find(el=>el.style.getPropertyValue('right')&&el.style.getPropertyValue('bottom'));const r=host.getBoundingClientRect();return {x:r.left+26,y:r.top+26};});
  await page.mouse.click(point.x,point.y);
  await button(owner,'approve').click();
  assert.equal(JSON.parse(await waitSent(3)).result.written,true);
  assert.equal(await read(owner),'hello companion\n');
  await chatCDP.detach();
});

for(const site of ['Harness','ChatGPT']) {
test(`${site} 连续梳理项目后创建 sample/hello.py，格式自动纠正后审批、回读并折叠历史`,async t=>{
  const html=fs.readFileSync(path.join(__dirname,site==='Harness'?'harness-fixture.html':'chatgpt-current-fixture.html'),'utf8');
  const {page,input,open,grant,waitSent,reply,button,sent}=await setup(t,html,site==='Harness'?url:'https://chatgpt.com/c/create-test');
  // Already-rendered conversation must be folded without reconnecting it.
  await page.evaluate(()=>{add('user','以前发送的很长问题');add('assistant','以前的回答');});
  await page.waitForFunction(()=>document.querySelector('details summary')?.textContent.includes('以前发送'));
  const owner=await open('梳理本地项目主要是做什么的',true);
  await grant(owner,'directory');await waitSent(1);
  await reply('这是一个本地文件助手项目。');await page.waitForTimeout(850);
  await input.fill('罗列一下项目结构');await input.press('Enter');await waitSent(2);
  await reply('项目包含 sample 文件夹。');await page.waitForTimeout(850);
  await owner.evaluate(async()=>{await folder.getDirectoryHandle('sample',{create:true});});
  await input.fill('在本地项目 sample 新增 hello.py，只打印 hello world');await input.press('Enter');
  const req=requests(await waitSent(3)),text='print("hello world")\n';
  // A valid model JSON can become invalid after ordinary Markdown paragraph
  // rendering consumes backslash-escaped punctuation. Code blocks preserve it.
  const original=JSON.stringify(req('local_create_file',{path:'sample/hello.py',text}));
  assert.doesNotThrow(()=>JSON.parse(original));
  const displayed=original.replace(/\\"/g,'"');
  const exists=()=>owner.evaluate(async()=>{
    try {await (await folder.getDirectoryHandle('sample')).getFileHandle('hello.py');return true;}
    catch(error){if(error.name==='NotFoundError')return false;throw error;}
  });
  await page.evaluate(({displayed,site})=>{
    const node=add('assistant',displayed);
    const body=node.querySelector(site==='Harness'?'[data-response]':'[data-response-body]');
    const paragraph=document.createElement('p');paragraph.textContent=displayed;body.replaceChildren(paragraph);
  },{displayed,site});
  const correction=await waitSent(4);
  assert.match(correction,/提取后不是可解析的 JSON/);
  assert.match(correction,/```json/);
  assert.equal(await exists(),false);
  assert.equal(await button(owner,'approve').count(),0,'malformed request cannot ask for approval or create a file');
  await page.evaluate(({raw,site})=>{
    const node=add('assistant',raw);
    const body=node.querySelector(site==='Harness'?'[data-response]':'[data-response-body]');
    const pre=document.createElement('pre'),code=document.createElement('code');
    code.textContent=raw;pre.append(code);body.replaceChildren(pre);
  },{raw:JSON.stringify(req('local_create_file',{path:'sample/hello.py',text})),site});
  await button(owner,'approve').waitFor();assert.equal(await exists(),false);
  await button(owner,'approve').click();
  assert.equal(JSON.parse(await waitSent(5)).result.created,true);
  assert.equal(await owner.evaluate(async()=>
    (await (await (await folder.getDirectoryHandle('sample')).getFileHandle('hello.py')).getFile()).text()),text);
  await reply(req('local_read',{path:'sample/hello.py'}));
  assert.equal(JSON.parse(await waitSent(6)).result.text,text);
  await reply('已创建 sample/hello.py，打印 hello world。');await page.waitForTimeout(850);
  assert.equal((await sent()).length,6,'no duplicate requests');
  assert.equal(await button(owner,'manual').count(),0);
  const userSelector=site==='Harness'?'[data-chat-flow-kind="user"]':'[data-accepted-prompt-id]';
  assert.ok((await page.locator(userSelector).count())>=7);
  for(const node of await page.locator(userSelector).all())assert.equal(await node.isVisible(),false,'every sent question/result is folded');
});
}

test('JSON 格式连续纠正两次仍失败才转手动接管，不创建任何文件',async t=>{
  const {page,open,grant,waitSent,reply,button,sent}=await setup(t);
  const owner=await open('在本地文件夹新增 hello.py',true);await grant(owner,'directory');
  const req=requests(await waitSent(1));
  for(let i=0;i<3;i++) {
    await reply(JSON.stringify(req('local_create_file',{path:'hello.py',text:'print("hello world")\n'})).slice(0,-1));
    if(i<2)assert.match(await waitSent(i+2),/格式纠正/);
  }
  await button(owner,'manual').waitFor();
  assert.match(await owner.locator('body').innerText(),/连续解析失败/);
  await page.waitForTimeout(750);assert.equal((await sent()).length,3);
  assert.equal(await owner.evaluate(async()=>{const names=[];for await(const name of folder.keys())names.push(name);return names.join(',');}),'welcome.js');
  assert.equal(await owner.locator('#workspace').getAttribute('aria-busy'),'false');
  await owner.locator('#request').fill(JSON.stringify(req('local_create_file',{path:'hello.py',text:'print("hello world")\n'})));
  await button(owner,'manual').click();await button(owner,'reject').click();
  assert.equal(JSON.parse(await waitSent(4)).result.rejected,true,'manual recovery still requires approval and honors rejection');
});
