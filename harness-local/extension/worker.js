importScripts('sites.js');
const entry = 'index.html';
let opening = false, panelRequest = null;
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  if(msg?.type==='focus-owner' && sender.id===chrome.runtime.id && !sender.tab &&
    sender.url?.split('#')[0]===chrome.runtime.getURL('panel-view.html') && /^[a-f0-9]{32}$/.test(msg.key)) {
    const selection=msg.selection;
    if(selection!==undefined&&(!selection||!['file','directory'].includes(selection.kind)||!Number.isSafeInteger(selection.revision)||selection.revision<1)) {
      respond({focused:false,stale:true});return;
    }
    // Focus the existing owner. A selection request prepares its controls;
    // the native chooser still requires a fresh click inside that top-level page.
    chrome.runtime.sendMessage({type:'focus-workspace',key:msg.key,...(selection?{selection:{kind:selection.kind,revision:selection.revision}}:{})}).then(
      result=>respond({focused:result?.focused===true,stale:result?.stale===true}),()=>respond({focused:false})
    );return true;
  }
  if(msg?.type==='collapse-panel' && sender.id===chrome.runtime.id && !sender.tab && sender.url?.split('#')[0]===chrome.runtime.getURL('panel-view.html')) {
    // Older native panels lack close(). Disable then re-enable the global
    // panel in the worker, which survives destruction of the presentation.
    chrome.sidePanel.setOptions({enabled:false}).then(()=>chrome.sidePanel.setOptions({enabled:true,path:'sidepanel.html'})).then(()=>respond({closed:true}),()=>respond({closed:false}));return true;
  }
  if(msg?.type!=='panel-binding' || sender.id!==chrome.runtime.id || sender.tab ||
    sender.url?.split('#')[0]!==chrome.runtime.getURL('sidepanel.html'))return;
  if(!panelRequest){
    chrome.runtime.sendMessage({type:'locate-workspace'}).then(owner=>respond(owner?.viewURL?{url:owner.viewURL}:{error:'请在聊天页重新连接。'}),()=>respond({error:'请在聊天页重新连接。'}));return true;
  }
  const request=panelRequest;
  request.ready.then(result=>respond(result.surface==='side'?{url:request.url}:{error:result.error||'侧栏未连接，请回到聊天页重新连接。'}),()=>respond({error:'侧栏连接失败，请重新连接。'}));
  return true;
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if ((msg?.type !== 'open' && msg?.type !== 'reveal') || !sender.tab || sender.frameId !== 0 || sender.id !== chrome.runtime.id || !WorkspaceSite.allowed(sender.url)) return;
  if(msg.type==='reveal') {
    if(chrome.sidePanel?.open)chrome.sidePanel.open({tabId:sender.tab.id}).then(()=>respond({opened:true}),()=>respond({opened:false}));
    else respond({opened:false});
    return true;
  }
  if (msg?.type !== 'open' || !sender.tab || sender.frameId !== 0 ||
      sender.id !== chrome.runtime.id || !/^[a-f0-9]{32}$/.test(msg.key)) return;
  if (!WorkspaceSite.allowed(sender.url)) return;
  if (opening) { respond({error:'本地工作区正在打开。'}); return; }
  opening = true;
  const params=new URLSearchParams({tab:sender.tab.id,key:msg.key,surface:'side'});
  if(sender.documentId)params.set('doc',sender.documentId);
  // Call synchronously during the content-script user gesture. Awaiting any
  // message/API first loses activation in Chrome and cannot open the panel.
  const nativeOpen=chrome.sidePanel?.open ? chrome.sidePanel.open({tabId:sender.tab.id}).then(()=>true,()=>false) : Promise.resolve(false);
  const ready=openWorkspace(sender,msg.key,nativeOpen);
  panelRequest={url:chrome.runtime.getURL('panel-view.html')+'#'+params,ready};
  ready.then(result=>{
    if(result.surface==='side')chrome.runtime.sendMessage({type:'activate-sidepanel'}).catch(()=>{});
    respond(result);
  }, error => respond({error:error.message}))
    .finally(() => { opening = false; });
  return true;
});

async function openWorkspace(sender, key, nativeOpen) {
  try {
    const existing = await chrome.runtime.sendMessage({type:'locate-workspace'});
    if (existing?.type === 'workspace') return {error:'已有本地工作区，请先在原工作区断开连接。'};
  } catch { /* No live owner. Worker sleep never owns handles. */ }
  const params = new URLSearchParams({tab:sender.tab.id, key});
  if (sender.documentId) params.set('doc', sender.documentId);
  const native=await nativeOpen;
  params.set('surface',native?'owner':'tab');
  await chrome.tabs.create({windowId:sender.tab.windowId, active:!native, url:chrome.runtime.getURL(entry)+'#'+params});
  return {opened:true,surface:native?'side':'tab'};
}
