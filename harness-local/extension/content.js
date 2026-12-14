(() => {
  'use strict';
  const adapter = globalThis.HarnessAdapter;
  const inScope = () => WorkspaceSite.allowed(location.href);
  if (!inScope()) return;

  let link = null, state = 'idle', notice = '', bypass = false;
  let stopped = false, position=null, dragging=null, dragged=false, staleDrawer=null;
  let inspectedDraft = '', recoveringDraft = false, userEditedDraft = false;
  for (const type of ['beforeinput','input']) document.addEventListener(type, event => {
    if (event.isTrusted && !link && !recoveringDraft && event.target === adapter.composer()) userEditedDraft = true;
  },true);
  const fingerprint = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    byte => byte.toString(16).padStart(2,'0')).join('');
  async function rememberSent(text) {
    const wire = adapter.wireText(text), frame = wire.match(/^(`{3,})text\n([\s\S]*)\n\1$/);
    for (const raw of new Set([text, wire, ...(frame ? [frame[2]] : [])])) {
      try { await chrome.runtime.sendMessage({type:'remember-sent-draft',fingerprint:await fingerprint(raw)}); }
      catch { /* Draft cleanup must never change delivery or execution state. */ }
    }
  }
  async function recoverSentDraft() {
    if (link || stopped || recoveringDraft || userEditedDraft || !inScope()) return;
    const text = adapter.read();
    if (!text || text === inspectedDraft || !(text.startsWith('这是本地工作区任务。') ||
        text.startsWith('{"version":1,"taskId":') || text.startsWith('{"localWorkspaceTask":') || /^`{3,}text\n/.test(text))) return;
    inspectedDraft = text;
    const href = location.href;
    recoveringDraft = true;
    try {
      const result = await chrome.runtime.sendMessage({type:'check-sent-draft',fingerprint:await fingerprint(text)});
      if (result?.known) await adapter.restoreDraft(text, adapter.originalQuestion(text),
        () => !link && !stopped && !userEditedDraft && inScope() && location.href === href);
    } catch { /* Preserve an unrecognized or unavailable draft. */ }
    finally { recoveringDraft = false; }
  }
  const host = document.createElement('div');
  const shadow = host.attachShadow({mode:'closed'});
  const style = document.createElement('style');
  style.textContent = [
    ':host{all:initial;position:fixed!important;z-index:2147483646!important;font:13px/1.5 system-ui,sans-serif!important;color:#233b3a!important}',
    'button{font:inherit;color:inherit;cursor:pointer;background:white;border:0;text-align:left;padding:7px 12px;border-radius:9px}',
    'button:hover,button:focus-visible{background:#ecf7f4;color:#116453}',
    '.chip,section{border:1px solid #d6e2e0;box-shadow:0 3px 14px #12302a14;background:#fff}',
    '.chip{display:flex;align-items:center;gap:7px;max-width:min(70vw,360px);border-radius:22px;padding:5px 11px}',
    '.chip span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.chip:before{content:"";width:7px;height:7px;background:#90a49f;border-radius:100%;flex:none}',
    '.active:before{background:#169976} .warn:before{background:#bf791c}',
    'section{position:absolute;right:0;bottom:40px;width:min(310px,80vw);max-height:45vh;overflow:auto;border-radius:14px;padding:9px}',
    'section button{width:100%} p{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 12px;color:#546663}',
    '.ball{width:52px;height:52px;border-radius:50%;justify-content:center;padding:0;touch-action:none;cursor:grab;font-size:22px}.ball:before{position:absolute;right:1px;bottom:3px;border:3px solid white;width:9px;height:9px}.ball span{display:none}.step{position:absolute;bottom:62px;right:0;max-width:min(270px,80vw);width:max-content;max-height:4.5em;overflow:hidden;padding:8px 12px;border-radius:12px;background:#163c38;color:white;box-shadow:0 4px 18px #1233;overflow-wrap:anywhere;pointer-events:none}.ball.warn{box-shadow:0 0 0 3px #f6c77788}.ball.active{background:#e4f7f1}',
    '.warn{color:#855717} [hidden]{display:none!important}'
  ].join('');
  const chip = document.createElement('button');
  chip.type = 'button';
  const label = document.createElement('span');
  chip.append(label, document.createTextNode('⌄'));
  const step=document.createElement('div');step.className='step';step.setAttribute('role','status');step.setAttribute('aria-live','polite');step.hidden=true;
  const panel = document.createElement('section');
  panel.hidden = true;
  shadow.append(style, chip, step, panel);

  function place() {
    if (!document.body || stopped) return;
    if (!host.isConnected) document.body.append(host);
    if(position){
      const bounds=host.getBoundingClientRect();
      const width=bounds.width||52,height=bounds.height||52;
      const coords={x:Math.max(8,Math.min(innerWidth-width-8,position.x)),y:Math.max(64,Math.min(innerHeight-height-8,position.y))};
      host.style.setProperty('left',coords.x+'px','important');host.style.setProperty('top',coords.y+'px','important');host.style.setProperty('right','auto','important');host.style.setProperty('bottom','auto','important');
      step.style.top=position.y<140?'62px':'auto';step.style.bottom=position.y<140?'auto':'62px';
      step.style.right=position.x<innerWidth/2?'auto':'0';step.style.left=position.x<innerWidth/2?'0':'auto';
      panel.style.right=position.x<innerWidth/2?'auto':'0';panel.style.left=position.x<innerWidth/2?'0':'auto';
      return;
    }
    step.style.right='0';step.style.left='auto';step.style.top='auto';step.style.bottom='62px';
    panel.style.left='auto';panel.style.right='0';
    const rect = adapter.composer()?.getBoundingClientRect();
    const near = rect && rect.width && rect.top > 60 && rect.top < innerHeight;
    const right = near ? Math.max(12, Math.min(innerWidth - 344, innerWidth - rect.right)) : 18;
    const bottom = near ? innerHeight - rect.top + 8 : 22;
    host.style.setProperty('right', right + 'px', 'important');
    host.style.setProperty('bottom', bottom + 'px', 'important');
    panel.style.bottom = near && rect.top < 320 ? 'auto' : '40px';
    panel.style.top = near && rect.top < 320 ? '40px' : 'auto';
  }
  function action(title, fn) {
    const b = document.createElement('button');
    b.textContent = title;
    b.addEventListener('click', event => {
      if (!event.isTrusted) return;
      panel.hidden = true;
      fn();
    });
    panel.append(b);
  }
  function detail(text) {
    const p = document.createElement('p');
    p.textContent = text;
    panel.append(p);
  }
  function paint() {
    const name = link?.name;
    const problem = notice || state === 'paused' || state === 'manual';
    const status = {opening:'等待授权', busy:'处理中', approval:'请审批', paused:'已暂停', manual:'手动接管'};
    chip.className = 'chip ' + (problem ? 'warn' : name ? 'active' : '');
    label.textContent = notice || (name ? '本地 · ' + name : '连接本地') + (status[state] ? ' · ' + status[state] : '');
    const ball=!!link?.collapsed;
    if(ball)chip.classList.add('ball');
    chip.setAttribute('aria-label',ball?'展开本地工作区':label.textContent);
    chip.title = label.textContent;
    chip.lastChild.textContent=ball?'✦':'⌄';
    step.hidden=!ball||!link?.step||state==='connected';step.textContent=link?.step||'';
    panel.replaceChildren();
    if (notice) detail(notice);
    if (name) detail('当前对话 · ' + name);
    if (link?.logs?.length) detail(link.logs.slice(-5).join('\n'));
    if (!link) {
      const oldDraft = adapter.read(), question = adapter.originalQuestion(oldDraft);
      if (question) {
        detail('输入框是旧任务的工具说明，可恢复原问题后重新授权。');
        action('恢复原问题并连接', async () => {
          const href = location.href;
          if (await adapter.restoreDraft(oldDraft, question, () => !link && inScope() && location.href === href, true)) open(question);
          else { notice = '草稿已变化，请在原输入框核对后重新连接。'; paint(); }
        });
      }
      action('连接本地文件或文件夹', () => open(adapter.read()));
      if (bypass) action('仅用 ' + WorkspaceSite.label(location.href) + ' 发送', sendPlain);
    } else {
      action(state === 'manual' ? '打开手动接管' : '查看工作区与操作记录', reveal);
      if (name) {
        action('更换文件或文件夹', () => {
          pause();
          post({type:'replace'});
        });
        if (state === 'paused') action('恢复本地模式', resume);
        else if (state === 'manual') action('结束任务并恢复自动模式', resume);
        else action('暂停本地模式', pause);
        action('手动接管', () => manual('已切换为手动复制模式。'));
      }
      action('断开连接', () => end('已断开，草稿已保留。'));
    }
    place();
  }
  chip.onclick = event => {
    if (!event.isTrusted || dragged) {dragged=false;return;}
    if(link?.collapsed)return reveal();
    if (!link && !notice && !bypass && !adapter.originalQuestion(adapter.read())) return open(adapter.read());
    panel.hidden = !panel.hidden;
    paint();
  };
  chip.addEventListener('pointerdown',e=>{
    if(!e.isTrusted || !link?.collapsed || e.button!==0)return;
    const r=host.getBoundingClientRect();dragging={x:e.clientX,y:e.clientY,left:r.left,top:r.top};dragged=false;chip.setPointerCapture(e.pointerId);
  });
  chip.addEventListener('pointermove',e=>{
    if(!dragging)return;
    const dx=e.clientX-dragging.x,dy=e.clientY-dragging.y;
    if(Math.hypot(dx,dy)>4)dragged=true;
    if(dragged){position={x:dragging.left+dx,y:dragging.top+dy};place();}
  });
  chip.addEventListener('pointerup',()=>{dragging=null;});
  chip.addEventListener('pointercancel',()=>{dragging=null;dragged=false;});
  async function reveal(){
    if(!link)return;
    if(link.drawer){showDrawer(link);return;}
    try{
      const result=await chrome.runtime.sendMessage({type:'reveal',key:link.key});
      if(result?.surface==='drawer'&&globalThis.WorkspaceDrawer)showDrawer(link);
      else if(!result?.opened)post({type:'reveal'});
    }catch{post({type:'reveal'});}
  }
  function ensureDrawer(binding){
    if(binding!==link||!globalThis.WorkspaceDrawer)return null;
    if(!binding.drawer)binding.drawer=WorkspaceDrawer.create(message=>{
      if(message.type==='reconnect') {
        if(!link){staleDrawer?.destroy();staleDrawer=null;open(adapter.read());}
        return;
      }
      if(binding===link&&valid(binding)){
        if(message.type==='bye'){
          binding.visibilityId=(binding.visibilityId||0)+1;
          binding.collapsed=true;binding.drawer?.hide();paint();
          message={...message,visibilityId:binding.visibilityId};
        }
        post({type:'ui-action',message});
      }
      else if(binding===link)check();
    });
    return binding.drawer;
  }
  function showDrawer(binding){
    if(binding!==link)return;
    const drawer=ensureDrawer(binding);
    if(!drawer){post({type:'reveal'});return;}
    binding.surface='drawer';binding.collapsed=false;drawer.show();
    binding.visibilityId=(binding.visibilityId||0)+1;
    post({type:'ui-action',message:{type:'hello',visibilityId:binding.visibilityId}});paint();
  }
  document.addEventListener('pointerdown', e => { if (e.target !== host) panel.hidden = true; }, true);

  function post(message) {
    if (!link?.port) return;
    try { link.port.postMessage(message); }
    catch { end('工作区已失联，请重新连接。'); }
  }
  function end(reason, allowPlain = false) {
    const old = link;
    link = null;
    old?.unwatch?.();
    clearTimeout(old?.timer);
    old?.port?.disconnect();
    if(old?.drawer){
      staleDrawer?.destroy();staleDrawer=old.drawer;
      staleDrawer.receive({type:'closed'});
    }
    state = 'idle';
    notice = reason;
    bypass = allowPlain;
    position=null;host.style.removeProperty('left');host.style.removeProperty('top');
    panel.hidden = !allowPlain;
    paint();
  }
  function valid(binding) {
    if (!binding || link !== binding || !inScope() || stopped) return false;
    if (binding.manualFirstSendUntil && Date.now() > binding.manualFirstSendUntil) {
      binding.manualFirstSendUntil = 0;
      binding.firstSend = false;
      binding.pendingSession = null;
    }
    const id = adapter.session();
    if (binding.session) return id === binding.session && location.href === binding.href;
    if (binding.firstSend && id) {
      binding.session = id;
      binding.href = location.href;
      if (binding.manualFirstSendUntil) {
        binding.manualFirstSendUntil = 0;
        binding.firstSend = false;
      }
      return true;
    }
    if (binding.firstSend) {
      const pending = adapter.pendingSession();
      if (pending) {
        if (binding.pendingSession && binding.pendingSession !== pending) return false;
        binding.pendingSession = pending;
        return true;
      }
      if (binding.pendingSession) return false;
    }
    return !id && binding.href === location.href;
  }
  function check() {
    if (link && !valid(link)) end('会话已变化，请重新连接。');
    if (!inScope()) host.remove();
    else { place();adapter.foldHistory(); }
  }
  function setTask(binding, task) {
    if (binding.task === task) return;
    binding.unwatch?.();
    binding.unwatch = null;
    binding.task = task;
    binding.transfer = null;
    binding.delivering = null;
    binding.waiting = null;
    binding.submittedPayloads = new Map();
    binding.manualPayloads = new Set();
    binding.firstSend = false;
    binding.manualFirstSendUntil = 0;
    binding.pendingSession = null;
    binding.preparing=false;binding.preparationDraft=undefined;
  }
  function transferMatches(record, msg) {
    return record && record.task === msg.task && record.transferId === msg.transferId && record.text === msg.text;
  }
  function rememberTransfer(binding, msg, kind, delivery = 'ready') {
    if (binding.task !== msg.task || typeof msg.task !== 'string' || typeof msg.text !== 'string' ||
        !msg.text.length || !Number.isSafeInteger(msg.transferId) || msg.transferId < 1) return null;
    const previous = binding.transfer;
    if (previous && msg.transferId < previous.transferId) return null;
    if (previous?.transferId === msg.transferId) {
      if (!transferMatches(previous, msg) || previous.kind !== kind) return null;
      // The owner can re-publish UI state, but cannot downgrade a clicked
      // payload to ready/blocked and thereby authorize a second submission.
      if (!previous.submitted) {
        previous.delivery = delivery;
        previous.submitted = delivery === 'unknown' || delivery === 'sent';
      }
      if (previous.submitted) binding.submittedPayloads.set(previous.text, previous.delivery);
      return previous;
    }
    const prior = binding.submittedPayloads?.get(msg.text);
    const record = {task: msg.task, transferId: msg.transferId, text: msg.text, kind,
      delivery: prior || delivery, submitted: !!prior || delivery === 'unknown' || delivery === 'sent',
      manualConsumed: binding.manualPayloads.has(msg.text)};
    binding.transfer = record;
    if (record.submitted) binding.submittedPayloads.set(record.text, record.delivery);
    return record;
  }
  function delivery(binding, record, status) {
    if (binding !== link || !record) return;
    if (record.submitted && status === 'blocked') status = 'unknown';
    record.delivery = status;
    if (['submitted', 'sent', 'unknown'].includes(status)) {
      record.submitted = true;
      binding.submittedPayloads.set(record.text, status);
    }
    post({type: 'delivery', task: record.task, transferId: record.transferId, status});
  }
  function pause() {
    if (!link) return;
    link.unwatch?.();
    setTask(link, null);
    link.firstSend = false;
    state = 'paused';
    link.step='本地操作已暂停';
    notice = '';
    post({type:'pause'});
    paint();
  }
  function resume() {
    if (!valid(link)) return check();
    post({type:'resume'});
    state = 'connected';
    notice = '';
    paint();
  }
  function manual(reason, waiting = null) {
    if (!link) return;
    link.unwatch?.();
    link.unwatch = null;
    link.waiting = waiting;
    state = 'manual';
    link.step='需要处理异常，请展开工作区';
    notice = reason;
    post({type:'diagnostic',trace:adapter.diagnosticTrace?.()});
    post({type:'manual', reason, ...(waiting ? {task:waiting.record.task, waitFor:waiting.record.transferId} : {})});
    paint();
  }
  async function sendPlain() {
    const text = adapter.read();
    if (!text.trim()) return;
    const href = location.href;
    bypass = false;
    notice = '';
    paint();
    try { await adapter.send(text, text, () => !link && href === location.href); }
    catch (e) { notice = e.message; paint(); }
  }
  async function open(draft) {
    if (link || !inScope()) return;
    staleDrawer?.destroy();staleDrawer=null;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
    const binding = {key, session:adapter.session(), href:location.href, draft};
    link = binding;
    state = 'opening';
    notice = '';
    bypass = false;
    paint();
    binding.timer = setTimeout(() => {
      if (binding === link && !binding.port) end('未能连接授权窗口，请重试。', true);
    }, 10000);
    try {
      const result = await chrome.runtime.sendMessage({type:'open',key});
      if (binding === link && !result?.opened) end(result?.error || '授权窗口未打开。', true);
      else if(binding===link&&result?.surface==='drawer')showDrawer(binding);
    } catch { if (binding === link) end('扩展连接失败，请刷新页面。', true); }
  }
  function listen(binding, record, user, resumed = false) {
    const active = () => valid(binding) && binding.task === record.task && state === 'busy';
    binding.step='正在等待 AI 回复';paint();
    // A tool card or error may already be present at the first check.
    let finished = false;
    const done = () => { finished = true; binding.unwatch = null; };
    const unwatch = adapter.watchReply((raw, element) => {
      done();
      if (!active()) return;
      binding.lastReply = Array.isArray(element) ? element : [element];
      post({type:'reply', task:record.task, raw});
    }, async (e, currentUser = user) => {
      done();
      if(!active())return;
      if(e.code==='reply-timeout')return manual(e.message,{record,user:currentUser});
      if(e.code!=='cloud-tool')return manual(e.message);
      binding.step='正在纠正 Harness 云端工具调用';paint();
      try {
        if(!await adapter.stopCloudTurn(active,currentUser)) {
          if(active())manual('检测到 Harness 云端工具调用，但未能停止当前生成。请先在网页停止生成，再继续当前任务。');
          return;
        }
        if(active())post({type:'misroute',task:record.task});
      } catch {if(active())manual('未能安全纠正 Harness 工具通道，已保留本地资料和草稿。');}
    }, user, resumed);
    if (!finished) binding.unwatch = unwatch;
  }
  function continueWaiting(binding, msg) {
    if (state !== 'busy' || msg.task !== binding.task || binding.unwatch || binding.delivering) return;
    const waiting = binding.waiting;
    binding.waiting = null;
    if (!waiting || waiting.record !== binding.transfer || waiting.record.transferId !== msg.transferId ||
        waiting.record.delivery !== 'sent' || !binding.session) {
      return manual('无法核实原消息，请检查当前对话。');
    }
    listen(binding,waiting.record,waiting.user,true);
  }
  async function deliver(binding, msg) {
    if (!valid(binding) || state === 'paused') return;
    const initial = msg.draft !== undefined;
    const continuation = msg.continuation === true;
    // Duplicate messages while the first attempt is running must not alter its
    // state, abort its watcher, or create another adapter.send invocation.
    if (binding.delivering) {
      if (msg.task === binding.task && msg.transferId > binding.delivering.transferId) {
        post({type:'delivery', task:msg.task, transferId:msg.transferId, status:'blocked'});
        manual('上一条消息尚未确认，请核对当前对话后再继续回传。');
      }
      return;
    }
    let record;
    if (continuation) {
      record = binding.transfer;
      if (!transferMatches(record, msg) || record.kind !== 'result' || binding.task !== msg.task || !binding.session) {
        post({type: 'delivery', task: msg.task, transferId: msg.transferId, status: 'blocked'});
        return manual('无法核实待回传结果，请保留结果并在当前对话中手动发送。');
      }
    } else {
      if (state === 'manual') return;
      record = rememberTransfer(binding, msg, initial ? 'prompt' : 'result');
      if (!record) {
        post({type: 'delivery', task: msg.task, transferId: msg.transferId, status: 'blocked'});
        return manual('待发送内容与当前任务不匹配，请手动接管。');
      }
    }
    if (record.submitted) {
      const confirmed = record.delivery === 'sent';
      delivery(binding, record, confirmed ? 'sent' : 'unknown');
      if (!confirmed) manual('这份结果已经尝试发送，尚无法确认是否送达。请核对当前对话，不会自动重复发送。');
      else if (!binding.unwatch) manual('这份结果已经送达，当前没有待接收的回复。请核对对话并使用已有结果。');
      return;
    }
    binding.delivering = record;
    binding.waiting = null;
    binding.preparing=false;
    binding.hadTask=true;
    state = 'busy';
    binding.firstSend = false;
    binding.manualFirstSendUntil = 0;
    binding.unwatch?.();
    binding.unwatch = null;
    paint();
    const active = () => valid(binding) && binding.task === msg.task && state === 'busy';
    let clicked = false;
    try {
      const current = adapter.read();
      const draft = continuation && (current === msg.text || current === adapter.wireText(msg.text)) ? current : initial ? msg.draft : '';
      if (draft !== current) throw Error('输入框已有其他草稿，请手动接管。');
      const user = await adapter.send(msg.text, draft, active, () => {
        binding.firstSend = initial && !binding.session;
        clicked = true;
        delivery(binding, record, 'submitted');
      });
      if (binding.firstSend) {
        // ChatGPT can acknowledge a prompt before assigning its /c/ URL.
        // Do not accept model-issued file requests before the formal session.
        // Explicitly authorized local preparation is bound to the original
        // document and unchanged draft before this initial send.
        const deadline = Date.now() + 30000;
        while (active() && !binding.session && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      if (!active()) return;
      binding.firstSend = false;
      if (!binding.session) throw Error('无法确定会话，请手动接管。');
      delivery(binding, record, 'sent');
      // Fingerprint storage is housekeeping, not part of delivery. In
      // particular, a user can enter manual mode immediately after this ack;
      // a slow IndexedDB write must not keep the old transfer marked in flight
      // and silently drop the next manual continuation.
      rememberSent(msg.text);
      if (!active()) return;
      if (initial) {
        adapter.fold(user, draft);
        binding.group = null;
        binding.steps = 0;
      } else {
        if (!Number.isSafeInteger(binding.steps)) binding.steps = 0;
        if (binding.group === undefined) binding.group = null;
        binding.group = adapter.fold(user, '本地操作 ' + binding.steps + ' 项 · ' + msg.summary, binding.group);
      }
      listen(binding,record,user);
    } catch (e) {
      if (active()) {
        binding.firstSend = false;
        delivery(binding, record, clicked ? 'unknown' : 'blocked');
        manual(e.message);
      }
    } finally {
      if (binding.delivering === record) binding.delivering = null;
    }
  }
  chrome.runtime.onConnect.addListener(port => {
    const binding = link;
    const source = port.sender;
    const extensionOrigin = chrome.runtime.getURL('').slice(0,-1);
    const page = chrome.runtime.getURL('index.html');
    // Older Chromium may report an opaque origin and omit url for tabs.connect.
    // The random single-use key is confined to this document and its extension window.
    const trustedSource = source?.id === chrome.runtime.id &&
      (!source.origin || source.origin === 'null' || source.origin === extensionOrigin) &&
      (!source.url || source.url.split('#')[0] === page);
    if (!valid(binding) || port.name !== binding.key || binding.port ||
        !trustedSource) {
      port.disconnect();
      return;
    }
    clearTimeout(binding.timer);
    binding.port = port;
    port.onDisconnect.addListener(() => {
      if (link === binding) end(state === 'opening' ? '已取消授权，草稿已保留。' : '本地工作区已关闭。', state === 'opening');
    });
    port.onMessage.addListener(msg => {
      if (!valid(binding)) return check();
      switch (msg.type) {
        case 'visibility':
          if(Number.isSafeInteger(msg.visibilityId)&&msg.visibilityId<(binding.visibilityId||0))break;
          binding.collapsed=msg.collapsed;
          if(msg.collapsed)binding.drawer?.hide();
          else if(binding.drawer)binding.drawer.show();
          paint();break;
        case 'ui': {
          const drawer=ensureDrawer(binding);
          if(drawer){drawer.receive(msg.message);if(!binding.collapsed)drawer.show();}
          break;
        }
        case 'attention':
          binding.step=state==='approval'?'等待你审批修改':'需要查看工作区';
          if(binding.drawer&&!binding.collapsed)binding.drawer.show();paint();break;
        case 'progress': binding.step=msg.text;paint(); break;
        case 'prepare':
          if(binding.task===msg.task&&state==='busy'&&!binding.transfer&&!binding.delivering&&
              typeof msg.draft==='string'&&adapter.readyDraft(msg.draft)) {
            binding.preparing=true;binding.preparationDraft=msg.draft;
          }
          break;
        case 'send': deliver(binding, msg); break;
        case 'wait-reply': continueWaiting(binding, msg); break;
        case 'manual-transfer':
          if (['prompt', 'result'].includes(msg.kind) && ['ready', 'blocked', 'unknown', 'sent'].includes(msg.delivery)) {
            rememberTransfer(binding, msg, msg.kind, msg.delivery);
          }
          break;
        case 'manual-request': manual('请核实上一条消息是否已发送，再继续处理当前任务。'); break;
        case 'resume-request': resume(); break;
        case 'check':
          post({type:'checked', seq:msg.seq, ok:binding.task === msg.task &&
            (msg.phase==='prepare' ? binding.preparing&&state==='busy'&&!binding.transfer&&
              adapter.readyDraft(binding.preparationDraft) :
              state === 'manual' || (!!binding.session && ['busy','approval'].includes(state)))});
          break;
        case 'fold':
          if (binding.lastReply) {
            binding.steps++;
            for (const element of binding.lastReply) binding.group = adapter.fold(element, '正在' + msg.summary, binding.group);
          }
          binding.lastReply = null;
          break;
        case 'status':
          if (msg.state === 'paused' && state !== 'paused') return;
          if (state === 'paused' && msg.state !== 'opening' && msg.state !== 'paused') return;
          state = msg.state;
          if(state==='connected')binding.step=binding.hadTask?'任务已完成':'本地工作区已连接';
          if(state==='approval')binding.step='等待你审批修改';
          if(state==='paused')binding.step='本地操作已暂停';
          binding.name = msg.name;
          binding.logs = msg.logs;
          if (msg.task !== undefined) setTask(binding, msg.task);
          notice = msg.notice || '';
          paint();
          break;
        case 'cancel': end('已取消授权，草稿已保留。', true); break;
        case 'disconnect': end('已断开本地工作区。'); break;
      }
    });
    post({type:'init',draft:binding.draft, composerKnown:!!adapter.composer(),
      diagnostics:adapter.diagnostics(),site:WorkspaceSite.label(location.href)});
  });

  adapter.onSend(text => {
    if (stopped || !inScope() || !text.trim()) return false;
    check();
    // Our manual protocol itself mentions cloud files. Sending it must preserve
    // the current task; manual mode changes only through the extension controls.
    if (state === 'paused') return false;
    if (state === 'manual') {
      const record = link?.transfer;
      if (record && record.task === link.task && (record.text === text || adapter.wireText(record.text) === text) && !record.manualConsumed) {
        record.manualConsumed = true;
        link.manualPayloads.add(text);
        if (!link.session) {
          link.firstSend = true;
          link.manualFirstSendUntil = Date.now() + 30000;
        }
        delivery(link, record, 'submitted');
      }
      return false;
    }
    const intent = adapter.intent(text);
    if (intent === 'cloud') {
      if (link?.name) pause();
      else if (link) end('');
      return false;
    }
    if (!link) {
      if (intent !== 'local') return false;
      open(text);
    } else if (state === 'connected') {
      state = 'busy';
      post({type:'start', draft:text});
      paint();
    } else {
      notice = '请先完成当前任务或暂停本地模式。';
      if (state === 'opening' || state === 'approval') post({type:'focus'});
      paint();
    }
    return true;
  });
  addEventListener('pagehide', () => { stopped = true; end('');staleDrawer?.destroy();staleDrawer=null; });
  addEventListener('pageshow', () => { stopped = false; check(); });
  addEventListener('popstate', check);
  addEventListener('hashchange', check);
  addEventListener('resize', place);
  setInterval(check, 600);
  setInterval(recoverSentDraft, 600);
  paint();
})();
