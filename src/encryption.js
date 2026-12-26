import { ENCRYPTED_PREFIX, PLUGIN_PREFIX, SWITCH_KEY, PLAIN_KEY, headerKey, headerSize, sha256 } from './s3.js';
import { pathCipher } from './siv.js';

const manifestKey = ENCRYPTED_PREFIX + 'digests-v1';
const manifestLimit = 16 * 1024 * 1024;
const objects = ENCRYPTED_PREFIX + 'objects/';
export { headerKey, headerSize, manifestKey, objects };
const packages = objects + 'p/';
const notes = objects + 'n/';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const random = n => crypto.getRandomValues(new Uint8Array(n));
const encode = bytes => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};
const decode = text => {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
const aes = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
const params = (iv, name) => ({ name: 'AES-GCM', iv, additionalData: encoder.encode('yunjian-v1/' + name) });
const overhead = 12 + 8 + 16; // IV, encrypted modification time, tag
// Large plugin packages have an independently readable manifest tail.
// Authenticate its exact ciphertext in the main part to prevent splicing.
const tailSize = 8192;
const tailWire = tailSize + 12 + 16;
const splitTail = (path, size) => path.startsWith(PLUGIN_PREFIX) && size > tailSize;
const keyName = id => 'yunjian-e2ee-' + id.slice(0, 32);

async function readHeader(raw, migrating = false) {
  const page = await raw.page(null, '1', migrating ? headerKey : ENCRYPTED_PREFIX);
  if (!migrating && page.files.has(SWITCH_KEY)) throw Error('此目录正在切换加密模式，请先在发起设备上继续切换。');
  if (!migrating && page.files.has(PLAIN_KEY)) throw Error('此目录已转为明文同步，请关闭端到端加密。');
  const item = page.files.get(headerKey);
  if (!item && !page.files.size && !page.next) return null;
  if (!item || item.size !== headerSize) throw Error('加密信息缺失或损坏，已暂停同步。');
  const data = new Uint8Array(await raw.get(headerKey, item));
  return { data, id: await sha256(data), item };
}

async function derive(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt
  }, key, 256));
}

async function unlock(data, secret) {
  try {
    const master = await crypto.subtle.decrypt(params(data.subarray(16, 28), 'key'),
      await aes(secret), data.subarray(28));
    const key = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
    const material = await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: data.subarray(0, 16), info: encoder.encode('yunjian-v1/keys')
    }, key, 768);
    return { names: new Uint8Array(material, 0, 64), content: await aes(material.slice(64)) };
  } catch {
    throw Error('加密密码错误或云端密钥已损坏，请在设置中重新解锁。');
  }
}

// Only a deliberate settings save may create a header. Never regenerate it
// during a sync, or replace a pinned vault when its header disappears.
export async function setupEncryption(raw, storage, password, confirmation, pinned, migrating = false) {
  if (!password) throw Error('请填写加密密码。');
  let header = await readHeader(raw, migrating);
  if (migrating && !header) throw Error('迁移使用的密钥文件已丢失，已暂停切换。');
  if (pinned && pinned !== header?.id) throw Error('云端加密信息已变化，请核对同步目标。');
  if (confirmation && confirmation !== password) throw Error('两次输入的加密密码不一致。');
  const salt = header ? header.data.subarray(0, 16) : random(16);
  if (!header) {
    if (Array.from(password.trim()).length < 12) throw Error('新密码请使用至少 12 个字符。');
    if (!confirmation) throw Error('新建加密空间需要再次输入密码。');
  }
  const secret = await derive(password, salt);
  if (!header) {
    const iv = random(12);
    const wrapped = await crypto.subtle.encrypt(params(iv, 'key'), await aes(secret), random(32));
    const data = new Uint8Array([...salt, ...iv, ...new Uint8Array(wrapped)]);
    await raw.verifyWrites();
    await raw.put(headerKey, data.buffer);
    header = await readHeader(raw);
    if (header?.id !== await sha256(data)) throw Error('云端加密信息未获确认，请重新解锁。');
  }
  await unlock(header.data, secret);
  storage.setSecret(keyName(header.id), encode(secret));
  return header.id;
}

