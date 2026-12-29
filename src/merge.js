import { sha256 } from './s3.js';

export function noteText(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw Error('笔记包含二进制内容。');
  return text;
}

// Compute replacement ranges against the common ancestor. Trim stable edges
// before allocating the bounded LCS table, especially on mobile.
function edits(base, lines, side) {
  let first = 0, end = base.length, last = lines.length;
  while (first < end && first < last && base[first] === lines[first]) first++;
  while (end > first && last > first && base[end - 1] === lines[last - 1]) { end--; last--; }
  const width = last - first + 1, cells = (end - first + 1) * width;
  if (cells > 3000000) throw Error('改动范围过大，请手动选择版本。');
  const table = new Uint32Array(cells);
  const at = (i, j) => (i - first) * width + j - first;
  for (let i = end - 1; i >= first; i--) {
    for (let j = last - 1; j >= first; j--) {
      const k = at(i, j);
      table[k] = base[i] === lines[j] ? table[k + width + 1] + 1 : Math.max(table[k + width], table[k + 1]);
    }
  }
  const changes = [];
  let i = first, j = first;
  while (i < end || j < last) {
    if (i < end && j < last && base[i] === lines[j]) { i++; j++; continue; }
    const start = i, from = j;
    while ((i < end || j < last) && !(i < end && j < last && base[i] === lines[j])) {
      if (i === end || (j < last && table[at(i, j + 1)] > table[at(i + 1, j)])) j++;
      else i++;
    }
    if (i - start === j - from) {
      for (let k = start; k < i; k++) changes.push({ start: k, end: k + 1, lines: [lines[from + k - start]], side });
    } else changes.push({ start, end: i, lines: lines.slice(from, j), side });
  }
  return changes;
}

export function mergeNotes(baseText, local, cloud, newer) {
  const split = text => text === '' ? [] : text.split(/\r?\n/);
  const base = split(baseText);
  const changes = [...edits(base, split(local), 'local'), ...edits(base, split(cloud), 'cloud')]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let offset = 0, conflicts = 0;
  for (let i = 0; i < changes.length;) {
    const first = changes[i++], group = [first], start = first.start;
    let end = first.end;
    // Insertions at the same boundary compete. Adjacent line edits do not.
    while (i < changes.length && (changes[i].start < end ||
      (end === start && changes[i].start === start && changes[i].end === start))) {
      end = Math.max(end, changes[i].end);
      group.push(changes[i++]);
    }
    if (offset < start) parts.push(base.slice(offset, start));
    if (group.length === 1) parts.push(first.lines);
    else {
      const render = side => {
        const lines = [];
        let pos = start;
        for (const change of group) {
          if (change.side !== side) continue;
          lines.push(base.slice(pos, change.start), change.lines);
          pos = change.end;
        }
        return lines.concat([base.slice(pos, end)]).flat();
      };
      const a = render('local'), b = render('cloud');
      if (a.length === b.length && a.every((line, n) => line === b[n])) parts.push(a);
      else {
        conflicts++;
        parts.push({ local: a, cloud: b, choice: newer, line: start + 1 });
      }
    }
    offset = end;
  }
  parts.push(base.slice(offset));
  return { parts, conflicts, newer, newline: (newer === 'local' ? local : cloud).includes('\r\n') ? '\r\n' : '\n' };
}

export function mergedText(plan) {
  return plan.parts.flatMap(part => Array.isArray(part) ? part : part[part.choice]).join(plan.newline);
}

export async function prepareMerge(row, base, file, local, remote, limit, active) {
  const { path, entry } = row;
  const max = Math.min(limit, 2 * 1024 * 1024);
  if (Math.max(file.size, entry.size) > max) throw Error('笔记超出自动合并上限。');
  let cursor, current, ancestor;
  const seen = new Set();
  do {
    active();
    const { versions, next } = await remote.versionPage(path, cursor);
    current ??= versions[0];
    if (!current || current.deleted || current.etag !== entry.etag || current.size !== entry.size) throw Error('云端已变化。');
    ancestor = versions.find(v => !v.deleted && v.etag === base.etag);
    if (seen.has(next)) throw Error('历史分页重复。');
    seen.add(next);
    cursor = next;
  } while (!ancestor && cursor);
  if (!ancestor || ancestor.size > max) throw Error('未找到可核验的共同旧稿。');
  const original = await remote.readVersion(path, ancestor);
  if (await sha256(original) !== base.hash) throw Error('共同旧稿校验不符。');
  active();
  const data = await local.read(path, file.size);
  if (await sha256(data) !== row.hash) throw Error('本地笔记已变更。');
  const cloud = await remote.readVersion(path, current);
  // Avoid normalizing mixed line endings when only the encrypted ETag changed.
  if (remote.encrypted && !entry.digest && data.byteLength === cloud.byteLength && await sha256(cloud) === row.hash) {
    return null;
  }
  const newer = file.mtime > current.modified ? 'local' : 'cloud';
  const plan = mergeNotes(noteText(original), noteText(data), noteText(cloud), newer);
  if (plan.conflicts && (!Number.isFinite(file.mtime) || !Number.isFinite(current.modified))) throw Error('无法判断新旧。');
  return { ...plan, version: current.id, localTime: file.mtime, cloudTime: current.modified };
}

// Both restoration and merging archive the pre-write local draft first.
// OSS retains the cloud draft. Recheck both endpoints after any UI delay.
export async function commitNote({ path, text, hash, size, entry, plan }, local, remote, archive, active, limit) {
  const bytes = new TextEncoder().encode(text).buffer;
  if (bytes.byteLength > limit) throw Error('结果超过上传上限。');
  const before = await local.read(path, size);
  if (await sha256(before) !== hash) throw Error('本地笔记已变化，请重新打开。');
  const result = await sha256(bytes);
  // Persist the intended result with the draft before either endpoint changes.
  await archive(path, { text: noteText(before), result, plan: plan?.conflicts ? plan : undefined },
    { before: hash, result, size: bytes.byteLength, operation: plan ? '合并' : '恢复' });
  active();
  const etag = await remote.put(path, bytes, entry);
  active();
  if (hash !== result) await local.write(path, bytes, hash, false, size);
  return { hash: result, etag };
}
