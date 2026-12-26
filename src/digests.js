import SparkMD5 from 'spark-md5';
import { sha256 } from './s3.js';
import { Crc64, parseCrc64 } from './crc64.js';
import { asBytes, nativeHash } from './native.js';

export async function digestBytes(bytes, size, { crc64 = false } = {}) {
  if (bytes.byteLength !== size) throw Error('读取期间文件大小发生变化，请重新预览。');
  const view = asBytes(bytes);
  const nativeSha = nativeHash('sha256', view);
  const nativeMd5 = nativeHash('md5', view);
  const result = {
    hash: nativeSha ?? await sha256(bytes),
    md5: nativeMd5 ?? SparkMD5.ArrayBuffer.hash(bytes)
  };
  if (crc64) {
    const checksum = new Crc64();
    checksum.update(view);
    result.crc64 = checksum.digest();
  }
  return result;
}

export class DigestCache {
  constructor(entries = new Map()) {
    this.entries = entries;
    this.changes = new Map();
    this.hits = 0;
    this.reads = 0;
  }
  async get(local, path, size, { cachedOnly = false, crc64 = false } = {}) {
    const old = this.entries.get(path);
    if (cachedOnly && old?.size !== size) return null;
    const stamp = await local.stamp?.(path, size, old?.stamp);
    if (stamp && old?.stamp === stamp && old.size === size &&
        /^[a-f0-9]{64}$/.test(old.hash) && /^[a-f0-9]{32}$/.test(old.md5) &&
        (!crc64 || (typeof old.crc64 === 'string' && parseCrc64(old.crc64) === old.crc64))) {
      this.hits++;
      return old;
    }
    if (cachedOnly) return null;
    const result = local.digests ? await local.digests(path, size, { crc64 }) : await digestBytes(await local.read(path, size), size, { crc64 });
    this.reads++;
    if (stamp) {
      if (await local.stamp(path, size) !== stamp) throw Error(path + ' 在校验期间发生变更，请重新预览。');
      const record = { ...result, stamp, size };
      this.entries.set(path, record);
      this.changes.set(path, record);
      return record;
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
