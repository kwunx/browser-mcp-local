const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setupDrawer,requests,until} = require('./drawer-helpers.cjs');
const {decorateInlineURL} = require('./chatgpt-autolink.cjs');

async function assertOrdinaryOwner(h) {
  const owner = h.owners()[0];
  assert.equal(h.owners().length, 1, 'one owner tab retains the local handles');
  const windows = await owner.evaluate(async () => (await chrome.windows.getAll()).map(w => w.type));
  assert.deepEqual(windows, ['normal'], 'selection never creates a popup window');
  const cdp = await h.context.browser().newBrowserCDPSession();
  try {
    const {targetInfos} = await cdp.send('Target.getTargets');
    assert.equal(targetInfos.filter(t => /\/(?:sidepanel|panel-view)\.html(?:#|$)/.test(t.url)).length, 0, 'no native side-panel target');
  } finally { await cdp.detach(); }
}

for (const kind of ['file','directory']) {
  test('默认扩展网页抽屉 · 明示授权后选择即连接，取消不授权 · ' + kind, {timeout:45000}, async t => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../harness-local/extension/manifest.json')));
    assert.ok(!manifest.permissions?.includes('sidePanel'), 'default manifest has no native sidePanel permission');
    assert.equal(manifest.side_panel, undefined, 'default manifest has no native side panel');
    assert.ok(manifest.content_scripts[0].js.includes('drawer.js'), 'drawer ships as a content script');
    const h = await setupDrawer(t);
    const owner = await h.open('读取本地文件');
    assert.equal(await owner.evaluate(async () => (await chrome.tabs.getCurrent()).active), false, 'new owner starts as a background tab');
    const state = await h.controls.snapshot();
    assert.ok(state.exists && state.closed, 'workspace renders inside a closed shadow root on the chat page');
    assert.equal(state.iframeCount, 0, 'drawer contains no iframe');
    assert.equal(await h.page.locator('[data-local-workspace-drawer]').evaluate(el => el.shadowRoot), null, 'page JavaScript cannot traverse the drawer');
    assert.equal(await h.page.locator('iframe').count(), 0, 'fixture has no frame surface');
    await assertOrdinaryOwner(h);
    await h.installOPFS(owner, kind, {cancelFirst:true});
    await h.controls.click('pick-' + kind);
    await owner.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
    const card=await owner.locator('#workspace').boundingBox();
    assert.ok(card.width<=680, 'authorization uses a compact card instead of a full-width workspace');
    assert.equal(await owner.evaluate(() => __pickerCalls), 0, 'drawer focuses existing owner without automatically opening a chooser');
    assert.equal(await owner.evaluate(() => document.activeElement?.dataset.action), 'pick-' + kind);
    assert.equal(await h.page.evaluate(() => sent.length), 0, 'selection intent does not send the pending question');
    await owner.locator('[data-action=pick-' + kind + ']').click();
    await owner.waitForFunction(() => !document.querySelector('[data-action=confirm]'));
    await h.page.waitForFunction(() => document.visibilityState === 'visible');
    assert.equal(await h.page.evaluate(() => sent.length), 0, 'cancelled picker does not grant or send');
    await h.controls.click('pick-' + kind);
    await owner.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
    await owner.locator('[data-action=pick-' + kind + ']').click();
    await h.page.waitForFunction(() => document.visibilityState === 'visible');
    assert.equal(await owner.evaluate(async () => (await chrome.tabs.getCurrent()).active), false, 'successful explicit selection returns to chat');
    assert.deepEqual(await owner.evaluate(() => __pickerGestures), [true,true], 'native pickers retain a fresh trusted owner gesture');
    assert.match(await h.waitSent(1), /读取本地文件$/);
    assert.equal((await h.controls.snapshot()).actions.includes('confirm'), false, 'no redundant confirmation after select-and-connect');
    await h.page.waitForFunction(() => document.visibilityState === 'visible');
    assert.equal(await owner.evaluate(async () => (await chrome.tabs.getCurrent()).active), false, 'confirmation returns focus to the original chat');
    await h.controls.wait('disconnect');
    assert.ok(h.context.pages().includes(owner), 'confirmation keeps owner alive');
    await assertOrdinaryOwner(h);
  });
}

test('网页抽屉 · 收起后自动读取、拖动悬浮球、恢复同一审批并写入', {timeout:45000}, async t => {
  const h = await setupDrawer(t);
  const owner = await h.open();
  await h.grant(owner, 'file');
  const req = requests(await h.page.evaluate(() => sent[0]));
  await h.controls.click('collapse');
  assert.equal((await h.controls.snapshot()).visible, false, 'collapse hides the drawer on the chat page');
  const start = await until(h.controls.ball, Boolean, 'collapsed draggable ball');
  await h.page.mouse.move(start.x, start.y);
  await h.page.mouse.down();
  await h.page.mouse.move(120,160,{steps:12});
  await h.page.mouse.up();
  const moved = await h.controls.ball();
  assert.ok(Math.abs(moved.x - start.x) > 20, 'collapsed ball can be dragged');
  assert.ok(moved.x >= 0 && moved.y >= 0, 'dragged ball remains within the page');
  await h.reply(req('local_read', {path:'drawer.txt'}));
  const read = JSON.parse(await h.waitSent(2)).result;
  assert.equal(read.text, 'original drawer file', 'collapsed view keeps background processing alive');
  await h.reply(req('local_edit', {path:'drawer.txt',version:read.version,edits:[{old:'original',new:'approved'}]}));
  await until(async () => (await h.controls.snapshot()).text, text => text.includes('批准'), 'approval synchronized while collapsed');
  assert.equal(await h.disk(owner), 'original drawer file', 'pending approval cannot modify the file');
  assert.equal(await h.page.evaluate(() => sent.length), 2);
  await h.controls.clickBall();
  await h.controls.wait('approve');
  const approval = await h.controls.snapshot();
  assert.match(approval.text, /drawer\.txt/);
  assert.match(approval.text, /original/);
  assert.match(approval.text, /approved/);
  await h.controls.click('collapse');
  assert.equal(await h.disk(owner), 'original drawer file', 'collapsing a pending approval leaves the file untouched');
  await h.controls.clickBall();
  await h.controls.wait('approve');
  const restored = await h.controls.snapshot();
  assert.match(restored.text, /original/);
  assert.match(restored.text, /approved/, 'same proposal restores on expansion');
  await h.controls.click('approve');
  assert.equal(JSON.parse(await h.waitSent(3)).result.written, true);
  assert.equal(await h.disk(owner), 'approved drawer file');
  assert.equal(h.owners()[0], owner, 'hide/show reuse the original owner');
  await assertOrdinaryOwner(h);
});

test('网页抽屉 · 手动 JSON 自动回传、断开重连与 owner 关闭提示', {timeout:45000}, async t => {
  const h = await setupDrawer(t);
  const owner = await h.open();
  const worker=h.context.serviceWorkers().find(worker=>worker.url().startsWith('chrome-extension://'+h.id+'/'));
  await worker.evaluate(()=>{
    const run=SentDrafts.run;
    SentDrafts.run=async (...args)=>{await new Promise(resolve=>setTimeout(resolve,2000));return run(...args);};
  });
  await h.grant(owner, 'directory');
  const req = requests(await h.page.evaluate(() => sent[0]));
  await h.controls.click('show-manual');
  await h.controls.fill('request', JSON.stringify(req('local_read', {path:'drawer.txt'})));
  await h.controls.click('manual');
  const manual = JSON.parse(await h.waitSent(2));
  assert.equal(manual.ok, true);
  assert.equal(manual.result.text, 'original drawer file', 'manual JSON result returns to chat without a second copy step');
  assert.equal(await h.disk(owner), 'original drawer file');
  await h.controls.wait('disconnect');
  await h.controls.click('disconnect');
  await h.page.locator('textarea').fill('再次读取本地文件');
  await h.page.locator('[data-send]').click();
  await h.controls.wait('pick-file');
  const nextOwner = await until(h.owners, owners => owners.length === 1, 'single replacement owner');
  await assertOrdinaryOwner(h);
  await nextOwner[0].close();
  await h.controls.waitText('连接已断开');
  assert.equal((await h.controls.snapshot()).actions.includes('approve'), false, 'closed owner cannot leave a live approval');
});

test('网页抽屉 · 首写权限由授权页真实点击请求后写入并返回聊天', {timeout:45000}, async t => {
  const h = await setupDrawer(t);
  const owner = await h.open();
  await h.grant(owner, 'file');
  await owner.evaluate(() => {
    window.__qaWriteGranted = false;
    window.__qaPermissionGestures = [];
    FileSystemFileHandle.prototype.queryPermission = async function(options) {
      return options?.mode === 'readwrite' && !__qaWriteGranted ? 'prompt' : 'granted';
    };
    FileSystemFileHandle.prototype.requestPermission = async function() {
      __qaPermissionGestures.push(navigator.userActivation?.isActive === true);
      __qaWriteGranted = true;
      return 'granted';
    };
  });
  const req = requests(await h.page.evaluate(() => sent[0]));
  await h.reply(req('local_read', {path:'drawer.txt'}));
  const read = JSON.parse(await h.waitSent(2)).result;
  await h.reply(req('local_edit', {path:'drawer.txt',version:read.version,edits:[{old:'original',new:'permission-approved'}]}));
  await h.controls.waitText('到授权页批准写入');
  assert.equal(await h.disk(owner), 'original drawer file');
  await h.controls.click('approve');
  await owner.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
  assert.equal(await h.disk(owner), 'original drawer file', 'focusing owner cannot approve or write');
  assert.deepEqual(await owner.evaluate(() => __qaPermissionGestures), [], 'drawer never requests the owner write permission');
  await owner.locator('[data-action=approve]').click();
  assert.equal(JSON.parse(await h.waitSent(3)).result.written, true);
  const gestures = await owner.evaluate(() => __qaPermissionGestures);
  assert.ok(gestures.length > 0 && gestures.every(Boolean), 'permission requests retain a fresh owner user gesture');
  assert.equal(await h.disk(owner), 'permission-approved drawer file');
  await h.page.waitForFunction(() => document.visibilityState === 'visible');
  assert.equal(await owner.evaluate(async () => (await chrome.tabs.getCurrent()).active), false, 'owner approval returns to the original chat');
});

test('网页抽屉 · 长文件结果回传到 ChatGPT 正文，继续下一次工具读取', {timeout:45000}, async t => {
  const h = await setupDrawer(t);
  const owner = await h.open();
  await h.grant(owner, 'file');
  const req = requests(await h.page.evaluate(() => sent[0]));
  const text = 'sample project 😀\n'.repeat(300)+'https://example.invalid/docs\n'+'sample project 😀\n'.repeat(350);
  assert.ok(Buffer.byteLength(text)<16*1024, 'fixture fits the existing per-read limit');
  await owner.evaluate(async text => {
    const writer = await __qaFile.createWritable();
    await writer.write(text);await writer.close();
  }, text);
  await h.page.addScriptTag({content:'window.decorateInlineURL = '+decorateInlineURL.toString()});
  await h.page.evaluate(() => {
    const old = document.querySelector('textarea');
    const input = document.createElement('div');
    input.contentEditable = 'true';input.dataset.composerInput = '';input.className = 'ProseMirror';
    input.textContent = old.value;
    old.replaceWith(input);
    window.promotions = 0;
    input.addEventListener('input', event => {
      if (event.data?.length > 5000) {
        promotions++;
        const attachment = document.createElement('button');
        attachment.type = 'button';attachment.setAttribute('aria-label','移除粘贴的文本附件');
        input.before(attachment);
        input.textContent = '';
      }
      decorateInlineURL(input);
    });
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const text = input.innerText;
      sent.push(text);add('user',text);input.textContent = '';
    };
  });
  await h.reply(req('local_read', {path:'drawer.txt'}));
  assert.ok(JSON.parse(await h.waitSent(2)).result.text === text, 'entire long result arrives unchanged');
  assert.equal(await h.page.evaluate(() => promotions), 0, 'long local result never becomes a pasted attachment');
  await h.controls.wait('disconnect');
  await h.reply(req('local_search', {path:'drawer.txt',query:'sample project'}));
  assert.equal(JSON.parse(await h.waitSent(3)).ok, true, 'automatic tool loop continues after the long result');
  await h.controls.wait('disconnect');
});
