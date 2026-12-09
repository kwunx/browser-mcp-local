let connecting=false;
function connect() {
  if(connecting)return;
  connecting=true;
  chrome.runtime.sendMessage({type:'panel-binding'}).then(result=>{
    if(result?.url && result.url.startsWith(chrome.runtime.getURL('panel-view.html')+'#'))location.replace(result.url);
    else {connecting=false;if(result?.error)document.querySelector('[role=status]').textContent=result.error;}
  }).catch(()=>{connecting=false;});
}
chrome.runtime.onMessage.addListener((message,sender)=>{
  if(message?.type==='activate-sidepanel' && sender.id===chrome.runtime.id && !sender.tab)connect();
});
if(location.hash!=='#idle')connect();
