import {render} from './view.js';
import {validateSelection} from './workspace.js';
import {requestWrite,ioError} from './files.js';
const params=new URLSearchParams(location.hash.slice(1));
const channel=new BroadcastChannel('workspace-ui-'+params.get('key'));
let revision, handle, state, busy=false;
const send=(action,value)=>channel.postMessage({type:'action',action,value,revision});
const actions=Object.fromEntries(['confirm','chooseAgain','cancel','disconnect','approve','reject','showManual','resume','manual','returnHarness','back'].map(action=>[action,value=>send(action,value)]));
actions.pick=async kind=>{
  if(busy)return;busy=true;const expected=revision;
  try{
    const picked=kind==='directory'?await showDirectoryPicker({mode:'read'}):(await showOpenFilePicker({multiple:false}))[0];
    validateSelection(picked);channel.postMessage({type:'picked',handle:picked,revision:expected});
  }catch(e){if(e.name!=='AbortError')(state={...state,message:ioError(e).message},show());}
  finally{busy=false;}
};
actions.approve=async()=>{
  if(busy)return;busy=true;const expected=revision,selected=handle;
  try{await requestWrite(selected);if(expected===revision)send('approve');}
  catch(e){(state={...state,message:ioError(e).message},show());}
  finally{busy=false;}
};
function show(){
  render(state,actions);
  const collapse=document.createElement('button');collapse.type='button';collapse.className='collapse-toggle';collapse.dataset.action='collapse';collapse.textContent='收起为悬浮球';
  collapse.addEventListener('click',async()=>{
    channel.postMessage({type:'bye'});
    const current=await chrome.windows.getCurrent();
    if(chrome.sidePanel?.close)await chrome.sidePanel.close({windowId:current.id}).catch(()=>{});
    else await chrome.runtime.sendMessage({type:'collapse-panel'}).catch(()=>{});
  });
  document.querySelector('#workspace').prepend(collapse);
  document.querySelector('#request')?.addEventListener('input',event=>channel.postMessage({type:'draft',value:event.target.value,revision}));
}
channel.onmessage=event=>{
  if(event.data?.type==='state'){({state,handle,revision}=event.data);show();}
  if(event.data?.type==='closed'){handle=null;revision=undefined;state={screen:'disconnected',site:state?.site,message:'本地连接已断开。'};show();}
};
channel.postMessage({type:'hello'});
const hello=setInterval(()=>{if(!state)channel.postMessage({type:'hello'});},500);
addEventListener('pagehide',()=>{clearInterval(hello);channel.postMessage({type:'bye'});});
chrome.runtime.onMessage.addListener((message,sender)=>{
  if(message?.type==='activate-sidepanel' && sender.id===chrome.runtime.id && !sender.tab && state?.screen==='disconnected')location.replace('sidepanel.html');
});

// Some Chrome versions retain the side-panel page after pagehide. Keep its
// channel usable and resynchronize if the same view is shown again.
addEventListener('pageshow',()=>channel.postMessage({type:'hello'}));
