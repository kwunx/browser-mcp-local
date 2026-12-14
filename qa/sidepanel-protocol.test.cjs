const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const extension=path.join(__dirname,'../harness-local/extension');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};

// The actual owner module runs against controlled Chrome/document events.
// Native OS picker behavior and trusted drawer clicks are covered separately.
function fixture(options={}) {
  const broadcast=[],portSent=[],runtime=[],renders=[],events=[],focusedControls=[],lifecycle=new Map();
  let channel,portListener,disconnectListener,nextTimer=0,runCount=0;
  const timers=new Map(),counts={permissions:0,queries:0,pickers:0,writes:0,rejected:0};
  const scope={kind:'directory',name:'project',resolve(){},permission:options.permission||'prompt',
    async queryPermission(){counts.queries++;return options.queryPermission?options.queryPermission(scope,counts.queries):scope.permission;}};
  const node=()=>({addEventListener(){},prepend(){},append(){},focus(){},dataset:{}});
  const chrome={runtime:{id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,getManifest:()=>({version:'1.4.0'}),onMessage:{addListener(){}}},
    tabs:{connect:()=>({postMessage:msg=>{if(options.failPort?.(msg))throw Error('disconnected');portSent.push(msg);},
      onMessage:{addListener:fn=>portListener=fn},onDisconnect:{addListener:fn=>disconnectListener=fn}}),
      getCurrent:async()=>({id:7,windowId:3}),update:async(id,change)=>{runtime.push({tab:id,...change});if(options.failFocus&&change.active)throw Error('closed');return {id,windowId:3};}},
    windows:{getCurrent:async()=>({id:3}),update:async(id,change)=>runtime.push({window:id,...change})}};
  class Channel{constructor(){channel=this;}postMessage(msg){if(options.failBroadcast?.(msg))throw new DOMException('private /path','DataCloneError');broadcast.push(msg);}close(){}}
  class Task{
    constructor(question){this.id='task-1';this.prompt=question;this.denied=new Set();this.running=false;}
    async parse(raw){return raw;}
    result(req,result,error){return JSON.stringify({requestId:req.requestId,result,error});}
  }
  class Workspace{
    async run(tool,args,hooks){
      runCount++;const approved=await hooks.approve({tool,path:args.path,before:'before',after:'after '+runCount});
      if(!approved){counts.rejected++;return {rejected:true};}
      if(options.beforeWrite)await options.beforeWrite();
      counts.writes++;return {written:true};
    }
  }
  const env={URLSearchParams,DOMException,Error,Promise,Map,Set,Object,JSON,Number,Date,chrome,
    location:{hash:'#tab=1&key='+('a'.repeat(32))+'&doc=doc-1&surface=owner'},
    document:{createElement:node,getElementById:node,querySelector:selector=>selector==='#workspace'?node():selector.startsWith('[data-action=')?{...node(),focus:()=>focusedControls.push(selector)}:null},
    BroadcastChannel:Channel,addEventListener:(name,fn)=>lifecycle.set(name,fn),close(){},isSecureContext:true,
    setTimeout:(fn,ms)=>{const id=++nextTimer;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),
    diagnostics:{record:(stage,fields)=>events.push({stage,...fields}),snapshot:()=>({events:[...events]})},
    render:(state,actions)=>renders.push({state:{...state},actions}),Task,Workspace,
    validateSelection:handle=>{if(!handle||!['file','directory'].includes(handle.kind))throw Error('invalid selection');},
    requestWrite:handle=>{counts.permissions++;handle.permission='granted';return options.requestWrite?options.requestWrite(handle):Promise.resolve();},
    waitForRead:operation=>operation,ioError:error=>error,fatal:message=>Object.assign(Error(message),{fatal:true})};
  env.window=env;
  env.showDirectoryPicker=async()=>{counts.pickers++;return scope;};
  env.showOpenFilePicker=async()=>{counts.pickers++;return [scope];};
  const context=vm.createContext(env);
  const source=fs.readFileSync(path.join(extension,'popup.js'),'utf8').replace(/^import .*;\n/gm,'');
  vm.runInContext(source,context,{filename:'popup.js'});
  const api={env,scope,counts,options,broadcast,portSent,runtime,renders,events,focusedControls,timers,
    init:data=>portListener({type:'init',site:'Fixture',draft:'read hello.txt',composerKnown:true,...data}),
    port:message=>portListener(message),remote:message=>portListener({type:'ui-action',message}),
    legacy:message=>channel.onmessage({data:message}),lifecycle:name=>lifecycle.get(name)?.(),disconnect:()=>disconnectListener?.(),
    run:code=>vm.runInContext(code,context),
    get state(){return renders.at(-1)?.state;},get actions(){return renders.at(-1)?.actions;},
    get messages(){return portSent.filter(x=>x.type==='ui').map(x=>x.message);},
    get revision(){return this.messages.findLast(x=>x.type==='state')?.revision;},
    get receipt(){return this.messages.findLast(x=>x.type==='action-result');}};
  api.init();return api;
}
async function connected(options={}){
  const f=fixture(options);await f.actions.pick('directory');f.actions.confirm();await flush();f.runtime.length=0;return f;
}
function request(id='r1'){return {requestId:id,tool:'local_edit',args:{path:'hello.txt'}};}
async function pendingApproval(f,id='r1'){
  f.port({type:'reply',task:'task-1',raw:request(id)});await flush();assert.equal(f.state.screen,'approval');
}
function assertMetadata(value){
  if(!value||typeof value!=='object')return;
  assert.equal(Object.hasOwn(value,'handle'),false,'port UI messages never contain a filesystem handle');
  assert.equal(typeof value.queryPermission,'undefined');assert.equal(typeof value.requestPermission,'undefined');
  for(const child of Object.values(value))assertMetadata(child);
}

