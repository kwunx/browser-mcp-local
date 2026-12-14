// Runs in the extension's isolated world. Only evidence in the active chat DOM
// is used; the page cannot submit a tool via postMessage or a custom event.
(() => {
  'use strict';

  const editors = 'textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]';
  const composerBox = '[data-composer],[data-composer-card],[data-testid="composer"],[data-testid="chat-input"],[data-slot="composer"],[data-type="unified-composer"]';
  const knownEditors = new WeakSet();
  const sendLabel = /^(?:发送(?:消息|提问|请求|指令|提示|提示词)?|send(?: message| prompt)?)(?:\s*[(（\[]?\s*(?:(?:ctrl|cmd|⌘|⇧)\s*\+?\s*)?(?:enter|return|回车(?:发送)?|↵|⏎)\s*[)）\]]?)?$/i;
  const sendIcon = [
    '.lucide-arrow-up', '.lucide-send', '.lucide-send-horizontal', '.tabler-icon-arrow-up',
    '[data-lucide="arrow-up"]', '[data-icon="arrow-up"]', '[data-icon="send"]',
    '[class*="lucide--arrow-up]"]', '[class*="lucide--send]"]'
  ].join(',');
  const roles = ['data-message-author-role', 'data-message-role', 'data-role'];
  const nativeUser = '[data-chat-flow-kind="user"],[data-chat-flow-kind="steering"]';
  const nativeAssistant = '[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"])';
  const chatgptUser = '[data-accepted-prompt-id]';
  const chatgptAssistant = '[data-chatgpt-assistant-response]';
  const messages = [...roles.flatMap(attr => ['user', 'assistant'].map(role => '[' + attr + '="' + role + '"]')),
    nativeUser, nativeAssistant, chatgptUser, chatgptAssistant].join(',');
  const generating = '[data-stop-generating],button[aria-label="停止生成"],button[aria-label="Stop generating"],[data-testid="stop-button"],[data-composer-card] button[aria-label="停止"],[data-composer-card] button[aria-label="Stop"],form[data-chatgpt-composer] button[aria-label="停止"],form[data-chatgpt-composer] button[aria-label="Stop"]';
  const folded = new WeakMap();
  const foldGroups = new Map();
  const acknowledged = new WeakMap();
  const sessionAnchors = new WeakMap();
  let nextSession = 0;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let dispatching = false;
  let transmitting = false;
  let composing = false;
  let sendTrace = [];

  function visible(node) {
    return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
  }

  function hasComposerHint(node) {
    if (knownEditors.has(node)) return true;
    const hint = /发消息|创建任务|发送消息|输入消息|输入问题|send a message/i;
    const hints = ['placeholder','data-placeholder','aria-placeholder','aria-label'].map(attr => node.getAttribute(attr));
    hints.push(node.querySelector('[data-placeholder]')?.getAttribute('data-placeholder'));
    // Some rich editors render a separate placeholder that vanishes as soon as typing begins.
    for (const sibling of [node.previousElementSibling, node.nextElementSibling]) {
      if (sibling && !sibling.matches(editors) && !sibling.querySelector(editors) &&
          !sibling.matches(messages) && !sibling.querySelector(messages) && sibling.textContent.length < 100) {
        hints.push(sibling.textContent);
      }
    }
    if (!hints.some(text => text && hint.test(text))) return false;
    knownEditors.add(node);
    return true;
  }

  function composer() {
    const candidates = [...document.querySelectorAll(editors)].filter(node =>
      visible(node) && !node.closest(messages) && !node.parentElement?.closest(editors));
    const specific = candidates.filter(node => node.id === 'prompt-textarea' || node.closest('[data-composer-input]') || hasComposerHint(node));
    if (specific.length) return specific.length === 1 ? specific[0] : null;
    const fallback = candidates.filter(node => node.closest(composerBox) ||
      node.matches('[data-lexical-editor="true"],textarea[placeholder*="消息"],textarea[placeholder*="提问"],textarea[placeholder*="Message"],textarea[placeholder*="输入"]'));
    return fallback.length === 1 ? fallback[0] : null;
  }

  function isSender(button, allowIcon) {
    const labels = ['aria-label', 'title', 'data-tooltip'].map(key => button.getAttribute(key)?.trim()).filter(Boolean);
    if (labels.length) return labels.some(label => sendLabel.test(label));
    if (button.matches('[data-send],[data-composer-send]') ||
        /^(?:composer-)?send(?:-message)?(?:-btn|-button)?$/i.test(button.dataset.testid || '')) return true;
    if (button.textContent.trim()) return sendLabel.test(button.textContent.trim());
    return allowIcon && !!button.querySelector(sendIcon);
  }

  function sender(input) {
    const box = input.closest('form,' + composerBox);
    // Scope icon-only controls to the editor. An arrow elsewhere may scroll the transcript.
    let scope = input.parentElement;
    for (let i = 0; scope && i < 7; i++, scope = scope.parentElement) {
      const local = !scope.matches('body,html,main') && !scope.querySelector(messages);
      const buttons = [...scope.querySelectorAll('button,[role="button"],input[type="submit"]')]
        .filter(button => !input.contains(button) && !button.closest(messages) && visible(button));
      const matches = buttons.filter(button => isSender(button, local));
      if (matches.length) return matches.length === 1 ? matches[0] : null;
      if (scope === box || !local) {
        const submits = buttons.filter(button => button.matches('[type="submit"]') &&
          button.form === scope && !button.hasAttribute('aria-label') && !button.hasAttribute('title'));
        return submits.length === 1 ? submits[0] : null;
      }
    }
    return null;
  }

  function diagnostics() {
    const input = composer();
    return {editor: !!input, sendButton: !!input && !!sender(input), session: !!session()};
  }

  function readyDraft(text) {
    const input=composer();
    if(!input||read(input)!==text||busy())return false;
    const guards=inputGuards(input);
    return !guards.composing&&!guards.readonly&&!guards.attachments;
  }

  // This trace is safe to copy out of an intranet page: never retain text,
  // attributes, URLs, session identifiers, error messages, or character samples.
  function textStats(text) {
    const stats = {length: text.length, LF: 0, CR: 0, NBSP: 0, spaces: 0,
      invisible: 0, ZWSP: 0, ZWNJ: 0, ZWJ: 0, WJ: 0, BOM: 0};
    const names = {10: 'LF', 13: 'CR', 32: 'spaces', 160: 'NBSP',
      8203: 'ZWSP', 8204: 'ZWNJ', 8205: 'ZWJ', 8288: 'WJ', 65279: 'BOM'};
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i), name = names[code];
      if (name) stats[name]++;
      if (code === 8203 || code === 8204 || code === 8205 || code === 8288 || code === 65279) stats.invisible++;
    }
    return stats;
  }

  function difference(expected, actual) {
    if (actual === expected) return 'exact';
    if (actual.replace(/\r\n?|\n/g, '') === expected.replace(/\r\n?|\n/g, '')) return 'line-breaks';
    if (actual.replace(/\u00a0/g, ' ') === expected.replace(/\u00a0/g, ' ')) return 'nbsp';
    if (actual.replace(/[\u200b-\u200d\u2060\ufeff]/g, '') === expected.replace(/[\u200b-\u200d\u2060\ufeff]/g, '')) return 'zero-width';
    if (actual.replace(/[ \t\r\n\u00a0]/g, '') === expected.replace(/[ \t\r\n\u00a0]/g, '')) return 'whitespace';
    return 'text-changed';
  }

  function editorShape(input) {
    const tags = new Set(['TEXTAREA', 'DIV', 'P', 'SPAN', 'BR', 'CODE', 'PRE', 'B', 'STRONG',
      'EM', 'I', 'U', 'S', 'A', 'UL', 'OL', 'LI', 'BLOCKQUOTE']);
    let remaining = 64;
    function walk(node, depth) {
      remaining--;
      const tag = node.nodeType === Node.TEXT_NODE ? 'TEXT' : tags.has(node.nodeName) ? node.nodeName : 'OTHER';
      const children = [];
      if (depth < 4) for (const child of node.childNodes) {
        if (remaining <= 0) break;
        children.push(walk(child, depth + 1));
      }
      return {tag, children};
    }
    return input ? {...walk(input, 0), kind: input instanceof HTMLTextAreaElement ? 'textarea' :
      input.matches('[data-lexical-editor="true"]') ? 'lexical' : 'contenteditable'} :
      {kind: 'missing', tag: 'OTHER', children: []};
  }

  function traceSend(stage, status, category, input, expected, actual = input ? read(input) : '') {
    const entry = {stage, status, category, expected: textStats(expected), actual: textStats(actual),
      shape: editorShape(input), guards: input ? inputGuards(input) : undefined};
    if (JSON.stringify(sendTrace.at(-1)) !== JSON.stringify(entry)) sendTrace.push(entry);
    if (sendTrace.length > 12) sendTrace.shift();
  }

  function diagnosticTrace() {
    return JSON.parse(JSON.stringify(sendTrace));
  }

  function editorText(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue;
    if (node.nodeName === 'BR') {
      // Lexical marks its caret-only trailing/empty placeholder separately
      // from real LineBreakNodes. Never count that marker as message content.
      return node.getAttribute('data-lexical-managed-linebreak') === 'true' ? '' : '\n';
    }
    if (node.childNodes.length === 1 && node.firstChild.nodeName === 'BR') return '';
    return [...node.childNodes].map((child, index) => {
      const boundary = index && (child.matches?.('p,div') || child.previousSibling?.matches?.('p,div'));
      return (boundary ? '\n' : '') + editorText(child);
    }).join('');
  }

  function read(input = composer()) {
    if (!input) return '';
    if (input instanceof HTMLTextAreaElement) return input.value;
    // Lexical uses a paragraph per line. innerText adds an extra newline between
    // paragraphs and reports a placeholder <br> as text in an empty editor.
    return editorText(input);
  }

  function session() {
    const ids = new Set();
    const nodes = document.querySelectorAll('[data-conversation-id],[data-session-id],[data-thread-id]');
    for (const node of nodes) {
      if (node.closest('aside,nav,[role="navigation"],[hidden],[aria-hidden="true"],' + messages)) continue;
      const id = node.dataset.conversationId || node.dataset.sessionId || node.dataset.threadId;
      if (id?.trim()) ids.add(id.trim());
    }
    const url = new URL(location.href);
    const hash = url.hash.slice(1);
    for (const query of [url.searchParams, new URLSearchParams(hash.slice(hash.indexOf('?') + 1))]) {
      for (const key of ['conversationId', 'conversation_id', 'sessionId', 'session_id', 'threadId', 'thread_id', 'chatId', 'chat_id']) {
        for (const id of query.getAll(key)) if (id.trim()) ids.add(id.trim());
      }
    }
    for (const route of [url.pathname, hash.split('?')[0]]) {
      const match = route.match(/(?:^|\/)(?:chats?|sessions?|conversations?|threads?|c)\/([\w.-]+)\/?$/i);
      if (match) ids.add(match[1]);
    }
    const [id] = ids;
    if (ids.size) return ids.size === 1 && !/^(new|create|undefined|null|default)$/i.test(id) ? id : null;
    // Upstream keys each breadcrumb segment by session ID. Its DOM identity
    // survives title changes and is replaced when the selected session changes.
    // The tab bar is optional: upstream only renders it for multiple views.
    const headers = [...document.querySelectorAll('header[data-window-drag]')].filter(header =>
      visible(header) && header.querySelector('[data-conversation-header-leading]'));
    if (headers.length !== 1) return null;
    const crumbs = [...headers[0].querySelectorAll('nav[aria-label]')].filter(visible);
    const anchor = crumbs.length === 1 ? crumbs[0].lastElementChild : null;
    if (!anchor?.matches('span') || !anchor.querySelector('span')) return null;
    if (!sessionAnchors.has(anchor)) sessionAnchors.set(anchor, 'harness-dom:' + ++nextSession);
    return sessionAnchors.get(anchor);
  }

  function pendingSession() {
    // The official ChatGPT UI creates this provisional URL before the server
    // assigns a conversation ID. It must never count as a bound file session.
    const url = new URL(location.href);
    if (url.protocol !== 'https:' || !['chatgpt.com', 'chat.openai.com'].includes(url.hostname)) return null;
    try {
      return decodeURIComponent(url.pathname).match(/^\/c\/(local-chatgpt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i)?.[1] || null;
    } catch { return null; }
  }

  function intent(text) {
    const message = text.trim();
    const object = /文件|目录|项目|工程|代码|源码|文档|表格|工作簿|幻灯片|演示文稿|\b(?:ppt|excel|word)\b|脚本|仓库|工作区|配置|文件夹|[\w-]+\.\w+\b/i;
    if (/云端|云上|云环境|服务器上/.test(message) && object.test(message)) return 'cloud';
    if (/^(什么是|解释一下|介绍一下|请问什么是)/.test(message)) return 'normal';
    const local = /本地|本机|电脑[上里中]|我的电脑|桌面[上里中]|硬盘[上里中]|[a-z]:[\\/]|\/(?:home|Users)\//i;
    return local.test(message) && object.test(message) ? 'local' : 'normal';
  }

  function onSend(callback) {
    let handledForm;
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    window.addEventListener('compositionstart', () => { composing = true; }, capture);
    window.addEventListener('compositionend', () => { composing = false; }, capture);

    function handle(event) {
      if (dispatching || !event.isTrusted || event.defaultPrevented || composing) return;
      if (event.type === 'keydown' && (event.key !== 'Enter' || event.keyCode === 229 ||
          event.isComposing || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)) return;
      const input = composer();
      if (!input) return;
      const form = input.closest('form');
      if (event.type === 'keydown' && !input.contains(event.target)) return;
      if (event.type === 'click' && !sender(input)?.contains(event.target)) return;
      if (event.type === 'submit' && (!form || event.target !== form || handledForm === form)) return;
      if (form && event.type !== 'submit') {
        handledForm = form;
        setTimeout(() => { handledForm = null; }, 0);
      }
      const draft = read(input);
      if (transmitting || (draft.trim() && callback(draft))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
    for (const type of ['keydown', 'click', 'submit']) window.addEventListener(type, handle, capture);
    return () => listeners.abort();
  }

  function isInlineURLIcon(node, input) {
    if (!['chatgpt.com', 'chat.openai.com'].includes(location.hostname) ||
        !input.matches('.ProseMirror,[data-composer-markdown]') || node.localName !== 'span' ||
        node.hasAttribute('data-lexical-decorator')) return false;
    // Observed ChatGPT autolinks add two nested contenteditable=false spans
    // around an empty globe SVG. They are presentation, not file attachments.
    // Limit this exception to that marked icon; never exempt the whole link.
    const icon = node.closest('span[data-inline-url-icon].ProseMirror-widget[aria-hidden="true"][contenteditable="false"]');
    const link = icon?.closest('span[data-rich-text-generated-autolink][text-link-href]');
    return !!link && input.contains(link) && /^https?:\/\//i.test(link.getAttribute('text-link-href')) &&
      icon.textContent === '' && [icon, ...icon.querySelectorAll('*')].every(child =>
        ['span', 'svg', 'path'].includes(child.localName) && !child.hasAttribute('data-lexical-decorator') &&
        !child.matches('[role],[tabindex],[contenteditable="true"],[contenteditable="plaintext-only"]'));
  }

  function inputGuards(input) {
    const pastedText = input.closest('form')?.querySelectorAll(
      'button[aria-label="移除粘贴的文本附件"],button[aria-label="Remove pasted text attachment"]');
    return {composing, readonly: input.matches(':disabled,[readonly]'),
      attachments: [...input.querySelectorAll('img,[contenteditable="false"],[data-lexical-decorator]')]
        .filter(node => !isInlineURLIcon(node, input)).length + (pastedText?.length || 0)};
  }

  async function fill(input, text, check = () => {}, inserted = () => {}) {
    if (input instanceof HTMLTextAreaElement) {
      // Bypass React's instance setter so its normal input listener sees a change.
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      inserted(text);
      return;
    }
    const selection = getSelection();
    selection.selectAllChildren(input);
    if (input.matches('[data-lexical-editor="true"]')) {
      // Native multi-line insertText lets Chromium split DOM blocks outside
      // Lexical's model; reconciliation can discard everything after line one.
      // Let Lexical consume one controlled edit using the current DOM selection.
      // This does not read or write the system clipboard or page internals.
      const previous = read(input);
      const event = new InputEvent('beforeinput', {
        // Replacement avoids Lexical's insertText special case that treats
        // exactly two LF characters as one paragraph command. Supplying data
        // directly also keeps CR characters out of clipboard normalization.
        bubbles: true, cancelable: true, inputType: 'insertReplacementText', data: text,
      });
      input.dispatchEvent(event);
      if (event.defaultPrevented) { inserted(text); return; }
      // An unhandled event has no browser default. Fall back only while the
      // original editor and draft are intact; never repeat a handled edit.
      if (!input.isConnected || input !== composer() || read(input) !== previous) {
        throw Error('输入框内容已变化，已保留草稿。');
      }
    }
    // Chromium rewrites edge/repeated spaces as NBSP under white-space:normal.
    // Preserve the inserted characters instead of weakening the draft comparison.
    const whiteSpace = input.style.getPropertyValue('white-space');
    const priority = input.style.getPropertyPriority('white-space');
    try {
      input.style.setProperty('white-space', 'pre-wrap', 'important');
      // ChatGPT promotes a single large insertText into a pasted-text attachment.
      // Keep it as ordinary text with small native edits, letting the editor
      // reconcile between edits. This is one message and still one Send click.
      const chunkSize = ['chatgpt.com', 'chat.openai.com'].includes(location.hostname) &&
        input.matches('.ProseMirror,[data-composer-markdown]') ? 3000 : Math.max(1, text.length);
      let offset = 0;
      do {
        let end = Math.min(offset + chunkSize, text.length);
        if (end < text.length && (/[\uD800-\uDBFF]/.test(text[end - 1]) ||
            (text[end - 1] === '\r' && text[end] === '\n'))) end--;
        if (!document.execCommand('insertText', false, text.slice(offset, end))) {
          throw Error('编辑器不支持自动填入，请手动接管。');
        }
        offset = end;
        const expected = text.slice(0, offset);
        inserted(expected);
        if (offset < text.length) {
          await delay(0);
          check(expected);
          const range = selection.rangeCount === 1 ? selection.getRangeAt(0) : null;
          if (document.activeElement !== input || !range?.collapsed || !input.contains(range.endContainer)) {
            throw Error('输入焦点已变化，已暂停填入。');
          }
          const tail = range.cloneRange();
          tail.selectNodeContents(input);
          tail.setStart(range.endContainer, range.endOffset);
          if (tail.toString()) throw Error('输入位置已变化，已暂停填入。');
        }
      } while (offset < text.length);
    } finally {
      // A page input listener may have set a newer style while insertText ran.
      if (input.style.getPropertyValue('white-space') === 'pre-wrap' &&
          input.style.getPropertyPriority('white-space') === 'important') {
        if (whiteSpace) input.style.setProperty('white-space', whiteSpace, priority);
        else input.style.removeProperty('white-space');
      }
    }
  }

  function timeline(start) {
    let nodes = [...document.querySelectorAll(messages)];
    // During generation, avoid forcing layout for every historical turn.
    const index = start ? nodes.indexOf(start) : -1;
    if (index > 0) nodes = nodes.slice(index);
    return nodes.filter(node =>
      !node.parentElement?.closest(messages) && (folded.has(node) || visible(node)) &&
      !node.querySelector('[data-submission-echo],[data-pending-steering]'));
  }

  function messageKey(node) {
    for (const attr of ['data-accepted-prompt-id','data-chat-node-key','data-message-id']) {
      const id = node.getAttribute(attr);
      if (id?.trim()) return attr + ':' + id;
    }
    return null;
  }

  function author(node) {
    const generic = roles.map(attr => node.getAttribute(attr)).find(Boolean);
    const native = node.matches(nativeUser + ',' + chatgptUser) ? 'user' :
      node.matches(nativeAssistant + ',' + chatgptAssistant) ? 'assistant' : undefined;
    if (generic && native && generic !== native) return;
    return generic || native;
  }

  function body(node) {
    if (node.matches(chatgptUser + ',' + chatgptAssistant)) {
      const content = node.querySelectorAll(node.matches(chatgptUser) ? '[data-user-message-bubble]' : '[data-response-body]');
      return content.length === 1 ? content[0] : null;
    }
    if (node.matches(nativeUser)) return node.querySelector('[data-message-bubble]');
    if (node.matches(nativeAssistant)) {
      // Intranet Harness keeps the response markers but adds layout wrappers.
      // Use the explicit response seat as the boundary instead of a fixed depth.
      // Older unmarked seats retain the original narrow compatibility rule.
      const group = node.getAttribute('data-chat-group-part');
      if (group && group !== 'response') return null;
      const selector = group === 'response' ? '[data-text-interaction-source]' :
        ':scope > div > div > [data-text-interaction-source]';
      const responses = [...node.querySelectorAll(selector)].filter(content =>
        content.closest('[data-chat-flow-kind]') === node &&
        !content.closest('[data-chat-group-part="reasoning"],[data-chat-flow-kind="tool-call"],[data-tool][data-state]'));
      return responses.length === 1 ? responses[0] : null;
    }
    if (node.getAttribute('data-message-author-role') === 'assistant') {
      const markdown = node.querySelectorAll('.markdown');
      if (markdown.length) return markdown.length === 1 ? markdown[0] : null;
    }
    return node.querySelector('[data-message-content],[data-message-body]') || node;
  }

  function isLocalPayload(text) {
    return text.startsWith('这是本地工作区任务。') || text.startsWith('{"localWorkspaceTask":') ||
      /^\{"version":1,"taskId":"[^"\n]+","requestId":/.test(text);
  }

  function literalJSON(value) {
    // JSON Unicode escapes retain the exact logical string while keeping rich
    // editors from autolinking URLs or interpreting Markdown inside file data.
    // Encode string tokens only: JSON arrays/objects and metadata stay valid.
    return JSON.stringify(value).replace(/"(?:[^"\\]|\\.)*"/g, token => {
      const string = JSON.parse(token);
      return '"' + Array.from(string, char => /[\\"`*_[\]()~<>#!&/]/.test(char)
        ? '\\u' + char.charCodeAt(0).toString(16).padStart(4,'0')
        : JSON.stringify(char).slice(1,-1)).join('') + '"';
    });
  }

  // ChatGPT serializes unfenced rich user messages back to Markdown. In a JSON
  // string this can escape parentheses or add link wrappers, so the displayed
  // text is no longer the submitted payload. A literal fence preserves every
  // character without guessing how to reverse that lossy transformation.
  function wireText(text) {
    if (!['chatgpt.com','chat.openai.com'].includes(location.hostname) || !isLocalPayload(text)) return text;
    let value;
    if (text.startsWith('这是本地工作区任务。')) value = {localWorkspaceTask:text};
    else { try { value = JSON.parse(text); } catch { return text; } }
    text = literalJSON(value);
    const runs = text.match(/`+/g) || [];
    const fence = '`'.repeat(runs.reduce((length,run) => Math.max(length,run.length + 1),3));
    return fence + 'text\n' + text + '\n' + fence;
  }

  function originalQuestion(text) {
    const frame = text.match(/^(`{3,})text\n([\s\S]*)\n\1$/);
    if (frame) text = frame[2];
    try { const envelope = JSON.parse(text); if (typeof envelope.localWorkspaceTask === 'string') text = envelope.localWorkspaceTask; } catch { /* Legacy plain protocol. */ }
    if (!text.startsWith('这是本地工作区任务。')) return '';
    const marker = '\n用户需求：', at = text.indexOf(marker);
    return at < 0 ? '' : text.slice(at + marker.length);
  }

  async function restoreDraft(expected, replacement, valid, userRequested = false) {
    const input = composer(), href = location.href;
    if (!input || transmitting || !valid() || read(input) !== expected || busy()) return false;
    // Do not move focus away from another editor or interrupt a user action.
    if (!userRequested && document.activeElement && document.activeElement !== document.body && document.activeElement !== input) return false;
    function check(value) {
      const guards = inputGuards(input);
      if (!valid() || href !== location.href || composer() !== input || read(input) !== value ||
          guards.composing || guards.readonly || guards.attachments) throw Error('草稿已变化，停止恢复。');
    }
    try {
      check(expected);
      input.focus({preventScroll:true});
      await fill(input, replacement, check);
      check(replacement);
      return true;
    } catch { return false; }
  }

  function matchesText(node, text) {
    const content = body(node);
    if (!content) return false;
    // ChatGPT mounts its Show more/less control inside the user bubble.
    // Compare the actual prompt, including CSS-clamped text, without UI labels.
    const clean = content.cloneNode(true);
    for (const control of clean.querySelectorAll('button,[data-markdown-copy="exclude"],[data-thread-find-skip]')) control.remove();
    const values = [clean.textContent, editorText(clean), content.innerText];
    const expected = [text, wireText(text)];
    if (values.some(value => expected.some(raw => value?.trim() === raw.trim()))) return true;
    const frame = text.match(/^(`{3,})text\n([\s\S]*)\n\1$/);
    if (frame && ['chatgpt.com','chat.openai.com'].includes(location.hostname)) {
      // The current site sometimes renders the fence, sometimes a real code
      // block. Accept only the one explicitly marked literal block containing
      // the entire exact payload, with no additional message text outside it.
      const blocks = clean.querySelectorAll('pre[data-markdown-copy="code-block"] > code[data-language="text"][data-markdown-copy-content="true"]');
      if (blocks.length === 1 && clean.textContent === blocks[0].textContent && blocks[0].textContent === frame[2]) return true;
    }
    // Rich editors may render protocol paragraphs with extra blank lines.
    // JSON-escaped file contents remain unchanged by this display normalization.
    const protocol = isLocalPayload(frame ? frame[2] : text);
    return protocol && values.some(value => expected.some(raw => value?.trim().replace(/\n{2,}/g, '\n') === raw.trim().replace(/\n{2,}/g, '\n')));
  }

  function expandSubmittedPreview(node,text) {
    if(!['chatgpt.com','chat.openai.com'].includes(location.hostname)||!node.matches(chatgptUser))return;
    const content=body(node);
    if(!content)return;
    const buttons=[...node.querySelectorAll('button[aria-expanded="false"][data-markdown-copy="exclude"][data-thread-find-skip="true"]')]
      .filter(button=>visible(button)&&!button.matches(':disabled,[aria-disabled="true"]')&&/^(?:显示更多|展开|show more)$/i.test(button.textContent.trim()));
    if(buttons.length!==1)return;
    const clean=content.cloneNode(true);
    for(const control of clean.querySelectorAll('button,[data-markdown-copy="exclude"],[data-thread-find-skip]'))control.remove();
    const expected=text.trim();
    if(![clean.textContent,editorText(clean)].some(value=>{
      const preview=value?.trimEnd();
      return preview?.length>=100&&preview.length<expected.length&&expected.startsWith(preview);
    }))return;
    // Current ChatGPT physically omits the tail of long user messages until
    // expanded. This reveals only our new submission; a prefix never counts
    // as delivery. The ordinary exact comparison still checks the full body.
    buttons[0].click();
    return true;
  }

  function busy() {
    return [...document.querySelectorAll(generating)].some(visible);
  }

  function cloudToolsAfter(user) {
    if(!user||['chatgpt.com','chat.openai.com'].includes(location.hostname)||!user.matches(nativeUser))return [];
    const flow=user.closest('[data-chat-flow]')||user.parentElement;
    if(!flow)return [];
    // Public upstream ChatNodeSeat/ToolRow markers (da0d9842). Inspect only
    // actual tool-call seats after our acknowledged prompt, never JSON/text
    // quoted in an assistant answer, file body, or an earlier conversation.
    return [...flow.querySelectorAll('[data-chat-flow-kind="tool-call"] [data-tool][data-state]')].filter(card=>{
      if(card.closest('[data-text-interaction-source],[data-message-bubble]')||
          !(user.compareDocumentPosition(card)&Node.DOCUMENT_POSITION_FOLLOWING))return false;
      const variant=card.getAttribute('data-variant'),name=card.getAttribute('data-tool');
      return ['bash','read','search','write','edit','code'].includes(variant)||
        /^(?:bash|pwsh|echo|read|write|edit|grep|glob|apply_patch|run_code|exec_command|local_(?:list|read|read_many|overview|search|edit|create_file|create_directory|office_read|office_edit))$/.test(name);
    });
  }

  async function stopCloudTurn(valid,user) {
    if(!valid())return false;
    const activeTools=()=>cloudToolsAfter(user).some(card=>!['ok','error','stopped'].includes(card.getAttribute('data-state')));
    if(!busy()&&!activeTools())return true;
    const buttons=[...new Set(document.querySelectorAll(generating))].filter(node=>visible(node)&&node.matches('button,[role="button"]'));
    if(buttons.length!==1||buttons[0].matches(':disabled,[aria-disabled="true"]'))return false;
    buttons[0].click();
    const until=Date.now()+5000;
    while(valid()&&(busy()||activeTools())&&Date.now()<until)await delay(80);
    return valid()&&!busy()&&!activeTools();
  }

  async function send(text, expectedDraft, valid, beforeClick) {
    text = wireText(text);
    if (transmitting) {
      traceSend('prefill', 'failed', 'send-active', composer(), expectedDraft);
      throw Error('已有消息正在发送。');
    }
    sendTrace = [];
    const input = composer();
    if (!input) {
      traceSend('prefill', 'failed', 'no-editor', null, expectedDraft);
      throw Error('无法确认输入框，请手动接管。');
    }
    let stage = 'prefill';
    function check(expected) {
      if (!valid() || input !== composer() || busy()) {
        traceSend(stage, 'failed', input !== composer() ? 'editor-replaced' : 'state-changed', input, expected);
        throw Error('会话或编辑器状态发生变化，已暂停。');
      }
      const guards = inputGuards(input);
      if (guards.composing || guards.readonly || guards.attachments) {
        traceSend(stage, 'failed', guards.composing ? 'composing' : guards.readonly ? 'readonly' : 'attachment', input, expected);
        throw Error(guards.composing ? '输入法尚未完成编辑，请完成输入后继续。' : guards.readonly
          ? '输入框当前只读，已暂停自动发送。'
          : '输入框包含附件或无法识别的嵌入内容，已保留草稿，请手动接管。');
      }
      const actual = read(input);
      if (actual !== expected) {
        traceSend(stage, 'failed', difference(expected, actual), input, expected, actual);
        throw Error('输入框内容已变化，已保留草稿。');
      }
      traceSend(stage, 'ok', 'exact', input, expected, actual);
    }
    let inserted = null, submitted = false;
    transmitting = true;
    try {
      check(expectedDraft);
      stage = 'focus';
      input.focus({ preventScroll: true });
      check(expectedDraft);
      stage = 'after-fill';
      if (text !== expectedDraft) {
        await fill(input, text, check, expected => { inserted = expected; });
        await delay(70);
      }
      check(text);
      stage = 'wait-send';
      // ChatGPT replaces its voice button with Send only after the draft renders.
      const readyBy = Date.now() + 5000;
      let button;
      while (true) {
        check(text);
        button = sender(input);
        if (button && !button.matches(':disabled,[aria-disabled="true"]')) break;
        if (Date.now() >= readyBy) {
          traceSend(stage, 'failed', 'send-unavailable', input, text);
          throw Error('发送按钮不可用，请检查输入框并手动接管。');
        }
        await delay(100);
      }
      const previous = new Set(timeline());
      const expanded=new WeakSet();
      beforeClick?.();
      submitted = true;
      stage = 'ack';
      traceSend(stage, 'ok', 'ack-pending', input, text);
      dispatching = true;
      try { button.click(); } finally { dispatching = false; }
      const chatgpt = ['chatgpt.com','chat.openai.com'].includes(location.hostname);
      const clickedAt = Date.now();
      let pending = chatgpt;
      while (true) {
        if (!valid()) {
          traceSend(stage, 'failed', 'state-changed', input, text);
          throw Error('连接已变化，请核对发送结果。');
        }
        const thread = timeline();
        const candidate = thread.findLast(node => author(node) === 'user');
        if (candidate && !previous.has(candidate)) {
          if(matchesText(candidate, text)) {
            const key = messageKey(candidate);
            acknowledged.set(candidate, {key, text});
            traceSend(stage, 'ok', 'ack-confirmed', input, text);
            return candidate;
          }
          if(!expanded.has(candidate)&&expandSubmittedPreview(candidate,text))expanded.add(candidate);
        }
        // A cleared editor or pending echo may precede Harness acceptance.
        // Neither is proof of delivery. After a delayed timer always check
        // the transcript first, and never click again.
        if (!pending && (read(input) === '' || busy() || document.querySelector('[data-submission-echo],[data-pending-steering]'))) pending = true;
        if (Date.now() - clickedAt >= (pending ? 30000 : 7000)) {
          throw Error('无法确认消息是否送达，请核对对话。已停止自动重发。');
        }
        await delay(80);
      }
    } catch (error) {
      if (sendTrace.at(-1)?.status !== 'failed') {
        traceSend(stage, 'failed', stage === 'ack' ? 'ack-unconfirmed' :
          stage === 'after-fill' ? 'fill-failed' : 'send-error', input, stage === 'prefill' || stage === 'focus' ? expectedDraft : text);
      }
      // Roll back only our own unsubmitted fill. Never replace a newer user draft.
      const guards = inputGuards(input);
      if (inserted !== null && !submitted && input.isConnected && input === composer() && valid() &&
          document.activeElement === input && !guards.composing && !guards.readonly && !guards.attachments && read(input) === inserted) {
        try {
          await fill(input, expectedDraft, expected => {
            const current = inputGuards(input);
            if (!valid() || input !== composer() || current.composing || current.readonly || current.attachments || read(input) !== expected) {
              throw Error('草稿已变化，停止恢复。');
            }
          });
        } catch { /* Preserve the original failure and any newer draft. */ }
      }
      throw error;
    } finally {
      transmitting = false;
    }
  }

  const partial = '[data-streaming="true"],[data-is-streaming="true"],[aria-busy="true"],[data-status="streaming"],[data-talvt-turn-state="streaming"]';
  function streaming(node) {
    return node.matches(partial) || !!node.querySelector(partial) ||
      !!node.closest('[data-talvt-turn-state="streaming"]');
  }

  function complete(node) {
    if (node.matches(chatgptAssistant)) {
      const turn = node.closest('[data-talvt-turn-state]');
      return node.hasAttribute('data-final-response') && !!body(node) &&
        turn?.getAttribute('data-talvt-turn-state') === 'complete' && !turn.querySelector(partial);
    }
    if (node.matches(nativeAssistant)) return !!body(node);
    const turn = node.closest('article[data-testid^="conversation-turn-"]');
    if (turn && !turn.matches(partial) && !turn.querySelector(partial) && body(node)) {
      const copy = turn.querySelector('button[data-testid="copy-turn-action-button"]');
      if (copy && !copy.matches(':disabled,[aria-disabled="true"]')) return true;
    }
    return node.matches('[data-streaming="false"],[data-is-streaming="false"],[aria-busy="false"],[data-status="completed"],[data-status="finished"],[data-status="done"]') ||
      !!node.querySelector('[data-message-complete="true"],[data-testid="copy-turn-action-button"]');
  }

  function rawText(node) {
    const content = body(node);
    if (!content) return '';
    const blocks = content.querySelectorAll('pre code');
    if (blocks.length === 1) {
      const clean = content.cloneNode(true);
      for (const control of clean.querySelectorAll('pre,button,[data-code-block-banner],[data-text-interaction-exclude]')) control.remove();
      if (/^(?:json)?$/i.test(clean.textContent.trim())) return blocks[0].textContent.trim();
    }
    return (content.querySelector('br,p,div') ? content.innerText : content.textContent).trim();
  }

  // A remount is recoverable only with a unique, previously acknowledged
  // message ID and the complete original payload in the same conversation.
  function watchReply(onReply, onError, userMessage, resumed = false) {
    const receipt = acknowledged.get(userMessage);
    acknowledged.delete(userMessage);
    let candidate, lastText, since, missingSince, observedText = '', sawCompletion = false, lastProgress = Date.now();
    const timer = setInterval(poll, 150);
    function stop() { clearInterval(timer); }
    function fail(message) {
      stop();
      onError(Error(message));
    }
    function poll() {
      try { check(); }
      catch { fail('未能核实当前网页的回复，请检查对话后继续。'); }
    }
    function check() {
      const now = Date.now();
      const thread = timeline(userMessage);
      let anchor = thread.indexOf(userMessage);
      if (anchor < 0 && receipt?.key && !userMessage.isConnected) {
        const matches = thread.filter(node => author(node) === 'user' && messageKey(node) === receipt.key);
        if (!matches.length) {
          missingSince ??= now;
          candidate = null;
          if (now - missingSince < 2500) return;
        }
        if (matches.length === 1 && matchesText(matches[0],receipt.text)) {
          userMessage = matches[0];
          anchor = thread.indexOf(userMessage);
          candidate = null;
        }
      }
      if (anchor < 0 || (receipt?.key && messageKey(userMessage) !== receipt.key) ||
          (resumed && (!receipt || !matchesText(userMessage,receipt.text)))) {
        return fail('原问题已离开当前对话或无法核实，请重新连接。');
      }
      resumed = false;
      missingSince = undefined;
      const next = thread.slice(anchor + 1);
      if (next.some(node => author(node) !== 'assistant')) {
        return fail('对话出现额外消息，已暂停本地操作。');
      }
      if(cloudToolsAfter(userMessage).length) {
        stop();onError(Object.assign(Error('检测到 Harness 使用云端文件或命令工具，正在纠正本地调用通道。'),{code:'cloud-tool'}),userMessage);return;
      }
      const reply = next.at(-1);
      const text = next.map(rawText).join('\n\n');
      if (observedText !== text) {
        observedText = text; lastProgress = now; sawCompletion = false;
      }
      const generatingNow = busy() || next.some(streaming);
      const settled = !generatingNow && reply && text && next.every(complete);
      if (settled) {
        if (!sawCompletion) { sawCompletion = true; lastProgress = now; }
        const identity = messageKey(reply) || reply;
        if (candidate !== identity || lastText !== text) {
          candidate = identity; lastText = text; since = now;
        } else if (now - since >= 450) {
          stop(); return onReply(text, next);
        }
      } else {
        candidate = null;
      }
      // Measure inactivity, not total turn length. A renderer recycling an
      // unchanged node is not progress. Give a late final turn time to settle.
      if (now - lastProgress > (generatingNow ? 15 : 3) * 60000) {
        stop();
        if (receipt) acknowledged.set(userMessage,receipt);
        onError(Object.assign(Error('AI 回复长时间没有进展或未能完成，请检查当前对话后继续。'),
          {code:'reply-timeout'}),userMessage);
      }
    }
    poll();
    return stop;
  }

  function fold(element, label, group) {
    if (!element?.isConnected) return group;
    const previous=folded.get(element);
    if(previous) { previous.sync();return previous.details; }
    const article=element.closest('article[data-testid^="conversation-turn-"]');
    // A site may put both sides of an exchange in one article. Folding a
    // user question must leave the assistant's answer visible.
    const target=article && [...article.querySelectorAll(messages)].every(node=>author(node)===author(element)) ? article : element;
    if (folded.has(target)) { const record=folded.get(target);folded.set(element,record);record.sync();return record.details; }
    let details = group;
    if (!details?.isConnected) {
      details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.style.cssText = 'cursor:pointer;font:13px/1.6 system-ui;color:inherit;padding:6px 12px;overflow-wrap:anywhere;';
      details.style.cssText = 'margin:6px 0;border-radius:10px;background:rgba(112,140,150,.1);';
      details.dataset.localWorkspaceFold='';
      details.append(summary);
      target.before(details);
      foldGroups.set(details,new Set());
    }
    details.firstElementChild.textContent = label;
    // Keep the original message where the chat framework mounted it.
    const display = target.style.display;
    const sync = () => {
      if(target.isConnected && !details.isConnected)target.before(details);
      target.style.display = details.open ? display : 'none';
    };
    details.addEventListener('toggle', sync);
    const record={details,sync};
    folded.set(element, record);
    folded.set(target, record);
    foldGroups.get(details).add(target);
    sync();
    return details;
  }

  function foldHistory() {
    if(transmitting)return;
    for(const [details,targets] of foldGroups) {
      for(const target of targets)if(!target.isConnected)targets.delete(target);
      if(!targets.size){details.remove();foldGroups.delete(details);}
      else for(const target of targets)folded.get(target).sync();
    }
    for(const node of timeline()) {
      if(author(node)!=='user' || folded.has(node))continue;
      const text=rawText(node);
      if(!text)continue;
      const question=originalQuestion(text);
      let label=question || text;
      // Historical protocol results need a short heading, never a huge JSON
      // dump in the collapsed summary. The full message stays in place.
      if(!question) {
        let value=text;
        const frame=value.match(/^(`{3,})text\n([\s\S]*)\n\1$/);
        if(frame)value=frame[2];
        try {
          const result=JSON.parse(value);
          if(result.version===1&&typeof result.taskId==='string'&&typeof result.tool==='string'&&result.tool.startsWith('local_'))
            label='本地工具结果 · '+result.tool;
        } catch { /* Ordinary user message. */ }
      }
      label=label.replace(/\s+/g,' ').trim();
      fold(node,'用户消息 · '+(label.length>100?label.slice(0,100)+'…':label));
    }
  }

  globalThis.HarnessAdapter = { composer, read, session, pendingSession, onSend, send, watchReply, fold, foldHistory, intent, diagnostics, diagnosticTrace,
    wireText, originalQuestion, restoreDraft, readyDraft, stopCloudTurn };
})();
