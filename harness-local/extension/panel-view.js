import {render} from './view.js';
import {validateSelection} from './workspace.js';
import {requestWrite,ioError} from './files.js';
import {diagnostics} from './diagnostics.js';

const params=new URLSearchParams(location.hash.slice(1));
const channel=new BroadcastChannel('workspace-ui-'+params.get('key'));
const viewId=crypto.randomUUID();
let revision,handle,state,busy=false,serial=0,pendingPick,selectionStage='',selectionNotice='',localMessage='';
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
  if(pendingPick){clearTimeout(pendingPick.pickerTimer);clearTimeout(pendingPick.ackTimer);}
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
const actions=Object.fromEntries(['confirm','chooseAgain','cancel','disconnect','reject','showManual','resume','manual','manualOnly','sendResult','returnHarness','back'].map(action=>[action,value=>send(action,value)]));
actions.pick=async kind=>{
  if(busy || state?.screen!=='pick')return;
  busy=true;localMessage='';
  const current={id:operationId(),expected:revision};pendingPick=current;
  selectionStage='picker';selectionNotice='等待浏览器完成选择。取消后可以重试，也可在运行页授权。';
  diagnostics.record('panel-picker',{status:'pending',kind,revision});show();
  current.pickerTimer=setTimeout(()=>{
    if(pendingPick!==current)return;
    diagnostics.record('panel-picker',{status:'timeout',kind,revision});
    selectionNotice='浏览器尚未返回选择结果。可取消选择框后在运行页继续授权。';show();
  },30000);
  try {
    const method=kind==='directory'?'showDirectoryPicker':'showOpenFilePicker';
    if(!window.isSecureContext || typeof window[method]!=='function')throw Error('当前侧栏没有提供所需的文件选择能力，请在运行页继续授权。');
    // Keep the native picker in the direct click handler for user activation.
    const picked=kind==='directory'?await window.showDirectoryPicker({mode:'read'}):(await window.showOpenFilePicker({multiple:false}))[0];
    if(pendingPick!==current)return;
    clearTimeout(current.pickerTimer);
    if(current.expected!==revision || state?.screen!=='pick') {
      stopPick('界面已变化，本次选择未被接受。请查看当前界面后重新选择。','stale');return;
    }
    selectionStage='validating';selectionNotice='正在检查所选访问范围。';show();
    validateSelection(picked);
    diagnostics.record('panel-picker',{status:'accepted',kind,revision});
    selectionStage='waiting';selectionNotice='选择已返回，正在等待运行页接收。';show();
    current.ackTimer=setTimeout(()=>{
      if(pendingPick!==current)return;
      stopPick('运行页尚未确认接收选择。请在运行页检查并继续授权，当前选择不会自动重试。','timeout');
    },8000);
    if(!post({type:'picked',handle:picked,revision:current.expected,operationId:current.id})){clearPick();show();}
  } catch(e) {
    if(pendingPick!==current)return;
    diagnostics.record('panel-picker',{status:e.name==='AbortError'?'cancelled':'error',kind,errorName:errorName(e),revision});
    clearPick();localMessage=e.name==='AbortError'
      ? '浏览器取消了选择，尚未建立连接。可重试，或在运行页继续授权。' : ioError(e).message;
    show();
  }
};
actions.openOwner=async()=>{
  if(pendingPick)stopPick('已停止等待侧栏选择。请在运行页选择并查看范围后确认。','stale');
  try {
    const result=await chrome.runtime.sendMessage({type:'focus-owner',key:params.get('key')});
    diagnostics.record('panel-owner-focus',{status:result?.focused?'accepted':'error',revision});
    localMessage=result?.focused
      ? '已打开现有运行页。请在该页选择并确认；本次操作不会自动发送问题。'
      : '无法找到现有运行页。请回到聊天页重新连接。';
  } catch(e) {
    diagnostics.record('panel-owner-focus',{status:'error',errorName:errorName(e),revision});
    localMessage='无法打开现有运行页。请回到聊天页重新连接。';
  }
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
  render({...state,message:localMessage||state.message,selectionStage,selectionNotice,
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
    if(pendingPick && (changed || msg.state?.screen!=='pick')) {
      const accepted=msg.state?.screen==='confirm' && msg.state.selectionOperation===pendingPick.id;
      diagnostics.record('panel-selection',{status:accepted?'accepted':'stale',revision:msg.revision,expectedRevision:pendingPick.expected});
      clearPick();
      localMessage=accepted?'':'界面已变化，本次侧栏选择未被接受。请查看当前范围后重新操作。';
    }
    ({state,revision}=msg);
    if(previousScreen!==state.screen && state.screen!=='pick')localMessage='';
    show();
  }
  if(msg?.type==='picked-result' && msg.operationId===pendingPick?.id) {
    diagnostics.record('panel-receipt',{status:msg.status,revision:msg.revision,expectedRevision:pendingPick.expected});
    if(msg.status==='accepted') {
      selectionNotice='运行页已接收选择，正在同步确认界面。';show();post({type:'hello'});
    } else {stopPick(msg.message||'运行页未接受本次选择。请在运行页查看并重试。',msg.status==='stale'?'stale':'error');post({type:'hello'});}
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