function worker(existing){
  const created=[],messages=[],listeners=[],native=[];
  const env={URLSearchParams,Number,importScripts(){},WorkspaceSite:{allowed:url=>url?.startsWith('https://chatgpt.com/')},
    chrome:{runtime:{id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,onMessage:{addListener:fn=>listeners.push(fn)},
      sendMessage:async msg=>{messages.push(msg);return existing;}},
      tabs:{create:async msg=>{created.push(msg);return {id:7};}},
      sidePanel:{open:()=>native.push('open'),setOptions:()=>native.push('options')},windows:{create:()=>native.push('window')}}};
  vm.runInNewContext(fs.readFileSync(path.join(extension,'worker.js'),'utf8'),env);
  return {created,messages,native,async send(message,sender={id:'fixture',tab:{id:1,windowId:3},frameId:0,documentId:'doc-1',url:'https://chatgpt.com/c/fixture'}){
    let result;const accepted=listeners[0](message,sender,value=>result=value);await flush();return {accepted,result};}};
}

test('manifest injects the drawer without native-panel permissions, iframe or exposed resources',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(extension,'manifest.json'),'utf8'));
  assert.equal(manifest.manifest_version,3);assert.equal(manifest.side_panel,undefined);
  assert.equal(manifest.permissions?.includes('sidePanel')||false,false);assert.equal(manifest.web_accessible_resources,undefined);assert.equal(manifest.host_permissions,undefined);
  assert.deepEqual(manifest.content_scripts[0].js,['sites.js','adapter.js','view-core.js','view-styles.js','drawer.js','content.js']);
  assert.match(manifest.content_security_policy.extension_pages,/frame-ancestors 'none'/);
});

