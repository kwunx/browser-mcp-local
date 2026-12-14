const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const {launch} = require('./launch.cjs');

const root = path.resolve(__dirname, '../harness-local/extension');
const prompt = '这是本地工作区任务。\n仅访问已授权的本地文件。';
const result = '{"version":1,"result":{"entries":[]}}';
const task = 'qa-task';

async function setup(t, session = false) {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();
  await page.route('https://fixture.invalid/**', route => route.fulfill({contentType:'text/html', body:`
    <main ${session ? 'data-conversation-id="existing"' : ''}></main>
    <form><textarea data-composer-input></textarea><button data-send>发送</button></form>`}));
  await page.goto('https://fixture.invalid/harness/' + (session ? 'chats/existing' : 'new'));
  await page.evaluate(() => {
    const nativeNow = Date.now;
    window.clockOffset = 0;
    Date.now = () => nativeNow() + clockOffset;
    window.ownerMessages = [];
    window.clicks = 0;
    window.appSent = [];
    window.disconnected = false;
    window.createSession = false;
    window.blockSend = false;
    window.chrome = {runtime: {
      id: 'fixture-extension',
      getURL: file => 'chrome-extension://fixture-extension/' + file,
      onConnect: {addListener: callback => { window.connectOwner = callback; }},
      sendMessage: async message => { window.openKey = message.key; return {opened:true}; },
    }};
    window.WorkspaceSite = {allowed: () => true, label: () => 'Fixture'};
    document.querySelector('[data-send]').addEventListener('click', event => {
      clicks++;
      if (blockSend) event.preventDefault();
    });
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const text = document.querySelector('textarea').value;
      appSent.push(text);
      const user = document.createElement('div');
      user.dataset.messageAuthorRole = 'user';
      user.textContent = text;
      document.querySelector('main').append(user);
      document.querySelector('textarea').value = '';
      if (createSession) {
        document.querySelector('main').dataset.conversationId = 'created';
        history.replaceState({}, '', '/harness/chats/created');
      }
    };
  });
  await page.addScriptTag({path:path.join(root, 'adapter.js')});
  await page.addScriptTag({path:path.join(root, 'content.js')});
  await page.locator('textarea').fill('读取我的本地项目');
  await page.locator('textarea').press('Enter');
  await page.waitForFunction(() => window.openKey);
  await page.evaluate(() => {
    window.connectOwner({
      name: openKey,
      sender: {id:chrome.runtime.id, origin:'chrome-extension://fixture-extension', url:chrome.runtime.getURL('index.html')},
      onMessage: {addListener: callback => { window.ownerSend = callback; }},
      onDisconnect: {addListener: callback => { window.ownerDisconnect = callback; }},
      postMessage: message => ownerMessages.push(message),
      disconnect: () => { disconnected = true; },
    });
  });
  const send = message => page.evaluate(message => ownerSend(message), message);
  const status = state => send({type:'status',state,task,name:'fixture',logs:[]});
  const transfer = (text = result, transferId = 2, kind = 'result', delivery = 'ready') =>
    send({type:'manual-transfer',task,text,transferId,kind,delivery});
  const continuation = (text = result, transferId = 2) =>
    send({type:'send',task,text,transferId,continuation:true,summary:'test result'});
  const waitDelivery = (transferId, status) => page.waitForFunction(({transferId,status}) =>
    ownerMessages.some(message => message.type === 'delivery' && message.transferId === transferId && message.status === status), {transferId,status});
  const reply = text => page.evaluate(text => {
    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    assistant.dataset.streaming = 'false';
    assistant.textContent = text;
    document.querySelector('main').append(assistant);
  }, text);
  return {page, send, status, transfer, continuation, waitDelivery, reply};
}

test('首次自动预填失败后，精确协议的可信手动发送可一次绑定新会话', async t => {
  const {page,send,status,transfer,waitDelivery} = await setup(t);
  await status('busy');
  await page.locator('textarea').fill('新草稿');
  await send({type:'send',task,text:prompt,transferId:1,draft:'读取我的本地项目'});
  await waitDelivery(1,'blocked');
  await status('manual');
  await transfer(prompt,1,'prompt','blocked');
  await page.evaluate(() => { createSession = true; });
  await page.locator('textarea').fill(prompt);
  await page.locator('[data-send]').click();
  await waitDelivery(1,'submitted');
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => disconnected), false);
  await send({type:'check',task,seq:17});
  await page.waitForFunction(() => ownerMessages.some(message => message.type === 'checked' && message.seq === 17 && message.ok));
  assert.deepEqual(await page.evaluate(() => appSent), [prompt]);
});

test('未匹配的手动内容不能跟随新会话', async t => {
  const {page,status,transfer} = await setup(t);
  await status('manual');
  await transfer(prompt,1,'prompt');
  await page.evaluate(() => { createSession = true; });
  await page.locator('textarea').fill(prompt + '额外内容');
  await page.locator('[data-send]').click();
  await page.waitForFunction(() => disconnected);
  assert.equal(await page.evaluate(() => ownerMessages.some(message => message.type === 'delivery')), false);
});

test('一次手动绑定窗口30秒后失效，重复发布记录不能重新arm', async t => {
  const {page,status,transfer} = await setup(t);
  await status('manual');
  await transfer(prompt,1,'prompt');
  await page.locator('textarea').fill(prompt);
  await page.locator('[data-send]').click();
  await page.evaluate(() => { clockOffset = 31000; createSession = true; });
  await transfer(prompt,2,'prompt');
  await page.locator('textarea').fill(prompt);
  await page.locator('[data-send]').click();
  await page.waitForFunction(() => disconnected);
  assert.equal(await page.evaluate(() => ownerMessages.filter(message => message.type === 'delivery' && message.status === 'submitted').length), 1);
});

