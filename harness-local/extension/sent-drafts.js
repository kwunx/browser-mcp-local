// Only fingerprints of exactly acknowledged extension messages are retained.
// Never persist file contents, questions, handles, grants, or conversation IDs.
const SentDrafts = (() => {
  const lifetime = 24 * 60 * 60 * 1000;
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('workspace-sent-drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('fingerprints', {keyPath:'key'});
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { database = null; throw error; });
    return database;
  }
  async function run(origin, fingerprint, remember) {
    const db = await open(), now = Date.now(), key = origin + '|' + fingerprint;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('fingerprints', remember ? 'readwrite' : 'readonly');
      const store = tx.objectStore('fingerprints');
      let found = false;
      if (remember) {
        const request = store.getAll();
        request.onsuccess = () => {
          const recent = request.result.filter(item => item.expires > now && item.key !== key)
            .sort((a,b) => b.expires - a.expires);
          const keep = new Set(recent.slice(0,127).map(item => item.key));
          for (const item of request.result) if (!keep.has(item.key)) store.delete(item.key);
          store.put({key, expires:now + lifetime});
        };
      } else {
        const request = store.get(key);
        request.onsuccess = () => { found = !!request.result && request.result.expires > now; };
      }
      tx.oncomplete = () => resolve(remember || found);
      tx.onerror = tx.onabort = () => reject(tx.error || Error('Draft fingerprint unavailable'));
    });
  }
  return {run};
})();
