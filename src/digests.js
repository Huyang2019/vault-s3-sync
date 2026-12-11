import SparkMD5 from 'spark-md5';
import { sha256 } from './s3.js';

export async function digestBytes(bytes, size) {
  if (bytes.byteLength !== size) throw Error('读取期间文件大小发生变化，请重新预览。');
  return { hash: await sha256(bytes), md5: SparkMD5.ArrayBuffer.hash(bytes) };
}

export class DigestCache {
  constructor(entries = new Map()) {
    this.entries = entries;
    this.changes = new Map();
    this.hits = 0;
    this.reads = 0;
  }
  async get(local, path, size) {
    const stamp = await local.stamp?.(path, size);
    const old = this.entries.get(path);
    if (stamp && old?.stamp === stamp && old.size === size &&
        /^[a-f0-9]{64}$/.test(old.hash) && /^[a-f0-9]{32}$/.test(old.md5)) {
      this.hits++;
      return old;
    }
    const result = local.digests ? await local.digests(path, size) : await digestBytes(await local.read(path), size);
    this.reads++;
    if (stamp) {
      if (await local.stamp(path, size) !== stamp) throw Error(path + ' 在校验期间发生变更，请重新预览。');
      const record = { ...result, stamp, size };
      this.entries.set(path, record);
      this.changes.set(path, record);
    }
    return result;
  }
  prune(files) {
    for (const path of this.entries.keys()) {
      if (!files.has(path)) {
        this.entries.delete(path);
        this.changes.set(path, null);
      }
    }
  }
}
