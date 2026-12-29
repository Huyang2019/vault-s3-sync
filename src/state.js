const digestGroup = 'local-digests-v1';

function finish(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || Error('设备同步记录保存失败。'));
  });
}

function openDatabase(vaultId) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('vault-s3-sync/' + vaultId, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function forgetMatchingBaselines(vaultId, matches) {
  const db = await openDatabase(vaultId);
  try {
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      for (const key of keys.result) {
        const [group, path] = key;
        if (group !== digestGroup && !group.startsWith('history:') && !group.startsWith('switch:') && matches(path)) store.delete(key);
      }
    };
    await finish(tx);
  } finally { db.close(); }
}

export async function openIndex(vaultId, scope) {
  const db = await openDatabase(vaultId);
  const groupRange = group => IDBKeyRange.bound([group, ''], [group, []]);
  async function load(group) {
    const tx = db.transaction('files');
    const store = tx.objectStore('files');
    const range = groupRange(group);
    const keys = store.getAllKeys(range);
    const values = store.getAll(range);
    await finish(tx);
    return new Map(keys.result.map((key, i) => [key[1], values.result[i]]));
  }
  async function save(group, changes, pending) {
    if (!changes.size) return;
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    try {
      for (const [path, value] of changes) {
        if (value === null) store.delete([group, path]);
        else store.put(value, [group, path]);
      }
      // Replaced by the settled baseline only after both writes succeed.
      if (pending) store.put({ pendingNote: pending.note }, [scope, pending.path]);
    } catch (error) {
      // A synchronous put/delete error does not abort already queued requests.
      tx.abort();
      throw error;
    }
    await finish(tx);
  }
  return {
    close: () => db.close(),
    load: () => load(scope),
    async clear() {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete(groupRange(scope));
      await finish(tx);
    },
    save: changes => save(scope, changes),
    history: path => load('history:' + JSON.stringify([scope, path])),
    archive: (path, snapshot, note) => save('history:' + JSON.stringify([scope, path]),
      new Map([[crypto.randomUUID(), { ...snapshot, time: Date.now() }]]), note && { path, note }),
    loadDigests: () => load(digestGroup),
    saveDigests: changes => save(digestGroup, changes)
  };
}

