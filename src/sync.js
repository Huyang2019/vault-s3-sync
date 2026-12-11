import { sha256 } from './s3.js';
import { DigestCache } from './digests.js';

export const BACKUPS = '云笺冲突副本';
export const LIMIT = 128 * 1024 * 1024;
export const fold = path => path.normalize('NFC').toLowerCase();

function matchesListing(md5, size, entry) {
  if (size !== entry.size) return false;
  if (entry.size === 0) return true;
  const tag = entry.etag.replace(/^"([a-f0-9]{32})"$/i, '$1');
  return md5 === tag.toLowerCase();
}

export function needsVersionChoice(action) {
  return action === 'conflict' || action === 'review';
}

export function pathIssue(path, configDir) {
  const parts = path.split('/');
  const name = fold(path);
  if (parts.some(p => p.startsWith('.') && p !== '..' && p !== '.') ||
      [configDir, BACKUPS].filter(Boolean).map(fold).some(p => name === p || name.startsWith(p + '/'))) return 'excluded';
  if (parts.some(p => !p || p === '.' || p === '..' || p.trim() !== p || /[. ]$/.test(p) ||
      // eslint-disable-next-line no-control-regex -- Reject object keys with unsafe file-name characters.
      /[<>:"\\|?*\x00-\x1f\x7f]/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) return '路径无法在各设备安全使用';
  return '';
}

function collisionIndex(files, folders) {
  const names = new Map();
  const bad = new Set();
  function add(path, type) {
    const key = fold(path);
    const value = type + path;
    if (names.has(key) && names.get(key) !== value) bad.add(key);
    names.set(key, value);
  }
  for (const folder of folders) add(folder, 'd');
  for (const path of files) {
    add(path, 'f');
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) add(path.slice(0, i), 'd');
  }
  return path => {
    if (bad.has(fold(path))) return true;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) if (bad.has(fold(path.slice(0, i)))) return true;
    return false;
  };
}

export async function planSync(local, remote, baseline, active = () => {}, cache = new DigestCache()) {
  const cloud = await remote.list();
  const files = local.files();
  cache.prune(files);
  const paths = [...new Set([...files.keys(), ...cloud.keys(), ...baseline.keys()])].sort();
  const collision = collisionIndex(paths.filter(p => files.has(p) || cloud.has(p)), local.folders());
  const rows = [];
  for (const path of paths) {
    active();
    const file = files.get(path);
    const entry = cloud.get(path);
    const base = baseline.get(path);
    const issue = pathIssue(path, local.configDir);
    if (issue === 'excluded') continue;
    const row = { path, entry, hash: null, action: 'same' };
    rows.push(row);
    if (issue || local.normal(path) !== path || collision(path) || Math.max(file?.size || 0, entry?.size || 0) > LIMIT) {
      row.action = 'skip';
      row.reason = issue || (local.normal(path) !== path || collision(path) ? '路径冲突或会被规范化' : '文件超过 128 MiB');
      continue;
    }
    const digest = file ? await cache.get(local, path, file.size) : null;
    if (digest) row.hash = digest.hash;
    if (!file && !entry) row.action = 'forget';
    else if (!file || !entry) row.action = base ? 'missing' : (file ? 'up' : 'down');
    else if (base?.etag === entry.etag) row.action = base.hash === row.hash ? 'same' : 'up';
    else if (matchesListing(digest.md5, file.size, entry)) row.action = 'same';
    else if (base && base.hash === row.hash) row.action = 'down';
    else if (base || file.size !== entry.size) row.action = 'conflict';
    else {
      row.action = 'review';
      row.reason = '同名同大小，云端校验值无法确认内容一致';
    }
  }
  return rows;
}

export async function applyPlan(rows, local, remote, baseline, checkpoint, active = () => {}) {
  const counts = { up: 0, down: 0, conflict: 0, review: 0, missing: 0, skip: 0 };
  const dirty = new Map();
  let checked = false;
  async function flush() {
    if (!dirty.size) return;
    await checkpoint(dirty);
    dirty.clear();
  }
  function record(path, value) {
    const old = baseline.get(path);
    if (!value) baseline.delete(path);
    else if (old?.hash === value.hash && old.etag === value.etag) return;
    else baseline.set(path, value);
    dirty.set(path, value);
  }
  try {
    for (const row of rows) {
      active();
      if (dirty.size >= 128) await flush();
      const { path, hash, entry } = row;
      const action = row.choice || row.action;
      if (action === 'same') { record(path, { hash, etag: entry.etag }); continue; }
      if (action === 'forget') { record(path, null); continue; }
      if (['conflict', 'review', 'missing', 'skip'].includes(action)) { counts[action]++; continue; }
      try {
        if (action === 'up') {
          if (!checked) { await remote.verifyWrites(); checked = true; }
          if (needsVersionChoice(row.action)) await local.backup(path, await remote.get(path, entry), '云端');
          const data = await local.read(path);
          if (await sha256(data) !== hash) throw Error('本地文件已变更，请重新预览。');
          active();
          const etag = await remote.put(path, data, entry);
          record(path, { hash, etag });
        } else if (action === 'down') {
          const bytes = await remote.get(path, entry);
          const newHash = await sha256(bytes);
          active();
          await local.write(path, bytes, hash, needsVersionChoice(row.action));
          record(path, { hash: newHash, etag: entry.etag });
        } else throw Error('未知同步操作。');
        counts[action]++;
      } catch (error) { throw Error(path + ' — ' + error.message); }
    }
  } finally { await flush(); }
  return counts;
}

