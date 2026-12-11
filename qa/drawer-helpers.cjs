const assert = require('node:assert/strict');
const path = require('node:path');
const {launch} = require('./launch.cjs');

const CHAT_URL = 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FIXTURE = `<!doctype html><meta charset="utf-8">
<style>body{margin:24px;font:16px system-ui}main{white-space:pre-wrap;width:560px}form{position:fixed;left:24px;bottom:24px}textarea{width:520px;height:70px}button{font:inherit}</style>
<main data-conversation-id="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"></main>
<form><textarea data-composer-input></textarea><button data-send>发送</button></form>
<script>
window.sent=[];
window.add=(role,text,streaming=false)=>{const el=document.createElement('div');el.dataset.messageAuthorRole=role;el.dataset.streaming=String(streaming);el.textContent=text;document.querySelector('main').append(el);};
document.querySelector('form').onsubmit=e=>{e.preventDefault();const input=document.querySelector('textarea');sent.push(input.value);add('user',input.value);input.value='';};
</script>`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, predicate = Boolean, message = 'condition', timeout = 8000) {
  const end = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await sleep(60);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + message + ': ' + JSON.stringify(value));
}
function descendants(node) {
  return [node, ...(node.children || []).flatMap(descendants), ...(node.shadowRoots || []).flatMap(descendants)];
}
function attributes(node) {
  return Object.fromEntries(Array.from({length:(node.attributes || []).length / 2}, (_, i) => [node.attributes[i * 2], node.attributes[i * 2 + 1]]));
}

// CDP pierces a closed shadow root for inspection. Every mutation below still
// uses real mouse/keyboard input so requireTrusted controls stay meaningful.
async function drawerControls(context, page) {
  const cdp = await context.newCDPSession(page);
  const tree = async () => (await cdp.send('DOM.getDocument', {depth:-1,pierce:true})).root;
  async function find(attr, value, scope = 'drawer') {
    const doc = await tree();
    const root = scope === 'document' ? doc : descendants(doc).find(node => Object.hasOwn(attributes(node), 'data-local-workspace-drawer'));
    return root && descendants(root).find(node => attributes(node)[attr] === value);
  }
  async function box(node) {
    if (!node) return null;
    try {
      const {model} = await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId});
      const p = model.content;
      return {x:(p[0] + p[2] + p[4] + p[6]) / 4, y:(p[1] + p[3] + p[5] + p[7]) / 4, width:model.width, height:model.height};
    } catch { return null; }
  }
  async function wait(attr, value, scope = 'drawer') {
    return until(async () => {
      const node = await find(attr, value, scope);
      if (!node) return null;
      const rect = await box(node);
      return rect?.width && rect?.height ? node : null;
    }, Boolean, attr + '=' + value);
  }
  async function clickAttr(attr, value, scope = 'drawer') {
    let node = await wait(attr, value, scope);
    await cdp.send('DOM.scrollIntoViewIfNeeded', {nodeId:node.nodeId});
    node = await wait(attr, value, scope);
    const rect = await box(node);
    assert.ok(!Object.hasOwn(attributes(node), 'disabled'), value + ' must be enabled');
    await page.mouse.click(rect.x, rect.y);
  }
  async function snapshot() {
    const doc = await tree();
    const host = descendants(doc).find(node => Object.hasOwn(attributes(node), 'data-local-workspace-drawer'));
    const nodes = host ? descendants(host) : [];
    const actions = nodes.filter(node => attributes(node)['data-action']).map(node => attributes(node)['data-action']);
    return {
      exists:!!host,
      closed:!!host?.shadowRoots?.some(node => node.shadowRootType === 'closed'),
      text:nodes.filter(node => node.nodeType === 3).map(node => node.nodeValue).join('\n'),
      actions,
      iframeCount:nodes.filter(node => node.nodeName === 'IFRAME').length,
      visible:!!(host && await box(host)),
    };
  }
  async function fill(id, text) {
    await clickAttr('id', id);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.insertText(text);
  }
  return {
    cdp, tree, find, box, snapshot, fill,
    click:action => clickAttr('data-action', action),
    wait:action => wait('data-action', action),
    clickBall:() => clickAttr('aria-label', '展开本地工作区', 'document'),
    ball:async () => box(await find('aria-label', '展开本地工作区', 'document')),
    waitText:text => until(snapshot, state => state.text.includes(text), 'drawer text ' + text),
    close:() => cdp.detach().catch(() => {}),
  };
}

