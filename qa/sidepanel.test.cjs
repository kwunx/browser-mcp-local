const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./launch.cjs');

for(const kind of ['file','directory']) {
test('原生侧栏与悬浮球：拖动、后台执行与审批恢复 · '+kind,{skip:process.env.HARNESS_HEADED!=='1',timeout:45000},async t=>{
  const {context,id,close}=await launch(path.resolve(__dirname,'../harness-local/extension'));t.after(close);
  const url='https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await context.route(url,r=>r.fulfill({contentType:'text/html',body:`<main data-conversation-id="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"></main><form><textarea data-composer-input></textarea><button data-send>发送</button></form><script>
  window.sent=[];window.add=(role,text)=>{const el=document.createElement('div');el.dataset.messageAuthorRole=role;el.dataset.streaming='false';el.textContent=text;document.querySelector('main').append(el)};
  document.querySelector('form').onsubmit=e=>{e.preventDefault();const input=document.querySelector('textarea');sent.push(input.value);add('user',input.value);input.value=''};</script>`}));
  context.setDefaultTimeout(8000);
  const page=await context.newPage();await page.goto(url);
  const cdp=await context.browser().newBrowserCDPSession();t.after(()=>cdp.detach().catch(()=>{}));
  const before=context.pages().length;
  await page.locator('textarea').fill('读取本地文件');await page.locator('[data-send]').click();
  let target;
  for(let i=0;i<70;i++) {
    target=(await cdp.send('Target.getTargets')).targetInfos.find(x=>x.url.startsWith('chrome-extension://'+id+'/panel-view.html#'));
    if(target)break;await page.waitForTimeout(100);
  }
  assert.ok(target,'native side panel must load, no silent fallback');
  let {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});
  let serial=0;
  cdp.on('Target.receivedMessageFromTarget',event=>{const m=JSON.parse(event.message);if(m.method==='Runtime.consoleAPICalled')console.log('PANEL_CONSOLE',m.params.args.map(a=>a.value));});
  const command=(method,params={})=>new Promise((resolve,reject)=>{
    const commandId=++serial;
    const timer=setTimeout(()=>{cdp.off('Target.receivedMessageFromTarget',listen);reject(Error('panel command timeout: '+method));},10000);
    const listen=event=>{if(event.sessionId!==sessionId)return;const message=JSON.parse(event.message);if(message.id!==commandId)return;clearTimeout(timer);cdp.off('Target.receivedMessageFromTarget',listen);message.error?reject(Error(JSON.stringify(message.error))):resolve(message.result);};
    cdp.on('Target.receivedMessageFromTarget',listen);
    cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id:commandId,method,params})}).catch(reject);
  });
  const evaluate=async expression=>{const result=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value;};
  for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('[data-action=pick-file]')"))break;await page.waitForTimeout(100);}
  assert.equal(context.pages().length,before+1,'one inactive extension owner tab, no popup');
  const owner=context.pages().find(p=>p.url().includes('/index.html#'));
  assert.ok(owner);
  await owner.evaluate(async kind=>{
    let root=await navigator.storage.getDirectory();
    if(kind==='directory')root=await root.getDirectoryHandle('companion-demo',{create:true});
    const file=await root.getFileHandle('panel.txt',{create:true});const stream=await file.createWritable();
    await stream.write('native sidebar file');await stream.close();
    window.__pickerCalls=0;window.__pickerGestures=[];window.__cancelNextPick=true;
    const pick=()=>{
      window.__pickerCalls++;window.__pickerGestures.push(navigator.userActivation?.isActive===true);
      if(window.__cancelNextPick){window.__cancelNextPick=false;throw new DOMException('cancelled','AbortError');}
    };
    window.showOpenFilePicker=async()=>{pick();return [file];};
    window.showDirectoryPicker=async()=>{pick();return root;};
  },kind);
  // Even when the native picker API exists, the side panel only transfers
  // selection intent. A fresh trusted click in the top-level owner opens it.
  await evaluate("window.__sidePickerCalls=0;window.showOpenFilePicker=window.showDirectoryPicker=()=>{window.__sidePickerCalls++;throw new Error('side picker forbidden')}");
  await evaluate(`document.querySelector('[data-action=pick-${kind}]').click()`);
  await owner.waitForFunction(async()=> (await chrome.tabs.getCurrent()).active);
  assert.equal(await owner.evaluate(()=>window.__pickerCalls),0,'focusing owner never opens a native picker');
  assert.equal(await evaluate('window.__sidePickerCalls'),0,'side panel never calls its native picker');
  assert.equal(context.pages().length,before+1,'selection focuses the existing owner without another tab or popup');
  assert.equal(await page.evaluate(()=>sent.length),0,'selection intent never confirms access or sends the pending question');
  assert.equal(await owner.evaluate(()=>document.activeElement?.dataset.action),'pick-'+kind,'requested owner control receives focus');
  await owner.locator('[data-action=pick-'+kind+']').click();
  await owner.waitForFunction(()=>document.body.innerText.includes('尚未建立连接'));
  assert.equal(await owner.locator('[data-action=confirm]').count(),0,'cancelled owner picker does not enter confirmation');
  assert.equal(await page.evaluate(()=>sent.length),0,'cancelling owner picker does not send anything');
  await owner.locator('[data-action=pick-'+kind+']').click();
  await owner.locator('[data-action=confirm]').waitFor();
  for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('[data-action=confirm]')"))break;await page.waitForTimeout(100);}
  assert.equal(await evaluate("!!document.querySelector('[data-action=confirm]')"),true,'owner confirmation synchronizes to native panel');
  assert.equal(await page.evaluate(()=>sent.length),0,'successful picker still awaits explicit confirmation');
  assert.deepEqual(await owner.evaluate(()=>window.__pickerGestures),[true,true],'owner native pickers retain direct user activation');
  await owner.locator('[data-action=confirm]').click();
  try { await page.waitForFunction(()=>sent.length===1); } catch(e) { console.log('PANEL',await evaluate('document.body.innerText')); console.log('CHAT',await page.locator('textarea').inputValue()); throw e; }
  await page.waitForFunction(()=>document.visibilityState==='visible');
  assert.equal(await owner.evaluate(async()=> (await chrome.tabs.getCurrent()).active),false,'explicit confirmation returns to the original chat');
  assert.ok(context.pages().includes(owner),'confirmation retains owner to maintain the connection');
  for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('[data-action=disconnect]')"))break;await page.waitForTimeout(100);}
  assert.equal(await evaluate("!!document.querySelector('[data-action=disconnect]')"),true,'native panel stays synchronized after owner confirmation');
  // Hiding the native panel must destroy only the view, never the owner.
  await evaluate("document.querySelector('[data-action=collapse]').click()");
  await page.waitForTimeout(250);
  const chatCDP=await context.newCDPSession(page);
  let ax=await chatCDP.send('Accessibility.getFullAXTree');
  assert.ok(ax.nodes.some(n=>n.name?.value==='展开本地工作区'));
  const ball=()=>page.evaluate(()=>{const host=[...document.body.children].find(el=>el.style.getPropertyValue('right')&&el.style.getPropertyValue('bottom'));const r=host.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height};});
  const start=await ball();
  await page.mouse.move(start.x+26,start.y+26);await page.mouse.down();await page.mouse.move(120,160,{steps:12});await page.mouse.up();
  const moved=await ball();assert.ok(Math.abs(moved.x-start.x)>20);assert.ok(moved.x>=0&&moved.y>=0);
  const prompt=await page.evaluate(()=>sent[0]);const taskId=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{'))).taskId;
  await page.evaluate(request=>{add('assistant','我会读取已授权文件。');add('assistant','```json\n'+JSON.stringify(request)+'\n```');},{version:1,taskId,requestId:'r1',tool:'local_read',args:{path:'panel.txt'}});
  try { await page.waitForFunction(()=>sent.length===2); } catch(e) { console.log('PANEL',await evaluate('document.body.innerText')); console.log('REPLY',await page.locator('main').innerText()); throw e; }
  assert.equal(JSON.parse(await page.evaluate(()=>sent[1])).result.text,'native sidebar file');
  await page.evaluate(request=>add('assistant',JSON.stringify(request)),{version:1,taskId,requestId:'r2',tool:'local_edit',args:{path:'panel.txt',version:JSON.parse(await page.evaluate(()=>sent[1])).result.version,edits:[{old:'native sidebar file',new:'approved companion file'}]}});
  await page.waitForTimeout(900);
  ax=await chatCDP.send('Accessibility.getFullAXTree');
  assert.ok(ax.nodes.some(n=>n.name?.value?.includes('等待你审批修改')));
  const disk=()=>owner.evaluate(async kind=>{let root=await navigator.storage.getDirectory();if(kind==='directory')root=await root.getDirectoryHandle('companion-demo');return (await (await root.getFileHandle('panel.txt')).getFile()).text();},kind);
  assert.equal(await disk(),'native sidebar file','collapsed approval must not write');
  await page.mouse.click(moved.x+26,moved.y+26);
  for(let i=0;i<70;i++) {
    target=(await cdp.send('Target.getTargets')).targetInfos.find(x=>x.url.startsWith('chrome-extension://'+id+'/panel-view.html#'));
    if(target)break;await page.waitForTimeout(100);
  }
  assert.ok(target);({sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false}));
  let approval=false;
  for(let i=0;i<40;i++){if(await evaluate("!!document.querySelector('[data-action=approve]')")){approval=true;break;}await page.waitForTimeout(100);}
  assert.ok(approval,'original approval restores after expansion');
  // Browser X destroys the view while an approval is pending. Restarting the
  // worker must still rediscover the owner and the exact same approval.
  await cdp.send('Target.closeTarget',{targetId:target.targetId});
  await page.waitForTimeout(250);
  const workerTarget=(await cdp.send('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.endsWith('/worker.js'));
  if(workerTarget)await cdp.send('Target.closeTarget',{targetId:workerTarget.targetId});
  assert.equal(await disk(),'native sidebar file');
  const again=await ball();await page.mouse.click(again.x+26,again.y+26);
  target=null;
  for(let i=0;i<70;i++){target=(await cdp.send('Target.getTargets')).targetInfos.find(x=>x.url.startsWith('chrome-extension://'+id+'/panel-view.html#'));if(target)break;await page.waitForTimeout(100);}
  assert.ok(target);({sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false}));
  for(let i=0;i<40;i++){if(await evaluate("!!document.querySelector('[data-action=approve]')"))break;await page.waitForTimeout(100);}

  await command('Runtime.enable');
  await evaluate("document.querySelector('[data-action=approve]').click()");
  try{await page.waitForFunction(()=>sent.length===3);}catch(e){console.log('VIEW',await evaluate('document.body.innerText'));console.log('OWNER',await owner.locator('body').innerText());throw e;}
  assert.equal(JSON.parse(await page.evaluate(()=>sent[2])).result.written,true);
  assert.equal(await disk(),'approved companion file');
  await page.evaluate(()=>add('assistant','已完成修改。'));await page.waitForTimeout(800);
  if(kind==='directory') {
    // Real native-panel controls carry a pasted request to the owner, then
    // send the result to the model without a second manual copy.
    await page.locator('textarea').fill('继续读取本地文件');await page.locator('textarea').press('Enter');
    await page.waitForFunction(()=>sent.length===4);
    const later=JSON.parse((await page.evaluate(()=>sent[3])).split('\n').find(l=>l.startsWith('{'))).taskId;
    await evaluate("document.querySelector('[data-action=show-manual]').click()");
    for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('#request')"))break;await page.waitForTimeout(100);}
    const request={version:1,taskId:later,requestId:'r1',tool:'local_read',args:{path:'panel.txt'}};
    await page.evaluate(request=>add('assistant',JSON.stringify(request)),request);
    await evaluate(`(()=>{const input=document.querySelector('#request');input.value=${JSON.stringify(JSON.stringify(request))};input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-action=manual]').click()})()`);
    await page.waitForFunction(()=>sent.length===5);
    assert.equal(JSON.parse(await page.evaluate(()=>sent[4])).result.text,'approved companion file');
    await page.evaluate(()=>add('assistant','已完成读取。'));await page.waitForTimeout(800);
  }
  await evaluate("document.querySelector('[data-action=disconnect]').click()");
  await page.waitForTimeout(300);
  await page.locator('textarea').fill('再次读取本地文件');await page.locator('[data-send]').click();
  let reconnected=false;
  for(let i=0;i<50;i++){if(await evaluate("!!document.querySelector('[data-action=pick-file]')")){reconnected=true;break;}await page.waitForTimeout(100);}
  assert.ok(reconnected,'disconnect then reconnect must reuse native sidebar');
  const reopenedOwner=context.pages().find(p=>p.url().includes('/index.html#'));
  assert.ok(reopenedOwner);await reopenedOwner.close();
  for(let i=0;i<30;i++){if(await evaluate("document.body.innerText.includes('连接已断开')"))break;await page.waitForTimeout(100);}
  assert.equal(await evaluate("document.body.innerText.includes('连接已断开')"),true,'closing the owner tab visibly invalidates the native panel');
  const worker=context.serviceWorkers()[0];
  assert.equal(await worker.evaluate(async()=> (await chrome.windows.getAll()).length),1);
});

}
