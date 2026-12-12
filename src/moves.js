import { sha256 } from './s3.js';

function digestTag(etag) {
  const tag = etag?.replace(/^"([^"]+)"$/, '$1');
  return /^[a-f0-9]{32}(-[1-9]\d*)?$/i.test(tag) ? tag.toLowerCase() : null;
}

// A duplicate anywhere in the plan is ambiguous, even outside the candidate rows.
function indexUnique(index, key, row) {
  if (key) index.set(key, index.has(key) ? null : row);
}

export function groupLocalMoves(rows, baseline, local, remote) {
  if (!local.move || !remote.assertVersion || !remote.assertMissing ||
      !rows.some(row => row.action === 'missing' && !row.entry)) return;
  const sources = new Map(), targets = new Map();
  for (const row of rows) {
    const previous = digestTag(baseline.get(row.path)?.etag);
    indexUnique(sources, row.md5, row);
    if (previous !== row.md5) indexUnique(sources, previous, row);
    indexUnique(targets, digestTag(row.entry?.etag), row);
  }
  for (const source of rows) {
    if (source.action !== 'missing' || source.entry || !source.localSize || !source.hash ||
        sources.get(source.md5) !== source) continue;
    const base = baseline.get(source.path);
    if (base?.hash !== source.hash || base.pendingDelete || base.renamedTo !== undefined) continue;

    // The new ETag must match the local MD5 or the exact previous multipart tag.
    const previous = digestTag(base.etag);
    const multipart = previous?.includes('-') && targets.has(previous);
    if (multipart && (targets.has(source.md5) || sources.get(previous) !== source)) continue;
    const dest = targets.get(multipart ? previous : source.md5);
    if (!dest || dest.action !== 'down' || dest.localSize !== undefined || baseline.has(dest.path) ||
        dest.entry.size !== source.localSize || (multipart && dest.entry.etag !== base.etag)) continue;
    source.action = 'moveLocalSource';
    Object.assign(dest, {
      action: 'moveLocal', source: source.path, hash: source.hash, localSize: source.localSize,
      stamp: source.stamp, reason: '云端已改名或移动，原位置 · ' + source.path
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