export async function openRemote(raw, storage, id, fullListing = false, migrating = false) {
  if (id === undefined) {
    // A full S3 listing checks for the encrypted prefix itself.
    if (!fullListing) await raw.assertPlain();
    return raw;
  }
  const saved = storage.getSecret(keyName(id));
  if (!saved || !/^[\w-]{43}$/.test(saved)) throw Error('本机缺少密钥或密钥无效，请在端到端加密设置中输入密码解锁。');
  const header = await readHeader(raw, migrating);
  if (header?.id !== id) throw Error('云端加密信息缺失或已变化，已暂停同步。');
  return new EncryptedRemote(raw, await unlock(header.data, decode(saved)), header.item, migrating);
}

function physical(path, entry) {
  if (!entry || entry.deleted || entry.size === undefined) return entry;
  return { ...entry, size: entry.size + overhead + (splitTail(path, entry.size) ? 28 : 0) };
}

function logical(entry, path = '') {
  if (entry.deleted) return entry;
  let size = entry.size - overhead;
  if (splitTail(path, size)) {
    size -= 28;
    if (size <= tailSize) throw Error('云端插件密文不完整。');
  }
  if (size < 0) throw Error('云端密文不完整，已暂停同步。');
  return { ...entry, size };
}

async function seal(key, name, bytes) {
  const iv = random(12);
  const sealed = await crypto.subtle.encrypt(params(iv, name), key, bytes);
  const body = new Uint8Array(iv.length + sealed.byteLength);
  body.set(iv);
  body.set(new Uint8Array(sealed), iv.length);
  return body;
}

async function unseal(key, name, bytes) {
  try {
    return await crypto.subtle.decrypt(params(bytes.subarray(0, 12), name), key, bytes.subarray(12));
  } catch { throw Error('云端内容认证失败，文件可能已损坏或被替换。'); }
}

// The manifest is a cache, never an inventory. A row is usable only for the
// exact path, ciphertext ETag and logical size in this round's S3 listing.
function parseManifest(bytes) {
  const rows = JSON.parse(decoder.decode(bytes));
  const records = new Map();
  if (!Array.isArray(rows)) throw Error('摘要清单格式错误');
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) throw Error('摘要条目格式错误');
    const [path, etag, size, hash] = row;
    if (typeof path !== 'string' || !path || path.startsWith(PLUGIN_PREFIX) || records.has(path) ||
        typeof etag !== 'string' || !etag || !Number.isSafeInteger(size) || size < 0 ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error('摘要条目无效');
    records.set(path, { etag, size, hash });
  }
  return records;
}

// Validate paths before creating a new key or writing any migration state.
export function encryptedPath(prefix, path) {
  const dir = path.startsWith(PLUGIN_PREFIX) ? packages : notes;
  const bytes = encoder.encode(path);
  if (decoder.decode(bytes) !== path) throw Error('路径无法加密。');
  // AES-SIV adds 16 bytes, then the key is encoded as unpadded base64url.
  if (encoder.encode(prefix + dir).length + Math.ceil((bytes.length + 16) * 4 / 3) > 1024) {
    throw Error('加密后的路径超过 1024 字节，请缩短目录或文件名。');
  }
  return { dir, bytes };
}

