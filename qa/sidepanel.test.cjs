const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./launch.cjs');

test('真实原生侧栏：不创建弹窗，授权后自动处理分段 JSON 并回答',{skip:process.env.HARNESS_HEADED!=='1',timeout:45000},async t=>{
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
    target=(await cdp.send('Target.getTargets')).targetInfos.find(x=>x.url.startsWith('chrome-extension://'+id+'/index.html#')&&x.url.includes('surface=side'));
    if(target)break;await page.waitForTimeout(100);
  }
  assert.ok(target,'native side panel must load, no silent fallback');
  const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});
  let serial=0;
  const command=(method,params={})=>new Promise((resolve,reject)=>{
    const commandId=++serial;
    const timer=setTimeout(()=>{cdp.off('Target.receivedMessageFromTarget',listen);reject(Error('panel command timeout: '+method));},10000);
    const listen=event=>{if(event.sessionId!==sessionId)return;const message=JSON.parse(event.message);if(message.id!==commandId)return;clearTimeout(timer);cdp.off('Target.receivedMessageFromTarget',listen);message.error?reject(Error(JSON.stringify(message.error))):resolve(message.result);};
    cdp.on('Target.receivedMessageFromTarget',listen);
    cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id:commandId,method,params})}).catch(reject);
  });
  const evaluate=async expression=>{const result=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value;};
  for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('[data-action=pick-file]')"))break;await page.waitForTimeout(100);}
  assert.equal(context.pages().length,before,'no normal tab or popup');
  await evaluate(`(async()=>{const root=await navigator.storage.getDirectory();const file=await root.getFileHandle('panel.txt',{create:true});const stream=await file.createWritable();await stream.write('native sidebar file');await stream.close();window.showOpenFilePicker=async()=>[file];document.querySelector('[data-action=pick-file]').click()})()`);
  for(let i=0;i<30;i++){if(await evaluate("!!document.querySelector('[data-action=confirm]')"))break;await page.waitForTimeout(100);}
  await evaluate("document.querySelector('[data-action=confirm]').click()");
  try { await page.waitForFunction(()=>sent.length===1); } catch(e) { console.log('PANEL',await evaluate('document.body.innerText')); console.log('CHAT',await page.locator('textarea').inputValue()); throw e; }
  const prompt=await page.evaluate(()=>sent[0]);const taskId=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{'))).taskId;
  await page.evaluate(request=>{add('assistant','我会读取已授权文件。');add('assistant','```json\n'+JSON.stringify(request)+'\n```');},{version:1,taskId,requestId:'r1',tool:'local_read',args:{path:'panel.txt'}});
  try { await page.waitForFunction(()=>sent.length===2); } catch(e) { console.log('PANEL',await evaluate('document.body.innerText')); console.log('REPLY',await page.locator('main').innerText()); throw e; }
  assert.equal(JSON.parse(await page.evaluate(()=>sent[1])).result.text,'native sidebar file');
  await page.evaluate(()=>add('assistant','文件内容是 native sidebar file。'));
  await page.waitForTimeout(800);
  assert.equal(await evaluate("!!document.querySelector('#request')"),false);
  await evaluate("document.querySelector('[data-action=disconnect]').click()");
  await page.waitForTimeout(300);
  await page.locator('textarea').fill('再次读取本地文件');await page.locator('[data-send]').click();
  let reconnected=false;
  for(let i=0;i<50;i++){if(await evaluate("!!document.querySelector('[data-action=pick-file]')")){reconnected=true;break;}await page.waitForTimeout(100);}
  assert.ok(reconnected,'disconnect then reconnect must reuse native sidebar');
  const worker=context.serviceWorkers()[0];
  assert.equal(await worker.evaluate(async()=> (await chrome.windows.getAll()).length),1);
});