test('worker opens one inactive owner, returns drawer and never invokes native side panels or new windows',async()=>{
  const f=worker();const {result}=await f.send({type:'open',key:'a'.repeat(32)});
  assert.equal(result.opened,true);assert.equal(result.surface,'drawer');assert.equal(f.created.length,1);assert.equal(f.created[0].active,false);
  const params=new URL(f.created[0].url).hash;assert.match(params,/surface=owner/);assert.match(params,/doc=doc-1/);assert.equal(f.native.length,0);
  const asleep=worker({type:'workspace',chatTabId:1,documentId:'doc-1',key:'a'.repeat(32)});
  const reveal=await asleep.send({type:'reveal',key:'a'.repeat(32)});
  assert.equal(reveal.result.surface,'drawer');assert.equal(asleep.created.length,0);assert.equal(asleep.native.length,0);
  const disconnected=worker();assert.ok((await disconnected.send({type:'reveal',key:'a'.repeat(32)})).result.error);
  assert.equal(disconnected.created.length,0,'reveal cannot recreate a disconnected workspace');
});

test('worker rejects other chat/document grants, invalid keys and subframes without creating an owner',async()=>{
  const f=worker({type:'workspace',chatTabId:1,documentId:'old-document',key:'a'.repeat(32)});
  const wrong=await f.send({type:'open',key:'a'.repeat(32)});assert.ok(wrong.result.error);assert.equal(f.created.length,0);
  for(const message of [{type:'open',key:'invalid'},{type:'reveal'}])assert.equal((await f.send(message)).accepted,undefined);
  assert.equal((await f.send({type:'open',key:'a'.repeat(32)},{id:'fixture',tab:{id:1},frameId:1,url:'https://chatgpt.com/c/fixture'})).accepted,undefined);
  assert.equal(f.created.length,0);assert.equal(f.native.length,0);
});

test('owner publishes metadata via the existing document port; hello/bye preserve a hidden live drawer',async()=>{
  const f=fixture();await flush();assert.equal(f.messages.findLast(x=>x.type==='state').state.screen,'pick');
  const revision=f.revision;f.remote({type:'bye'});f.remote({type:'hello'});await flush();
  assert.equal(f.revision,revision);assert.equal(f.portSent.findLast(x=>x.type==='visibility').collapsed,false);
  assert.ok(f.portSent.some(x=>x.type==='visibility'&&x.collapsed));assert.equal(f.runtime.some(x=>x.active),false);
  for(const message of f.messages)assertMetadata(message);
});

test('后台页仅在未响应时重新核实会话，旧回执和明确拒绝不能放行',async()=>{
  const f=await connected();
  const checks=()=>f.portSent.filter(msg=>msg.type==='check');
  const probe=f.run('checkBinding(task)');const original=checks()[0];
  assert.equal(checks().length,1);
  [...f.timers.values()].find(timer=>timer.ms===5000).fn();await flush();
  assert.equal(checks().length,2);const current=checks()[1];
  assert.notEqual(current.seq,original.seq);
  f.port({type:'checked',seq:original.seq,ok:true});
  assert.equal(f.run('checks.size'),1);
  f.port({type:'checked',seq:current.seq,ok:true});await probe;
  assert.equal(f.run('checks.size'),0);
  const denied=f.run('checkBinding(task)');
  f.port({type:'checked',seq:checks().at(-1).seq,ok:false});
  await assert.rejects(denied,{fatal:true});assert.equal(checks().length,3);
  const lost=f.run('checkBinding(task)');
  [...f.timers.values()].find(timer=>timer.ms===5000).fn();await flush();
  [...f.timers.values()].find(timer=>timer.ms===10000).fn();
  await assert.rejects(lost,{fatal:true});assert.equal(checks().length,5);
  assert.equal(f.run('checks.size'),0);assert.equal(f.counts.writes,0);
  assert.equal(f.portSent.filter(msg=>msg.type==='send').length,1);
});

