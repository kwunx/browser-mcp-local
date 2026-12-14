import {render} from './view.js';
import {requestWrite,ioError} from './files.js';
import {diagnostics} from './diagnostics.js';

const params=new URLSearchParams(location.hash.slice(1));
const channel=new BroadcastChannel('workspace-ui-'+params.get('key'));
const viewId=crypto.randomUUID();
let revision,handle,state,busy=false,serial=0,pendingPick,selectionStage='',selectionNotice='',localMessage='',ownerFocusSerial=0;
const pendingActions=new Map();
const errorName=error=>['AbortError','DataCloneError','SecurityError','NotAllowedError','NotFoundError','TypeError'].includes(error?.name)?error.name:'Error';
const operationId=()=>viewId+':'+(++serial);

function post(message) {
  try {channel.postMessage(message);return true;}
  catch(e) {
    diagnostics.record('panel-broadcast',{status:'error',errorName:errorName(e),revision});
    localMessage='侧栏未能传送操作。请在运行页继续，当前操作不会自动重试。';show();return false;
  }
}
function clearPick() {
  if(pendingPick){clearTimeout(pendingPick.timer);pendingPick.cancel?.();}
  pendingPick=null;busy=false;selectionStage='';selectionNotice='';
}
function stopPick(message,status='error') {
  diagnostics.record('panel-selection',{status,revision,expectedRevision:pendingPick?.expected});
  clearPick();localMessage=message;show();
}
function send(action,value) {
  localMessage='';
  const id=operationId();
  if(!post({type:'action',action,value,revision,operationId:id}))return;
  const timer=setTimeout(()=>{
    pendingActions.delete(id);
    diagnostics.record('panel-action',{status:'timeout',revision});
    localMessage='运行页尚未回执，当前操作不会自动重试。请在运行页查看状态后继续。';show();
  },8000);
  pendingActions.set(id,{timer,action});
}
const actions=Object.fromEntries(['confirm','chooseAgain','cancel','disconnect','reject','showManual','resume','manual','manualOnly','sendResult','waitReply','returnHarness','back'].map(action=>[action,value=>send(action,value)]));
actions.pick=async kind=>{
  if(busy || state?.screen!=='pick' || !['file','directory'].includes(kind))return;
  busy=true;localMessage='';
  const current={expected:revision};pendingPick=current;
  selectionStage='opening';selectionNotice='正在打开当前工作区的授权页…';
  diagnostics.record('panel-owner-focus',{status:'pending',kind,revision});show();
  try {
    const cancelled=new Promise(resolve=>{current.cancel=()=>resolve({cancelled:true});});
    const timeout=new Promise(resolve=>{current.timer=setTimeout(()=>resolve({timeout:true}),8000);});
    const response=chrome.runtime.sendMessage({type:'focus-owner',key:params.get('key'),selection:{kind,revision:current.expected}});
    const result=await Promise.race([response,timeout,cancelled]);
    if(pendingPick!==current)return;
    clearPick();
    if(state?.screen!=='pick')return;
    diagnostics.record('panel-owner-focus',{status:result?.focused?'accepted':result?.timeout?'timeout':result?.stale?'stale':'error',kind,revision});
    if(result?.focused) {
      selectionStage='runner';selectionNotice='已打开授权页。请在该页点击选择按钮，再核对范围并确认；侧栏会同步更新。';
    } else localMessage=result?.timeout
      ? '未能确认授权页是否打开。请查看已有的本地工作区运行标签页；当前操作不会自动重试。'
      : result?.stale?'授权界面已变化，请查看当前范围后重新操作。':'无法找到授权页。请回到聊天页重新连接。';
    show();
  } catch(e) {
    if(pendingPick!==current)return;
    diagnostics.record('panel-owner-focus',{status:'error',kind,errorName:errorName(e),revision});
    clearPick();if(state?.screen==='pick'){localMessage='无法打开授权页。请回到聊天页重新连接。';show();}
  }
};
actions.openOwner=async()=>{
  if(pendingPick)stopPick('已停止等待侧栏选择。请在运行页选择并查看范围后确认。','stale');
  const attempt=++ownerFocusSerial,expectedRevision=revision,expectedScreen=state?.screen;
  const current=()=>attempt===ownerFocusSerial&&revision===expectedRevision&&state?.screen===expectedScreen;
  let timer;
  try {
    const result=await Promise.race([
      chrome.runtime.sendMessage({type:'focus-owner',key:params.get('key')}),
      new Promise(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),8000);})
    ]);
    if(!current())return;
    diagnostics.record('panel-owner-focus',{status:result?.focused?'accepted':result?.timeout?'timeout':'error',revision});
    localMessage=result?.focused
      ? '已打开现有运行页。请在该页选择并确认；本次操作不会自动发送问题。'
      :result?.timeout?'未能确认运行页是否打开。请查看已有的本地工作区运行标签页，当前操作不会自动重试。'
      :'无法找到现有运行页。请回到聊天页重新连接。';
  } catch(e) {
    if(!current())return;
    diagnostics.record('panel-owner-focus',{status:'error',errorName:errorName(e),revision});
    localMessage='无法打开现有运行页。请回到聊天页重新连接。';
  } finally {clearTimeout(timer);}
  show();
};
actions.approve=async()=>{
  if(busy || state?.screen!=='approval')return;
  const expected=revision,selected=handle;
  if(!selected){localMessage='侧栏未取得可用的权限句柄。请在运行页查看差异并点击批准。';show();return;}
  busy=true;
  try {
    // The permission prompt must run from this click, before messaging the owner.
    await requestWrite(selected);
    if(expected!==revision || state?.screen!=='approval') {
      diagnostics.record('panel-approval',{status:'stale',revision,expectedRevision:expected});
      localMessage='审批已变化，本次操作未执行。请重新查看当前差异。';show();return;
    }
    diagnostics.record('panel-approval',{status:'accepted',revision});send('approve');
  } catch(e) {
    diagnostics.record('panel-approval',{status:'error',errorName:errorName(e),revision});
    localMessage=ioError(e).message;show();
  } finally {busy=false;}
};
function show(){
  if(!state)return;
  render({...state,pickerInOwner:true,message:localMessage||state.message,selectionStage:selectionStage||state.selectionStage,selectionNotice:selectionNotice||state.selectionNotice,
    support:{...state.support,view:diagnostics.snapshot()}},actions);
  const collapse=document.createElement('button');collapse.type='button';collapse.className='collapse-toggle';collapse.dataset.action='collapse';collapse.textContent='收起为悬浮球';
  collapse.addEventListener('click',async()=>{
    post({type:'bye'});
    const current=await chrome.windows.getCurrent();
    if(chrome.sidePanel?.close)await chrome.sidePanel.close({windowId:current.id}).catch(()=>{});
    else await chrome.runtime.sendMessage({type:'collapse-panel'}).catch(()=>{});
  });
  document.querySelector('#workspace').prepend(collapse);
  document.querySelector('#request')?.addEventListener('input',event=>post({type:'draft',value:event.target.value,revision}));
}
channel.onmessage=event=>{
  const msg=event.data;
  if(msg?.type==='state'){
    const changed=revision!==msg.revision;
    const previousScreen=state?.screen;
    if(changed)handle=null;
    if((pendingPick||selectionStage) && msg.state?.screen!=='pick')clearPick();
    ({state,revision}=msg);
    if(previousScreen!==state.screen && state.screen!=='pick')localMessage='';
    show();
  }
  if(msg?.type==='action-result' && pendingActions.has(msg.operationId)) {
    const pending=pendingActions.get(msg.operationId);clearTimeout(pending.timer);pendingActions.delete(msg.operationId);
    diagnostics.record('panel-action',{status:msg.status,revision:msg.revision});
    if(msg.status!=='accepted'){localMessage=msg.message||'操作未执行。请在运行页查看后重试。';show();}
  }
  if(msg?.type==='approval-handle' && msg.revision===revision && state?.screen==='approval') {handle=msg.handle;}
  if(msg?.type==='handle-unavailable' && msg.revision===revision && state?.screen==='approval') {
    handle=null;localMessage='侧栏未能接收权限句柄。请在运行页查看差异并点击批准。';show();
  }
  if(msg?.type==='closed'){
    clearPick();handle=null;revision=undefined;
    for(const pending of pendingActions.values())clearTimeout(pending.timer);pendingActions.clear();
    state={screen:'disconnected',site:state?.site,message:'本地连接已断开。'};localMessage='';show();
  }
};
channel.onmessageerror=()=>{
  diagnostics.record('panel-receive',{status:'error',errorName:'DataCloneError',revision});
  clearPick();handle=null;
  localMessage='侧栏未能接收运行页数据。请在运行页继续授权或审批。';show();
};
post({type:'hello'});
const hello=setInterval(()=>{if(!state)post({type:'hello'});},500);
addEventListener('pagehide',()=>{clearInterval(hello);clearPick();post({type:'bye'});});
chrome.runtime.onMessage.addListener((message,sender)=>{
  if(message?.type==='activate-sidepanel' && sender.id===chrome.runtime.id && !sender.tab && state?.screen==='disconnected')location.replace('sidepanel.html');
});
// Some Chrome versions retain the side-panel page after pagehide.
addEventListener('pageshow',()=>post({type:'hello'}));
