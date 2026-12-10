const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

// Exercise the real entry modules with deterministic browser events. Native
// chooser/OS permission behavior still requires the headed UOS acceptance run.
function fixture(file,options={}) {
  const sent=[],runtime=[],portSent=[],renders=[],timers=new Map(),events=[],runtimeListeners=[];
  let nextTimer=0,channel,portListener,disconnectListener;
  const focusedControls=[],lifecycle=new Map();
  const node=()=>({addEventListener(){},prepend(){},append(){},focus(){},dataset:{}});
  const chrome={runtime:{id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,
    getManifest:()=>({version:'1.3.3'}),onMessage:{addListener:fn=>runtimeListeners.push(fn)},
    sendMessage:async message=>{runtime.push(message);return options.runtimeMessage?options.runtimeMessage(message):{focused:true};}},
    tabs:{connect:()=>({postMessage:msg=>portSent.push(msg),onMessage:{addListener:fn=>portListener=fn},onDisconnect:{addListener:fn=>disconnectListener=fn}}),
      getCurrent:async()=>({id:7,windowId:3}),update:async(id,change)=>{runtime.push({tab:id,...change});return {id,windowId:3};}},
    windows:{getCurrent:async()=>({id:3}),update:async(id,change)=>runtime.push({window:id,...change})}};
  class Channel {
    constructor(){channel=this;}
    postMessage(message){if(options.fail?.(message))throw Object.assign(Error('private /path/name'),{name:'DataCloneError'});sent.push(message);}
    close(){}
  }
  const env={URLSearchParams,DOMException,Error,Promise,Map,Set,Object,JSON,Number,Date,
    location:{hash:'#tab=1&key='+('a'.repeat(32))+'&surface=owner',pathname:'/'+file,replace(){}},
    crypto:{randomUUID:()=> '00000000-0000-4000-8000-000000000001'},chrome,
    document:{createElement:node,getElementById:node,querySelector:selector=>selector==='#workspace'?node():selector.startsWith('[data-action=')?{...node(),focus:()=>focusedControls.push(selector)}:null},
    navigator:{},BroadcastChannel:Channel,addEventListener:(name,fn)=>lifecycle.set(name,fn),close(){},isSecureContext:true,
    setTimeout:(fn,ms)=>{const id=++nextTimer;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),
    setInterval:()=>++nextTimer,clearInterval(){},
    diagnostics:{record:(stage,fields)=>events.push({stage,...fields}),snapshot:()=>({events:[...events]})},
    render:(state,actions)=>renders.push({state:{...state},actions}),
    validateSelection:handle=>{if(!handle || !['directory','file'].includes(handle.kind))throw Error('invalid selection');},
    requestWrite:options.requestWrite|| (async()=>{}),ioError:error=>error,fatal:message=>Error(message),
    Task:class{constructor(question){this.id='task';this.prompt=question;this.denied=new Set();}},Workspace:class{}
  };
  env.window=env;
  const context=vm.createContext(env);
  const source=fs.readFileSync(path.join(__dirname,'../harness-local/extension',file),'utf8').replace(/^import .*;\n/gm,'');
  vm.runInContext(source,context,{filename:file});
  const api={sent,runtime,portSent,renders,events,env,context,runtimeListeners,focusedControls,
    lifecycle:name=>lifecycle.get(name)?.(),disconnect:()=>disconnectListener?.(),
    receive:message=>channel.onmessage({data:message}),messageerror:()=>channel.onmessageerror(),
    init:message=>portListener({type:'init',site:'Fixture',draft:'',composerKnown:true,...message}),
    port:message=>portListener(message),run:code=>vm.runInContext(code,context),
    tick:ms=>{for(const [id,item]of [...timers])if(item.ms===ms){timers.delete(id);item.fn();}},
    get state(){return renders.at(-1)?.state;},get actions(){return renders.at(-1)?.actions;}};
  if(file==='panel-view.js')api.receive({type:'state',state:{screen:'pick',site:'Fixture'},revision:1});
  return api;
}
const directory=()=>({name:'project',kind:'directory',resolve(){}});
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('侧栏文件与目录都只请求现有运行页，不调用侧栏picker或自动确认',async()=>{
  for(const kind of ['file','directory']) {
    const f=fixture('panel-view.js');let picks=0;
    f.env.showDirectoryPicker=()=>{picks++;throw Error('side picker forbidden');};
    f.env.showOpenFilePicker=()=>{picks++;throw Error('side picker forbidden');};
    await f.actions.pick(kind);
    assert.equal(picks,0);assert.equal(f.runtime.length,1);assert.equal(f.runtime[0].type,'focus-owner');
    assert.deepEqual(JSON.parse(JSON.stringify(f.runtime[0].selection)),{kind,revision:1});
    assert.equal(f.sent.some(x=>x.type==='picked'||x.action==='confirm'),false);
    assert.match(f.state.message||f.state.selectionNotice||'',/授权页|运行页/);
  }
});

