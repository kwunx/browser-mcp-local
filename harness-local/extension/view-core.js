// Shared DOM renderer for extension pages and the isolated content-script world.
(() => {
  'use strict';
const icons = {
  directory: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18',
  file: 'M6 3h8l5 5v13H5V3Z M14 3v6h5 M9 13h6 M9 17h4',
  shield: 'M12 2 4 5v6c0 5 3 9 8 11 5-2 8-6 8-11V5Z M8.5 11.5l2.5 2.5 4.5-5',
  check: 'M5 12l4 4L19 6'
};

function render(state, actions, options = {}) {
  const document = options.root?.ownerDocument || globalThis.document;
  const services = options.services || {};
  const snapshot = () => typeof services.snapshot === 'function' ? services.snapshot() : {};
  const formatReport = report => typeof services.formatReport === 'function'
    ? services.formatReport(report) : '诊断信息暂不可用。';
  const copyReport = report => {
    if (typeof services.copyReport !== 'function') throw new Error('当前页面需要手动复制诊断信息。');
    return services.copyReport(report);
  };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[name]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

function button(key, label, action, className) {
  const control = el('button', label, className);
  control.type = 'button';
  control.dataset.action = key;
  control.addEventListener('click', event => {
    if (control.isConnected && !control.disabled && (!options.requireTrusted || event.isTrusted)) action();
  });
  return control;
}

function heading(title, subtitle) {
  const header = el('header');
  const logo = options.inlineLogo ? icon('directory') : el('img');
  if (options.inlineLogo) { logo.style.width = '36px'; logo.style.height = '36px'; }
  else { logo.src = globalThis.chrome?.runtime?.getURL?.('icon48.png') || 'icon48.png'; logo.alt = ''; }
  const copy = el('div');
  copy.append(el('h1', title));
  if (subtitle) copy.append(el('p', subtitle));
  header.append(logo, copy);
  if (options.updateTitle !== false) document.title = title + ' · 本地工作区';
  return header;
}

function pathLabel(kind, name) {
  const path = el('div', undefined, 'path');
  path.append(icon(kind), el('bdi', name));
  return path;
}

function privacy(site) {
  const note = el('div', undefined, 'note');
  note.append(icon('shield'), el('span', '文件内容将按需发送至 ' + site + ' 的当前会话。默认过滤常见密钥，请只选择可分享的内容。'));
  return note;
}

function pickOptions(actions, state = {}) {
  const options = el('div', undefined, 'options');
  for (const [kind, baseLabel, description] of [
    ['directory', '选择文件夹', '浏览整个项目'],
    ['file', '选择文件', '仅访问一个文件']
  ]) {
    if (!state.pickerInOwner && state.connectOnPick && state.selectionKind && state.selectionKind !== kind) continue;
    const label = state.pickerInOwner ? (kind === 'directory' ? '授权文件夹' : '授权单个文件') :
      state.connectOnPick ? (kind === 'directory' ? '选择并连接文件夹' : '选择并连接文件') : baseLabel;
    const choice = button('pick-' + kind, '', () => actions.pick(kind), 'option');
    choice.setAttribute('aria-label', label);
    choice.append(icon(kind), el('span', label), el('small', description));
    options.append(choice);
  }
  return options;
}

function scopeFacts(kind) {
  const list = el('ul', undefined, 'facts');
  const facts = kind === 'file'
    ? ['仅自动读取和搜索这个文件', '修改前由你审核差异并批准']
    : ['自动查看目录、读取和搜索文件', '修改文件、新建文件或文件夹前逐项确认'];
  for (const text of facts) {
    const item = el('li');
    item.append(icon('check'), el('span', text));
    list.append(item);
  }
  return list;
}

// Retain the newline in each line so adding or removing the final LF is visible.
function splitLines(text) {
  const lines = [];
  let first = 0;
  while (first < text.length) {
    const next = text.indexOf('\n', first);
    const end = next === -1 ? text.length : next + 1;
    lines.push(text.slice(first, end));
    first = end;
  }
  return lines;
}

// Common edges keep a small edit in a long file inexpensive. When an exact
// alignment would require a large matrix, show the changed block in full.
function compareLines(before, after) {
  const left = splitLines(before);
  const right = splitLines(after);
  let start = 0;
  let oldEnd = left.length;
  let newEnd = right.length;
  while (start < oldEnd && start < newEnd && left[start] === right[start]) start++;
  while (oldEnd > start && newEnd > start && left[oldEnd - 1] === right[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const height = oldEnd - start;
  const width = newEnd - start;
  const stride = width + 1;
  const block = (height + 1) * stride > 1_000_000;
  const kinds = [];
  let added = 0;
  let removed = 0;
  if (block || !height || !width) {
    removed = height;
    added = width;
  } else {
    const lengths = new Uint32Array((height + 1) * stride);
    for (let i = height - 1; i >= 0; i--) {
      for (let j = width - 1; j >= 0; j--) {
        const k = i * stride + j;
        lengths[k] = left[start + i] === right[start + j]
          ? lengths[k + stride + 1] + 1
          : Math.max(lengths[k + stride], lengths[k + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < height || j < width) {
      const k = i * stride + j;
      if (i < height && j < width && left[start + i] === right[start + j]) {
        kinds.push('same');
        i++;
        j++;
      } else if (j === width || (i < height && lengths[k + stride] >= lengths[k + 1])) {
        kinds.push('remove');
        removed++;
        i++;
      } else {
        kinds.push('add');
        added++;
        j++;
      }
    }
  }
  return { left, right, start, oldEnd, newEnd, added, removed, block, kinds };
}

function patchView(diff) {
  const { left, right, start, oldEnd, newEnd, kinds } = diff;
  const patch = el('div', undefined, 'patch');
  patch.tabIndex = 0;
  patch.setAttribute('aria-label', '文件差异，左侧为原行号，右侧为新行号');
  let oldIndex = Math.max(0, start - 3);
  let newIndex = oldIndex;
  const lineCount = Math.max(left.length, right.length);
  const digits = String(lineCount).length;
  function appendLine(kind) {
    const line = el('div', undefined, 'line ' + kind);
    const raw = kind === 'add' ? right[newIndex] : left[oldIndex];
    const oldNumber = kind === 'add' ? '' : String(++oldIndex);
    const newNumber = kind === 'remove' ? '' : String(++newIndex);
    const number = el('span', oldNumber.padStart(digits) + ' ' + newNumber.padStart(digits), 'number');
    const sign = el('span', { same: ' ', add: '+', remove: '−' }[kind], 'sign');
    const code = el('span', raw.endsWith('\n') ? raw.slice(0, -1) : raw, 'code');
    if (!raw.endsWith('\n')) code.append(el('span', '末尾无换行', 'end-mark'));
    line.append(number, sign, code);
    patch.append(line);
  }
  function nextPage() {
    patch.querySelector('button')?.remove();
    const limit = oldIndex + newIndex + 500;
    while (oldIndex + newIndex < limit) {
      if (oldIndex < start) appendLine('same');
      else if (oldIndex < oldEnd || newIndex < newEnd) {
        const kind = kinds.length ? kinds[step++] : oldIndex < oldEnd ? 'remove' : 'add';
        appendLine(kind);
      } else if (oldIndex < Math.min(left.length, oldEnd + 3)) appendLine('same');
      else return;
    }
    patch.append(button('more-lines', '继续查看差异', nextPage, 'link'));
  }
  let step = 0;
  nextPage();
  return patch;
}

function review(proposal) {
  const { tool, path, before = '', after = '' } = proposal;
  const section = el('section', undefined, 'review');
  const directory = tool === 'local_create_directory';
  section.append(pathLabel(directory ? 'directory' : 'file', path));
  if (directory) {
    section.append(el('p', '将在当前授权的文件夹中创建这个目录。'));
    return section;
  }
  if(tool==='local_office_edit') {
    const names={docx:'Word',xlsx:'Excel',pptx:'PowerPoint'};
    section.append(el('p',names[proposal.format]+' · 以下为本次修改的具体位置和内容，其他部件保留。'));
    section.append(el('p','文字长度变化可能影响换行或文本框容纳，写回后请用 Office/WPS 核对排版。','subtle'));
    if(proposal.format==='xlsx')section.append(el('p','单元格样式保留；公式由 Excel/WPS 打开时重新计算。','subtle'));
    const types={text:'文字',number:'数字',boolean:'布尔值',formula:'公式',blank:'空白'};
    for(const change of proposal.changes) {
      section.append(el('h2',change.location));
      if(proposal.format==='xlsx')section.append(el('p',types[change.beforeType]+' → '+types[change.afterType],'subtle'));
      section.append(patchView(compareLines(change.before+'\n',change.after+'\n')));
    }
    return section;
  }
  const full = el('pre', after);
  full.tabIndex = 0;
  if (tool === 'local_create_file') {
    section.append(el('h2', after ? '新文件完整内容' : '新文件为空'), full);
    return section;
  }
  const diff = compareLines(before, after);
  const bar = el('div', undefined, 'row');
  const stats = el('div', undefined, 'row');
  stats.append(el('span', '+' + diff.added + ' 行', 'add'), el('span', '−' + diff.removed + ' 行', 'remove'));
  if (diff.block) stats.append(el('span', '按整段展示', 'subtle'));
  const patch = patchView(diff);
  full.hidden = true;
  const toggle = button('toggle-preview', '查看完整文件', () => {
    full.hidden = !full.hidden;
    patch.hidden = !full.hidden;
    toggle.textContent = full.hidden ? '查看完整文件' : '查看差异';
  }, 'link');
  bar.append(stats, toggle);
  section.append(bar, patch, full);
  return section;
}

function manualControls(state, actions, footer, site) {
  const {transfer,needsQuestion,requestDraft,transferKind,delivery,canSendResult}=state;
  const controls = el('div', undefined, 'field');
  if (transfer) {
    const row = el('div', undefined, 'row');
    const label = el('label', transferKind==='result'?'本地工具结果':
      delivery==='sent'?'已发送到 '+site+' 的问题':'待发送到 '+site+' 的问题');
    label.htmlFor = 'transfer';
    const result = el('textarea');
    result.id = 'transfer';
    result.readOnly = true;
    result.value = transfer;
    const copy = button('copy', '复制', async () => {
      try {
        await navigator.clipboard.writeText(transfer);
        copy.textContent = '已复制';
      } catch {
        result.focus();
        result.select();
        copy.textContent = '请按系统复制快捷键';
      }
    }, 'link');
    row.append(label, copy);
    controls.append(row, result);
    if(transferKind==='result') {
      controls.append(el('p',['submitted','unknown'].includes(delivery)
        ?'已尝试发送此结果，但无法确认是否送达。请先核对原对话，避免重复发送。'
        :delivery==='sent'?'此结果已发送。':'本地处理已完成，AI 收到下面的结果后才能继续回答。','subtle'));
      if(canSendResult)footer.append(button('send-result','发送结果并继续',actions.sendResult,'primary'));
    }
  }
  const input = el('textarea');
  input.id = 'request';
  input.spellcheck = false;
  input.value = requestDraft || '';
  input.placeholder = needsQuestion ? '例如，分析这个项目的目录结构' : '粘贴完整的 JSON 工具请求';
  const label = el('label', needsQuestion ? '本地任务需求' : 'AI 返回的工具请求');
  label.htmlFor = input.id;
  const run = button('manual', needsQuestion ? '生成问题' : '处理并回传', () => actions.manual(input.value.trim()), 'primary');
  const localOnly=!needsQuestion&&actions.manualOnly?button('manual-only','仅在本地处理',()=>actions.manualOnly(input.value.trim()),'link'):null;
  if (state.canWait && actions.waitReply) {
    const wait = button('wait-reply','继续等待本轮回复',actions.waitReply,'primary');
    wait.disabled = !!input.value.trim();
    input.addEventListener('input', () => { wait.disabled = !!input.value.trim(); });
    controls.prepend(wait);
  }
  run.disabled = !input.value.trim();
  if(localOnly)localOnly.disabled=!input.value.trim();
  input.addEventListener('input', () => { run.disabled = !input.value.trim();if(localOnly)localOnly.disabled=run.disabled; });
  controls.append(label, input);
  if (!needsQuestion) footer.append(button('resume', '结束手动任务', actions.resume, 'link first'));
  if(localOnly)footer.append(localOnly);
  footer.append(button('back', '回到 ' + site, actions.back), run);
  return controls;
}

function draw(state, actions) {
  const { screen, name, kind, message, proposal, draft, busy, logs, transfer, site = 'AI 网页' } = state;
  const main = options.root || document.getElementById('workspace');
  if (!main) throw new Error('找不到工作区容器。');
  const footer = el('footer');
  const content = document.createDocumentFragment();
  const cancel = button('cancel', '取消', actions.cancel);
  const disconnect = button('disconnect', '断开连接', actions.disconnect, 'link first danger');
  const manual = button('show-manual', '手动接管', actions.showManual);
  const choose = button('choose-again', '重新选择', actions.chooseAgain, 'link first');
  switch (screen) {
    case 'pick':
      content.append(heading('访问本地文件', '请选择 AI 在当前对话中可以访问的范围。'),
        pickOptions(actions, state), privacy(site));
      if(state.pickerInOwner)content.append(el('p','选择并连接后自动准备目录概览和相关资料，回到当前对话由 AI 回答。修改前仍逐项审批。','subtle'));
      else if(state.connectOnPick)content.append(scopeFacts(state.selectionKind));
      if(state.selectionStage) {
        const stages={picker:'正在等待浏览器返回所选文件或目录…',validating:'已选择，正在检查授权范围…',waiting:'正在等待运行页确认选择…',opening:'正在打开文件授权页…',runner:'请在已打开的授权页选择文件或文件夹。'};
        content.append(el('p',stages[state.selectionStage]||'正在处理目录选择…','subtle'));
      }
      if(state.selectionNotice)content.append(el('p',state.selectionNotice,'message'));
      footer.append(cancel);
      break;
    case 'confirm':
      content.append(heading('确认本地访问', '授权仅在当前对话中有效。'), pathLabel(kind, name),
        scopeFacts(kind), privacy(site));
      footer.append(choose, cancel, button('confirm', draft ? '确认并发送' : '确认连接', actions.confirm, 'primary'));
      break;
    case 'connected':
      content.append(heading(state.paused ? '本地模式已暂停' : '已连接本地工作区', '回到 ' + site + ' 继续对话。收起侧栏后可通过悬浮球继续操作；请保持运行页打开。'),
        pathLabel(kind, name));
      if (logs?.length) {
        const entries = el('ol', undefined, 'logs');
        for (const log of logs) entries.append(el('li', log));
        content.append(el('h2', '操作记录'), entries);
      } else content.append(scopeFacts(kind));
      footer.append(disconnect, choose, manual);
      if (state.paused) footer.append(button('resume', '恢复本地模式', actions.resume, 'primary'));
      break;
    case 'approval': {
      const titles = { local_edit: '审核文件修改', local_office_edit:'审核办公文件修改', local_create_file: '审核新建文件', local_create_directory: '审核新建文件夹' };
      content.append(heading(titles[proposal.tool], '当前授权 · ' + name), review(proposal));
      if (state.approvalInOwner) content.append(el('p', '首次写入权限需要在授权页确认。点击下方按钮前往授权页，核对后批准写入。', 'subtle'));
      footer.append(button('reject', '拒绝', actions.reject),
        button('approve', state.approvalInOwner ? '到授权页批准写入' : ['local_edit','local_office_edit'].includes(proposal.tool) ? '批准并写入' : '批准并创建', actions.approve, 'primary'));
      break;
    }
    case 'manual':
      content.append(heading('手动接管', '回到对话或切换窗口会保留当前任务和粘贴内容。'));
      if (state.canWait) content.append(el('p','原消息已确认送达。如果网页仍在生成或回复刚刚出现，可以继续接收本轮回复。不会重发消息或重复执行已完成的操作。'));
      else if (!state.needsQuestion) content.append(el('p', '将 '+site+' 返回的完整工具 JSON 粘贴到下方，点击“处理并回传”。扩展执行后会尝试发送结果，并继续自动处理；修改仍需审批。若发送失败，结果会保留在这里。'));
      content.append(manualControls(state, actions, footer, site));
      break;
    case 'error':
      content.append(heading('本地操作已暂停'));
      if (name) footer.append(disconnect);
      if (name || transfer) footer.append(manual);
      footer.append(button('back', '返回', actions.back, 'primary'));
      break;
    case 'disconnected':
      content.append(heading('连接已断开', '请回到 ' + site + ' 原页面重新连接。'));
      footer.append(button('return-harness', state.reconnectInPlace?'重新连接本地':'返回 ' + site, actions.returnHarness, 'primary'));
      break;
    default:
      throw new Error('未知的工作区界面。');
  }
  if (draft && (screen === 'pick' || screen === 'confirm')) {
    const details = el('details');
    details.append(el('summary', '查看待发送的问题'), el('p', draft));
    content.append(details);
  }
  if (message) {
    const notice = el('div', message, 'message');
    notice.setAttribute('role', 'alert');
    content.insertBefore(notice, content.firstChild.nextSibling);
  }
  if(actions.openOwner && ['pick','confirm','approval','manual','error'].includes(screen)) {
    footer.prepend(button('open-owner',screen==='approval'?'在运行页审批':'在运行页继续操作',actions.openOwner,'link first'));
  }
  if (screen === 'pick' || screen === 'disconnected') {
    const info = el('details');
    info.append(el('summary', '兼容性检查'));
    info.append(el('p', '网页状态为建立连接时的快照。空输入框可能只显示语音按钮，新对话首次发送后才会生成会话标识。', 'subtle'));
    const pickerAvailability=(key,method)=>{
      if(!state.pickerInOwner)return typeof window[method]==='function'?'可用':'不可用';
      const available=state.support?.capabilities?.[key];
      return available===undefined?'待重新连接':available?'可用':'不可用';
    };
    const checks = [
      ['扩展版本', chrome.runtime.getManifest().version],
      ['浏览器内核', navigator.userAgent.match(/(?:Chrome|Chromium)\/([\d.]+)/)?.[1] || '未识别'],
      [state.pickerInOwner?'文件选择（授权页）':'文件选择',pickerAvailability('filePickerAvailable','showOpenFilePicker')],
      [state.pickerInOwner?'目录选择（授权页）':'目录选择',pickerAvailability('directoryPickerAvailable','showDirectoryPicker')],
      ['网页输入框', state.diagnostics?.editor === undefined ? '未取得状态' : state.diagnostics.editor ? '已识别' : '未识别'],
      ['发送按钮', state.diagnostics?.sendButton === undefined ? '未取得状态' : state.diagnostics.sendButton ? '已识别' : '未识别'],
      ['会话标识', state.diagnostics?.session === undefined ? '未取得状态' : state.diagnostics.session ? '已识别' : '未识别']
    ];
    for (const [name, result] of checks) info.append(el('p', name + '　' + result));
    content.append(info);
  }
  const support=el('details',undefined,'support');
  support.append(el('summary','故障诊断（无需控制台）'),el('p','仅记录版本、处理阶段和字符统计，不含文件正文、目录路径或对话内容，也不会自动发送。','subtle'));
  const report=state.support||snapshot();
  const reportText=el('textarea');reportText.id='diagnostic-report';reportText.readOnly=true;
  reportText.setAttribute('aria-label','诊断信息');reportText.value=formatReport(report);
  const copy=button('copy-diagnostics','复制诊断信息',async()=>{
    try{await copyReport(report);copy.textContent='诊断信息已复制';}
    catch{reportText.focus();reportText.select();copy.textContent='请按 Ctrl+C 复制已选内容';}
  });
  support.append(reportText,copy);content.append(support,footer);
  if (busy) {
    for (const control of content.querySelectorAll('button, textarea'))if(!control.closest('.support'))control.disabled = true;
    footer.prepend(el('span', '正在处理…', 'subtle first'));
  }
  main.setAttribute('aria-busy', String(Boolean(busy)));
  main.replaceChildren(content);
}

  return draw(state, actions);
}

globalThis.WorkspaceRenderer = {render};
})();