async function setupDrawer(t) {
  // Use the actual manifest: this test must not add native sidePanel support.
  const extension = path.resolve(__dirname, '../harness-local/extension');
  const {context,id,close} = await launch(extension);
  t.after(close);
  context.setDefaultTimeout(8000);
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught browser errors'));
  await context.route(CHAT_URL, route => route.fulfill({contentType:'text/html',body:FIXTURE}));
  const page = await context.newPage();
  await page.goto(CHAT_URL);
  const controls = await drawerControls(context, page);
  t.after(controls.close);
  const owners = () => context.pages().filter(p => p.url().startsWith('chrome-extension://' + id + '/index.html#'));
  async function open(question = '读取本地文件') {
    await page.locator('textarea').fill(question);
    await page.locator('[data-send]').click();
    await controls.wait('pick-file');
    const owner = await until(owners, list => list.length === 1, 'single owner tab');
    await owner[0].waitForURL('**/index.html#**surface=owner**');
    await owner[0].locator('[data-action=pick-file]').waitFor();
    return owner[0];
  }
  async function waitSent(size) {
    await page.waitForFunction(n => sent.length >= n, size);
    const all = await page.evaluate(() => sent);
    assert.equal(all.length, size, 'no duplicate chat sends');
    return require('./wire.cjs').payload(all.at(-1));
  }
  async function reply(data, streaming = false) {
    await page.evaluate(({data,streaming}) => add('assistant', typeof data === 'string' ? data : JSON.stringify(data), streaming), {data,streaming});
  }
  async function installOPFS(owner, kind, options = {}) {
    await owner.evaluate(async ({kind,cancelFirst}) => {
      let folder = await navigator.storage.getDirectory();
      if (kind === 'directory') folder = await folder.getDirectoryHandle('drawer-demo', {create:true});
      const file = await folder.getFileHandle('drawer.txt', {create:true});
      const stream = await file.createWritable();
      await stream.write('original drawer file');await stream.close();
      window.__qaFile = file;window.__qaFolder = folder;
      window.__pickerCalls = 0;window.__pickerGestures = [];window.__cancelNextPick = !!cancelFirst;
      const pick = () => {
        window.__pickerCalls++;window.__pickerGestures.push(navigator.userActivation?.isActive === true);
        if(window.__cancelNextPick){window.__cancelNextPick=false;throw new DOMException('cancelled','AbortError');}
      };
      window.showOpenFilePicker = async () => {pick();return [file];};
      window.showDirectoryPicker = async () => {pick();return folder;};
    }, {kind,cancelFirst:options.cancelFirst});
  }
  const disk = owner => owner.evaluate(async () => (await __qaFile.getFile()).text());
  async function grant(owner, kind) {
    await installOPFS(owner, kind);
    await controls.click('pick-' + kind);
    await owner.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
    assert.equal(await owner.evaluate(() => __pickerCalls), 0, 'drawer only focuses the owner');
    await owner.locator('[data-action=pick-' + kind + ']').click();
    await waitSent(1);
    await controls.wait('disconnect');
  }
  return {context,id,page,controls,owners,open,waitSent,reply,installOPFS,disk,grant};
}

function requests(prompt) {
  prompt = require('./wire.cjs').payload(prompt);
  const taskId = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"version"'))).taskId;
  let serial = 0;
  return (tool,args) => ({version:1,taskId,requestId:'r' + ++serial,tool,args});
}

module.exports = {CHAT_URL,FIXTURE,until,descendants,attributes,drawerControls,setupDrawer,requests};