test('侧栏运行页请求失败或8秒超时有提示，不重试也不调用picker',async()=>{
  const failed=fixture('panel-view.js',{runtimeMessage:async()=>{throw new Error('private /path');}});
  await failed.actions.pick('directory');assert.match(failed.state.message||'',/授权页|运行页/);
  assert.equal(failed.runtime.length,1);assert.equal(JSON.stringify(failed.events).includes('/path'),false);
  const pending=deferred();const f=fixture('panel-view.js',{runtimeMessage:()=>pending.promise});
  const picking=f.actions.pick('file');f.tick(8000);await picking;
  assert.ok(f.state.message||f.state.selectionNotice);assert.ok(f.events.some(x=>x.status==='timeout'));
  f.tick(8000);assert.equal(f.runtime.length,1);assert.equal(f.sent.some(x=>x.type==='picked'||x.action==='confirm'),false);
  pending.resolve({focused:true});await flush();assert.equal(f.runtime.length,1);
});

test('侧栏转运行页期间失联，迟到响应不能覆盖断开界面',async()=>{
  const pending=deferred();const f=fixture('panel-view.js',{runtimeMessage:()=>pending.promise});
  const picking=f.actions.pick('directory');
  f.receive({type:'closed'});pending.resolve({focused:true});await picking;
  assert.equal(f.state.screen,'disconnected');assert.match(f.state.message,/断开/);
  assert.equal(f.sent.some(x=>x.action==='confirm'),false);
});

test('侧栏打开运行页仍为focus-only，手动JSON保持原文且失败不自动重试',async()=>{
  const f=fixture('panel-view.js');await f.actions.openOwner();
  assert.equal(f.runtime[0].type,'focus-owner');assert.equal(Object.hasOwn(f.runtime[0],'selection'),false);
  f.messageerror();assert.match(f.state.message,/未能接收/);
  f.receive({type:'state',state:{screen:'manual',needsQuestion:false},revision:2});
  const raw='{"tool":"local_read","args":{"path":"hello.txt"}}\n';f.actions.manual(raw);
  const action=f.sent.find(x=>x.action==='manual');assert.equal(action.value,raw);
  f.receive({type:'action-result',operationId:action.operationId,status:'stale',message:'该请求未执行',revision:3});
  assert.match(f.state.message,/未执行/);f.tick(8000);assert.equal(f.sent.filter(x=>x.action==='manual').length,1);
});

test('普通运行页入口超时明确提示且不重试，失联后迟到响应不覆盖界面',async()=>{
  const waiting=deferred();const f=fixture('panel-view.js',{runtimeMessage:()=>waiting.promise});
  const opening=f.actions.openOwner();f.tick(8000);await opening;
  assert.match(f.state.message,/未能确认运行页/);assert.match(f.state.message,/不会自动重试/);
  assert.equal(f.events.filter(x=>x.status==='timeout').length,1);
  assert.equal(f.runtime.length,1);assert.equal(Object.hasOwn(f.runtime[0],'selection'),false);
  const timeoutMessage=f.state.message;waiting.resolve({focused:true});await flush();f.tick(8000);
  assert.equal(f.state.message,timeoutMessage);assert.equal(f.runtime.length,1);
  const late=deferred();const g=fixture('panel-view.js',{runtimeMessage:()=>late.promise});
  const other=g.actions.openOwner();g.receive({type:'closed'});
  const disconnectedMessage=g.state.message;late.resolve({focused:true});await other;g.tick(8000);
  assert.equal(g.state.screen,'disconnected');assert.equal(g.state.message,disconnectedMessage);
  assert.equal(g.runtime.length,1);assert.equal(g.sent.some(x=>x.action==='confirm'||x.type==='picked'),false);
});

