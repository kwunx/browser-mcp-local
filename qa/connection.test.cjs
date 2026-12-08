const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {launch} = require('./launch.cjs');

test('连接握手兼容缺失 URL，同时拒绝错误来源、凭据和重复连接', async t => {
  const {context,close} = await launch(path.join(__dirname,'runtime-sample'));
  t.after(close);
  const page = await context.newPage();
  const origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const url = 'http://harness.test/auth/cloud/dsh/';
  await context.route(url, route => route.fulfill({contentType:'text/html',
    body:'<main data-conversation-id="one"></main><form><textarea data-composer-input></textarea><button data-send>发送</button></form>'}));
  async function prepare() {
    await page.goto(url);
    await page.evaluate(({origin,url}) => {
      Object.defineProperty(window,'chrome',{value:{runtime:{
        id:origin.split('://')[1],
        getManifest:() => ({content_scripts:[{matches:[url]}]}),
        getURL:route => origin + '/' + route,
        sendMessage:async message => { window.request = message; return {opened:true}; },
        onConnect:{addListener:listener => { window.connectListener = listener; }}
      }}});
      window.tryConnection = (sender, name) => {
        const output = {disconnected:false, messages:[]};
        const port = {sender, name:name || window.request.key,
          disconnect:() => {output.disconnected=true;},
          postMessage:message => {output.messages.push(message);},
          onMessage:{addListener(){}}, onDisconnect:{addListener(){}}
        };
        window.connectListener(port);
        return output;
      };
    }, {origin,url});
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/sites.js')});
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/content.js')});
    await page.locator('textarea').fill('读取本地我的电脑的桌面文件“新建文件.txt”');
    await page.locator('textarea').press('Enter');
    await page.waitForFunction(() => window.request);
  }
  await prepare();
  const blocked = await page.evaluate(origin => {
    const id = origin.split('://')[1];
    return [
      tryConnection({id:'wrong',origin}),
      tryConnection({id,origin:'https://example.invalid'}),
      tryConnection({id,origin,url:origin+'/other.html'}),
      tryConnection({id,origin,url:origin+'/index.html?unexpected=true'}),
      tryConnection({id,origin},'wrong-key')
    ];
  },origin);
  assert.ok(blocked.every(result => result.disconnected && !result.messages.length));
  const accepted = await page.evaluate(origin => tryConnection({id:origin.split('://')[1],origin}), origin);
  assert.equal(accepted.disconnected,false);
  assert.equal(accepted.messages[0].type,'init');
  assert.equal(accepted.messages[0].diagnostics.editor,true);
  const duplicate = await page.evaluate(origin => tryConnection({id:origin.split('://')[1],origin}),origin);
  assert.equal(duplicate.disconnected,true);
  for (const suffix of ['/index.html','/index.html#binding']) {
    await prepare();
    const correct = await page.evaluate(({origin,suffix}) => tryConnection({id:origin.split('://')[1],origin,url:origin+suffix}), {origin,suffix});
    assert.equal(correct.disconnected,false);
    assert.equal(correct.messages[0].type,'init');
  }
  await prepare();
  const opaque = await page.evaluate(origin => tryConnection({id:origin.split('://')[1],origin:'null'}),origin);
  assert.equal(opaque.disconnected,false);
  assert.equal(opaque.messages[0].type,'init');
});