test('remote open-picker only prepares the owner; explicit select-and-connect grants and returns',async()=>{
  for(const kind of ['file','directory']) {
    const f=fixture();await flush();f.runtime.length=0;
    f.remote({type:'action',action:'pick',value:kind,revision:f.revision,operationId:'forbidden'});await flush();
    assert.equal(f.receipt.status,'error');assert.equal(f.counts.pickers,0);
    f.remote({type:'open-picker',kind,revision:f.revision,operationId:'choose'});await flush();
    assert.equal(f.receipt.status,'accepted');assert.equal(f.state.selectionKind,kind);assert.equal(f.counts.pickers,0);
    assert.ok(f.runtime.some(x=>x.tab===7&&x.active));assert.ok(f.focusedControls.some(x=>x.includes('pick-'+kind)));
    assert.equal(f.portSent.some(x=>x.type==='send'),false);
    assert.equal(f.state.connectOnPick,true);
    await f.actions.pick(kind);await flush();assert.equal(f.state.screen,'connected');
    assert.equal(f.portSent.filter(x=>x.type==='send').length,1);assert.ok(f.runtime.some(x=>x.tab===1&&x.active));
    for(const message of f.messages)assertMetadata(message);
  }
});

test('stale revisions, invalid picker kinds and non-pick state cannot reset or expand the grant',async()=>{
  const f=fixture();await flush();f.runtime.length=0;
  f.remote({type:'open-picker',kind:'directory',revision:0,operationId:'old'});await flush();assert.equal(f.receipt.status,'stale');
  f.remote({type:'open-picker',kind:'other',revision:f.revision,operationId:'invalid'});await flush();assert.equal(f.receipt.status,'stale');
  await f.actions.pick('directory');const revision=f.revision;
  f.remote({type:'open-picker',kind:'file',revision,operationId:'wrong-screen'});await flush();
  assert.equal(f.receipt.status,'stale');assert.equal(f.state.screen,'confirm');assert.equal(f.counts.pickers,1);
  assert.equal(f.portSent.some(x=>x.type==='send'),false);
});

test('ordinary open-owner is focus-only and focus failure has an explicit operation receipt',async()=>{
  const f=fixture();await flush();f.runtime.length=0;
  f.remote({type:'open-owner',revision:f.revision,operationId:'focus'});await flush();assert.equal(f.receipt.status,'accepted');
  assert.equal(f.counts.pickers,0);assert.equal(f.state.screen,'pick');assert.equal(f.portSent.some(x=>x.type==='send'),false);
  f.options.failFocus=true;f.remote({type:'open-owner',revision:f.revision,operationId:'fail'});await flush();
  assert.equal(f.receipt.operationId,'fail');assert.equal(f.receipt.status,'error');
});

test('approval checks write permission without requesting it; focus-approval never approves or writes',async()=>{
  const f=await connected();await pendingApproval(f);
  assert.equal(f.state.requiresWriteGrant,true);assert.equal(f.counts.permissions,0);assert.equal(f.counts.writes,0);
  f.remote({type:'focus-approval',revision:f.revision,operationId:'permission-page'});await flush();
  assert.equal(f.receipt.status,'accepted');assert.ok(f.runtime.some(x=>x.tab===7&&x.active));
  assert.equal(f.counts.permissions,0);assert.equal(f.counts.writes,0);
  f.actions.approve();assert.equal(f.counts.permissions,1,'requestPermission starts directly in the owner click');
  await flush();assert.equal(f.counts.writes,1);assert.ok(f.runtime.some(x=>x.tab===1&&x.active),'return occurs after the approved operation');
  for(const message of f.messages)assertMetadata(message);
});

test('remote approve without existing write permission redirects to owner and cannot request or write',async()=>{
  const f=await connected();await pendingApproval(f);
  f.remote({type:'action',action:'approve',revision:f.revision,operationId:'approve'});await flush();
  assert.equal(f.receipt.status,'accepted');assert.equal(f.state.requiresWriteGrant,true);
  assert.equal(f.counts.permissions,0);assert.equal(f.counts.writes,0);assert.ok(f.runtime.some(x=>x.tab===7&&x.active));
  f.actions.reject();await flush();assert.equal(f.counts.rejected,1);assert.equal(f.counts.writes,0);assert.equal(f.counts.permissions,0);
  assert.ok(f.runtime.some(x=>x.tab===1&&x.active));
});

