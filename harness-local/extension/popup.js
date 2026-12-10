import {render} from './view.js';
import {Workspace, validateSelection} from './workspace.js';
import {requestWrite, fatal, ioError} from './files.js';
import {Task} from './protocol.js';
import {diagnostics} from './diagnostics.js';

const params = new URLSearchParams(location.hash.slice(1));
const port = chrome.tabs.connect(Number(params.get('tab')), {
  name:params.get('key'), ...(params.has('doc') ? {documentId:params.get('doc')} : {frameId:0})
});
const labels = {
  local_read:'读取', local_search:'搜索', local_list:'查看目录', local_edit:'修改',
  local_create_file:'新建文件', local_create_directory:'新建文件夹',
  local_office_read:'读取办公文件', local_office_edit:'修改办公文件'
};
let selected, root, task, pending, draft = '', screen, transfer = '', manual = false;
let transferId=0, transferKind='', delivery='ready';
let logs = [], closed = false, seq = 0, reviewing = false, composerKnown = true, paused = false;
let pageDiagnostics = {}, site = 'AI 网页', manualReason = '', ownerPicking = false, returnAfterGrant=false;
const checks = new Map();
const side = params.get('surface') === 'owner';
const ui = new BroadcastChannel('workspace-ui-'+params.get('key'));
let latestUI, uiRevision=0, ownerCollapsed=false;
const errorName = error => ['AbortError','DataCloneError','SecurityError','NotAllowedError','NotFoundError','TypeError'].includes(error?.name) ? error.name : 'Error';
function postUI(message) {
  try { ui.postMessage(message); return true; }
  catch(e) { diagnostics.record('owner-broadcast',{status:'error',errorName:errorName(e),revision:uiRevision}); return false; }
}
function publish() {
  if(!latestUI)return;
  // Ordinary UI state must not depend on cloning a native filesystem handle.
  latestUI.support=diagnostics.snapshot();
  postUI({type:'state',state:latestUI,revision:uiRevision});
  if(screen==='approval' && root && !postUI({type:'approval-handle',handle:root,revision:uiRevision})) {
    postUI({type:'handle-unavailable',revision:uiRevision});
  }
}
function receipt(msg,status,message='') {
  postUI({type:msg.type==='picked'?'picked-result':'action-result',operationId:msg.operationId,action:msg.action,status,message,revision:uiRevision});
}
ui.onmessage=event=>{
  const msg=event.data;
  if(msg?.type==='hello') { ownerCollapsed=false;publish(); send({type:'visibility',collapsed:false}); return; }
  if(msg?.type==='bye') { ownerCollapsed=true;send({type:'visibility',collapsed:true}); return; }
  if(!msg || !['picked','action','draft'].includes(msg.type))return;
  if(closed || msg.revision!==uiRevision) {
    diagnostics.record('owner-receive',{status:'stale',revision:uiRevision,expectedRevision:msg.revision});
    if(msg.type!=='draft')receipt(msg,'stale','界面已变化，本次操作未执行。请查看当前界面后重新操作。');
    return;
  }
  if(msg.type==='draft' && screen==='manual' && typeof msg.value==='string' && msg.value.length<=3*1024*1024) {latestUI.requestDraft=msg.value;return;}
  if(msg.type==='picked') {
    if(screen!=='pick' || typeof msg.operationId!=='string' || !/^[a-zA-Z0-9:-]{1,90}$/.test(msg.operationId)) {
      receipt(msg,'stale','选择界面已变化，本次选择未被接受。请重新选择。');return;
    }
    try {
      validateSelection(msg.handle);selected=msg.handle;
      diagnostics.record('owner-selection',{status:'accepted',revision:uiRevision,kind:selected.kind});
      show('confirm','',{selectionOperation:msg.operationId});receipt(msg,'accepted');
    } catch(e) {
      diagnostics.record('owner-selection',{status:'error',errorName:errorName(e),revision:uiRevision});
      receipt(msg,'error',ioError(e).message);show('pick',ioError(e).message);
    }
  } else if(msg.type==='action' && Object.hasOwn(actions,msg.action)) {
    try {
      Promise.resolve(actions[msg.action](msg.value)).catch(e=>{
        diagnostics.record('owner-action',{status:'error',errorName:errorName(e),revision:uiRevision});
        const message='运行页未能完成操作，请在运行页查看并重试。';
        // An initial receipt acknowledges delivery, not asynchronous completion.
        // Publish failures as canonical state even after that receipt was read.
        if(!closed)show(screen||'pick',message,{
          proposal:latestUI?.proposal,busy:latestUI?.busy,requestDraft:latestUI?.requestDraft
        });
        receipt(msg,'error',message);
      });
      receipt(msg,'accepted');
    } catch(e) {receipt(msg,'error',ioError(e).message);}
  }
};
ui.onmessageerror=()=>{
  diagnostics.record('owner-receive',{status:'error',errorName:'DataCloneError',revision:uiRevision});
  if(!closed)show(screen||'pick','侧栏选择未能传到运行页。请在运行页继续选择并确认。',{
    proposal:latestUI?.proposal,busy:latestUI?.busy,requestDraft:latestUI?.requestDraft
  });
};
chrome.tabs.getCurrent().then(tab=>tab&&chrome.tabs.update(tab.id,{autoDiscardable:false})).catch(()=>{});
async function returnToChat() {
  const tab = await chrome.tabs.update(Number(params.get('tab')), {active:true});
  await chrome.windows.update(tab.windowId, {focused:true});
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if(closed || sender.id!==chrome.runtime.id || sender.tab)return;
  if(message?.type==='focus-workspace' && message.key===params.get('key')) {
    const selection=message.selection;
    if(selection!==undefined) {
      if(!selection||!['file','directory'].includes(selection.kind)||!Number.isSafeInteger(selection.revision)||
        screen!=='pick'||ownerPicking||selection.revision!==uiRevision) {
        respond({focused:false,stale:true});return;
      }
      returnAfterGrant=true;
      show('pick','请在此页点击“'+(selection.kind==='directory'?'选择文件夹':'选择文件')+'”，选择后核对访问范围并确认。',
        {selectionKind:selection.kind,selectionNotice:'为兼容侧栏的文件选择限制，在此授权页完成选择；确认后将返回原对话。'});
    }
    focusOwner().then(()=>{
      if(closed){respond({focused:false});return;}
      if(selection&&screen==='pick')document.querySelector('[data-action="pick-'+selection.kind+'"]')?.focus?.();
      respond({focused:true});
    },()=>respond({focused:false}));return true;
  }
  if(message?.type!=='locate-workspace')return;
  chrome.windows.getCurrent().then(
    window => respond({type:'workspace', windowId:window.id,viewURL:chrome.runtime.getURL('panel-view.html')+location.hash}),
    () => respond({type:'unavailable'})
  );
  return true;
});
async function focusOwner() {
  const tab=await chrome.tabs.getCurrent();
  if(!tab)throw Error('运行页已关闭，请回到聊天页重新连接。');
  await chrome.tabs.update(tab.id,{active:true});
  await chrome.windows.update(tab.windowId,{focused:true});
  diagnostics.record('owner-focus',{status:'accepted',revision:uiRevision});
}

