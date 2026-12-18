import { PLUGIN_PREFIX, sha256 } from './s3.js';
import { prepareMerge, mergedText, commitNote } from './merge.js';
import { DigestCache } from './digests.js';
import { prepareMoveChecksums, groupLocalMoves, applyLocalMove } from './moves.js';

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

export function isDeleteBatch(rows, limit) {
  // A preview choice must never lower the original batch's protection.
  return rows.filter(row => row.action === 'deleteRemote' || row.action === 'move' || row.action === 'trashLocal').length >= limit;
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

// Across modes the ETags are unrelated. Only a verified destination digest
// can rebind a path previously synced on this device. Keep the old hash
// for detecting moves and one-sided edits, never the old mode's ETag.
export function carryBaselines(baseline, previous, versions) {
  for (const [path, old] of previous) {
    if (!/^[a-f0-9]{64}$/.test(old?.hash) || path.startsWith(PLUGIN_PREFIX) || baseline.has(path)) continue;
    const entry = versions.get(path);
    const next = { ...old, etag: entry?.digest === old.hash ? entry.etag : null };
    // A skipped removal inferred across modes still needs manual approval.
    if (entry) next.pendingDelete = true;
    baseline.set(path, next);
  }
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

function protectRenames(rows, files, baseline, local, lastSync) {
  const removals = rows.filter(row => row.action === 'deleteRemote');
  if (!removals.length) return;
  const ready = new Set();
  const unresolved = new Map();
  let recentBlocker = false;
  for (const row of rows) {
    const file = files.get(row.path);
    if (!file) continue;
    if (row.action === 'up' || row.action === 'same') ready.add(row.path);
    else {
      // Offline moves have no rename event. Use a digest when available;
      // never read excluded or oversized files just to infer a move.
      const key = row.hash ?? file.size;
      unresolved.set(key, unresolved.has(key) ? null : row.path);
      // A move followed by an offline edit can change both size and digest.
      if (!baseline.has(row.path) && file.mtime >= lastSync) recentBlocker = true;
    }
  }
  for (const row of removals) {
    const base = baseline.get(row.path);
    const moved = local.renames?.get(row.path) || local.renames?.get(base.renamedTo);
    let target = moved?.path ?? base.renamedTo;
    if (target === undefined) target = unresolved.get(unresolved.has(base.hash) ? base.hash : row.entry.size);
    // null marks an ambiguous move. Only an explicit manual choice can clear it.
    if (target === undefined && recentBlocker) target = null;
    if (target === undefined || target === row.path) continue;
    row.renamedTo = target;
    if (ready.has(target)) continue;
    row.reason = target ? '可能已改名或移动，新路径尚未同步 · ' + target :
      '无法排除改名或移动，请手动核对';
    row.holdDelete = true;
    row.choice = 'skip';
  }
}

function groupMoves(rows, baseline, local, encrypted) {
  const sources = new Map(), targets = new Map();
  const reserved = new Set();
  function add(index, hash, row) {
    if (!index.has(hash)) index.set(hash, []);
    index.get(hash).push(row);
  }
  for (const row of rows) {
    if (row.action === 'deleteRemote') {
      add(sources, baseline.get(row.path).hash, row);
      if (row.renamedTo) reserved.add(row.renamedTo);
    }
    if ((row.action === 'same' || row.action === 'up' && !row.entry ||
        row.action === 'skip' && !row.entry && row.blocked?.up) && row.hash) add(targets, row.hash, row);
  }
  const paired = new Set();
  for (const [hash, oldRows] of sources) {
    const candidates = targets.get(hash) || [];
    for (const old of oldRows) {
      // Ambiguous moves stay on hold even if an unrelated copy has the same digest.
      if (old.renamedTo === null) continue;
      const known = local.renames?.get(old.path)?.path || old.renamedTo;
      const matches = candidates.filter(row => row.localSize === old.entry.size &&
        (known ? row.path === known : !reserved.has(row.path) && oldRows.length === 1 &&
          (!baseline.has(row.path) || row.path.split('/').pop() === old.path.split('/').pop())));
      if (matches.length !== 1 || paired.has(matches[0])) {
        if (candidates.length) {
          old.holdDelete = true;
          old.choice = 'skip';
          old.reason = '有内容相同的本地文件，无法确认移动目标，请手动核对';
        }
        continue;
      }
      const dest = matches[0];
      if (dest.blocked?.up && !dest.entry && encrypted) {
        old.action = 'skip';
        old.reason = '加密移动需要重新上传，超过上限，保留原路径';
        continue;
      }
      paired.add(dest);
      dest.action = 'move';
      dest.source = old.path;
      dest.sourceEntry = old.entry;
      dest.reason = '原位置：' + old.path;
      old.action = 'moveSource';
      delete old.choice;
    }
  }
}

export async function planSync(local, remote, baseline, active = () => {}, cache = new DigestCache(), settings = {}) {
  const { uploadLimitMiB = DEFAULT_LIMIT_MIB, downloadLimitMiB = DEFAULT_LIMIT_MIB } = settings;
  const uploadLimit = uploadLimitMiB * MIB;
  const downloadLimit = downloadLimitMiB * MIB;
  const excluded = compileExclusions(settings);
  const progress = settings.progress;
  const scan = settings.scan;
  const revision = scan?.begin(remote.scope, settings, local.configDir);
  const cloud = await remote.list(async done => {
    active();
    if (progress) await progress.step({ stage: 'list', done });
  }, '', scan);
  // Plugin packages never enter the note index, rename matching or deletion logic.
  for (const [path, entry] of cloud) {
    if (!path.startsWith(PLUGIN_PREFIX)) continue;
    settings.pluginEntries?.set(path, entry);
    cloud.delete(path);
  }
  active();
  cache.unchanged = 0;
  cache.digestMatches = 0;
  if (remote.encrypted && settings.previousBaseline) carryBaselines(baseline, settings.previousBaseline, cloud);
  const unchanged = scan?.unchanged(cloud, baseline);
  if (unchanged && !(settings.manual && local.mobile && local.emptyFolders?.().length)) {
    cache.unchanged = cloud.size;
    return unchanged;
  }
  if (settings.loadDigests) cache.entries = await settings.loadDigests();
  active();
  const files = local.files();
  cache.prune(files);
  const paths = [...new Set([...files.keys(), ...cloud.keys(), ...baseline.keys()])];
  const collision = collisionIndex(paths.filter(p => files.has(p) || cloud.has(p)), local.folders());
  const rows = [];
  // Retain settled rows for duplicate detection and rename/delete protection.
  const candidates = scan?.known.size ? paths.filter(path => {
    const row = scan.reuse(path, files.get(path), cloud.get(path), baseline.get(path));
    if (!row || collision(path)) return true;
    rows.push({ ...row });
    cache.unchanged++;
    return false;
  }) : paths;
  candidates.sort();
  // Re-encrypting unchanged bytes produces a new ETag. The adapter only
  // attaches a digest authenticated for this exact path, ETag and size.
  const cloudUnchanged = (base, entry) => base && entry && (base.etag && base.etag === entry.etag ||
    remote.encrypted && entry.digest && entry.digest === base.hash);
  const moveSizes = new Set([...cloud].filter(([p, e]) => e.size <= downloadLimit && !files.has(p) &&
    cloudUnchanged(baseline.get(p), e) && !excluded(p) && !pathIssue(p, local.configDir)).map(([, e]) => e.size));
  for (const [done, path] of candidates.entries()) {
    active();
    if (progress) await progress.step({ stage: 'scan', done, total: candidates.length, path, hits: cache.hits, reads: cache.reads });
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
    // An absent local copy outside the download limit is not a deletion request.
    if (!file && blocked.down) {
      row.action = 'skip';
      row.reason = blocked.down;
      continue;
    }
    if (blocked.up && (!entry || (cloudUnchanged(base, entry) && row.localSize !== entry.size))) {
      row.action = 'skip';
      row.reason = blocked.up;
      if (!entry && moveSizes.has(file.size) && remote.copy) {
        const digest = await cache.get(local, path, file.size, { cachedOnly: !local.canStreamDigests });
        row.hash = digest?.hash ?? null;
        row.stamp = digest?.stamp;
      }
      continue;
    }
    const overBothLimits = Boolean(blocked.up && blocked.down);
    const ossChecksumCandidate = !remote.encrypted && remote.oss && file && entry && file.size > 0 &&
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
    if (digest) { row.hash = digest.hash; row.stamp = digest.stamp; row.md5 = digest.md5; }
    const crc64Match = cloudCrc64 != null && typeof digest?.crc64 === 'string' ? cloudCrc64 === digest.crc64 : null;
    if (file && entry && !digest && file.size !== entry.size) {
      row.action = 'skip';
      row.reason = `${blocked.up} · ${blocked.down}`;
      continue;
    }
    if (!file && !entry) row.action = 'forget';
    else if (!file && cloudUnchanged(base, entry)) {
      row.action = 'deleteRemote';
      if (base.pendingDelete) row.reason = '等待手动确认后删除云端文件';
    }
    else if (!file || !entry) {
      row.action = base ? 'missing' : (file ? 'up' : 'down');
      if (!file && base) row.reason = base.etag === null && !entry.digest ?
        '本地已移除，无法核验切换前后的云端内容，保留云端文件' : '本地已移除，云端有改动';
    } else if (!digest) row.action = 'review';
    else if (cloudUnchanged(base, entry)) {
      row.action = base.hash === row.hash ? 'same' : 'up';
      if (row.action === 'same' && remote.encrypted && entry.digest === row.hash &&
          (base.etag !== entry.etag || settings.previousBaseline?.has(path))) cache.digestMatches++;
    } else if (remote.encrypted && entry.digest && file.size === entry.size && entry.digest === row.hash) {
      row.action = 'same';
      cache.digestMatches++;
    }
    else if (crc64Match) {
      row.action = 'same';
      row.verifiedByOssCrc64 = true;
    } else if (!remote.encrypted && matchesListing(digest.md5, file.size, entry)) row.action = 'same';
    else if (base?.hash === row.hash && (base.etag || remote.encrypted && entry.digest)) row.action = 'down';
    else if (remote.encrypted && !base?.etag && file.size === entry.size) {
      if (entry.digest) row.action = 'conflict';
      else if (settings.manual || local.mobile || blocked.down) row.action = 'review';
      else {
        // Only a background desktop check may bootstrap missing digests automatically.
        const cloudHash = await sha256(await remote.get(path, entry));
        active();
        row.action = cloudHash === digest.hash ? 'same' : 'conflict';
      }
    } else if (crc64Match === false || base || file.size !== entry.size) {
      row.action = 'conflict';
      if (crc64Match === false) row.reason = '两端 CRC-64 校验值不同';
    } else row.action = 'review';
    if (row.action === 'conflict' && base?.etag && !row.blocked && /\.md$/i.test(path) && remote.oss && remote.versionPage) {
      try {
        row.plan = await prepareMerge(row, base, file, local, remote, Math.min(uploadLimit, downloadLimit), active);
        row.action = 'merge';
        row.reason = row.plan.conflicts ? row.plan.conflicts + ' 处重叠，默认采用较新的' +
          (row.plan.newer === 'local' ? '本地' : '云端') + '段落' : '两端改动可自动合并';
      } catch (error) {
        active();
        row.reason = '未自动合并 · ' + error.message;
      }
    }
    if (row.action === 'up' && remote.oss && /\.md$/i.test(path)) row.mtime = file.mtime;
    if (row.action === 'review') {
      const multipart = /^"?[a-f0-9]{32}-\d+"?$/i.test(entry.etag);
      const detail = remote.encrypted && !entry.digest ? '暂无此版本的加密摘要，可先在原设备同步，或手动下载核对' :
        multipart ? '云端为分片上传，内容尚未核对' : '内容尚未核对';
      row.reason = `两端均约 ${displayMiB(file.size)}，${detail}`;
    }
    if (row.blocked) {
      if (needsVersionChoice(row.action)) {
        row.action = 'skip';
        row.reason = [blocked.up, blocked.down].filter(Boolean).join(' · ');
      } else {
        const transfer = row.action === 'missing' ? (file ? 'up' : 'down') : row.action;
        if (blocked[transfer]) {
          row.action = 'skip';
          row.reason = blocked[transfer];
        }
      }
    }
  }
  protectRenames(rows, files, baseline, local, settings.lastSync);
  if (remote.copy) groupMoves(rows, baseline, local, remote.encrypted);
  await prepareMoveChecksums(rows, baseline, local, remote, cache, active, progress);
  groupLocalMoves(rows, baseline, local, remote);
  // A missing listing alone is never proof of deletion. Resolve moves first.
  if (remote.oss && remote.ossVersions && local.trash) {
    for (const row of rows) {
      if (row.action !== 'missing' || row.entry || !row.stamp || !row.hash) continue;
      const base = baseline.get(row.path);
      if (!base || row.hash !== base.hash || base.renamedTo !== undefined) continue;
      // The first encrypted listing can arrive after another device deleted
      // the file. A carried hash then has no ciphertext ETag. A migration
      // can also leave a pending deletion until the first confirmed sync.
      const verifyPrevious = !base.etag || base.pendingDelete;
      if (verifyPrevious && !(remote.encrypted && settings.manual)) continue;
      active();
      if (progress) await progress.wait();
      active();
      try {
        const [marker, previous] = await remote.ossVersions(row.path);
        if (!marker?.deleted || !marker.id || marker.id === 'null') continue;
        if (verifyPrevious) {
          // Authenticate only the immediately preceding version at this
          // encrypted path. Never search older drafts for a matching hash.
          if (!previous?.id || previous.deleted || previous.id === 'null' || previous.id === marker.id ||
              !previous.etag || previous.size !== row.localSize || previous.size > downloadLimit) {
            row.reason = '无法核对云端删除前的版本，保留本地文件';
            continue;
          }
          active();
          const hash = await sha256(await remote.readVersion(row.path, previous));
          active();
          if (hash !== row.hash) {
            row.reason = '本地内容与云端删除前的版本不同，保留本地文件';
            continue;
          }
          row.deletedVersion = { id: previous.id, etag: previous.etag, size: previous.size };
        }
        row.action = 'trashLocal';
        row.marker = marker.id;
        row.reason = 'OSS 已删除，本地未改动，将移入库内 .trash';
        if (remote.encrypted) {
          // An OSS marker is server metadata, not an authenticated message.
          row.manualTrash = true;
          row.reason += ' · 加密模式仅手动处理';
        }
      } catch (error) {
        row.reason = '未能核实云端删除，保留本地 · ' + error.message;
      }
    }
  }
  if (settings.manual && local.mobile && local.emptyFolders) {
    const occupied = new Set(paths);
    for (const path of cloud.keys()) {
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) occupied.add(path.slice(0, i));
    }
    for (const path of local.emptyFolders()) {
      if (!occupied.has(path) && !pathIssue(path, local.configDir) && !excluded(path + '/') && !collision(path)) {
        rows.push({ path, action: 'trashLocal', folder: true, reason: '已有空文件夹，移入库内 .trash，并清理空的上级目录' });
      }
    }
  }
  scan?.finish(revision, rows, files, paths.length);
  return rows;
}

function transferBytes(row, action) {
  if (action === 'merge') return new TextEncoder().encode(mergedText(row.plan)).byteLength;
  if (action === 'down' || action === 'verify') return row.entry.size;
  if (action === 'up') return row.localSize + (needsVersionChoice(row.action) ? row.entry.size : 0);
  return 0;
}

export async function applyPlan(rows, local, remote, baseline, checkpoint, active = () => {},
    { manual = true, deleteMode = 'manual', deleteBatchLimit = DEFAULT_DELETE_BATCH_LIMIT, batchApproved = false, progress, archive, onFile, excludedFolders, uploadLimitMiB = DEFAULT_LIMIT_MIB } = {}) {
  const emptyDirs = new Set();
  const parent = path => path.substring(0, path.lastIndexOf('/'));
  const counts = { verify: 0, folders: 0, trashLocal: 0, pendingTrash: 0, merge: 0, move: 0, moveLocal: 0, up: 0, down: 0, deleteRemote: 0, pendingDelete: 0, pendingMove: 0, conflict: 0, review: 0, missing: 0, skip: 0, excluded: 0 };
  const deletions = rows.filter(wantsRemoteDelete);
  const batch = isDeleteBatch(rows, deleteBatchLimit);
  const unconfirmed = new Set(deletions.map(row => row.renamedTo).filter(Boolean));
  const dirty = new Map();
  let checked = false;
  const state = { stage: 'sync', done: 0, total: 0, bytes: 0, totalBytes: 0 };
  function actionFor(row) {
    if (row.action === 'skip' || (row.action === 'deleteRemote' && row.blocked?.down)) return 'skip';
    if (row.holdDelete && !manual) return 'pendingDelete';
    const action = row.choice || row.action;
    if (action === 'trashLocal' && (manual ? batch && !batchApproved : row.manualTrash || batch || baseline.get(row.path)?.pendingTrash)) {
      return 'pendingTrash';
    }
    if (action === 'move' || action === 'deleteRemote') {
      const base = baseline.get(action === 'move' ? row.source : row.path);
      const pending = manual ? batch && !batchApproved :
        deleteMode !== 'scheduled' || batch || base?.pendingDelete || base?.etag === null || base?.renamedTo === null;
      if (pending) return action === 'move' ? 'pendingMove' : 'pendingDelete';
    }
    return action;
  }
  if (progress) {
    for (const row of rows) {
      const action = actionFor(row);
      if (['verify', 'merge', 'up', 'down', 'move', 'moveLocal', 'deleteRemote', 'trashLocal'].includes(action)) {
        state.total++;
        state.totalBytes += transferBytes(row, action);
      }
    }
  }
  async function flush() {
    if (!dirty.size) return;
    await checkpoint(dirty);
    dirty.clear();
  }
  function record(path, value) {
    const old = baseline.get(path);
    if (!value) baseline.delete(path);
    else if (old?.hash === value.hash && old.etag === value.etag && old.pendingDelete === value.pendingDelete &&
      old.pendingTrash === value.pendingTrash && old.renamedTo === value.renamedTo) return;
    else baseline.set(path, value);
    dirty.set(path, value);
  }
  try {
    // Retain known moves across restarts and batch protection across partial runs.
    for (const row of rows) {
      const { path, action, renamedTo } = row;
      if (action === 'move') {
        const source = baseline.get(row.source);
        if (source && batch) record(row.source, { ...source, pendingDelete: true, renamedTo: path });
        continue;
      }
      if (action === 'trashLocal' && !row.folder && batch) record(path, { ...baseline.get(path), pendingTrash: true });
      if (action !== 'deleteRemote' || (!batch && renamedTo === undefined)) continue;
      const base = baseline.get(path);
      if (!base) continue;
      const next = { ...base };
      if (batch) next.pendingDelete = true;
      if (renamedTo !== undefined) next.renamedTo = renamedTo;
      record(path, next);
    }
    await flush();
    // Upload renamed files before removing their old cloud paths.
    for (const row of [...rows.filter(row => !wantsRemoteDelete(row)), ...deletions]) {
      active();
      if (dirty.size >= 128) await flush();
      if (row.action === 'moveSource' || row.action === 'moveLocalSource') continue;
      if (row.action === 'excluded') { counts.excluded++; continue; }
      const { path, hash, entry, localSize } = row;
      const action = actionFor(row);
      if (action === 'same') {
        record(path, { hash, etag: entry.etag });
        unconfirmed.delete(path);
        continue;
      }
      if (action === 'forget') { record(path, null); continue; }
      if (['conflict', 'review', 'missing', 'skip', 'pendingMove', 'pendingDelete', 'pendingTrash'].includes(action)) { counts[action]++; continue; }
      if (action === 'deleteRemote' && unconfirmed.has(row.renamedTo) && !(manual && row.holdDelete)) {
        counts.pendingDelete++;
        if (progress) state.total--;
        continue;
      }
      if (progress) {
        await progress.step({ ...state, action, path, source: row.source }, flush);
        active();
      }
      try {
        if (row.blocked?.[action]) throw Error(row.blocked[action]);
        if (action === 'verify') {
          if (row.action !== 'review' || !hash || row.blocked?.down) throw Error('无法下载核对，请检查传输上限。');
          const cloudHash = await sha256(await remote.get(path, entry));
          active();
          if (await sha256(await local.read(path, localSize)) !== hash) throw Error('本地文件已变更，请重新预览。');
          if (cloudHash === hash) record(path, { hash, etag: entry.etag });
          else counts.conflict++;
        } else if (action === 'merge') {
          const value = await commitNote({ path, text: mergedText(row.plan), hash, size: localSize,
            entry: { ...entry, id: row.plan.version }, plan: row.plan }, local, remote, archive, active, uploadLimitMiB * MIB);
          record(path, value);
          unconfirmed.delete(path);
        } else if (action === 'trashLocal') {
          if (row.folder) {
            emptyDirs.add(path);
            if (progress) state.done++;
            continue;
          }
          const [marker, previous] = await remote.ossVersions(path);
          const expected = row.deletedVersion;
          if (!row.marker || !marker?.deleted || marker.id !== row.marker || baseline.get(path)?.hash !== hash ||
              (expected && (previous?.id !== expected.id || previous.deleted ||
                previous.etag !== expected.etag || previous.size !== expected.size))) {
            throw Error('云端删除状态已变化，已保留本地文件，请重新预览。');
          }
          active();
          await local.trash(path, localSize, row.stamp, hash, active);
          emptyDirs.add(parent(path));
          record(path, null);
        } else if (action === 'moveLocal') {
          const value = await applyLocalMove(row, local, remote, active);
          emptyDirs.add(parent(row.source));
          record(path, value);
          record(row.source, null);
        } else if (action === 'move') {
          const validateLocal = async (needBytes = false) => {
            await local.assertMissing(row.source);
            const bytes = needBytes || !row.stamp || local.mobile ? await local.read(path, localSize) : null;
            if (bytes ? await sha256(bytes) !== hash : await local.stamp(path, localSize) !== row.stamp) {
              throw Error('本地文件已变更，请重新预览。');
            }
            active();
            return bytes;
          };
          const bytes = await validateLocal(remote.encrypted && !entry);
          const etag = entry?.etag ?? await remote.copy(row.source, row.sourceEntry, path, bytes);
          await remote.remove(row.source, row.sourceEntry, async () => {
            await remote.assertVersion(path, { etag, size: localSize });
            await validateLocal();
            // If removing the old key fails, retain the verified copy even when
            // its ETag cannot be compared with MD5 on the next pass.
            record(path, { hash, etag });
            record(row.source, { ...baseline.get(row.source), renamedTo: path });
          });
          record(row.source, null);
          emptyDirs.add(parent(row.source));
          unconfirmed.delete(path);
        } else if (action === 'up') {
          if (!checked) { await remote.verifyWrites(); checked = true; }
          if (needsVersionChoice(row.action)) await local.backup(path, await remote.get(path, entry), '云端');
          const data = await local.read(path, localSize);
          if (await sha256(data) !== hash) throw Error('本地文件已变更，请重新预览。');
          active();
          const etag = await remote.put(path, data, entry, row.mtime);
          record(path, { hash, etag });
          unconfirmed.delete(path);
        } else if (action === 'down') {
          const bytes = await remote.get(path, entry);
          const newHash = await sha256(bytes);
          active();
          await local.write(path, bytes, hash, needsVersionChoice(row.action), localSize);
          record(path, { hash: newHash, etag: entry.etag });
        } else if (action === 'deleteRemote') {
          await remote.remove(path, entry, async () => {
            await local.assertMissing(path);
            active();
          });
          record(path, null);
          emptyDirs.add(parent(path));
        } else throw Error('未知同步操作。');
        counts[action]++;
        onFile?.(action, row);
        if (progress) {
          state.done++;
          state.bytes += transferBytes(row, action);
        }
      } catch (error) { throw Error(path + ' — ' + error.message); }
    }
  } finally { await flush(); }
  if (emptyDirs.size && local.trashEmptyFolders) {
    if (progress) await progress.wait();
    counts.folders = await local.trashEmptyFolders(emptyDirs, compileExclusions({ excludedFolders }), active, onFile);
  }
  if (remote.publishDigests) {
    if (progress) await progress.wait();
    active();
    await remote.publishDigests(baseline, active);
  }
  if (progress && state.total) progress.complete({ ...state });
  return counts;
}

