const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { launch } = require('./launch.cjs');

test('Harness 单视图会话绑定不依赖标签栏，标题变化保留绑定、歧义或切换重新识别', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();
  await page.setContent(`
    <header data-window-drag>
      <div data-conversation-header-leading></div>
      <nav aria-label="会话层级"><span><span>测试项目</span></span></nav>
    </header>
  `);
  await page.addScriptTag({path: path.resolve(__dirname, '../harness-local/extension/adapter.js')});
  const original = await page.evaluate(() => HarnessAdapter.session());
  assert.ok(original, 'single-view conversation must bind without a tab bar');
  await page.locator('nav span span').evaluate(el => { el.textContent = '自动生成的新标题'; });
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), original);
  await page.locator('header').evaluate(el => {
    const tabs = document.createElement('div');
    tabs.dataset.conversationTabs = '';
    el.append(tabs);
  });
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), original);
  await page.locator('[data-conversation-tabs]').evaluate(el => el.remove());
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), original);
  await page.locator('header').evaluate(el => el.after(el.cloneNode(true)));
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), null, 'ambiguous headers must not bind');
  await page.locator('header').last().evaluate(el => el.remove());
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), original);
  // Upstream replaces the keyed segment on a session switch, even for equal titles.
  await page.locator('nav > span').evaluate(el => el.replaceWith(el.cloneNode(true)));
  const switched = await page.evaluate(() => HarnessAdapter.session());
  assert.ok(switched);
  assert.notEqual(switched, original);
  await page.locator('nav').evaluate(el => el.remove());
  assert.equal(await page.evaluate(() => HarnessAdapter.session()), null, 'missing breadcrumb must not bind');
});