function show(next, message = '', extra = {}) {
  screen = next;
  const handle = selected || root;
  latestUI={screen, message, logs, draft, name:handle?.name, kind:handle?.kind, transfer,
    transferKind,delivery,canSendResult:!!task&&!task.running&&!pending&&transferKind==='result'&&['ready','blocked'].includes(delivery),
    needsQuestion:!task, diagnostics:pageDiagnostics, paused, site, support:diagnostics.snapshot(), ...extra};
  uiRevision++;
  render(latestUI, actions); publish();
  if(side){
    const note=document.createElement('p');note.className='subtle';note.textContent='此标签页维持本地连接，可留在后台。请保持此页打开。';
    document.getElementById('workspace').append(note);
  }
  if(!side){
    const collapse=document.createElement('button');collapse.type='button';collapse.className='collapse-toggle';collapse.dataset.action='collapse';collapse.textContent='收起为悬浮球';
    collapse.onclick=()=>{ownerCollapsed=true;send({type:'visibility',collapsed:true});returnToChat().catch(()=>{});};
    document.getElementById('workspace').prepend(collapse);
  }
}
function send(msg) {
  if (!closed) port.postMessage(msg);
}
function status(state, notice = '') {
  send({type:'status', state, name:root?.name, task:task?.id || null, logs:logs.slice(-5), notice});
}
function focus() {
  // A visible side panel keeps its task and approvals in the current window.
  if (side || ownerCollapsed) { send({type:'attention'}); return; }
  chrome.tabs.getCurrent().then(tab => tab && chrome.tabs.update(tab.id,{active:true})).catch(()=>{});
}
function minimize() {
  // Keep the owner alive; never minimize or resize the user's browser.
  if (!side) returnToChat().catch(()=>{});
}
function invalidate() {
  task = null;
  transfer = '';
  transferKind='';delivery='ready';
  manual = false;
  manualReason = '';
  paused = false;
  reviewing = false;
  if (pending) pending.reject(fatal('审批已失效。'));
  pending = null;
  for (const finish of [...checks.values()]) finish(false);
}
function finish(type) {
  send({type});
  invalidate();
  closed = true;
  postUI({type:'closed'});
  ui.close(); window.close();
}