test('侧栏写审批缺句柄时不批准，权限授予后revision变化也不批准',async()=>{
  const permission=deferred();let calls=0;
  const f=fixture('panel-view.js',{requestWrite:()=>{calls++;return permission.promise;}});
  f.receive({type:'state',state:{screen:'approval'},revision:2});await f.actions.approve();
  assert.equal(calls,0);assert.match(f.state.message,/运行页/);
  f.receive({type:'approval-handle',handle:directory(),revision:2});const approval=f.actions.approve();assert.equal(calls,1);
  assert.equal(f.sent.some(x=>x.action==='approve'),false);
  f.receive({type:'state',state:{screen:'approval'},revision:3});permission.resolve();await approval;
  assert.equal(f.sent.some(x=>x.action==='approve'),false);assert.match(f.state.message,/审批已变化/);
});

test('侧栏写权限由点击先请求，随后才发批准消息',async()=>{
  let permission=false;
  const f=fixture('panel-view.js',{requestWrite:async()=>{permission=true;}});
  f.receive({type:'state',state:{screen:'approval'},revision:2});
  f.receive({type:'approval-handle',handle:directory(),revision:2});
  const approval=f.actions.approve();assert.equal(permission,true);assert.equal(f.sent.some(x=>x.action==='approve'),false);
  await approval;assert.equal(f.sent.filter(x=>x.action==='approve').length,1);
});

test('运行页转入只给选择提示，用户再次点击才picker，确认后仅发一次并返回原chat',async()=>{
  const f=fixture('popup.js',{fail:msg=>!!msg.handle});f.init({draft:'read hello.txt'});await flush();
  let picks=0;f.env.showDirectoryPicker=async()=>{picks++;return directory();};
  const revision=f.sent.findLast(x=>x.type==='state').revision;let result;
  f.runtimeListeners[0]({type:'focus-workspace',key:'a'.repeat(32),selection:{kind:'directory',revision}},{id:'fixture'},value=>result=value);
  await flush();assert.equal(result.focused,true);assert.equal(f.state.screen,'pick');assert.equal(f.state.selectionKind,'directory');
  assert.equal(picks,0);assert.equal(f.portSent.some(x=>x.type==='send'),false);
  assert.ok(f.focusedControls.some(x=>x.includes('pick-directory')));
  await f.actions.pick('directory');assert.equal(picks,1);assert.equal(f.state.screen,'confirm');
  assert.equal(f.portSent.some(x=>x.type==='send'),false);
  assert.equal(f.sent.filter(x=>x.type==='state').some(x=>Object.hasOwn(x,'handle')),false);
  f.actions.confirm();await flush();assert.equal(f.portSent.filter(x=>x.type==='send').length,1);
  assert.ok(f.runtime.some(x=>x.tab===1&&x.active===true),'confirm returns to original chat tab');
  f.run("show('approval','',{proposal:{tool:'local_edit'}})");
  assert.equal(f.state.screen,'approval');assert.ok(f.sent.find(x=>x.type==='handle-unavailable'));
});

test('运行页拒绝过期revision/错误key/非选择界面的转入请求，不自动重置授权',async()=>{
  const f=fixture('popup.js');f.init();await flush();f.runtime.length=0;
  const callback=f.runtimeListeners[0];let result;
  callback({type:'focus-workspace',key:'a'.repeat(32),selection:{kind:'directory',revision:0}},{id:'fixture'},value=>result=value);
  await flush();assert.equal(result.focused,false);assert.equal(f.runtime.some(x=>x.active),false);assert.equal(f.state.screen,'pick');
  let wrongKey=false;callback({type:'focus-workspace',key:'b'.repeat(32),selection:{kind:'file',revision:1}},{id:'fixture'},()=>wrongKey=true);
  await flush();assert.equal(wrongKey,false);
  f.run("show('confirm','',{name:'existing',kind:'directory'})");const current=f.sent.findLast(x=>x.type==='state').revision;
  callback({type:'focus-workspace',key:'a'.repeat(32),selection:{kind:'file',revision:current}},{id:'fixture'},value=>result=value);
  await flush();assert.equal(result.focused,false);assert.equal(f.state.screen,'confirm');assert.equal(f.portSent.some(x=>x.type==='send'),false);
});

