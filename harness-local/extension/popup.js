import {render} from './view.js';
import {Workspace, validateSelection} from './workspace.js';
import {requestWrite, fatal, ioError, waitForRead} from './files.js';
import {Task} from './protocol.js';
import {diagnostics} from './diagnostics.js';

const params = new URLSearchParams(location.hash.slice(1));
const port = chrome.tabs.connect(Number(params.get('tab')), {
  name:params.get('key'), ...(params.has('doc') ? {documentId:params.get('doc')} : {frameId:0})
});
const labels = {
  local_overview:'目录概览',local_read_many:'批量读取',
  local_read:'读取', local_search:'搜索', local_list:'查看目录', local_edit:'修改',
  local_create_file:'新建文件', local_create_directory:'新建文件夹',
  local_office_read:'读取办公文件', local_office_edit:'修改办公文件'
};
let selected, root, task, pending, draft = '', screen, transfer = '', manual = false;
let transferId=0, transferKind='', delivery='ready';
let logs = [], closed = false, seq = 0, reviewing = false, composerKnown = true, paused = false;
let pageDiagnostics = {}, site = 'AI 网页', manualReason = '', ownerPicking = false, returnAfterGrant=false, returnAfterApproval=null;
const checks = new Map();
const side = params.get('surface') === 'owner';
const ui = new BroadcastChannel('workspace-ui-'+params.get('key'));
let latestUI, uiRevision=0, ownerCollapsed=false;
const errorName = error => ['AbortError','DataCloneError','SecurityError','NotAllowedError','NotFoundError','TypeError'].includes(error?.name) ? error.name : 'Error';
function postUI(message) {
  let delivered=false;
  try {ui.postMessage(message);delivered=true;}
  catch(e) {diagnostics.record('owner-broadcast',{status:'error',errorName:errorName(e),revision:uiRevision});}
  // The page drawer receives serializable UI data only. Native handles never
  // cross this port into the host document, including approval handles.
  if(!Object.hasOwn(message,'handle')) {
    try {port.postMessage({type:'ui',message});delivered=true;}
    catch(e) {diagnostics.record('owner-broadcast',{status:'error',errorName:errorName(e),revision:uiRevision});}
  }
  return delivered;
}
function publish() {
  if(!latestUI)return;
  latestUI.support=diagnostics.snapshot();
  postUI({type:'state',state:latestUI,revision:uiRevision});
  // Keep the old extension-only view usable without exposing its handle to the drawer.
  if(screen==='approval' && root && !postUI({type:'approval-handle',handle:root,revision:uiRevision})) {
    postUI({type:'handle-unavailable',revision:uiRevision});
  }
}
function receipt(msg,status,message='') {
  postUI({type:'action-result',operationId:msg.operationId,action:msg.action||msg.type,status,message,revision:uiRevision});
}
const remoteActions=new Set(['confirm','chooseAgain','cancel','disconnect','approve','reject','showManual','resume','manual','manualOnly','sendResult','waitReply','returnHarness','back']);
function sameApproval(item,revision) {
  return !closed && screen==='approval' && pending===item && item?.active===task && uiRevision===revision && !reviewing;
}
async function preparePicker(kind,revision) {
  if(closed||screen!=='pick'||ownerPicking||revision!==uiRevision||!['file','directory'].includes(kind))return false;
  returnAfterGrant=true;
  show('pick','请点击“'+(kind==='directory'?'选择并连接文件夹':'选择并连接文件')+'”。选好后自动连接，并返回原对话继续。',
    {selectionKind:kind,selectionNotice:'此页只用于浏览器文件授权；后续操作继续在原对话右侧完成。'});
  const prepared=uiRevision;
  await focusOwner();
  if(closed)return false;
  if(screen==='pick'&&uiRevision===prepared)document.querySelector('[data-action="pick-'+kind+'"]')?.focus?.();
  return true;
}
async function focusApproval(item,revision) {
  if(!sameApproval(item,revision))return false;
  returnAfterApproval=item;
  await focusOwner();
  if(closed||pending!==item||item.active!==task)return false;
  document.querySelector('[data-action="approve"]')?.focus?.();
  return true;
}
async function remoteApprove(msg) {
  const item=pending,expected=uiRevision,scope=root;
  if(!sameApproval(item,expected)){receipt(msg,'stale','审批已变化，本次操作未执行。');return;}
  let permission;
  try {permission=await waitForRead(scope.queryPermission({mode:'readwrite'}));}
  catch {permission='prompt';}
  if(root!==scope||!sameApproval(item,expected)){receipt(msg,'stale','审批已变化，本次操作未执行。');return;}
  if(permission!=='granted') {
    item.requiresWriteGrant=true;
    show('approval','请在授权页查看差异，再点击批准以授予写入权限。',{proposal:item.proposal,requiresWriteGrant:true});
    const focused=await focusApproval(item,uiRevision);
    receipt(msg,focused?'accepted':'stale',focused?'请在授权页再次点击批准。':'审批已变化，本次操作未执行。');return;
  }
  item.requiresWriteGrant=false;
  await decide(true,true);
  receipt(msg,'accepted');
}
async function handleUI(msg) {
  if(!msg||typeof msg!=='object')return;
  if(msg.type==='hello') {
    if(closed){postUI({type:'closed'});return;}
    ownerCollapsed=false;publish();send({type:'visibility',collapsed:false,...(Number.isSafeInteger(msg.visibilityId)?{visibilityId:msg.visibilityId}:{})});return;
  }
  if(msg.type==='bye'){ownerCollapsed=true;send({type:'visibility',collapsed:true,...(Number.isSafeInteger(msg.visibilityId)?{visibilityId:msg.visibilityId}:{})});return;}
  if(!['action','draft','open-picker','focus-approval','open-owner'].includes(msg.type)) {
    if(msg.type==='picked')receipt(msg,'error','请在授权页点击选择文件或文件夹。');return;
  }
  if(closed||msg.revision!==uiRevision) {
    diagnostics.record('owner-receive',{status:'stale',revision:uiRevision,expectedRevision:msg.revision});
    if(msg.type!=='draft')receipt(msg,'stale','界面已变化，本次操作未执行。请查看当前界面后重新操作。');return;
  }
  if(msg.type==='draft') {
    if(screen==='manual'&&typeof msg.value==='string'&&msg.value.length<=3*1024*1024)latestUI.requestDraft=msg.value;
    return;
  }
  try {
    if(msg.type==='open-picker') {
      const accepted=await preparePicker(msg.kind,msg.revision);
      receipt(msg,accepted?'accepted':'stale',accepted?'请在授权页点击选择按钮。':'选择界面已变化，请重新操作。');return;
    }
    if(msg.type==='open-owner'){await focusOwner();receipt(msg,'accepted');return;}
    if(msg.type==='focus-approval') {
      const accepted=await focusApproval(pending,msg.revision);
      receipt(msg,accepted?'accepted':'stale',accepted?'请在授权页查看差异并批准。':'审批已变化，本次操作未执行。');return;
    }
    if(!remoteActions.has(msg.action)) {receipt(msg,'error','此操作不可从抽屉执行，请在授权页继续。');return;}
    if(['approve','reject'].includes(msg.action)&&!sameApproval(pending,msg.revision)) {
      receipt(msg,'stale','审批已变化，本次操作未执行。');return;
    }
    if(msg.action==='approve'){await remoteApprove(msg);return;}
    if(msg.action==='confirm'&&(screen!=='confirm'||!selected)) {receipt(msg,'stale','访问范围已变化，请重新确认。');return;}
    if(['manual','manualOnly','sendResult','waitReply'].includes(msg.action)&&screen!=='manual') {receipt(msg,'stale','当前任务已变化，请查看抽屉后重新操作。');return;}
    Promise.resolve(actions[msg.action](msg.value)).catch(e=>{
      diagnostics.record('owner-action',{status:'error',errorName:errorName(e),revision:uiRevision});
      const message='授权页未能完成操作，请查看当前状态后重试。';
      if(!closed)show(screen||'pick',message,{proposal:latestUI?.proposal,busy:latestUI?.busy,requestDraft:latestUI?.requestDraft});
      receipt(msg,'error',message);
    });
    receipt(msg,'accepted');
  } catch(e) {
    diagnostics.record('owner-action',{status:'error',errorName:errorName(e),revision:uiRevision});
    receipt(msg,'error','未能打开授权页或完成操作，请查看当前状态后重试。');
  }
}
ui.onmessage=event=>{handleUI(event.data);};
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
      preparePicker(selection?.kind,selection?.revision).then(focused=>respond({focused,stale:!focused}),()=>respond({focused:false}));return true;
    }
    focusOwner().then(()=>respond({focused:!closed}),()=>respond({focused:false}));return true;
  }
  if(message?.type!=='locate-workspace')return;
  chrome.windows.getCurrent().then(
    window => respond({type:'workspace',windowId:window.id,chatTabId:Number(params.get('tab')),documentId:params.get('doc')||undefined,key:params.get('key')}),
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
  latestUI={screen, message, logs, draft, connectOnPick:side&&returnAfterGrant, name:handle?.name, kind:handle?.kind, transfer,
    transferKind,delivery,canSendResult:!!task&&!task.running&&!pending&&transferKind==='result'&&['ready','blocked'].includes(delivery),
    needsQuestion:!task, diagnostics:pageDiagnostics, paused, site, requiresWriteGrant:screen==='approval'&&pending?.requiresWriteGrant!==false, support:diagnostics.snapshot(), ...extra};
  uiRevision++;
  render(latestUI, actions); publish();
  if(side){
    const note=document.createElement('p');note.className='subtle';note.textContent='此标签页维持本地连接，可留在后台。请保持此页打开。';
    document.getElementById('workspace').append(note);
  }
  {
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
  returnAfterApproval=null;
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

async function start(question, byHand = false) {
  if (!root || task || !question.trim()) return;
  task = new Task(question, root);
  task.workspace = new Workspace(root);
  if (byHand) {setTransfer(task.prompt,'prompt');return takeover('请复制下方问题和工具说明，在当前 ' + site + ' 对话中发送。', '');}
  const active=task;
  if(typeof active.setContext==='function') {
    active.running=true;active.preparing=true;
    status('busy');show('connected','正在本地准备目录概览和相关资料…');
    send({type:'prepare',task:active.id,draft:question});
    try {
      const results=[];
      const prepare=async(tool,args,id)=>{
        const req=await active.parse(JSON.stringify({version:1,taskId:active.id,requestId:id,tool,args}));
        send({type:'progress',text:tool==='local_overview'?'正在本地建立目录概览':'正在预读相关文件'});
        let result,error;
        try {
          result=await active.workspace.run(tool,args,{approve:()=>{throw Error('准备阶段只允许读取。');},guard:options=>checkBinding(active,options)});
        } catch(failure) {if(failure.fatal)throw failure;error=failure.message;}
        results.push(active.result(req,result,error));
        logs=[...logs.slice(-79),labels[tool]+' · '+(args.path||args.paths.join('、'))+' · '+(error?'未读取': '已完成')];
        return result;
      };
      if(root.kind==='directory') {
        const overview=await prepare('local_overview',{path:'.'},'ctx-1');
        const candidates=question.match(/[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+/gu)||[];
        const named=candidates.filter(path=>/\.[a-z0-9]+$/i.test(path));
        const known=(overview?.entries||[]).filter(entry=>entry.kind==='file'&&question.includes(entry.path)).map(entry=>entry.path);
        const paths=[...new Set(known.length?known:named.length?named:overview?.suggestedReads||[])].slice(0,3);
        if(paths.length)await prepare('local_read_many',{paths},'ctx-2');
      } else await prepare(/\.(?:docx|xlsx|pptx)$/i.test(root.name)?'local_office_read':'local_read',{path:root.name},'ctx-1');
      await checkBinding(active);
      if(active!==task)return;
      active.setContext(results);
    } catch(error) {
      if(active!==task||closed)return;
      invalidate();
      if(error.fatal&&!error.preparation){root=null;status('opening');show('error',error.message);}
      else {status('connected');show('connected','本地准备已停止，尚未发送资料。请核对原输入框后重新提问。');}
      return;
    } finally {active.running=false;active.preparing=false;}
  }
  if(active!==task||closed)return;
  setTransfer(active.prompt,'prompt');
  delivery='sending';
  status('busy');
  send({type:'progress',text:'正在发送需求'});
  send({type:'send', task:task.id, text:transfer, transferId, draft:question});
  show('connected', '正在等待 AI 回复。');
}
async function checkBinding(active, options = {}) {
  if (!active || task !== active || closed) throw fatal('本次任务已失效。');
  if (options.local) return;
  // A background tab can miss one check. Retry only an unanswered probe,
  // never an explicit denial, a file operation or a chat submission.
  for (const wait of [5000, 10000]) {
    const key = ++seq;
    const ok = await new Promise(resolve => {
      const timer = setTimeout(() => checks.get(key)?.(null), wait);
      checks.set(key, response => {
        clearTimeout(timer);
        checks.delete(key);
        resolve(response);
      });
      try { send({type:'check', seq:key, task:active.id,...(active.preparing?{phase:'prepare'}:{})}); }
      catch { checks.get(key)?.(false); }
    });
    if (task !== active || closed) throw fatal('本次任务已失效。');
    if (ok === true) return;
    if (ok !== null) break;
    diagnostics.record('check',{status:'timeout',elapsedMs:wait});
  }
  throw Object.assign(fatal('无法核实当前会话或原需求草稿。'),{preparation:!!active.preparing});
}
async function ask(active, proposal) {
  if (active !== task || pending) throw fatal('当前审批已失效。');
  const signature = JSON.stringify([proposal.tool, proposal.path, proposal.after]);
  if (active.denied.has(signature)) throw Error('用户已拒绝该修改。');
  const scope=root;let permission;
  try {permission=await waitForRead(scope.queryPermission({mode:'readwrite'}));}
  catch {permission='prompt';}
  if(closed||active!==task||pending||root!==scope)throw fatal('当前审批已失效。');
  return new Promise((resolve, reject) => {
    pending = {proposal, resolve, reject, active, signature,requiresWriteGrant:permission!=='granted'};
    status(manual ? 'manual' : 'approval', '待审批 · ' + proposal.path);
    show('approval', '', {proposal});
    focus(true);
  });
}
async function decide(yes,remote=false) {
  const item = pending;
  if (closed || screen!=='approval' || !item || item.active !== task || reviewing) return;
  reviewing = true;
  show('approval', '', {proposal:item.proposal, busy:true});
  try {
    // Request permission in the click handler while transient activation is available.
    if (yes&&!remote) await requestWrite(root);
    if (closed || pending !== item || item.active!==task) return;
    if(yes)item.requiresWriteGrant=false;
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
function takeover(reason, requestDraft = latestUI?.requestDraft ?? document.getElementById('request')?.value, canWait = false) {
  paused = false;
  manual = true;
  manualReason = reason;
  if(delivery==='sending')delivery='blocked';
  if(delivery==='submitted')delivery='unknown';
  status('manual', '手动接管');
  announceTransfer();
  if (!pending) show('manual', reason, {busy:task?.running, requestDraft, canWait});
  focus(true);
}

function waitReply() {
  if (!manual || !task || task.running || pending || !latestUI?.canWait || delivery !== 'sent') return;
  manual=false;
  manualReason='';
  status('busy');
  show('connected','正在继续等待本轮回复，未重新发送消息。');
  send({type:'wait-reply',task:task.id,transferId});
}

function sendResult() {
  if(!manual||!task||task.running||pending||transferKind!=='result'||!['ready','blocked'].includes(delivery))return;
  manual=false;delivery='sending';
  status('busy');
  show('connected','正在将本地工具结果回传给 '+site+'。');
  send({type:'progress',text:'正在回传结果'});
  send({type:'send',task:task.id,text:transfer,transferId,continuation:true,summary:'手动处理的本地工具结果'});
}

function correctRoute(id) {
  if(!task||task.id!==id||task.running||manual||pending)return;
  try {
    setTransfer(task.correction(),'result');delivery='sending';
    diagnostics.record('delivery',{status:'correcting'});
    logs=[...logs.slice(-79),'已识别 Harness 云端工具误用，正在纠正调用通道'];
    status('busy');show('connected','已停止当前网页生成，正在引导 AI 使用已有本地资料。');
    send({type:'progress',text:'正在纠正本地调用通道'});
    send({type:'send',task:task.id,text:transfer,transferId,summary:'本地调用通道纠正'});
  } catch(error) {takeover(error.message);}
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
    const summary = labels[req.tool] + ' · ' + (req.args.path||req.args.paths?.join('、'));
    send({type:'progress',text:'正在'+summary});
    if (!manual) {
      send({type:'fold',summary});
      show('connected', '正在' + summary);
    }
    let result, error;
    try {
      result = await active.workspace.run(req.tool, req.args, {
        cached:active.cached?.(req),
        approve:proposal => ask(active, proposal),
        guard:options => checkBinding(active, options)
      });
    } catch (e) {
      if (e.fatal) throw e;
      error = e.message;
    }
    if (active !== task) return;
    setTransfer(active.result(req, result, error),'result');
    const detail = error ? '失败 · ' + error : result.rejected ? '已拒绝' : result.cached ? '已复用' : '已完成';
    logs = [...logs.slice(-79), summary + ' · ' + detail];
    if (active.finishReason) {
      const response = JSON.parse(transfer);
      logs = [...logs.slice(-79), [response.error, active.finishReason].filter(Boolean).join(' ')];
    }
    if (manual) {
      active.running=false;
      status('manual');
      announceTransfer();
      show('manual', [manualReason?'上次暂停原因：'+manualReason:'','本地工具'+(error?'返回错误':'处理完成')+'，结果尚未发送给 '+site+'。'].filter(Boolean).join('\n'),{requestDraft:''});
      if(continueAutomatically)sendResult();
    } else {
      delivery='sending';
      status('busy');
      show('connected','正在回传本地工具结果。');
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
    } else if (!fromManual && e.code === 'request-json') {
      try {
        setTransfer(active.formatCorrection(),'result');delivery='sending';
        diagnostics.record('delivery',{status:'correcting'});
        logs=[...logs.slice(-79),'网页工具 JSON 提取后无法解析，正在请求用代码块重新输出；尚未执行文件操作'];
        status('busy');show('connected','正在请 AI 修正工具 JSON 格式。');
        send({type:'progress',text:'正在纠正工具 JSON 格式'});
        send({type:'send',task:active.id,text:transfer,transferId,summary:'工具 JSON 格式纠正'});
      } catch(error) {active.running=false;takeover(error.message);}
    } else {
      active.running = false;
      takeover(e.message);
    }
  } finally {
    active.running = false;
    if(returnAfterApproval?.active===active&&!pending) {
      returnAfterApproval=null;
      if(!closed&&task===active)await returnToChat().catch(()=>{
        if(!closed&&task===active)show(screen,'本地操作已处理，请手动切回原聊天标签页。',{requestDraft:latestUI?.requestDraft});
      });
    }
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
      // The owner button explicitly says "select and connect", next to the
      // scope/sharing notice. Only this trusted click can open the system
      // picker; remote focus/selection intent alone never establishes a grant.
      if (side && returnAfterGrant) { actions.confirm(); return; }
      show('confirm');
      if(returnAfterGrant) await returnToChat().catch(()=>{
        if(!closed&&screen==='confirm')show('confirm','文件已选好，但无法自动返回原对话。请手动切回原聊天标签页，在右侧确认访问范围。');
      });
    } catch (e) {
      diagnostics.record('owner-picker',{status:e.name==='AbortError'?'cancelled':'error',kind,errorName:errorName(e),revision:uiRevision});
      if(!closed && screen==='pick' && uiRevision===expected) {
        show('pick',e.name==='AbortError'
          ? '文件选择未完成，尚未建立连接。请重新选择文件或文件夹。' : ioError(e).message);
        if(returnAfterGrant)await returnToChat().catch(()=>{});
      }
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
  waitReply,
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
      show('pick', !composerKnown ? '未识别到输入框，连接后可手动复制问题和结果。' : '');
      break;
    case 'diagnostic':
      diagnostics.record('adapter',msg.trace);
      if(latestUI){latestUI.support=diagnostics.snapshot();publish();}
      break;
    case 'ui-action': handleUI(msg.message); break;
    case 'reveal': handleUI({type:'hello'}); break;
    case 'focus': focus(['approval','manual'].includes(screen)); break;
    case 'replace': chooseAgain(); break;
    case 'start': start(msg.draft); break;
    case 'reply': if (task?.id === msg.task) receive(msg.raw); break;
    case 'misroute': correctRoute(msg.task); break;
    case 'checked': checks.get(msg.seq)?.(msg.ok === true); break;
    case 'manual': {
      const canWait = !!task && !task.running && !pending && msg.task === task.id &&
        msg.waitFor === transferId && delivery === 'sent';
      if (canWait) diagnostics.record('delivery',{status:'timeout'});
      takeover(msg.reason,undefined,canWait);
      break;
    }
    case 'delivery':
      if(!task||task.id!==msg.task||transferId!==msg.transferId||!['submitted','sent','blocked','unknown'].includes(msg.status))break;
      if(['submitted','unknown','sent'].includes(delivery)&&msg.status==='blocked')break;
      delivery=msg.status;
      diagnostics.record('delivery',{status:delivery});
      if(delivery==='sent'&&!manual)show('connected',task.finishReason
        ? task.finishReason + ' 已请 AI 根据现有资料回答，并说明未完成的部分。'
        : '已发送'+(transferKind==='result'?'工具结果':'需求')+'，正在等待 AI 回复。');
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