function start(question, byHand = false) {
  if (!root || task || !question.trim()) return;
  task = new Task(question, root);
  task.workspace = new Workspace(root);
  setTransfer(task.prompt,'prompt');
  if (byHand) return takeover('请复制下方问题和工具说明，在当前 ' + site + ' 对话中发送。', '');
  delivery='sending';
  status('busy');
  send({type:'progress',text:'正在发送需求'});
  send({type:'send', task:task.id, text:transfer, transferId, draft:question});
  show('connected', '正在等待 AI 回复。');
}
function checkBinding(active, options = {}) {
  if (!active || task !== active || closed) throw fatal('本次任务已失效。');
  if (options.local) return;
  const key = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => checks.get(key)?.(false), 5000);
    checks.set(key, ok => {
      clearTimeout(timer);
      checks.delete(key);
      if (ok && task === active) resolve();
      else reject(fatal('无法核实当前会话，请重新连接。'));
    });
    send({type:'check', seq:key, task:active.id});
  });
}
function ask(active, proposal) {
  if (active !== task || pending) throw fatal('当前审批已失效。');
  const signature = JSON.stringify([proposal.tool, proposal.path, proposal.after]);
  if (active.denied.has(signature)) throw Error('用户已拒绝该修改。');
  return new Promise((resolve, reject) => {
    pending = {proposal, resolve, reject, active, signature};
    status(manual ? 'manual' : 'approval', '待审批 · ' + proposal.path);
    show('approval', '', {proposal});
    focus(true);
  });
}
async function decide(yes) {
  const item = pending;
  if (!item || item.active !== task || reviewing) return;
  reviewing = true;
  show('approval', '', {proposal:item.proposal, busy:true});
  try {
    // Request permission in the click handler while transient activation is available.
    if (yes) await requestWrite(root);
    if (pending !== item) return;
    if (!yes) task.denied.add(item.signature);
    item.resolve(yes);
  } catch (e) {
    item.reject(fatal(ioError(e).message));
  } finally {
    if (item === pending) {
      pending = null;
      reviewing = false;
    }
  }
}
function setTransfer(text,kind) {
  transfer=text;transferKind=kind;transferId++;delivery='ready';
}
function announceTransfer() {
  if(task&&transfer)send({type:'manual-transfer',task:task.id,text:transfer,transferId,kind:transferKind,delivery});
}
function takeover(reason, requestDraft = latestUI?.requestDraft ?? document.getElementById('request')?.value) {
  paused = false;
  manual = true;
  manualReason = reason;
  if(delivery==='sending')delivery='blocked';
  if(delivery==='submitted')delivery='unknown';
  status('manual', '手动接管');
  announceTransfer();
  if (!pending) show('manual', reason, {busy:task?.running, requestDraft});
  focus(true);
}

function sendResult() {
  if(!manual||!task||task.running||pending||transferKind!=='result'||!['ready','blocked'].includes(delivery))return;
  manual=false;delivery='sending';
  status('busy');
  show('connected','正在将本地工具结果回传给 '+site+'。');
  send({type:'progress',text:'正在回传结果'});
  send({type:'send',task:task.id,text:transfer,transferId,continuation:true,summary:'手动处理的本地工具结果'});
}

