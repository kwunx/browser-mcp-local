const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

// Exercise the real entry modules with deterministic browser events. Native
// chooser/OS permission behavior still requires the headed UOS acceptance run.
function fixture(file,options={}) {
  const sent=[],runtime=[],portSent=[],renders=[],timers=new Map(),events=[],runtimeListeners=[];
  let nextTimer=0,channel,portListener;
  const node=()=>({addEventListener(){},prepend(){},append(){},dataset:{}});
  const chrome={runtime:{id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,
    getManifest:()=>({version:'1.3.1'}),onMessage:{addListener:fn=>runtimeListeners.push(fn)},
    sendMessage:async message=>{runtime.push(message);return {focused:true};}},
    tabs:{connect:()=>({postMessage:msg=>portSent.push(msg),onMessage:{addListener:fn=>portListener=fn},onDisconnect:{addListener(){}}}),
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
    document:{createElement:node,getElementById:node,querySelector:selector=>selector==='#workspace'?node():null},
    navigator:{},BroadcastChannel:Channel,addEventListener(){},close(){},isSecureContext:true,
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
  const api={sent,runtime,portSent,renders,events,env,context,runtimeListeners,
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

test('侧栏目录选择有阶段与回执，确认前不发送问题',async()=>{
  const f=fixture('panel-view.js');const choice=deferred();f.env.showDirectoryPicker=()=>choice.promise;
  const picking=f.actions.pick('directory');assert.equal(f.state.selectionStage,'picker');
  choice.resolve(directory());await picking;
  assert.equal(f.state.selectionStage,'waiting');const request=f.sent.find(x=>x.type==='picked');
  assert.equal(request.revision,1);assert.ok(request.operationId);assert.equal(f.sent.some(x=>x.action==='confirm'),false);
  f.receive({type:'state',state:{screen:'confirm',selectionOperation:request.operationId,name:'project',kind:'directory'},revision:2});
  assert.equal(f.state.screen,'confirm');assert.equal(f.state.selectionStage,'');
  f.tick(8000);assert.doesNotMatch(f.state.message||'',/尚未确认/);
  f.actions.confirm();assert.equal(f.sent.filter(x=>x.action==='confirm').length,1);
});

test('侧栏目录取消明确提示，选择返回后超时不重发',async()=>{
  const f=fixture('panel-view.js');f.env.showDirectoryPicker=async()=>{throw new DOMException('private /path','AbortError');};
  await f.actions.pick('directory');assert.match(f.state.message,/取消了选择/);assert.equal(f.sent.some(x=>x.type==='picked'),false);
  f.env.showDirectoryPicker=async()=>directory();await f.actions.pick('directory');
  f.tick(8000);assert.match(f.state.message,/尚未确认/);assert.equal(f.sent.filter(x=>x.type==='picked').length,1);
  f.tick(8000);assert.equal(f.sent.filter(x=>x.type==='picked').length,1);
  assert.equal(JSON.stringify(f.events).includes('/path'),false);
});

test('等待原生picker时可转运行页，迟到选择不能恢复或确认',async()=>{
  const f=fixture('panel-view.js');const choice=deferred();f.env.showDirectoryPicker=()=>choice.promise;
  const picking=f.actions.pick('directory');f.tick(30000);assert.match(f.state.selectionNotice,/尚未返回/);
  await f.actions.openOwner();choice.resolve(directory());await picking;
  assert.equal(f.runtime.filter(x=>x.type==='focus-owner').length,1);assert.equal(f.sent.some(x=>x.type==='picked'||x.action==='confirm'),false);
});

test('侧栏选择期间revision变化，迟到结果和过期回执均不能授权',async()=>{
  const f=fixture('panel-view.js');const choice=deferred();f.env.showDirectoryPicker=()=>choice.promise;
  const picking=f.actions.pick('directory');f.receive({type:'state',state:{screen:'pick'},revision:2});
  choice.resolve(directory());await picking;assert.equal(f.sent.some(x=>x.type==='picked'),false);assert.match(f.state.message,/未被接受/);
  f.env.showDirectoryPicker=async()=>directory();await f.actions.pick('directory');const picked=f.sent.find(x=>x.type==='picked');
  f.receive({type:'picked-result',operationId:picked.operationId,status:'stale',message:'过期选择未执行',revision:3});
  f.receive({type:'state',state:{screen:'pick'},revision:3});assert.match(f.state.message,/过期选择/);
  assert.equal(f.sent.some(x=>x.action==='confirm'),false);
});

test('句柄发送/接收失败有提示，手动JSON仍按原文提交且不会自动重试',async()=>{
  const f=fixture('panel-view.js',{fail:msg=>msg.type==='picked'});f.env.showDirectoryPicker=async()=>directory();
  await f.actions.pick('directory');assert.match(f.state.message,/未能传送/);assert.equal(f.state.selectionStage,'');
  f.messageerror();assert.match(f.state.message,/未能接收/);
  f.receive({type:'state',state:{screen:'manual',needsQuestion:false},revision:2});
  const raw='{"tool":"local_read","args":{"path":"hello.txt"}}\n';f.actions.manual(raw);
  const action=f.sent.find(x=>x.action==='manual');assert.equal(action.value,raw);
  f.receive({type:'action-result',operationId:action.operationId,status:'stale',message:'该请求未执行',revision:3});
  assert.match(f.state.message,/未执行/);f.tick(8000);assert.equal(f.sent.filter(x=>x.action==='manual').length,1);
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

test('运行页接受选择仅进入确认，普通状态无句柄且广播失败不破坏本地确认',async()=>{
  const f=fixture('popup.js',{fail:msg=>!!msg.handle});f.init({draft:'read hello.txt'});await flush();
  const revision=f.sent.findLast(x=>x.type==='state').revision;
  f.receive({type:'picked',handle:directory(),operationId:'test:1',revision});
  assert.equal(f.state.screen,'confirm');assert.equal(f.portSent.some(x=>x.type==='send'),false);
  assert.equal(f.sent.findLast(x=>x.type==='picked-result').status,'accepted');
  assert.equal(f.sent.filter(x=>x.type==='state').some(x=>Object.hasOwn(x,'handle')),false);
  f.actions.confirm();assert.equal(f.portSent.filter(x=>x.type==='send').length,1);
  f.run("show('approval','',{proposal:{tool:'local_edit'}})");
  assert.equal(f.state.screen,'approval');assert.ok(f.sent.find(x=>x.type==='handle-unavailable'));
});

test('运行页拒绝过期选择/操作，接收失败仍保留手动请求',()=>{
  const f=fixture('popup.js');f.init();
  f.receive({type:'picked',handle:directory(),operationId:'old:1',revision:0});
  assert.equal(f.state.screen,'pick');assert.equal(f.sent.findLast(x=>x.type==='picked-result').status,'stale');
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
  let answer;listeners[0]({type:'focus-owner',key:'a'.repeat(32)},{id:'fixture',url:'chrome-extension://fixture/panel-view.html#key='+('a'.repeat(32))},value=>answer=value);
  await flush();assert.equal(answer.focused,true);assert.equal(messages.length,1);assert.equal(messages[0].type,'focus-workspace');assert.equal(created.length,0);
});
