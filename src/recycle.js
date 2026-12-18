import { isHistoryPath } from './history.js';
import { sha256 } from './s3.js';
import { noteText } from './merge.js';
import { MIB, pathIssue } from './sync.js';

export function eligibleNote(path, local, excluded) {
  return isHistoryPath(path) && !pathIssue(path, local.configDir) && !excluded(path) && local.normal(path) === path;
}

export async function restoreDeletedNote({ note, bytes }, local, remote, index, settings, excluded, active) {
  const { path, marker } = note;
  if (!remote.oss || !marker?.deleted || !marker.id || !eligibleNote(path, local, excluded)) {
    throw Error('无法恢复此路径，请重新打开云端回收站。');
  }
  if (bytes.byteLength > settings.uploadLimitMiB * MIB) throw Error('该版本超过上传上限。');
  noteText(bytes);
  const hash = await sha256(bytes);
  await local.assertMissing(path);
  active();
  // A versioned PUT checks the exact delete marker and preserves older versions.
  const etag = await remote.put(path, bytes, marker);
  try {
    active();
    await local.create(path, bytes);
  } catch (error) {
    // An old baseline could otherwise propagate the missing local copy as a deletion.
    await index.save(new Map([[path, null]]));
    throw Error('OSS 已恢复，本地未写入。' + error.message);
  }
  const changes = new Map([[path, { hash, etag }]]);
  await index.save(changes);
  await remote.publishDigests?.(changes, active);
}
