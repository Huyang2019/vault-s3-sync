import { createHash } from 'node:crypto';
import { sha256, destination } from '../src/s3.js';

export const bytes = value => typeof value === 'string' ? new TextEncoder().encode(value).buffer : value;

export function device(start = {}) {
  const content = new Map(Object.entries(start).map(([k, v]) => [k, bytes(v)]));
  return {
    content, configDir: '.obsidian', normal: p => p, folders: () => [], backups: [],
    files: () => new Map([...content].map(([p, v]) => [p, { size: v.byteLength }])),
    read: async p => {
      if (!content.has(p)) throw Error('missing ' + p);
      return content.get(p);
    },
    async assertMissing(p) { if (content.has(p)) throw Error('exists'); },
    backup(p, data, side) { this.backups.push([p, data, side]); },
    async write(p, data, expected) {
      const cur = content.has(p) ? await sha256(content.get(p)) : null;
      if (expected !== cur) throw Error('local changed');
      content.set(p, data);
    },
    async trash(p) { content.delete(p); }
  };
}

export function service() {
  const data = new Map();
  return {
    data, verifyWrites: async () => {},
    list: async () => new Map([...data].map(([p, { etag, bytes }]) => [p, { etag, size: bytes.byteLength }])),
    get: async (p, entry) => {
      if (data.get(p)?.etag !== entry.etag) throw Error('412');
      return data.get(p).bytes;
    },
    async remove(p, entry, beforeDelete) {
      await beforeDelete();
      if (data.get(p)?.etag !== entry.etag) throw Error('412');
      data.delete(p);
    },
    put: async (p, body, old) => {
      if (data.get(p)?.etag !== old?.etag) throw Error('412');
      const etag = '"' + createHash('md5').update(new Uint8Array(body)).digest('hex') + '"';
      data.set(p, { etag, bytes: body });
      return etag;
    }
  };
}

export async function sync(local, cloud, base, options) {
  const { planSync, applyPlan } = await import('../src/sync.js');
  const rows = await planSync(local, cloud, base);
  const counts = await applyPlan(rows, local, cloud, base, () => {}, () => {}, options);
  return { rows, counts };
}

export function encryptionEnv() {
  const settings = { bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true };
  const history = new Map();
  const stored = {
    keys: new Map(),
    getSecret(k) { return this.keys.get(k); },
    setSecret(k, v) { this.keys.set(k, v); }
  };
  let seq = 0;
  const versions = key => history.get(key) || [];
  const latest = key => versions(key)[0];
  const entries = prefix => new Map([...history].filter(([k, [v]]) => k.startsWith(prefix) && !v.deleted)
    .map(([key, [v]]) => [key, { size: v.size, etag: v.etag }]));
  const check = (key, item) => {
    if (item && (item.etag !== latest(key)?.etag || item.size !== latest(key)?.size)) throw Error('mismatch ' + key);
  };
  const raw = {
    ...destination(settings), oss: true,
    verifyWrites() {}, prepareDelete() {},
    listForMigration: () => entries(''),
    page: (_token, _max, prefix) => ({ files: entries(prefix || ''), next: null }),
    list: (_progress, prefix) => entries(prefix || ''),
    get(key, item) { check(key, item); return latest(key).bytes; },
    put(key, body, item) {
      if (item) check(key, item);
      const value = { id: String(++seq), bytes: body, etag: '"v' + seq + '"', size: body.byteLength };
      history.set(key, [value, ...versions(key)]);
      return value.etag;
    },
    versionPage(key) { return { versions: versions(key).map(({ bytes, ...v }) => ({ ...v })), next: null }; },
    readVersion(key, item) { return versions(key).find(v => v.id === item.id).bytes; },
    assertVersion: check,
    assertMissing: key => { if (latest(key) && !latest(key).deleted) throw Error('exists'); },
    async remove(key, item, validate) {
      check(key, item);
      await validate?.();
      history.get(key).unshift({ id: String(++seq), deleted: true });
    }
  };
  return { settings, history, stored, latest, raw };
}

export function pluginEnv() {
  const id = 'example', dir = 'config/plugins/', keySuffix = id + '.json';
  const storage = new Map(), files = new Map(), dirs = new Set(['config', 'config/plugins', dir + id]);
  const app = {
    loadLocalStorage: k => storage.get(k),
    saveLocalStorage: (k, v) => storage.set(k, structuredClone(v))
  };
  const adapter = {
    exists: p => files.has(p) || dirs.has(p),
    mkdir: p => dirs.add(p),
    read(p) { if (!files.has(p)) throw Error('missing ' + p); return files.get(p); },
    stat: p => files.has(p) ? { type: 'file', size: Buffer.byteLength(files.get(p)) } : null,
    list: () => ({ folders: [dir + id] }),
    write: (p, v) => files.set(p, v),
    rename(from, to) {
      if (dirs.has(from)) {
        dirs.add(to);
        for (const p of [...files.keys()]) if (p.startsWith(from + '/')) adapter.rename(p, to + p.slice(from.length));
        dirs.delete(from);
        return;
      }
      files.set(to, files.get(from));
      files.delete(from);
    }
  };
  const local = { configDir: 'config', vault: { adapter } };
  const plugin = { app, local, settings: { uploadLimitMiB: 5, downloadLimitMiB: 5 } };
  const pack = (main, styles, version) => ({
    'main.js': main, 'styles.css': styles,
    'manifest.json': JSON.stringify({ id, name: '示例', version })
  });
  const set = data => { for (const [n, v] of Object.entries(data)) files.set(dir + id + '/' + n, v); };
  return { id, dir, keySuffix, app, files, adapter, local, plugin, pack, set };
}