test('existing write permission still requires a separate explicit approval for every operation',async()=>{
  const gate=deferred();const f=await connected({permission:'granted',beforeWrite:()=>gate.promise});await pendingApproval(f);
  assert.equal(f.state.requiresWriteGrant,false);assert.equal(f.counts.writes,0);
  f.remote({type:'focus-approval',revision:f.revision,operationId:'focus'});await flush();f.runtime.length=0;
  const oldRevision=f.revision;
  f.remote({type:'action',action:'approve',revision:oldRevision,operationId:'first'});await flush();
  assert.equal(f.counts.permissions,0);assert.equal(f.counts.writes,0);assert.equal(f.runtime.some(x=>x.tab===1&&x.active),false,'do not return before the write completes');
  gate.resolve();await flush();assert.equal(f.counts.writes,1);assert.ok(f.runtime.some(x=>x.tab===1&&x.active));
  await pendingApproval(f,'r2');assert.equal(f.counts.writes,1,'stored write permission does not authorize the next edit');
  f.remote({type:'action',action:'approve',revision:oldRevision,operationId:'stale'});await flush();assert.equal(f.receipt.status,'stale');assert.equal(f.counts.writes,1);
  f.remote({type:'action',action:'reject',revision:f.revision,operationId:'reject'});await flush();assert.equal(f.counts.rejected,1);assert.equal(f.counts.writes,1);
});

test('an async permission query cannot approve a replaced task or revive an old reply',async()=>{
  const query=deferred();const f=await connected({permission:'granted',queryPermission:(scope,count)=>count===2?query.promise:'granted'});await pendingApproval(f);
  f.remote({type:'action',action:'approve',revision:f.revision,operationId:'waiting'});
  f.port({type:'replace'});query.resolve('granted');await flush();
  assert.equal(f.receipt.status,'stale');assert.equal(f.state.screen,'pick');assert.equal(f.counts.writes,0);assert.equal(f.counts.permissions,0);
  f.port({type:'reply',task:'task-1',raw:request('old')});await flush();assert.equal(f.counts.writes,0);
});

test('remote manual draft/JSON stays verbatim; legacy BC and page-port use the same revision checks',async()=>{
  const f=await connected();f.run("show('manual','',{requestDraft:''});manual=true");
  const raw='{"requestId":"r1","tool":"local_edit","args":{"path":"hello.txt"}}\n';
  f.remote({type:'draft',revision:f.revision,value:raw});assert.equal(f.run('latestUI.requestDraft'),raw);
  f.legacy({type:'action',action:'manualOnly',revision:0,operationId:'legacy-stale',value:raw});await flush();assert.equal(f.receipt.status,'stale');
  f.remote({type:'action',action:'manualOnly',revision:f.revision,operationId:'manual',value:'broken request'});await flush();
  assert.equal(f.receipt.status,'accepted');assert.equal(f.portSent.filter(x=>x.type==='send').length,1,'manual work does not automatically send a new prompt');
});

test('owner closure publishes port ui.closed and invalidates selected scope, approval and late messages',async()=>{
  const f=fixture();await f.actions.pick('directory');const revision=f.revision;
  f.lifecycle('pagehide');assert.ok(f.messages.some(x=>x.type==='closed'));f.actions.confirm();
  f.remote({type:'action',action:'confirm',revision,operationId:'late'});await flush();assert.equal(f.receipt.status,'stale');
  assert.equal(f.portSent.some(x=>x.type==='send'),false);f.remote({type:'hello'});await flush();
  assert.equal(f.messages.at(-1).type,'closed');for(const message of f.messages)assertMetadata(message);
});
