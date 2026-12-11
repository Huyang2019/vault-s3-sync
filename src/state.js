function finish(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || Error('设备同步记录保存失败。'));
  });
}

export async function openIndex(vaultId, scope) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('vault-s3-sync/' + vaultId, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function load(group) {
    const tx = db.transaction('files');
    const store = tx.objectStore('files');
    const range = IDBKeyRange.bound([group, ''], [group, []]);
    const keys = store.getAllKeys(range);
    const values = store.getAll(range);
    await finish(tx);
    return new Map(keys.result.map((key, i) => [key[1], values.result[i]]));
  }
  async function save(group, changes) {
    if (!changes.size) return;
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    for (const [path, value] of changes) {
      if (value === null) store.delete([group, path]);
      else store.put(value, [group, path]);
    }
    await finish(tx);
  }
  const digestGroup = 'local-digests-v1';
  return {
    close: () => db.close(),
    load: () => load(scope),
    save: changes => save(scope, changes),
    loadDigests: () => load(digestGroup),
    saveDigests: changes => save(digestGroup, changes)
  };
}

