importScripts('sites.js');
const entry = 'index.html';
let opening = false, panelRequest = null;
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  if(msg?.type!=='panel-binding' || sender.id!==chrome.runtime.id || sender.tab ||
    sender.url?.split('#')[0]!==chrome.runtime.getURL('sidepanel.html') || !panelRequest)return;
  const request=panelRequest;
  request.ready.then(result=>respond(result.surface==='side'?{url:request.url}:{error:result.error||'侧栏未连接，请回到聊天页重新连接。'}),()=>respond({error:'侧栏连接失败，请重新连接。'}));
  return true;
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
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
  panelRequest={url:chrome.runtime.getURL(entry)+'#'+params,ready};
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
  if (await nativeOpen) return {opened:true,surface:'side'};
  // Chromium 108 and vendor builds without a usable Side Panel API: a normal
  // extension tab is a secure top-level file picker, never a popup window.
  params.set('surface','tab');
  await chrome.tabs.create({windowId:sender.tab.windowId, active:true, url:chrome.runtime.getURL(entry)+'#'+params});
  return {opened:true, surface:'tab'};
}
