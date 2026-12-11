const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {launch} = require('./launch.cjs');

test('ChatGPT 实机所见的用户消息 Markdown 序列化', async t => {
  const {context,close} = await launch(path.join(__dirname,'runtime-sample'));
  t.after(close);
  await context.route('https://chatgpt.com/**', route => route.fulfill({contentType:'text/html',body:
    '<main></main><form data-chatgpt-composer><div class="ProseMirror" data-composer-input contenteditable="true" role="textbox"><p><br></p></div><button type="button" data-send>发送</button></form>'}));
  const page = await context.newPage();
  async function setup() {
    await page.goto('https://chatgpt.com/c/literal-regression');
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
    await page.evaluate(() => {
      window.sent = [];
      window.changeMessage = false;
      window.renderCode = false;
      window.extraText = '';
      window.clipMessage = false;
      window.changeTail = false;
      window.expandClicks = 0;
      window.active = true;
      // Public DOM shape and Markdown escaping observed in the real failed
      // user bubble. No private application state or source is reproduced.
      window.addSerializedUser = text => {
        const user = document.createElement('div');user.dataset.acceptedPromptId = crypto.randomUUID();
        const bubble = document.createElement('div');bubble.dataset.userMessageBubble = 'true';
        const paragraph = document.createElement('p');
        const framed = /^(`{3,})text\n[\s\S]*\n\1$/.test(text);
        if (!framed) text = text.replace('[说明](TROUBLESHOOTING.md)', '[说明]\\(TROUBLESHOOTING.md)')
          .replace('[网址](https://example.invalid/docs)', '[网址]\\([https://example.invalid/docs](https://example.invalid/docs))');
        if (changeMessage) text = text.replace('first value','changed value');
        if (changeTail) text = text.replace('LAST ORIGINAL','WRONG TAIL');
        if (renderCode && framed) {
          const pre = document.createElement('pre');pre.dataset.markdownCopy = 'code-block';
          const code = document.createElement('code');code.dataset.language = 'text';code.dataset.markdownCopyContent = 'true';
          code.textContent = text.match(/^(`{3,})text\n([\s\S]*)\n\1$/)[2];
          pre.append(code);bubble.append(pre,document.createTextNode(extraText));user.append(bubble);document.querySelector('main').append(user);return;
        }
        for (const [index,line] of (clipMessage?text.slice(0,1000):text).split('\n').entries()) {
          if (index) paragraph.append(document.createElement('br'));
          const span = document.createElement('span');span.textContent = line;paragraph.append(span);
        }
        const toggle = document.createElement('button');toggle.dataset.markdownCopy = 'exclude';toggle.textContent = '显示更多';
        toggle.dataset.threadFindSkip='true';toggle.setAttribute('aria-expanded','false');toggle.type='button';
        toggle.onclick=()=>{expandClicks++;toggle.setAttribute('aria-expanded','true');toggle.textContent='收起';setTimeout(()=>{paragraph.textContent=text;},100);};
        bubble.append(paragraph,toggle);user.append(bubble);document.querySelector('main').append(user);
      };
      document.querySelector('[data-send]').onclick = () => {
        const text = HarnessAdapter.read();sent.push(text);addSerializedUser(text);
        HarnessAdapter.composer().innerHTML = '<p><br></p>';
      };
    });
  }
  const result = text => JSON.stringify({version:1,taskId:'literal-task',requestId:'r7',tool:'local_read',ok:true,result:{text}});
  await t.test('旧的裸 JSON 会被页面改写', async () => {
    await setup();
    const text = result('[说明](TROUBLESHOOTING.md) [网址](https://example.invalid/docs)');
    await page.evaluate(text => addSerializedUser(text),text);
    assert.notEqual((await page.locator('[data-user-message-bubble] p').textContent()), text);
  });
  for (const [name,text] of [
    ['含 Markdown 和网址的工具结果',result('first value [说明](TROUBLESHOOTING.md) [网址](https://example.invalid/docs)')],
    ['长文件、多行和嵌套代码边界',result(('first value [说明](TROUBLESHOOTING.md) [网址](https://example.invalid/docs)\n````code```` 😀\n').repeat(100))],
    ['带空行和链接的首次需求','这是本地工作区任务。\n协议说明\n\n用户需求：读取项目 [说明](TROUBLESHOOTING.md) 和 [网址](https://example.invalid/docs)']
  ]) await t.test(name+'逐字确认且只发送一次',async () => {
    await setup();
    await page.evaluate(text => HarnessAdapter.send(text,'',()=>active),text);
    const sent = await page.evaluate(() => window.sent);
    assert.equal(sent.length,1);
    const frame = sent[0].match(/^(`{3,})text\n([\s\S]*)\n\1$/);
    assert.ok(frame,'local protocol is framed as literal JSON');
    const decoded=JSON.parse(frame[2]);
    if(text.startsWith('这是本地工作区任务。'))assert.equal(decoded.localWorkspaceTask,text);
    else assert.deepEqual(decoded,JSON.parse(text));
    assert.ok(!frame[2].includes('https://'),'URLs do not trigger rich editor autolinking');
    assert.ok(!frame[2].includes('[说明]'),'Markdown strings use reversible JSON escapes');
    assert.equal(await page.evaluate(()=>HarnessAdapter.diagnosticTrace().at(-1).category),'ack-confirmed');
    assert.equal(await page.evaluate(()=>HarnessAdapter.read()),'');
  });
  await t.test('边界被渲染成实机代码块时仍校验整块原文',async () => {
    await setup();await page.evaluate(()=>{renderCode=true;});
    const text=result(('first value [说明](TROUBLESHOOTING.md) [网址](https://example.invalid/docs)\n').repeat(100));
    await page.evaluate(text=>HarnessAdapter.send(text,'',()=>active),text);
    assert.deepEqual(JSON.parse(await page.locator('pre > code').textContent()),JSON.parse(text));
    assert.equal(await page.evaluate(()=>HarnessAdapter.diagnosticTrace().at(-1).category),'ack-confirmed');
  });
  await t.test('消息 DOM 截断时展开当前新消息，核对完整正文后只确认一次',async()=>{
    await setup();await page.evaluate(()=>{clipMessage=true;});
    await page.evaluate(text=>HarnessAdapter.send(text,'',()=>active),result('first value '+ '文件资料'.repeat(2000)+' LAST ORIGINAL'));
    assert.equal(await page.evaluate(()=>expandClicks),1);assert.equal(await page.evaluate(()=>sent.length),1);
    assert.equal(await page.evaluate(()=>HarnessAdapter.diagnosticTrace().at(-1).category),'ack-confirmed');
  });
  await t.test('预览前缀一致但展开尾部不同，仍拒绝确认且不重复发送',async()=>{
    await setup();await page.evaluate(()=>{clipMessage=true;changeTail=true;document.querySelector('[data-send]').addEventListener('click',()=>setTimeout(()=>{active=false;},450));});
    await assert.rejects(page.evaluate(text=>HarnessAdapter.send(text,'',()=>active),result('first value '+ '文件资料'.repeat(2000)+' LAST ORIGINAL')),/连接已变化/);
    assert.equal(await page.evaluate(()=>expandClicks),1);assert.equal(await page.evaluate(()=>sent.length),1);
    assert.notEqual(await page.evaluate(()=>HarnessAdapter.diagnosticTrace().at(-1).category),'ack-confirmed');
  });
  await t.test('代码块外出现额外正文不能作为相同消息确认',async () => {
    await setup();await page.evaluate(()=>{renderCode=true;extraText='另一段消息';document.querySelector('[data-send]').addEventListener('click',()=>setTimeout(()=>{active=false;},300));});
    await assert.rejects(page.evaluate(text=>HarnessAdapter.send(text,'',()=>active),result('first value')),/连接已变化/);
    assert.equal(await page.evaluate(()=>sent.length),1);
  });
  await t.test('展示正文被修改仍不接受确认，也不重复发送',async () => {
    await setup();
    await page.evaluate(()=>{changeMessage=true;document.querySelector('[data-send]').addEventListener('click',()=>setTimeout(()=>{active=false;},300));});
    await assert.rejects(page.evaluate(text=>HarnessAdapter.send(text,'',()=>active),result('first value')),/连接已变化/);
    assert.equal(await page.evaluate(()=>sent.length),1);
    assert.notEqual(await page.evaluate(()=>HarnessAdapter.diagnosticTrace().at(-1).category),'ack-confirmed');
  });
  await t.test('生成超过三分钟后仍等待明确结束，正常回答可自动收尾',async () => {
    await setup();
    await page.evaluate(async text=>{
      const anchor=await HarnessAdapter.send(text,'',()=>true);
      window.replies=[];window.replyErrors=[];
      HarnessAdapter.watchReply(text=>replies.push(text),error=>replyErrors.push(error.message),anchor);
      const stop=document.createElement('button');stop.setAttribute('aria-label','停止');document.querySelector('form').append(stop);
      window.clock=Date.now;Date.now=()=>clock()+5*60000;
    },result('first value'));
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(()=>replyErrors),[]);
    await page.evaluate(()=>{
      document.querySelector('[aria-label="停止"]').remove();
      const turn=document.createElement('div');turn.dataset.talvtTurnState='complete';
      const response=document.createElement('div');response.dataset.chatgptAssistantResponse='';response.dataset.finalResponse='';
      const body=document.createElement('div');body.dataset.responseBody='';body.textContent='读取完成，可以继续提问。';
      response.append(body);turn.append(response);document.querySelector('main').append(turn);
    });
    await page.waitForFunction(()=>replies.length===1);
    assert.deepEqual(await page.evaluate(()=>replyErrors),[]);
    assert.equal(await page.evaluate(()=>replies[0]),'读取完成，可以继续提问。');
  });
  await t.test('后台计时延后时先核实已完成的回复，不因旧超时转入手动',async () => {
    await setup();
    await page.evaluate(async text=>{
      const anchor=await HarnessAdapter.send(text,'',()=>true);window.replies=[];window.replyErrors=[];
      HarnessAdapter.watchReply(text=>replies.push(text),error=>replyErrors.push(error.message),anchor);
      const turn=document.createElement('div');turn.dataset.talvtTurnState='complete';
      const response=document.createElement('div');response.dataset.chatgptAssistantResponse='';response.dataset.finalResponse='';
      const body=document.createElement('div');body.dataset.responseBody='';body.textContent='长回答已完成。';
      response.append(body);turn.append(response);document.querySelector('main').append(turn);
      const clock=Date.now;Date.now=()=>clock()+20*60000;
    },result('first value'));
    await page.waitForFunction(()=>replies.length===1);
    assert.deepEqual(await page.evaluate(()=>replyErrors),[]);
  });
});