// Only this adapter converts logical paths and plaintext sizes to wire values.
// All S3 conditions, checksums and OSS version checks operate on ciphertext.
class EncryptedRemote {
  constructor(raw, keys, header, migrating) {
    this.raw = raw;
    this.header = header;
    this.migrating = migrating;
    this.keys = keys;
    this.encrypted = true;
    this.oss = raw.oss;
    this.root = raw.root;
    this.prefix = raw.prefix;
    this.scope = raw.scope;
    this.files = new Map();
    this.keyCache = new Map();
    this.pathCache = new Map();
  }
  key(path) {
    const cached = this.keyCache.get(path);
    if (cached) return cached;
    const { dir, bytes } = encryptedPath(this.prefix, path);
    const key = dir + encode(pathCipher(this.keys.names, dir).encrypt(bytes));
    this.keyCache.set(path, key);
    this.pathCache.set(key, path);
    return key;
  }
  path(key) {
    const cached = this.pathCache.get(key);
    if (cached) return cached;
    const dir = key.startsWith(packages) ? packages : notes;
    try {
      const text = key.slice(dir.length);
      if (!key.startsWith(dir) || !/^[\w-]{1,1024}$/.test(text)) throw Error();
      const bytes = decode(text);
      if (encode(bytes) !== text) throw Error();
      const path = decoder.decode(pathCipher(this.keys.names, dir).decrypt(bytes));
      if (!path || path.startsWith(PLUGIN_PREFIX) !== (dir === packages)) throw Error();
      this.keyCache.set(path, key);
      this.pathCache.set(key, path);
      return path;
    } catch { throw Error('云端文件名认证失败，已暂停同步。'); }
  }
  async list(beforePage, subdir = '', scan) {
    const pluginsOnly = subdir === PLUGIN_PREFIX;
    const files = await this.raw.list(beforePage, pluginsOnly ? packages : ENCRYPTED_PREFIX);
    return this.decodeListing(files, beforePage, pluginsOnly, scan);
  }
  async decodeListing(files, beforePage, pluginsOnly = false, scan) {
    if (!this.migrating && (files.has(SWITCH_KEY) || files.has(PLAIN_KEY))) throw Error('云端正在切换加密模式，请稍后再试。');
    if (!pluginsOnly) {
      this.files.clear();
      this.fullListing = true;
      await this.loadManifest(files.get(manifestKey), scan);
    }
    const result = new Map();
    for (const [key, entry] of files) {
      if (!key.startsWith(objects)) continue;
      if (beforePage && result.size && result.size % 500 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        await beforePage(files.size);
      }
      const path = this.path(key);
      const item = logical(entry, path);
      if (key.startsWith(notes)) {
        const record = this.manifest?.get(path);
        if (record && record.etag === item.etag && record.size === item.size) item.digest = record.hash;
        this.files.set(path, item);
      }
      result.set(path, item);
    }
    return result;
  }
  async loadManifest(entry, scan) {
    this.manifestEntry = entry;
    this.scan = scan;
    this.digestWarning = '';
    this.manifest = new Map();
    if (!entry) return;
    const cache = scan?.digestManifest;
    if (cache && cache.scope === this.scope && cache.etag === entry.etag && cache.size === entry.size) {
      this.manifest = cache.records;
      return;
    }
    try {
      if (entry.size > manifestLimit || entry.size < 28) throw Error('摘要清单大小无效');
      const data = await this.raw.get(manifestKey, entry);
      this.manifest = parseManifest(await unseal(this.keys.content, manifestKey, new Uint8Array(data)));
      if (scan) scan.digestManifest = { scope: this.scope, ...entry, records: this.manifest };
    } catch {
      // Never replace a manifest we couldn't read, including on concurrent PUT.
      this.digestWarning = '加密摘要清单无法核验，本轮未使用或覆盖清单。';
    }
  }
  async publishDigests(baseline, active) {
    try {
      if (!this.fullListing) {
        // History and recycle-bin restores update one row without a full scan.
        const page = await this.raw.page(null, '1', manifestKey);
        await this.loadManifest(page.files.get(manifestKey));
        for (const [path, item] of this.files) await this.assertVersion(path, item);
      }
      if (this.digestWarning) return;
      const records = this.fullListing ? new Map() : new Map(this.manifest);
      let changed = false;
      for (const [path, { etag, size }] of this.files) {
        const old = this.manifest.get(path);
        if (old?.etag === etag && old.size === size) {
          records.set(path, old);
          continue;
        }
        // Only publish verified baselines. Never advertise an unsynced edit.
        const base = baseline.get(path);
        if (base?.etag !== etag || !/^[a-f0-9]{64}$/.test(base.hash)) continue;
        records.set(path, { etag, size, hash: base.hash });
        changed = true;
      }
      if (!changed && records.size === this.manifest.size) return;
      const rows = Array.from(records, ([path, r]) => [path, r.etag, r.size, r.hash]);
      const bytes = encoder.encode(JSON.stringify(rows));
      if (bytes.byteLength + 28 > manifestLimit) throw Error('摘要清单超限');
      const body = await seal(this.keys.content, manifestKey, bytes);
      active();
      await this.verifyWrites();
      active();
      const etag = await this.raw.put(manifestKey, body.buffer, this.manifestEntry);
      this.manifestEntry = { etag, size: body.byteLength };
      this.manifest = records;
      if (this.scan) this.scan.digestManifest = { scope: this.scope, ...this.manifestEntry, records };
    } catch {
      active();
      this.digestWarning = '文件同步已完成，加密摘要清单未更新，下次同步会重试。';
    }
  }
  async assertMode() {
    const { files } = await this.raw.page(null, '1', ENCRYPTED_PREFIX);
    if (files.has(SWITCH_KEY) || files.has(PLAIN_KEY) || files.get(headerKey)?.etag !== this.header.etag) {
      throw Error('云端正在切换或已更改加密模式，已暂停同步。');
    }
  }
  async verifyWrites() {
    if (this.verified) return;
    if (!this.migrating) await this.assertMode();
    await this.raw.verifyWrites();
    this.verified = true;
  }
  async put(path, bytes, previous, mtime) {
    const key = this.key(path);
    const split = splitTail(path, bytes.byteLength);
    const length = split ? bytes.byteLength - tailSize : bytes.byteLength;
    const input = new Uint8Array(8 + length);
    new DataView(input.buffer).setFloat64(0, Number.isFinite(mtime) ? mtime : 0);
    input.set(new Uint8Array(bytes, 0, length), 8);
    const tail = split && await seal(this.keys.content, key + '/tail', new Uint8Array(bytes, length));
    const main = await seal(this.keys.content, tail ? key + '/' + await sha256(tail) : key, input);
    const body = tail ? new Uint8Array(main.byteLength + tailWire) : main;
    if (tail) {
      body.set(main);
      body.set(tail, main.byteLength);
    }
    const etag = await this.raw.put(key, body.buffer, physical(path, previous));
    if (!path.startsWith(PLUGIN_PREFIX)) this.files.set(path, { etag, size: bytes.byteLength });
    return etag;
  }
  async read(path, item, version) {
    const key = this.key(path);
    const wire = physical(path, item);
    const bytes = new Uint8Array(version ? await this.raw.readVersion(key, wire) : await this.raw.get(key, wire));
    if (bytes.length !== wire.size) throw Error('云端密文大小不符。');
    const tail = splitTail(path, item.size) && bytes.subarray(-tailWire);
    const main = await unseal(this.keys.content, tail ? key + '/' + await sha256(tail) : key,
      tail ? bytes.subarray(0, -tailWire) : bytes);
    const mtime = new DataView(main).getFloat64(0);
    if (version && Number.isFinite(mtime) && mtime > 0) item.modified = mtime;
    if (!tail) return main.slice(8);
    const result = new Uint8Array(item.size);
    result.set(new Uint8Array(main, 8));
    result.set(new Uint8Array(await unseal(this.keys.content, key + '/tail', tail)), item.size - tailSize);
    return result.buffer;
  }
  get(path, entry) { return this.read(path, entry, false); }
  async pluginTail(path, entry) {
    if (!splitTail(path, entry.size)) return this.get(path, entry);
    const key = this.key(path);
    const bytes = await this.raw.pluginTail(key, physical(path, entry), tailWire);
    return unseal(this.keys.content, key + '/tail', new Uint8Array(bytes));
  }
  readVersion(path, entry) { return this.read(path, entry, true); }
  async versionPage(path, cursor, limit) {
    const page = await this.raw.versionPage(this.key(path), cursor, limit);
    return { ...page, versions: page.versions.map(v => logical(v, path)) };
  }
  async ossVersions(path) { return (await this.versionPage(path, null, 2)).versions; }
  async deletedNotes(progress) {
    const result = await this.raw.deletedNotes(progress, notes, key => this.path(key));
    return result.map(note => ({ ...note, versions: note.versions.map(v => logical(v)) }));
  }
  async copy(source, item, path, bytes) {
    // Re-encrypt the locally rechecked bytes for the new path. The source
    // version must still match the baseline used to recognize this rename.
    await this.assertVersion(source, item);
    await this.verifyWrites();
    return this.put(path, bytes);
  }
  assertVersion(path, item) { return this.raw.assertVersion(this.key(path), physical(path, item)); }
  assertMissing(path) { return this.raw.assertMissing(this.key(path)); }
  async remove(path, item, check) {
    await this.raw.remove(this.key(path), physical(path, item), check);
    this.files.delete(path);
  }
}
