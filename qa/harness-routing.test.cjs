const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {launch}=require('./launch.cjs');

test('Harness 云端工具识别只限当前请求的真实工具卡，不执行卡片 JSON',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  await context.route('http://harness.test/**',route=>route.fulfill({contentType:'text/html',body:html}));
  const page=await context.newPage();
  async function setup() {
    await page.goto('http://harness.test/auth/cloud/dsh/');
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
    await page.evaluate(async()=>{
      window.replies=[];window.errors=[];window.stopClicks=0;
      window.cloud=(state='error')=>{
        const seat=document.createElement('div');seat.dataset.chatFlowKind='tool-call';
        const card=document.createElement('div');card.dataset.tool='bash';card.dataset.variant='bash';card.dataset.state=state;
        card.textContent='echo {"version":1,"taskId":"wrong-channel","requestId":"r1","tool":"local_read","args":{"path":"README.md"}}';
        seat.append(card);document.querySelector('[data-chat-flow]').append(seat);return seat;
      };
      window.anchor=await HarnessAdapter.send('这是本地工作区任务。\n用户需求：检查项目','',()=>true);
      window.watch=()=>HarnessAdapter.watchReply(text=>replies.push(text),error=>errors.push({code:error.code,message:error.message}),anchor);
    });
  }
  await t.test('当前 bash 工具卡立即纠正，输出里的 JSON 不进入本地执行',async()=>{
    await setup();await page.evaluate(()=>{watch();cloud();});
    await page.waitForFunction(()=>errors.length===1);
    assert.equal(await page.evaluate(()=>errors[0].code),'cloud-tool');assert.deepEqual(await page.evaluate(()=>replies),[]);
  });
  await t.test('先前工具卡及回复正文中引用的工具标记不触发纠正',async()=>{
    await setup();await page.evaluate(()=>{
      const old=cloud();anchor.before(old);
      const response=add('assistant','这里解释 bash/echo，并未调用它。');
      const sample=cloud();response.querySelector('[data-text-interaction-source]').append(sample);
      watch();
    });
    await page.waitForFunction(()=>replies.length===1);assert.deepEqual(await page.evaluate(()=>errors),[]);
  });
  await t.test('用户插话时停止本地任务，不自动纠正或发送额外内容',async()=>{
    await setup();await page.evaluate(()=>{add('user','我已更改需求');cloud();watch();});
    await page.waitForFunction(()=>errors.length===1);assert.notEqual(await page.evaluate(()=>errors[0].code),'cloud-tool');
  });
  await t.test('仅通过唯一的网页停止按钮结束正在进行的云端调用，保留草稿',async()=>{
    await setup();
    assert.equal(await page.evaluate(async()=>{
      cloud('running');const button=document.createElement('button');button.setAttribute('aria-label','停止');
      button.onclick=()=>{stopClicks++;document.querySelector('[data-tool]').dataset.state='stopped';button.remove();};
      document.querySelector('[data-composer-card]').append(button);
      HarnessAdapter.composer().textContent='用户新草稿';
      return HarnessAdapter.stopCloudTurn(()=>true,anchor);
    }),true);
    assert.equal(await page.evaluate(()=>stopClicks),1);assert.equal(await page.evaluate(()=>HarnessAdapter.read()),'用户新草稿');
  });
  await t.test('正在运行却没有可确认的停止按钮时不假定已经停止',async()=>{
    await setup();assert.equal(await page.evaluate(async()=>{cloud('running');return HarnessAdapter.stopCloudTurn(()=>true,anchor);}),false);
  });
});

test('Harness 最终正文改变嵌套层级仍可识别，拒绝思考、工具输出和歧义正文',async t=>{
  const {context,close}=await launch(path.join(__dirname,'runtime-sample'));t.after(close);
  const html=fs.readFileSync(path.join(__dirname,'harness-fixture.html'),'utf8');
  await context.route('http://harness.test/**',route=>route.fulfill({contentType:'text/html',body:html}));
  const page=await context.newPage();
  async function setup() {
    await page.goto('http://harness.test/auth/cloud/dsh/');
    await page.addScriptTag({path:path.resolve(__dirname,'../harness-local/extension/adapter.js')});
    await page.evaluate(async()=>{
      window.replies=[];window.errors=[];
      window.anchor=await HarnessAdapter.send('当前本地问题','',()=>true);
      window.output=add('assistant','{"tool":"local_read","args":{"path":"example.txt"}}');
      const markdown=output.querySelector('[data-text-interaction-source]');
      const wrapper=document.createElement('section');
      markdown.replaceWith(wrapper);wrapper.append(markdown);
      window.markdown=markdown;
      window.watch=()=>HarnessAdapter.watchReply(text=>replies.push(text),error=>errors.push(error.message),anchor);
    });
    assert.equal(await page.evaluate(()=>output.querySelectorAll(':scope > div > div > [data-text-interaction-source]').length),0);
  }
  for(const depth of [0,3,7])await t.test('明确 response 中唯一正文可位于不同层级 · '+depth,async()=>{
    await setup();
    await page.evaluate(depth=>{
      for(let i=0;i<depth;i++){const wrapper=document.createElement('div');markdown.replaceWith(wrapper);wrapper.append(markdown);}
      watch();
    },depth);
    await page.waitForFunction(()=>replies.length===1,null,{timeout:2500});
    assert.deepEqual(await page.evaluate(()=>errors),[]);
    assert.equal(await page.evaluate(()=>replies[0]),'{"tool":"local_read","args":{"path":"example.txt"}}');
  });
  await t.test('已标记 streaming 的正文不能提前交给文件执行',async()=>{
    await setup();
    await page.evaluate(()=>{output.firstChild.dataset.streaming='true';watch();});
    await page.waitForTimeout(700);assert.deepEqual(await page.evaluate(()=>replies),[]);
    await page.evaluate(()=>{delete output.firstChild.dataset.streaming;});
    await page.waitForFunction(()=>replies.length===1);
  });
  for(const invalid of ['reasoning','unknown-group','missing-group','nested-reasoning','nested-seat','tool-output','ambiguous'])
    await t.test('不从不明确区域提取请求 · '+invalid,async()=>{
      await setup();
      await page.evaluate(invalid=>{
        if(invalid==='reasoning')output.dataset.chatGroupPart='reasoning';
        if(invalid==='unknown-group')output.dataset.chatGroupPart='other';
        if(invalid==='missing-group')delete output.dataset.chatGroupPart;
        if(invalid==='nested-reasoning')markdown.parentElement.dataset.chatGroupPart='reasoning';
        if(invalid==='nested-seat')markdown.parentElement.dataset.chatFlowKind='assistant-step';
        if(invalid==='tool-output'){markdown.parentElement.dataset.tool='read';markdown.parentElement.dataset.state='ok';}
        if(invalid==='ambiguous')markdown.after(markdown.cloneNode(true));
        window.stopWatch=watch();
      },invalid);
      await page.waitForTimeout(650);
      assert.deepEqual(await page.evaluate(()=>replies),[]);
      await page.evaluate(()=>stopWatch());
    });
});