// No real host is needed. The test fixture runs in an isolated about:blank tab.
test('Harness 对话框、授权触发和回复识别', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();
  await page.setContent(`
    <main data-conversation-id="a"><div data-message-author-role="assistant" data-streaming="false">旧消息</div></main>
    <form><textarea data-composer-input></textarea><button data-send><span>发送</span></button></form>
  `);
  await page.addScriptTag({path: path.resolve(__dirname, '../harness-local/extension/adapter.js')});
  await page.evaluate(() => {
    const adapter = window.HarnessAdapter;
    window.blocked = [];
    window.sent = [];
    window.responses = [];
    window.errors = [];
    window.append = (role, text) => {
      const message = document.createElement('div');
      message.dataset.messageAuthorRole = role;
      message.textContent = text;
      document.querySelector('main').append(message);
      return message;
    };
    adapter.onSend(text => {
      if (adapter.intent(text) !== 'local') return false;
      window.blocked.push(text);
      return true;
    });
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const text = adapter.read();
      window.sent.push(text);
      window.append('user', text);
      const input = adapter.composer();
      if (input.matches('textarea')) input.value = '';
      else input.textContent = '';
    };
    window.watch = message => adapter.watchReply(
      raw => window.responses.push(raw),
      error => window.errors.push(error.message),
      message
    );
  });

  await t.test('仅本地访问意图触发，歧义会话无自动绑定', async () => {
    const results = await page.evaluate(() => {
      const adapter = window.HarnessAdapter;
      const cases = ['帮我看看我电脑上的这个项目', '分析一下我本地的项目', '帮我修改桌面上的代码', '帮我新建一个本地项目',
        '什么是本地缓存', '帮我分析这个项目', '帮我修改云端项目'];
      const id = adapter.session();
      document.querySelector('form').dataset.sessionId = 'b';
      const ambiguous = adapter.session();
      delete document.querySelector('form').dataset.sessionId;
      return [cases.map(adapter.intent), id, ambiguous];
    });
    assert.deepEqual(results, [['local','local','local','local','normal','normal','cloud'], 'a', null]);
  });

  await t.test('拦截可信的 Enter 和发送按钮，保留草稿且保护输入法', async () => {
    const input = page.locator('textarea');
    await input.fill('帮我修改本地项目');
    await input.press('Enter');
    await page.locator('button span').click();
    assert.equal(await input.inputValue(), '帮我修改本地项目');
    await input.dispatchEvent('compositionstart');
    await input.press('Enter');
    await input.dispatchEvent('compositionend');
    const state = await page.evaluate(() => [blocked.length, sent.length]);
    assert.deepEqual(state, [2, 0]);
    await input.fill('其他草稿');
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('新消息', '', () => true)), /输入框内容/);
    assert.equal(await input.inputValue(), '其他草稿');
  });

  await t.test('多行内容只发送一次，折叠后仍能确认流式回复已完成', async () => {
    const text = '帮我修改本地项目\n\n{"内容":"a  b"}';
    await page.evaluate(async text => {
      const adapter = window.HarnessAdapter;
      const message = await adapter.send(text, '其他草稿', () => true);
      adapter.fold(message, '用户问题');
      window.watch(message);
      const reply = window.append('assistant', '{"tool":"local_list"}');
      reply.dataset.streaming = 'true';
    }, text);
    await page.waitForTimeout(800);
    assert.deepEqual(await page.evaluate(() => [sent, responses, errors]), [[text], [], []]);
    await page.locator('summary').click();
    await page.locator('[data-message-author-role=user]').waitFor({state:'visible'});
    await page.evaluate(() => {
      const reply = document.querySelector('main').lastElementChild;
      reply.innerHTML = '<pre><code>{"tool":"local_read","args":{"path":"a  b.js"}}</code></pre>';
      reply.dataset.streaming = 'false';
    });
    await page.waitForFunction(() => responses.length === 1);
    assert.deepEqual(await page.evaluate(() => responses), ['{"tool":"local_read","args":{"path":"a  b.js"}}']);
  });

  await t.test('可编辑文本框保留多行和空格，误入其他用户消息立即暂停', async () => {
    const text = '帮我修改本地项目\n\n{"内容":"a  b"}';
    await page.evaluate(async text => {
      document.querySelector('textarea').outerHTML =
        '<div contenteditable="true" data-composer-input data-lexical-editor="true"><p>我原来的草稿</p></div>';
      const adapter = window.HarnessAdapter;
      const message = await adapter.send(text, '我原来的草稿', () => true);
      window.watch(message);
      window.append('user', '另一个问题');
    }, text);
    await page.waitForFunction(() => errors.length);
    assert.deepEqual(await page.evaluate(() => [sent.at(-1), responses.length, errors.length]), [text, 1, 1]);
  });

  await t.test('实机样式的占位符和无文字上箭头可拦截原句，语音按钮不触发', async () => {
    await page.evaluate(() => {
      document.body.innerHTML = `
        <main data-conversation-id="one"><button title="滚动到底部"><svg class="lucide-arrow-up"></svg></button></main>
        <section data-composer>
          <div><div contenteditable="true" role="textbox"><p><br></p></div>
          <span>发消息或创建任务，/ 调用指令，@ 文件或对话</span></div>
          <div><button aria-label="添加附件">+</button><button aria-label="语音输入">麦克风</button>
          <button id="icon-send"><svg class="lucide lucide-arrow-up"><path d="m5 12 7-7 7 7"></path></svg></button></div>
        </section>`;
    });
    assert.deepEqual(await page.evaluate(() => HarnessAdapter.diagnostics()), {editor:true,sendButton:true,session:true});
    const before = await page.evaluate(() => blocked.length);
    const input = page.locator('[contenteditable]');
    const question = '读取本地我的电脑的桌面文件“新建文件.txt”';
    await input.fill(question);
    // The placeholder can disappear after the first input.
    await page.locator('section span').evaluate(el => el.remove());
    await input.press('Enter');
    await page.locator('#icon-send svg').click();
    await page.locator('[aria-label="语音输入"]').click();
    assert.equal(await page.evaluate(() => blocked.length), before + 2);
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), question);
    await page.locator('#icon-send').evaluate(button => {
      button.setAttribute('aria-label', '发送消息 (Enter)');
      button.firstChild.remove();
    });
    assert.equal(await page.evaluate(() => HarnessAdapter.diagnostics().sendButton), true);
    await page.locator('#icon-send').evaluate(button => button.after(button.cloneNode(true)));
    assert.equal(await page.evaluate(() => HarnessAdapter.diagnostics().sendButton), false);
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('不发送', HarnessAdapter.read(), () => true)), /发送按钮/);
  });
});

test('同一回复容器的多个分段折叠后可以完整展开',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  const page=await context.newPage();await page.goto('about:blank');
  await page.setContent('<article data-testid="conversation-turn-test"><div data-message-author-role="assistant">说明</div><div data-message-author-role="assistant">JSON</div></article>');
  await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
  await page.evaluate(()=>{
    let group;for(const node of document.querySelectorAll('[data-message-author-role]'))group=HarnessAdapter.fold(node,'执行记录',group);
    document.querySelector('details').open=true;
  });
  await page.waitForTimeout(80);
  assert.equal(await page.locator('details').count(),1);
  assert.notEqual(await page.locator('article').evaluate(node=>node.style.display),'none');
});
