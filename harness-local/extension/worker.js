const base = new URL(chrome.runtime.getManifest().content_scripts[0].matches[0]);
const entry = chrome.runtime.getURL('index.html');

// Only the initiating document can claim the direct channel. No handles or tasks live here.
let opening = false;
let workspaceWindow = null;
chrome.windows.onRemoved.addListener(id => {
  if (workspaceWindow === id) workspaceWindow = null;
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type !== 'open' || !sender.tab || sender.frameId !== 0 ||
      sender.id !== chrome.runtime.id || !/^[a-f0-9]{32}$/.test(msg.key)) return;
  const url = new URL(sender.url);
  if (url.origin !== base.origin ||
      !(url.pathname === base.pathname.slice(0,-1) || url.pathname.startsWith(base.pathname))) return;
  if (opening) {
    respond({error:'已有授权窗口正在打开。'});
    return;
  }
  opening = true;
  openWindow(sender, msg.key).then(respond, error => respond({error:error.message}))
    .finally(() => { opening = false; });
  return true;
});

async function openWindow(sender, key) {
  // A popup answers after Worker restart. This also works before runtime.getContexts.
  let old = workspaceWindow;
  if (old !== null) {
    try { await chrome.windows.get(old); }
    catch { old = workspaceWindow = null; }
  }
  if (old === null) {
    try {
      const response = await chrome.runtime.sendMessage({type:'locate-workspace'});
      if (response?.type === 'workspace' && Number.isInteger(response.windowId) && response.windowId >= 0) {
        old = workspaceWindow = response.windowId;
      }
    } catch { /* No extension window is open. */ }
  }
  if (old !== null) {
    await chrome.windows.update(old, {state:'normal', focused:true});
    return {error:'已有本地工作区，请先在原窗口断开连接。'};
  }
  const params = new URLSearchParams({tab:sender.tab.id, key});
  if (sender.documentId) params.set('doc', sender.documentId);
  const parent = await chrome.windows.get(sender.tab.windowId);
  const width = 490, height = 540;
  const window = await chrome.windows.create({
    type:'popup', focused:true, url:entry + '#' + params, width, height,
    left:Math.round(parent.left + (parent.width - width) / 2),
    top:Math.round(parent.top + Math.max(0, (parent.height - height) / 2))
  });
  workspaceWindow = window.id;
  return {opened:true};
}
