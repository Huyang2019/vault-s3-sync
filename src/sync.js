import { sha256 } from './s3.js';
import { DigestCache } from './digests.js';

export const BACKUPS = '云笺冲突副本';
export const MIB = 1024 * 1024;
export const DEFAULT_LIMIT_MIB = 128;
export const DEFAULT_DELETE_BATCH_LIMIT = 10;
export const fold = path => path.normalize('NFC').toLowerCase();

export function validLimitMiB(value) {
  return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value * MIB);
}

export function validDeleteBatchLimit(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function wantsRemoteDelete(row) {
  return row.action !== 'excluded' && (row.choice || row.action) === 'deleteRemote';
}

export function compileExclusions({ excludedFolders = '', excludedExtensions = '' } = {}) {
  if (typeof excludedFolders !== 'string' || typeof excludedExtensions !== 'string') {
    throw Error('请在插件设置中重新填写排除规则。');
  }
  const entries = (text, separator) => text.split(separator).map(value => value.trim()).filter(Boolean);
  const folders = entries(excludedFolders, /[\r\n]+/).map(value => {
    const path = value.replace(/\\/g, '/').replace(/\/+$/, '');
    if (/[<>:"|?*\x00-\x1f\x7f]/.test(path) || path.split('/').some(part =>
      !part || part === '.' || part === '..' || part.trim() !== part)) {
      throw Error('排除目录须填写相对笔记库的路径 · ' + value);
    }
    return fold(path) + '/';
  });
  const extensions = entries(excludedExtensions, /[\r\n,，]+/).map(value => {
    const extension = value.replace(/^\./, '');
    if (extension.split('.').some(part => !part || /[\s/\\<>:"|?*\x00-\x1f\x7f]/.test(part))) {
      throw Error('排除文件类型须填写扩展名 · ' + value);
    }
    return '.' + fold(extension);
  });
  if (!folders.length && !extensions.length) return () => '';
  return path => {
    const name = fold(path);
    const folder = folders.find(prefix => name.startsWith(prefix));
    if (folder) return '已排除目录 ' + folder;
    const extension = extensions.find(suffix => name.endsWith(suffix));
    return extension ? '已排除文件类型 ' + extension : '';
  };
}

function matchesListing(md5, size, entry) {
  if (size !== entry.size) return false;
  if (entry.size === 0) return true;
  const tag = entry.etag.replace(/^"([a-f0-9]{32})"$/i, '$1');
  return md5 === tag.toLowerCase();
}

function displayMiB(bytes) {
  return `${Number((bytes / MIB).toFixed(2))} MiB`;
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

export async function planSync(local, remote, baseline, active = () => {}, cache = new DigestCache(), settings = {}) {
  const { uploadLimitMiB = DEFAULT_LIMIT_MIB, downloadLimitMiB = DEFAULT_LIMIT_MIB } = settings;
  const uploadLimit = uploadLimitMiB * MIB;
  const downloadLimit = downloadLimitMiB * MIB;
  const excluded = compileExclusions(settings);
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
    const excludedReason = excluded(path);
    if (excludedReason) {
      if (file || entry) rows.push({ path, action: 'excluded', reason: excludedReason });
      continue;
    }
    const row = { path, entry, localSize: file?.size, hash: null, action: 'same' };
    rows.push(row);
    if (issue || local.normal(path) !== path || collision(path)) {
      row.action = 'skip';
      row.reason = issue || '路径冲突或会被规范化';
      continue;
    }
    const blocked = {};
    if (row.localSize > uploadLimit) blocked.up = `本地约 ${displayMiB(row.localSize)}，超过 ${uploadLimitMiB} MiB 上传上限`;
    if (entry?.size > downloadLimit) blocked.down = `云端约 ${displayMiB(entry.size)}，超过 ${downloadLimitMiB} MiB 下载上限`;
    if (blocked.up || blocked.down) row.blocked = blocked;
    if (blocked.up && (!entry || (base?.etag === entry.etag && row.localSize !== entry.size))) {
      row.action = 'skip';
      row.reason = blocked.up;
      continue;
    }
    const overBothLimits = Boolean(blocked.up && blocked.down);
    const ossChecksumCandidate = remote.oss && file && entry && file.size > 0 &&
      file.size === entry.size && !/^"?[a-f0-9]{32}"?$/i.test(entry.etag);
    const canStreamComparison = ossChecksumCandidate && local.canStreamDigests;
    let digest, cloudCrc64;
    if (ossChecksumCandidate && base?.etag !== entry.etag) {
      if (overBothLimits && !canStreamComparison) {
        digest = await cache.get(local, path, file.size, { cachedOnly: true, crc64: true });
      }
      if (!overBothLimits || canStreamComparison || digest) cloudCrc64 = await remote.getOssCrc64(path, entry);
      active();
    }
    if (file && !digest) {
      // Desktop can compare a large OSS file without buffering it or transferring it.
      const streamComparison = canStreamComparison && (cloudCrc64 != null || base?.etag === entry.etag);
      digest = await cache.get(local, path, file.size, { cachedOnly: overBothLimits && !streamComparison, crc64: cloudCrc64 != null });
    }
    if (digest) row.hash = digest.hash;
    const crc64Match = cloudCrc64 != null && typeof digest?.crc64 === 'string' ? cloudCrc64 === digest.crc64 : null;
    if (file && entry && !digest && file.size !== entry.size) {
      row.action = 'skip';
      row.reason = `${blocked.up} · ${blocked.down}`;
      continue;
    }
    if (!file && !entry) row.action = 'forget';
    else if (!file && entry && base?.etag === entry.etag) {
      row.action = 'deleteRemote';
      if (base.pendingDelete) row.reason = '等待手动确认后删除云端文件';
    }
    else if (!file || !entry) {
      row.action = base ? 'missing' : (file ? 'up' : 'down');
      if (!file && base) row.reason = '本地已移除，云端有改动';
    } else if (!digest) row.action = 'review';
    else if (base?.etag === entry.etag) row.action = base.hash === row.hash ? 'same' : 'up';
    else if (crc64Match) {
      row.action = 'same';
      row.verifiedByOssCrc64 = true;
    } else if (matchesListing(digest.md5, file.size, entry)) row.action = 'same';
    else if (base && base.hash === row.hash) row.action = 'down';
    else if (crc64Match === false || base || file.size !== entry.size) {
      row.action = 'conflict';
      if (crc64Match === false) row.reason = '两端 CRC-64 校验值不同';
    } else row.action = 'review';
    if (row.action === 'review') {
      const multipart = /^"?[a-f0-9]{32}-\d+"?$/i.test(entry.etag);
      const detail = multipart ? '云端为分片上传，内容尚未核对' : '内容尚未核对';
      row.reason = `两端均约 ${displayMiB(file.size)}，${detail}`;
    }
    if (row.blocked) {
      if (needsVersionChoice(row.action)) {
        const limits = [blocked.up, blocked.down].filter(Boolean);
        if (blocked.down && !blocked.up) {
          blocked.up = `采用本地版本需要先备份云端文件。${blocked.down}`;
          limits.push('采用本地版本也需先下载云端备份');
        }
        row.reason = [row.reason || '两端内容冲突', ...limits].join(' · ');
      } else {
        const transfer = row.action === 'missing' ? (file ? 'up' : 'down') : row.action;
        if (blocked[transfer]) {
          row.action = 'skip';
          row.reason = blocked[transfer];
        }
      }
    }
  }
  return rows;
}

export async function applyPlan(rows, local, remote, baseline, checkpoint, active = () => {},
    { manual = true, deleteMode = 'manual', deleteBatchLimit = DEFAULT_DELETE_BATCH_LIMIT, batchApproved = false } = {}) {
  const counts = { up: 0, down: 0, deleteRemote: 0, pendingDelete: 0, conflict: 0, review: 0, missing: 0, skip: 0, excluded: 0 };
  const deletions = rows.filter(wantsRemoteDelete);
  const batch = deletions.length >= deleteBatchLimit;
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
    else if (old?.hash === value.hash && old.etag === value.etag && old.pendingDelete === value.pendingDelete) return;
    else baseline.set(path, value);
    dirty.set(path, value);
  }
  try {
    if (batch) {
      // Keep deferred paths on hold even if later syncs see fewer deletions.
      for (const { path } of deletions) {
        const base = baseline.get(path);
        if (base && !base.pendingDelete) record(path, { ...base, pendingDelete: true });
      }
      await flush();
    }
    // Upload renamed files before removing their old cloud paths.
    for (const row of [...rows.filter(row => !wantsRemoteDelete(row)), ...deletions]) {
      active();
      if (dirty.size >= 128) await flush();
      if (row.action === 'excluded') { counts.excluded++; continue; }
      const { path, hash, entry, localSize } = row;
      const action = row.choice || row.action;
      if (action === 'same') { record(path, { hash, etag: entry.etag }); continue; }
      if (action === 'forget') { record(path, null); continue; }
      if (['conflict', 'review', 'missing', 'skip'].includes(action)) { counts[action]++; continue; }
      try {
        if (row.blocked?.[action]) throw Error(row.blocked[action]);
        if (action === 'up') {
          if (!checked) { await remote.verifyWrites(); checked = true; }
          if (needsVersionChoice(row.action)) await local.backup(path, await remote.get(path, entry), '云端');
          const data = await local.read(path, localSize);
          if (await sha256(data) !== hash) throw Error('本地文件已变更，请重新预览。');
          active();
          const etag = await remote.put(path, data, entry);
          record(path, { hash, etag });
        } else if (action === 'down') {
          const bytes = await remote.get(path, entry);
          const newHash = await sha256(bytes);
          active();
          await local.write(path, bytes, hash, needsVersionChoice(row.action), localSize);
          record(path, { hash: newHash, etag: entry.etag });
        } else if (action === 'deleteRemote') {
          const needsApproval = manual ? batch && !batchApproved : deleteMode !== 'scheduled' ||
            batch || baseline.get(path)?.pendingDelete;
          if (needsApproval) { counts.pendingDelete++; continue; }
          await remote.remove(path, entry, async () => {
            await local.assertMissing(path);
            active();
          });
          record(path, null);
        } else throw Error('未知同步操作。');
        counts[action]++;
      } catch (error) { throw Error(path + ' — ' + error.message); }
    }
  } finally { await flush(); }
  return counts;
}

