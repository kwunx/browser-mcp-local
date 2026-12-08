(() => {
  'use strict';
  const patterns = chrome.runtime.getManifest().content_scripts.flatMap(script => script.matches);
  function allowed(value) {
    let url;
    try { url = new URL(value); } catch { return false; }
    return patterns.some(pattern => {
      const prefix = pattern.endsWith('*');
      const address = prefix ? pattern.slice(0,-1) : pattern;
      if (address.includes('*')) return false;
      const target = new URL(address);
      return url.origin === target.origin &&
        (prefix ? url.pathname.startsWith(target.pathname) : url.pathname === target.pathname);
    });
  }
  function label(value) {
    try {
      const {hostname} = new URL(value);
      if (hostname === 'chatgpt.com' || hostname === 'chat.openai.com') return 'ChatGPT';
    } catch { /* No page is connected yet. */ }
    return 'Harness';
  }
  globalThis.WorkspaceSite = Object.freeze({allowed,label});
})();