test('运行页取消选择有提示，选择期间revision变化或失联不接受迟到结果',async()=>{
  const f=fixture('popup.js');f.init({draft:'read hello.txt'});
  f.env.showDirectoryPicker=async()=>{throw new DOMException('private /path','AbortError');};
  await f.actions.pick('directory');assert.equal(f.state.screen,'pick');assert.match(f.state.message,/尚未建立连接/);assert.ok(f.events.some(x=>x.status==='cancelled'));
  const choice=deferred();let invoked=false;f.env.showDirectoryPicker=()=>{invoked=true;return choice.promise;};
  const picking=f.actions.pick('directory');assert.equal(invoked,true,'native picker starts before the handler yields');
  f.port({type:'replace'});choice.resolve(directory());await picking;
  assert.equal(f.state.screen,'pick');assert.equal(f.portSent.some(x=>x.type==='send'),false);
  const late=deferred();f.env.showDirectoryPicker=()=>late.promise;const other=f.actions.pick('directory');
  f.disconnect();late.resolve(directory());await other;
  assert.equal(f.state.screen,'disconnected');assert.equal(f.portSent.some(x=>x.type==='send'),false);
});

test('运行页关闭广播失效，已选范围不能在关闭后确认',async()=>{
  const f=fixture('popup.js');f.init({draft:'read hello.txt'});f.env.showDirectoryPicker=async()=>directory();
  await f.actions.pick('directory');assert.equal(f.state.screen,'confirm');
  f.lifecycle('pagehide');assert.ok(f.sent.some(x=>x.type==='closed'));
  f.actions.confirm();assert.equal(f.portSent.some(x=>x.type==='send'),false);
});

test('运行页拒绝过期操作，接收失败仍保留手动请求',()=>{
  const f=fixture('popup.js');f.init();
  f.receive({type:'action',action:'manual',operationId:'old:2',value:'private',revision:0});
  assert.equal(f.sent.findLast(x=>x.type==='action-result').status,'stale');
  f.run("show('manual','',{requestDraft:'{\"tool\":\"local_read\"}'})");f.messageerror();
  assert.equal(f.state.requestDraft,'{"tool":"local_read"}');assert.match(f.state.message,/未能传到/);
});

test('运行页聚焦只激活已有tab，worker不创建工作区或执行授权',async()=>{
  const f=fixture('popup.js');f.init();await flush();f.runtime.length=0;
  const callback=f.runtimeListeners[0];let result;
  callback({type:'focus-workspace',key:'a'.repeat(32)},{id:'fixture'},value=>result=value);await flush();
  assert.equal(result.focused,true);assert.deepEqual(f.runtime.map(x=>x.tab||x.window),[7,3]);
  assert.equal(f.portSent.some(x=>x.type==='send'),false);assert.equal(f.state.screen,'pick');
  const listeners=[],messages=[],created=[];
  const env={importScripts(){},URLSearchParams,chrome:{runtime:{id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,
    onMessage:{addListener:fn=>listeners.push(fn)},sendMessage:async msg=>{messages.push(msg);return {focused:true};}},tabs:{create:msg=>created.push(msg)}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../harness-local/extension/worker.js'),'utf8'),env);
  let answer;listeners[0]({type:'focus-owner',key:'a'.repeat(32),selection:{kind:'file',revision:4}},{id:'fixture',url:'chrome-extension://fixture/panel-view.html#key='+('a'.repeat(32))},value=>answer=value);
  await flush();assert.equal(answer.focused,true);assert.equal(messages.length,1);assert.equal(messages[0].type,'focus-workspace');assert.deepEqual(JSON.parse(JSON.stringify(messages[0].selection)),{kind:'file',revision:4});assert.equal(created.length,0);
});
