import { sha256 } from './s3.js';

function digestTag(etag) {
  const tag = etag?.replace(/^"([^"]+)"$/, '$1');
  return /^[a-f0-9]{32}(-[1-9]\d*)?$/i.test(tag) ? tag.toLowerCase() : null;
}

// A duplicate anywhere in the plan is ambiguous, even outside the candidate rows.
function indexUnique(index, key, row) {
  if (key) index.set(key, index.has(key) ? null : row);
}

function localSource(row, baseline, local) {
  if (row.entry || !row.localSize || !row.hash || !row.md5) return false;
  const base = baseline.get(row.path);
  if (!base) return local.mobile && row.action === 'up';
  return row.action === 'missing' && base.hash === row.hash && !base.pendingDelete && base.renamedTo === undefined;
}

function cloudTarget(row, baseline) {
  return (row.action === 'down' || (row.action === 'skip' && row.blocked?.down)) &&
    row.entry && row.localSize === undefined && !baseline.has(row.path);
}

// For opaque or multipart ETags, compare OSS metadata without downloading the object.
export async function prepareMoveChecksums(rows, baseline, local, remote, cache, active, progress) {
  if (!remote.oss || !remote.getOssCrc64 || !local.move || !remote.assertVersion || !remote.assertMissing) return;
  const sources = rows.filter(row => localSource(row, baseline, local));
  const sizes = new Set(sources.map(row => row.localSize));
  const candidates = new Set();
  for (const row of rows) {
    if (!cloudTarget(row, baseline) || !sizes.has(row.entry.size) ||
        /^[a-f0-9]{32}$/.test(digestTag(row.entry.etag))) continue;
    if (progress) await progress.wait();
    active();
    const crc = await remote.getOssCrc64(row.path, row.entry);
    if (crc != null) {
      row.moveCrc = crc;
      candidates.add(row.entry.size);
    }
  }
  for (const row of sources) {
    if (!candidates.has(row.localSize)) continue;
    active();
    const digest = await cache.get(local, row.path, row.localSize, { crc64: true });
    if (digest.hash !== row.hash || digest.stamp !== row.stamp) throw Error('本地文件已变化，请重新预览。');
    row.moveCrc = digest.crc64;
  }
}

export function groupLocalMoves(rows, baseline, local, remote) {
  if (!local.move || !remote.assertVersion || !remote.assertMissing) return;
  if (!rows.some(row => localSource(row, baseline, local))) return;
  const sources = new Map(), targets = new Map();
  const localKey = row => remote.encrypted ? row.hash : row.md5;
  const unknownSizes = new Set();
  const crcKey = row => row.moveCrc == null ? null : 'crc:' + (row.entry?.size ?? row.localSize) + '/' + row.moveCrc;
  const renamed = new Set(Array.from(local.renames?.values() || [], file => file.path));
  for (const row of rows) {
    if (remote.encrypted) {
      indexUnique(sources, row.hash, row);
      indexUnique(targets, row.entry?.digest, row);
      if (row.entry && !row.entry.digest) unknownSizes.add(row.entry.size);
      if (row.localSize && !row.hash) unknownSizes.add(row.localSize);
      continue;
    }
    const previous = digestTag(baseline.get(row.path)?.etag);
    indexUnique(sources, row.md5, row);
    if (previous !== row.md5) indexUnique(sources, previous, row);
    indexUnique(targets, digestTag(row.entry?.etag), row);
    indexUnique(row.entry ? targets : sources, crcKey(row), row);
  }
  for (const source of rows) {
    if (!localSource(source, baseline, local) || renamed.has(source.path) || unknownSizes.has(source.localSize) ||
        sources.get(localKey(source)) !== source) continue;
    const base = baseline.get(source.path);
    const previous = digestTag(base?.etag);
    const keys = [localKey(source), crcKey(source)];
    if (!remote.encrypted && previous?.includes('-')) keys.push(previous);
    const matches = new Set();
    for (const key of keys) {
      if (!key || !targets.has(key)) continue;
      matches.add(sources.get(key) === source ? targets.get(key) : null);
    }
    if (matches.size !== 1) continue;
    const [dest] = matches;
    if (!dest || !cloudTarget(dest, baseline) || dest.entry.size !== source.localSize ||
        (dest.moveCrc != null && dest.moveCrc !== source.moveCrc)) continue;
    source.action = 'moveLocalSource';
    Object.assign(dest, {
      action: 'moveLocal', source: source.path, hash: source.hash, localSize: source.localSize,
      stamp: source.stamp, reason: '内容一致，移至云端对应位置 · ' + source.path
    });
  }
}

export async function applyLocalMove(row, local, remote, active = () => {}) {
  const { source, path, hash, stamp, localSize, entry } = row;
  await local.assertMissing(path);
  const actual = local.canStreamDigests ? (await local.digests(source, localSize)).hash :
    await sha256(await local.read(source, localSize));
  if (actual !== hash) throw Error('本地原文件已变更，请重新预览。');
  active();
  await remote.assertMissing(source);
  await remote.assertVersion(path, entry);
  active();
  await local.move(source, path, localSize, stamp, active);
  return { hash, etag: entry.etag };
}

export function protectRenames(rows, files, baseline, local, lastSync) {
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

export function groupCloudMoves(rows, baseline, local, encrypted) {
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