async function receive(raw, fromManual = false, continueAutomatically = false) {
  const active = task;
  if (!active || active.running || manual !== fromManual) {
    if(fromManual&&!pending)show('manual',active?.running?'正在处理上一条请求，请等待。':'当前任务状态已变化，请重新连接后开始任务。',{requestDraft:raw,busy:!!active?.running});
    return;
  }
  active.running = true;
  if(fromManual)show('manual','正在校验并执行本地请求…',{requestDraft:raw,busy:true});
  try {
    const req = await active.parse(raw);
    if (active !== task) return;
    if (!req) {
      if (fromManual) throw Error('请粘贴 AI 发出的完整本地工具请求。');
      invalidate();
      status('connected');
      show('connected');
      return;
    }
    const summary = labels[req.tool] + ' · ' + req.args.path;
    send({type:'progress',text:'正在'+summary});
    if (!manual) send({type:'fold',summary});
    let result, error;
    try {
      result = await active.workspace.run(req.tool, req.args, {
        approve:proposal => ask(active, proposal),
        guard:options => checkBinding(active, options)
      });
    } catch (e) {
      if (e.fatal) throw e;
      error = e.message;
    }
    if (active !== task) return;
    const detail = error ? '失败 · ' + error : result.rejected ? '已拒绝' : '已完成';
    logs = [...logs.slice(-79), summary + ' · ' + detail];
    setTransfer(active.result(req, result, error),'result');
    if (manual) {
      active.running=false;
      status('manual');
      announceTransfer();
      show('manual', [manualReason?'上次暂停原因：'+manualReason:'','本地工具'+(error?'返回错误':'处理完成')+'，结果尚未发送给 '+site+'。'].filter(Boolean).join('\n'),{requestDraft:''});
      if(continueAutomatically)sendResult();
    } else {
      delivery='sending';
      status('busy');
      show('connected');
      send({type:'progress',text:'正在回传结果'});
      send({type:'send', task:active.id, text:transfer, transferId, summary:summary + ' · ' + detail});
      if (req.tool.startsWith('local_create') || ['local_edit','local_office_edit'].includes(req.tool)) minimize();
    }
  } catch (e) {
    if (active !== task) return;
    if (e.fatal) {
      invalidate();
      root = null;
      status('opening', e.message);
      show('error', e.message);
      focus();
    } else {
      active.running = false;
      takeover(e.message);
    }
  } finally {
    active.running = false;
  }
}

function chooseAgain() {
  invalidate();
  selected = root = null;
  logs = [];
  status('opening');
  show('pick');
  focus();
}
const actions = {
  async pick(kind) {
    if(ownerPicking || closed || screen!=='pick')return;
    ownerPicking=true;
    show('pick','',{selectionStage:'picker',selectionNotice:'等待浏览器完成选择。取消后可以重试。'});
    const expected=uiRevision;
    diagnostics.record('owner-picker',{status:'pending',kind,revision:expected});
    try {
      if (!window.isSecureContext || typeof window[kind === 'directory' ? 'showDirectoryPicker' : 'showOpenFilePicker'] !== 'function') {
        throw Error('当前浏览器没有提供所需的本地文件选择能力。');
      }
      const picked = kind === 'directory' ? await window.showDirectoryPicker({mode:'read'}) :
        (await window.showOpenFilePicker({multiple:false}))[0];
      if(closed || screen!=='pick' || uiRevision!==expected) {
        diagnostics.record('owner-picker',{status:'stale',kind,revision:uiRevision,expectedRevision:expected});return;
      }
      validateSelection(picked);
      selected = picked;
      diagnostics.record('owner-picker',{status:'accepted',kind,revision:uiRevision});
      show('confirm');
    } catch (e) {
      diagnostics.record('owner-picker',{status:e.name==='AbortError'?'cancelled':'error',kind,errorName:errorName(e),revision:uiRevision});
      if(!closed && screen==='pick' && uiRevision===expected)show('pick',e.name==='AbortError'
        ? '文件选择未完成，尚未建立连接。请重新选择文件或文件夹。' : ioError(e).message);
    } finally {ownerPicking=false;}
  },
  confirm() {
    if (!selected) return;
    root = selected;
    selected = null;
    const question = draft;
    draft = '';
    if (question.trim()) start(question);
    else if (!composerKnown) {
      takeover('未能识别 ' + site + ' 输入框，请在这里填写本地需求。');
      if(!returnAfterGrant)return;
    }
    else {
      status('connected');
      show('connected');
    }
    if(returnAfterGrant) {
      returnAfterGrant=false;
      returnToChat().catch(()=>{if(!closed)show(screen,'本地授权已确认，但无法返回原对话。请手动切回原聊天标签页。');});
    } else minimize();
  },
  chooseAgain,
  cancel:() => finish('cancel'),
  disconnect:() => finish('disconnect'),
  approve:() => decide(true),
  reject:() => decide(false),
  showManual:() => send({type:'manual-request'}),
  resume:() => send({type:'resume-request'}),
  manual:raw => task ? receive(raw, true, true) : start(raw, true),
  manualOnly:raw => task ? receive(raw, true) : start(raw, true),
  sendResult,
  async returnHarness() {
    try {
      const tab = await chrome.tabs.update(Number(params.get('tab')), {active:true});
      await chrome.windows.update(tab.windowId, {focused:true});
      if (!side) window.close();
    } catch {
      show('disconnected', '原页面已经关闭，请重新打开 AI 网页并连接。');
    }
  },
  back() {
    if (!root) return chooseAgain();
    minimize();
  }
};

