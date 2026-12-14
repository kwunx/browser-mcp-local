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

test('连续对话遇到慢页面和后台计时延迟',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  const page=await context.newPage();
  async function setup(){
    await page.goto('about:blank');
    await page.setContent('<main data-conversation-id="one"></main><form><textarea data-composer-input></textarea><button data-send>发送</button></form>');
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
    await page.evaluate(()=>{
      const clock=Date.now;
      window.offset=0;Date.now=()=>clock()+offset;
      window.replies=[];window.failures=[];window.clicks=0;
      document.querySelector('form').onsubmit=event=>{
        event.preventDefault();clicks++;
        const node=document.createElement('div');
        node.dataset.messageAuthorRole='user';node.dataset.messageId='accepted-1';
        node.textContent=HarnessAdapter.read();HarnessAdapter.composer().value='';
        document.querySelector('main').append(node);
      };
      window.watch=async()=>{
        window.anchor=await HarnessAdapter.send('当前问题','',()=>true);
        HarnessAdapter.fold(anchor,'提问');
        HarnessAdapter.watchReply(text=>replies.push(text),error=>failures.push(error.message),anchor);
      };
      window.answer=(text,streaming=false)=>{
        const node=document.createElement('div');
        node.dataset.messageAuthorRole='assistant';node.dataset.streaming=String(streaming);
        node.textContent=text;document.querySelector('main').append(node);return node;
      };
    });
  }
  const outcome=async()=>{
    await page.waitForFunction(()=>replies.length||failures.length,null,{timeout:5000});
    return page.evaluate(()=>({replies,failures,clicks}));
  };
  await t.test('回答超过十五分钟仍有进展，直到明确结束才交给扩展',async()=>{
    await setup();
    await page.evaluate(async()=>{await watch();window.output=answer('第一段',true);});
    await page.waitForTimeout(230);
    await page.evaluate(()=>{offset+=16*60000;output.textContent='更新后的正文';});
    await page.waitForTimeout(650);
    assert.deepEqual(await page.evaluate(()=>[replies,failures]),[[],[]]);
    await page.evaluate(()=>{output.dataset.streaming='false';});
    assert.deepEqual(await outcome(),{replies:['更新后的正文'],failures:[],clicks:1});
  });
  await t.test('只有流式标记时允许长时间思考，无进展仍能退出等待',async()=>{
    await setup();
    await page.evaluate(async()=>{await watch();answer('尚未完成',true);});
    await page.waitForTimeout(250);
    await page.evaluate(()=>{offset+=4*60000;});
    await page.waitForTimeout(350);
    assert.deepEqual(await page.evaluate(()=>[replies,failures]),[[],[]]);
    await page.evaluate(()=>{offset+=12*60000;});
    const result=await outcome();
    assert.match(result.failures[0],/没有进展/);assert.deepEqual(result.replies,[]);
  });
  await t.test('网页重建同一条已确认问题后仍能接收答复',async()=>{
    await setup();
    await page.evaluate(async()=>{
      await watch();
      const replacement=anchor.cloneNode(true);replacement.style.display='';
      anchor.remove();
      setTimeout(()=>{document.querySelector('main').append(replacement);answer('正常回答');},350);
    });
    assert.deepEqual(await outcome(),{replies:['正常回答'],failures:[],clicks:1});
  });
  for(const change of ['id','text','duplicate','extra'])await t.test('重建后身份或正文不符、存在歧义时不执行 · '+change,async()=>{
    await setup();
    await page.evaluate(async change=>{
      await watch();const replacement=anchor.cloneNode(true);replacement.style.display='';
      if(change==='id')replacement.dataset.messageId='other';
      if(change==='text')replacement.textContent+='已变化';
      anchor.replaceWith(replacement);
      if(change==='duplicate'||change==='extra'){
        const other=replacement.cloneNode(true);if(change==='extra')other.dataset.messageId='other';replacement.after(other);
      }
      answer('{"tool":"local_read"}');
    },change);
    const result=await outcome();
    assert.equal(result.failures.length,1);assert.deepEqual(result.replies,[]);assert.equal(result.clicks,1);
  });
  await t.test('发送按钮稍迟出现时继续核对原稿且只点击一次',async()=>{
    await setup();
    await page.evaluate(async()=>{
      const button=document.querySelector('button');button.disabled=true;
      setTimeout(()=>{button.disabled=false;},1850);
      await watch();answer('正常回答');
    });
    assert.deepEqual(await outcome(),{replies:['正常回答'],failures:[],clicks:1});
  });
  await t.test('后台计时延迟超过确认期限，先核实新消息再决定是否超时',async()=>{
    await setup();
    await page.evaluate(async()=>{
      document.querySelector('form').addEventListener('submit',()=>{
        const node=document.querySelector('main').lastElementChild;node.remove();
        setTimeout(()=>{offset+=35000;document.querySelector('main').append(node);},30);
      });
      await watch();answer('正常回答');
    });
    assert.deepEqual(await outcome(),{replies:['正常回答'],failures:[],clicks:1});
  });
});

test('历史用户消息补折叠，保留展开选择并修复重挂载和缺失折叠控件',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  const page=await context.newPage();
  await page.setContent(`<main data-conversation-id="history">
    <div data-chat-flow-kind="user" id="old"><div data-message-bubble>这是本地工作区任务。\n许多协议说明\n用户需求：梳理项目用途</div></div>
    <div data-chat-flow-kind="assistant-step" data-chat-group-part="response">AI 答案</div>
    <article data-testid="conversation-turn-mixed"><div data-message-author-role="user">以前的普通问题</div><div data-message-author-role="assistant">保留可见的答案</div></article>
    <div data-message-author-role="user" id="large"></div>
  </main><textarea data-composer-input>未发送的草稿</textarea>`);
  await page.locator('#large').evaluate(node=>node.textContent='长问题'.repeat(500));
  await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
  await page.evaluate(()=>HarnessAdapter.foldHistory());
  assert.equal(await page.locator('details').count(),3);
  assert.match(await page.locator('summary').first().textContent(),/梳理项目用途/);
  assert.ok((await page.locator('summary').last().textContent()).length<120);
  assert.equal(await page.locator('[data-message-author-role="assistant"]').isVisible(),true);
  assert.equal(await page.locator('textarea').inputValue(),'未发送的草稿');
  await page.locator('summary').first().click();
  await page.evaluate(()=>HarnessAdapter.foldHistory());
  assert.equal(await page.locator('#old').isVisible(),true,'periodic scan preserves manual expansion');
  await page.locator('details').first().evaluate(node=>node.remove());
  await page.evaluate(()=>HarnessAdapter.foldHistory());
  assert.equal(await page.locator('details').count(),3);
  assert.equal(await page.locator('#old').isVisible(),true,'restored control keeps open state');
  await page.locator('#old').evaluate(node=>{
    const replacement=node.cloneNode(true);replacement.style.display='';node.replaceWith(replacement);
  });
  await page.evaluate(()=>HarnessAdapter.foldHistory());
  assert.equal(await page.locator('details').count(),3,'discard orphan control for replaced message');
  assert.equal(await page.locator('#old').isVisible(),false,'remounted historical message is folded');
  await page.locator('main').evaluate(node=>node.innerHTML='<div data-message-author-role="user">另一个会话的问题</div>');
  await page.evaluate(()=>HarnessAdapter.foldHistory());
  assert.equal(await page.locator('details').count(),1);
});