test('已有会话的手动发送不能切换绑定到其他会话', async t => {
  const {page,status,transfer} = await setup(t,true);
  await status('manual');
  await transfer(prompt,1,'prompt');
  await page.evaluate(() => { createSession = true; });
  await page.locator('textarea').fill(prompt);
  await page.locator('[data-send]').click();
  await page.waitForFunction(() => disconnected);
});

test('结果继续只发送一次，恢复监听后下一轮工具结果可自动继续', async t => {
  const {page,send,status,transfer,continuation,waitDelivery,reply} = await setup(t,true);
  await page.locator('textarea').fill('');
  await status('manual');
  await transfer();
  await status('busy');
  await Promise.all([continuation(), continuation()]);
  await waitDelivery(2,'sent');
  await status('busy');
  await continuation();
  // Even assigning a new transferId cannot resubmit the exact same result.
  await transfer(result,3);
  await continuation(result,3);
  assert.deepEqual(await page.evaluate(() => appSent), [result]);
  await reply('{"tool":"local_read","requestId":"next"}');
  await page.waitForFunction(() => ownerMessages.some(message => message.type === 'reply' && message.raw.includes('local_read')));
  await send({type:'send',task,text:'{"result":{"text":"file contents"}}',transferId:4,summary:'read complete'});
  await waitDelivery(4,'sent');
  await reply('任务已完成。');
  await page.waitForFunction(() => ownerMessages.some(message => message.type === 'reply' && message.raw === '任务已完成。'));
  assert.equal(await page.evaluate(() => appSent.length), 2);
  assert.ok(!await page.locator('details summary').allTextContents().then(texts => texts.some(text => text.includes('undefined'))));
});

test('继续回传不覆盖新草稿，blocked后可显式重试空框或同一结果', async t => {
  const {page,status,transfer,continuation,waitDelivery} = await setup(t,true);
  await status('manual');
  await transfer();
  await page.locator('textarea').fill('用户新草稿');
  await status('busy');
  await continuation();
  await waitDelivery(2,'blocked');
  assert.equal(await page.locator('textarea').inputValue(), '用户新草稿');
  assert.equal(await page.evaluate(() => clicks), 0);
  await transfer(result,2,'result','blocked');
  await page.locator('textarea').fill(result);
  await status('busy');
  await continuation();
  await waitDelivery(2,'sent');
  assert.deepEqual(await page.evaluate(() => appSent), [result]);
});

test('回复已消费后再次遇到相同投递，明确提示且不假装仍在监听',async t=>{
  const {page,send,status,transfer,continuation,waitDelivery,reply}=await setup(t,true);
  await page.locator('textarea').fill('');
  await status('manual');await transfer();await status('busy');await continuation();await waitDelivery(2,'sent');
  await reply('下一个请求');
  await page.waitForFunction(()=>ownerMessages.some(m=>m.type==='reply'));
  await send({type:'send',task,text:result,transferId:3,summary:'duplicate'});
  await page.waitForFunction(()=>ownerMessages.some(m=>m.type==='manual'&&m.reason.includes('已经送达')),null,{timeout:2000});
  assert.deepEqual(await page.evaluate(()=>appSent),[result]);
});

test('点击后确认不明不能重复发送，也不能由owner降回ready重新提交', async t => {
  const {page,status,transfer,continuation,waitDelivery} = await setup(t,true);
  await page.locator('textarea').fill('');
  await status('manual');
  await transfer();
  await page.evaluate(() => { blockSend = true; });
  await status('busy');
  await continuation();
  await waitDelivery(2,'submitted');
  await waitDelivery(2,'unknown');
  assert.equal(await page.evaluate(() => clicks), 1);
  const manualCount = await page.evaluate(() => ownerMessages.filter(message => message.type === 'manual').length);
  await transfer(result,2,'result','ready');
  await status('busy');
  await continuation();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => clicks), 1);
  assert.equal(await page.evaluate(() => appSent.length), 0);
  assert.equal(await page.evaluate(() => ownerMessages.filter(message => message.type === 'manual').length), manualCount + 1);
});

test('结果继续必须匹配task/id/text且有正式会话', async t => {
  const {page,send,status,transfer,waitDelivery} = await setup(t);
  await page.locator('textarea').fill('');
  await status('manual');
  await transfer();
  await status('busy');
  await send({type:'send',task,text:result,transferId:2,continuation:true});
  await waitDelivery(2,'blocked');
  assert.equal(await page.evaluate(() => clicks), 0);
  assert.equal(await page.locator('textarea').inputValue(), '');
});

test('正式会话中的task/id/text任一不匹配均不得发送', async t => {
  const {page,send,status,transfer} = await setup(t,true);
  await page.locator('textarea').fill('');
  await status('manual');
  await transfer();
  for (const different of [{task:'other-task'}, {transferId:3}, {text:result + ' '}]) {
    await status('busy');
    await send({type:'send',task,text:result,transferId:2,continuation:true,...different});
  }
  assert.equal(await page.evaluate(() => clicks), 0);
  assert.equal(await page.evaluate(() => appSent.length), 0);
  assert.equal(await page.locator('textarea').inputValue(), '');
  assert.equal(await page.evaluate(() => ownerMessages.filter(message => message.type === 'delivery' && message.status === 'blocked').length), 3);
});
