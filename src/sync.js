import { CONFIG_PREFIX } from './config-schema.js';
import { PLUGIN_PREFIX, sha256 } from './s3.js';
import { prepareMerge, mergedText, commitNote } from './merge.js';
import { DigestCache } from './digests.js';
import { resumeCloudMoves, protectRenames, groupCloudMoves, prepareMoveChecksums, groupLocalMoves, applyLocalMove } from './moves.js';
import { needsVersionChoice, wantsRemoteDelete, isDeleteBatch, isRemoval, selectedAction, executionAction } from './decisions.js';

export { needsVersionChoice, wantsRemoteDelete, isDeleteBatch };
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

// Only unchanged plaintext retains its ETag in mixed mode. Across an actual
// conversion, rebind a baseline only with a verified destination digest.
export function carryBaselines(baseline, previous, versions) {
  for (const [path, old] of previous) {
    if (!/^[a-f0-9]{64}$/.test(old?.hash) || path.startsWith(PLUGIN_PREFIX) || path.startsWith(CONFIG_PREFIX) || baseline.has(path)) continue;
    const entry = versions.get(path);
    const next = { ...old, etag: entry?.digest === old.hash || (entry?.plain && entry.etag === old.etag) ? entry.etag : null };
    // A skipped removal inferred across modes still needs manual approval.
    if (entry) {
      // Migration guards deletion before any preview. Preserve genuine prior deferrals.
      next.deleteDeferred = old.deleteDeferred ?? Boolean(old.pendingDelete);
      next.pendingDelete = true;
    }
    baseline.set(path, next);
  }
}

