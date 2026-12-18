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