port.onDisconnect.addListener(() => {
  // Read lastError before leaving this callback to avoid an unchecked runtime error.
  const failed = !!chrome.runtime.lastError;
  if (closed) return;
  closed = true;
  invalidate();
  root = selected = null;
  logs = [];
  show('disconnected', failed
    ? '无法建立与 ' + site + ' 的连接。请回到原页面刷新，再点“连接本地”重试。'
    : '与 ' + site + ' 的连接已断开，授权及待审批操作已失效。请回到原页面重新连接。');
  focus();
  if(side)setTimeout(()=>window.close(),500);
});

addEventListener('pagehide',()=>{
  if(closed)return;
  closed=true;invalidate();root=selected=null;
  postUI({type:'closed'});
});
port.onMessage.addListener(msg => {
  switch (msg.type) {
    case 'init':
      site = msg.site || 'AI 网页';
      draft = msg.draft;
      composerKnown = msg.composerKnown;
      pageDiagnostics = msg.diagnostics || {};
      show('pick', !composerKnown ? '未识别到输入框，连接后可手动复制问题和结果。' : !side ? '当前浏览器未能启用原生侧栏，使用普通扩展标签页。选择后会返回聊天，审批时切回本页。' : '');
      break;
    case 'diagnostic':
      diagnostics.record('adapter',msg.trace);
      if(latestUI){latestUI.support=diagnostics.snapshot();publish();}
      break;
    case 'reveal': ownerCollapsed=false;send({type:'visibility',collapsed:false});chrome.tabs.getCurrent().then(tab=>tab&&chrome.tabs.update(tab.id,{active:true})); break;
    case 'focus': focus(['approval','manual'].includes(screen)); break;
    case 'replace': chooseAgain(); break;
    case 'start': start(msg.draft); break;
    case 'reply': if (task?.id === msg.task) receive(msg.raw); break;
    case 'checked': checks.get(msg.seq)?.(msg.ok); break;
    case 'manual': takeover(msg.reason); break;
    case 'delivery':
      if(!task||task.id!==msg.task||transferId!==msg.transferId||!['submitted','sent','blocked','unknown'].includes(msg.status))break;
      if(['submitted','unknown','sent'].includes(delivery)&&msg.status==='blocked')break;
      delivery=msg.status;
      diagnostics.record('delivery',{status:delivery});
      if(delivery==='sent'&&!manual)show('connected','已发送'+(transferKind==='result'?'工具结果':'需求')+'，正在等待 AI 回复。');
      else if(manual&&!pending)show('manual',delivery==='submitted'||delivery==='unknown'
        ?'已尝试发送，但尚未确认是否送达。请核对 '+site+' 对话，扩展不会自动重发。':manualReason,
        {requestDraft:latestUI?.requestDraft,busy:!!task.running});
      break;
    case 'pause':
      invalidate();
      paused = true;
      status('paused');
      show('connected', '本次任务已停止。可恢复自动模式开始新任务，或打开手动接管填写新的需求。');
      break;
    case 'resume':
      if (!root) {
        chooseAgain();
        break;
      }
      invalidate();
      status('connected');
      show('connected');
      minimize();
      break;
  }
});