function displayMiB(bytes) {
  return `${Number((bytes / MIB).toFixed(2))} MiB`;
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

// Never merge an interrupted restore with the very edits it discarded.
async function planPendingNote(row, pending, local, remote, cache, active) {
  const { path, localSize, entry, blocked } = row;
  if (blocked) {
    row.action = 'skip';
    row.reason = blocked.up || blocked.down;
    return;
  }
  const { hash, stamp } = await cache.get(local, path, localSize, { force: true });
  row.hash = hash;
  row.stamp = stamp;
  if ((hash === pending.before || hash === pending.result) && entry.size === pending.size) {
    active();
    let cloudHash;
    try { cloudHash = await sha256(await remote.get(path, entry)); }
    catch (error) {
      active();
      row.action = 'skip';
      row.reason = '未能核对上次' + pending.operation + '的结果 · ' + error.message;
      return;
    }
    active();
    if (cloudHash === pending.result) {
      if (hash === pending.result) row.action = 'same';
      else {
        row.action = 'down';
        row.expectedHash = pending.result;
        row.reason = '上次' + pending.operation + '已写入云端，补写本地';
      }
      return;
    }
  }
  row.action = 'review';
  row.reason = '上次' + pending.operation + '未完成，内容已变化，请核对两端版本';
}

export async function planSync(local, remote, baseline, active = () => {}, cache = new DigestCache(), settings = {}) {
  const { uploadLimitMiB = DEFAULT_LIMIT_MIB, downloadLimitMiB = DEFAULT_LIMIT_MIB } = settings;
  const uploadLimit = uploadLimitMiB * MIB;
  const downloadLimit = downloadLimitMiB * MIB;
  const excluded = compileExclusions(settings);
  const progress = settings.progress;
  const scan = settings.scan;
  const revision = scan?.begin(remote.scope, settings, local.configDir);
  cache.fullCheck = Boolean(settings.forceDigests || scan?.fullCheck);
  const beforePage = async done => {
    active();
    if (progress) await progress.step({ stage: 'list', done });
  };
  const index = settings.cloudIndex ? scan?.cloudIndex(remote) : null;
  if (settings.cloudIndex) remote.folderIndex = index;
  const cloud = index ? await index.list(beforePage, baseline, settings, active) : await remote.list(beforePage, '', scan);
  // Plugin packages and selected settings never enter the note index, rename matching or deletion logic.
  for (const [path, entry] of cloud) {
    if (path.startsWith(PLUGIN_PREFIX)) settings.pluginEntries?.set(path, entry);
    else if (path.startsWith(CONFIG_PREFIX)) settings.configEntries?.set(path, entry);
    else continue;
    cloud.delete(path);
  }
  active();
  if (index) {
    index.files = cloud;
    if (settings.manual) await index.remember(cloud);
  }
  cache.unchanged = 0;
  cache.digestMatches = 0;
  if (remote.encrypted && settings.previousBaseline) carryBaselines(baseline, settings.previousBaseline, cloud);
  const emptyFolders = settings.manual && local.mobile ? local.emptyFolders?.() : null;
  const partial = scan && !emptyFolders?.length
    ? await scan.incremental(cloud, baseline, local, cache, uploadLimit, active, progress) : null;
  if (partial) {
    cache.unchanged = scan.known.size - partial.files.size;
    if (!partial.files.size) return partial.skipped;
  } else if (settings.loadDigests) cache.entries = await settings.loadDigests();
  active();
  const files = partial?.files ?? local.files();
  if (!partial) cache.prune(files);
  const paths = partial ? [...files.keys()] : [...new Set([...files.keys(), ...cloud.keys(), ...baseline.keys()])];
  const collision = partial ? () => false : collisionIndex(paths.filter(p => files.has(p) || cloud.has(p)), local.folders());
  const rows = partial?.skipped ?? [];
  // Retain settled rows for duplicate detection and rename/delete protection.
  const candidates = !partial && scan?.known.size ? paths.filter(path => {
    const row = scan.reuse(path, files.get(path), cloud.get(path), baseline.get(path));
    if (!row || row.moveOnly || collision(path)) return true;
    rows.push({ ...row });
    cache.unchanged++;
    return false;
  }) : paths;
  candidates.sort();
  // Re-encrypting unchanged bytes produces a new ETag. The adapter only
  // attaches a digest authenticated for this exact path, ETag and size.
  const cloudUnchanged = (base, entry) => base && entry && (base.etag && base.etag === entry.etag ||
    remote.encrypted && entry.digest && entry.digest === base.hash);
  const moveSizes = partial ? new Set() : new Set([...cloud].filter(([p, e]) => (e.size <= downloadLimit || !remote.encrypted) && !files.has(p) &&
    cloudUnchanged(baseline.get(p), e) && !excluded(p) && !pathIssue(p, local.configDir)).map(([, e]) => e.size));
  // A copy receipt identifies the exact target version even for opaque ETags.
  // It is not a settled baseline: removal still requires a fresh version check.
  const copies = new Map();
  if (!partial && remote.copy) for (const [source, base] of baseline) {
    if (!base.copiedTo || !base.copiedEtag || files.has(source)) continue;
    const target = cloud.get(base.copiedTo), original = cloud.get(source);
    if (target?.etag === base.copiedEtag && cloudUnchanged(base, original) && target.size === original.size)
      copies.set(base.copiedTo, base.hash);
  }
  let compared = partial?.edits.size ?? 0;
  for (const path of candidates) {
    active();
    if (progress && !partial?.edits.has(path)) await progress.step({ stage: 'scan', done: compared++,
      total: partial?.total ?? candidates.length, path, hits: cache.hits, reads: cache.reads });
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
    if (base?.pendingNote && file && entry) {
      await planPendingNote(row, base.pendingNote, local, remote, cache, active);
      continue;
    }
    // An absent local copy outside the download limit is not a deletion request.
    if (!file && blocked.down) {
      row.action = 'skip';
      row.reason = blocked.down;
      // Server-side copies need no download. Never expose this source as a deletion.
      if (!remote.encrypted && remote.copy && !base?.interruptedMove && cloudUnchanged(base, entry)) row.moveOnly = true;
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
    const useCipher = remote.encrypted && !entry?.plain;
    const ossChecksumCandidate = !useCipher && remote.oss && file && entry && file.size > 0 &&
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
      digest = await cache.get(local, path, file.size, { cachedOnly: overBothLimits && !streamComparison,
        crc64: cloudCrc64 != null, force: !blocked.up && cache.fullCheck });
    }
    if (digest) { row.hash = digest.hash; row.stamp = digest.stamp; row.md5 = digest.md5; }
    const copied = !base && entry && row.hash && copies.get(path) === row.hash && entry.size === row.localSize;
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
        '本地已移除，无法核验切换前后的云端内容' : '本地已移除，云端有改动';
      if (!entry && base) row.reason = row.hash !== base.hash ?
        '云端缺失，本地有改动' : '云端缺失，尚未确认删除';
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
    } else if (!useCipher && matchesListing(digest.md5, file.size, entry)) row.action = 'same';
    else if (base?.hash === row.hash && (base.etag || remote.encrypted && entry.digest)) row.action = 'down';
    else if (useCipher && !base?.etag && file.size === entry.size) {
      if (entry.digest) row.action = 'conflict';
      else if (copied || settings.manual || local.mobile || blocked.down) row.action = 'review';
      else {
        // Only a background desktop check may bootstrap missing digests automatically.
        const cloudHash = await sha256(await remote.get(path, entry));
        active();
        row.action = cloudHash === digest.hash ? 'same' : 'conflict';
      }
    } else if (settings.manual && useCipher && !remote.oss && !entry.digest && base?.etag && file.size === entry.size) {
      row.action = 'review';
    } else if (crc64Match === false || base || file.size !== entry.size) {
      row.action = 'conflict';
      if (crc64Match === false) row.reason = '两端 CRC-64 校验值不同';
    } else row.action = 'review';
    if (row.action === 'conflict' && base?.etag && !row.blocked && /\.md$/i.test(path) && remote.oss && remote.versionPage) {
      try {
        const plan = await prepareMerge(row, base, file, local, remote, Math.min(uploadLimit, downloadLimit), active);
        if (plan === null) { row.action = 'same'; continue; }
        row.plan = plan;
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
      if (copied) row.retryCopy = true;
      const multipart = /^"?[a-f0-9]{32}-\d+"?$/i.test(entry.etag);
      const detail = useCipher && !entry.digest ? '暂无此版本的加密摘要，可先在原设备同步，或手动下载核对' :
        multipart ? '云端为分片上传，内容尚未核对' : '内容尚未核对';
      row.reason = `两端均约 ${displayMiB(file.size)}，${detail}`;
    }
    if (row.blocked) {
      if (row.action === 'review' && row.hash && !blocked.down) {
        row.verifyOnly = true;
        row.reason += ' · ' + blocked.up + '，仅可核对内容';
      } else if (needsVersionChoice(row.action)) {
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
  resumeCloudMoves(rows, baseline, local, remote.encrypted);
  protectRenames(rows, files, baseline, local, settings.lastSync);
  if (remote.copy) groupCloudMoves(rows, baseline, local, remote.encrypted);
  await prepareMoveChecksums(rows, baseline, local, remote, cache, active, progress);
  groupLocalMoves(rows, baseline, local, remote);
  // A missing listing alone is never proof of deletion. Resolve moves first.
  if (remote.oss && remote.ossVersions && local.trash) {
    for (const row of rows) {
      if (row.action !== 'missing' || row.interruptedMove || row.entry || !row.stamp || !row.hash) continue;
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
            row.reason = '仅本地有文件，无法核对云端删除前的版本';
            continue;
          }
          active();
          const hash = await sha256(await remote.readVersion(row.path, previous));
          active();
          if (hash !== row.hash) {
            row.reason = '本地内容与云端删除前的版本不同';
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
        row.reason = '仅本地有文件，未能核实云端删除 · ' + error.message;
      }
    }
  }
  if (emptyFolders?.length) {
    const occupied = new Set(paths);
    for (const path of cloud.keys()) {
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) occupied.add(path.slice(0, i));
    }
    for (const path of emptyFolders) {
      if (!occupied.has(path) && !pathIssue(path, local.configDir) && !excluded(path + '/') && !collision(path)) {
        rows.push({ path, action: 'trashLocal', folder: true, reason: '已有空文件夹，移入库内 .trash，并清理空的上级目录' });
      }
    }
  }
  scan?.finish(revision, rows, files, cloud, Boolean(partial));
  return rows;
}

function transferBytes(row, action) {
  if (action === 'merge') return new TextEncoder().encode(mergedText(row.plan)).byteLength;
  if (action === 'down' || action === 'verify') return row.entry.size;
  if (action === 'up') return row.localSize + (needsVersionChoice(row.action) ? row.entry.size : 0);
  return 0;
}

// Only independent, one-way transfers can share a batch. A first request in
// each direction runs alone so a permission failure stops the run immediately.
function* transferBatches(rows, width) {
  const started = new Set();
  let pending = [];
  for (const row of rows) {
    const { action, localSize, entry } = row;
    // Unchanged notes often alternate with edited ones in path order.
    if (!row.choice && (action === 'same' || action === 'excluded')) {
      yield [row];
      continue;
    }
    const small = !row.choice && !row.blocked && !row.expectedHash &&
      (action === 'up' || action === 'down') &&
      (action === 'up' ? localSize : entry?.size) <= 256 * 1024;
    if (pending.length && (!small || pending[0].action !== action)) {
      yield pending;
      pending = [];
    }
    if (!small || !started.has(action)) {
      if (small) started.add(action);
      yield [row];
    } else {
      pending.push(row);
      if (pending.length === width) {
        yield pending;
        pending = [];
      }
    }
  }
  if (pending.length) yield pending;
}

export async function applyPlan(rows, local, remote, baseline, checkpoint, active = () => {},
    { manual = true, cloudIndex = false, deleteMode = 'manual', deleteBatchLimit = DEFAULT_DELETE_BATCH_LIMIT, batchApproved = false, progress, archive, onFile, excludedFolders, uploadLimitMiB = DEFAULT_LIMIT_MIB } = {}) {
  const emptyDirs = new Set();
  const parent = path => path.substring(0, path.lastIndexOf('/'));
  const counts = { verify: 0, folders: 0, trashLocal: 0, pendingTrash: 0, merge: 0, move: 0, moveLocal: 0, up: 0, down: 0, deleteRemote: 0, pendingDelete: 0, conflict: 0, review: 0, missing: 0, skip: 0, excluded: 0 };
  const deletions = rows.filter(wantsRemoteDelete);
  const batch = isDeleteBatch(rows, deleteBatchLimit);
  // Share the preview's confirmation, without persisting a one-off choice on other files.
  const singleSided = manual && rows.some(row => row.action === 'missing' && isRemoval(selectedAction(row)));
  const policy = { manual, batch: batch || singleSided, batchApproved, deleteMode };
  const index = cloudIndex && remote.folderIndex;
  if (index && rows.some(row => ['up', 'merge', 'move', 'deleteRemote'].includes(executionAction(row, baseline, policy)))) {
    if (index.fast && rows.some(row => {
      const action = executionAction(row, baseline, policy);
      return ['move', 'deleteRemote', 'merge'].includes(action) ||
        (action === 'up' && (!row.entry || !index.changed.has(row.path)));
    })) throw Error('本地文件已变化，请重新检查云端。');
    await index.invalidate(active);
    active();
  }
  const unconfirmed = new Set(deletions.map(row => row.renamedTo).filter(Boolean));
  const dirty = new Map();
  let writeCheck;
  const state = { stage: 'sync', done: 0, total: 0, bytes: 0, totalBytes: 0 };
  if (progress) {
    for (const row of rows) {
      const action = executionAction(row, baseline, policy);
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
    else if (old && old.hash === value.hash && old.etag === value.etag && old.pendingDelete === value.pendingDelete &&
      old.interruptedMove === value.interruptedMove &&
      old.deleteDeferred === value.deleteDeferred && old.pendingTrash === value.pendingTrash && old.renamedTo === value.renamedTo &&
      old.copiedTo === value.copiedTo && old.copiedEtag === value.copiedEtag) return;
    else baseline.set(path, value);
    dirty.set(path, value);
  }
  function completed(action, row) {
    if (index?.files) {
      if (action === 'deleteRemote') index.files.delete(row.path);
      if (action === 'up' || action === 'move' || action === 'merge') {
        const size = action === 'merge' ? new TextEncoder().encode(mergedText(row.plan)).length : row.localSize;
        index.files.set(row.path, { etag: baseline.get(row.path).etag, size });
      }
    }
    counts[action]++;
    onFile?.(action, row);
    if (progress) {
      state.done++;
      state.bytes += transferBytes(row, action);
    }
  }
  async function transfer(group, action) {
    // Drain every request before checkpointing, pausing, or reporting a failure.
    // Successful PUTs must be recorded even if another file failed first.
    const results = await Promise.allSettled(group.map(async row => {
      const { path, hash, entry, localSize } = row;
      if (row.blocked?.[action]) throw Error(row.blocked[action]);
      if (action === 'down') return remote.get(path, entry);
      writeCheck ??= Promise.resolve(remote.verifyWrites());
      await writeCheck;
      if (needsVersionChoice(row.action)) await local.backup(path, await remote.get(path, entry), '云端');
      const data = await local.read(path, localSize);
      if (await sha256(data) !== hash) throw Error('本地文件已变更，请重新预览。');
      active();
      return remote.put(path, data, entry, row.mtime);
    }));
    const errors = [];
    for (const [i, row] of group.entries()) {
      const { path, hash, entry, localSize } = row;
      const result = results[i];
      try {
        if (result.status === 'rejected') throw result.reason;
        if (action === 'up') {
          record(path, { hash, etag: result.value });
          unconfirmed.delete(path);
        } else {
          // Serialize local writes: two downloads may create the same parent folder.
          const bytes = result.value;
          const newHash = await sha256(bytes);
          if (row.expectedHash && newHash !== row.expectedHash) throw Error('云端内容已变化，请重新预览。');
          active();
          await local.write(path, bytes, hash, needsVersionChoice(row.action), localSize);
          record(path, { hash: newHash, etag: entry.etag });
        }
        completed(action, row);
      } catch (error) {
        errors.push(path + ' — ' + (error?.message ?? String(error)));
        if (action === 'down') break;
      }
    }
    if (errors.length) throw Error(errors.join('\n'));
  }
  try {
    // Retain known moves across restarts and batch protection across partial runs.
    for (const row of rows) {
      const { path, action, renamedTo } = row;
      // Save the target before processing the source, without inventing a verified hash or ETag.
      if (row.interruptedMove) record(path, { ...baseline.get(path), interruptedMove: true });
      // Once a single-sided removal was observed, a later matching file is
      // not evidence of a continued rename.
      if (row.deferCopiedRemoval) record(path, { ...baseline.get(path), deleteDeferred: true });
      if (action === 'trashLocal' && !row.folder && batch) record(path, { ...baseline.get(path), pendingTrash: true });
      if (action !== 'deleteRemote') continue;
      // Remember deferred deletions even below the batch limit. This prevents
      // move inference without changing the user's automatic deletion policy.
      const deferred = !row.holdDelete && (batch || row.choice === 'skip' ||
        executionAction(row, baseline, policy) === 'pendingDelete');
      if (!batch && !deferred && renamedTo === undefined) continue;
      const base = baseline.get(path);
      if (!base) continue;
      const next = { ...base };
      if (batch) next.pendingDelete = true;
      if (deferred) next.deleteDeferred = true;
      else if (batch) next.deleteDeferred = base.deleteDeferred ?? Boolean(base.pendingDelete);
      if (renamedTo !== undefined) next.renamedTo = renamedTo;
      record(path, next);
    }
    await flush();
    // Upload renamed files before removing their old cloud paths.
    const ordered = [...rows.filter(row => !wantsRemoteDelete(row)), ...deletions];
    for (const group of transferBatches(ordered, local.mobile ? 2 : 4)) {
      const row = group[0];
      active();
      if (dirty.size + group.length > 128) await flush();
      if (row.action === 'moveSource' || row.action === 'moveLocalSource') continue;
      if (row.action === 'excluded') { counts.excluded++; continue; }
      const { path, hash, entry, localSize } = row;
      const action = executionAction(row, baseline, policy);
      if (action === 'same') {
        record(path, { hash, etag: entry.etag });
        unconfirmed.delete(path);
        continue;
      }
      if (action === 'forget') { record(path, null); continue; }
      if (['conflict', 'review', 'missing', 'skip', 'pendingDelete', 'pendingTrash'].includes(action)) { counts[action]++; continue; }
      if (action === 'deleteRemote' && unconfirmed.has(row.renamedTo) && !(manual && row.holdDelete)) {
        counts.pendingDelete++;
        if (progress) state.total--;
        continue;
      }
      if (progress) {
        await progress.step({ ...state, action, path, source: row.source }, flush);
        active();
      }
      if (action === 'up' || action === 'down') {
        await transfer(group, action);
        continue;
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
          if (row.action === 'missing') {
            // Explicitly discarding a local edit does not require an OSS marker.
            // Recheck absence now. LocalVault.trash checks the preview stamp and hash.
            await remote.assertMissing(path);
          } else {
            const [marker, previous] = await remote.ossVersions(path);
            const expected = row.deletedVersion;
            if (!row.marker || !marker?.deleted || marker.id !== row.marker || baseline.get(path)?.hash !== hash ||
                (expected && (previous?.id !== expected.id || previous.deleted ||
                  previous.etag !== expected.etag || previous.size !== expected.size))) {
              throw Error('云端删除状态已变化，已保留本地文件，请重新预览。');
            }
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
          const sources = [...(row.extraSources || []), { path: row.source, entry: row.sourceEntry }];
          const validateLocal = async (needBytes = false) => {
            for (const source of sources) await local.assertMissing(source.path);
            const bytes = needBytes || !row.stamp || local.mobile ? await local.read(path, localSize) : null;
            if (bytes ? await sha256(bytes) !== hash : await local.stamp(path, localSize) !== row.stamp) {
              throw Error('本地文件已变更，请重新预览。');
            }
            active();
            return bytes;
          };
          const bytes = await validateLocal(remote.encrypted && !entry);
          if (row.extraSources) {
            for (const source of sources) await remote.assertVersion(source.path, source.entry);
            active();
          }
          const etag = entry?.etag ?? await remote.copy(row.source, row.sourceEntry, path, bytes);
          // Remember only a successful copy, never a guessed destination.
          if (!entry) {
            for (const source of sources) {
              record(source.path, { ...baseline.get(source.path), hash, etag: source.entry.etag,
                copiedTo: path, copiedEtag: etag });
            }
            await flush();
            active();
          }
          for (const source of sources) {
            await remote.remove(source.path, source.entry, async () => {
              await remote.assertVersion(path, entry || { etag, size: localSize });
              await validateLocal();
              record(path, { hash, etag });
              record(source.path, { ...baseline.get(source.path), renamedTo: path });
            });
            record(source.path, null);
            index?.files?.delete(source.path);
            emptyDirs.add(parent(source.path));
            if (sources.length > 1) await flush();
          }
          unconfirmed.delete(path);
        } else if (action === 'deleteRemote') {
          await remote.remove(path, entry, async () => {
            await local.assertMissing(path);
            active();
          });
          record(path, null);
          emptyDirs.add(parent(path));
        } else throw Error('未知同步操作。');
        completed(action, row);
      } catch (error) { throw Error(path + ' — ' + error.message); }
    }
  } finally { await flush(); }
  if (emptyDirs.size && local.trashEmptyFolders) {
    if (progress) await progress.wait();
    counts.folders = await local.trashEmptyFolders(emptyDirs, compileExclusions({ excludedFolders }), active, onFile);
  }
  if (remote.publishDigests && (!index?.fast || counts.up)) {
    if (progress) await progress.wait();
    active();
    await remote.publishDigests(baseline, active);
  }
  if (index) await index.publish(active);
  if (progress && state.total) progress.complete({ ...state });
  return counts;
}

