importScripts('sites.js', 'sent-drafts.js');
const entry='index.html';
let opening=false;
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  if (['remember-sent-draft','check-sent-draft'].includes(msg?.type)) {
    if (!sender.tab || sender.frameId !== 0 || sender.id !== chrome.runtime.id ||
        !WorkspaceSite.allowed(sender.url) || !/^[a-f0-9]{64}$/.test(msg.fingerprint)) return;
    SentDrafts.run(new URL(sender.url).origin, msg.fingerprint, msg.type === 'remember-sent-draft')
      .then(known => respond({known}), () => respond({known:false}));
    return true;
  }
  if(!['open','reveal'].includes(msg?.type)||!sender.tab||sender.frameId!==0||sender.id!==chrome.runtime.id||
    !WorkspaceSite.allowed(sender.url)||!/^[a-f0-9]{32}$/.test(msg.key))return;
  if(opening){respond({error:'本地工作区正在打开。'});return;}
  opening=true;
  openWorkspace(sender,msg.key,msg.type).then(respond,()=>respond({error:'本地工作区未能打开，请重试。'}))
    .finally(()=>{opening=false;});
  return true;
});

async function openWorkspace(sender,key,type){
  let existing;
  try{existing=await chrome.runtime.sendMessage({type:'locate-workspace'});}
  catch{/* No live owner. The worker never owns filesystem handles. */}
  if(existing?.type==='workspace'){
    if(existing.key===key&&existing.chatTabId===sender.tab.id&&
      (!existing.documentId||!sender.documentId||existing.documentId===sender.documentId))return {opened:true,surface:'drawer'};
    return {error:'已有本地工作区，请先在原工作区断开连接。'};
  }
  if(type==='reveal')return {error:'本地工作区已断开，请回到聊天页重新连接。'};
  const params=new URLSearchParams({tab:sender.tab.id,key,surface:'owner'});
  if(sender.documentId)params.set('doc',sender.documentId);
  await chrome.tabs.create({windowId:sender.tab.windowId,active:false,url:chrome.runtime.getURL(entry)+'#'+params});
  return {opened:true,surface:'drawer'};
}
