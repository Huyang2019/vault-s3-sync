import { aessiv } from '@noble/ciphers/aes.js';
import { CONFIG_PREFIX } from './config-schema.js';
import { ENCRYPTED_PREFIX, PLUGIN_PREFIX, SWITCH_KEY, PLAIN_KEY, headerKey, headerSize, sha256 } from './s3.js';

// Sort after the migration locks but before the header, so an older client
// cannot silently treat an existing plaintext file as a new local upload.
export const mixedKey = ENCRYPTED_PREFIX + '-zz-mixed-v1';
const manifestKey = ENCRYPTED_PREFIX + 'digests-v1';
const manifestLimit = 16 * 1024 * 1024;
const objects = ENCRYPTED_PREFIX + 'objects/';
export { headerKey, headerSize, manifestKey, objects };
const packages = objects + 'p/';
const notes = objects + 'n/';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const random = n => crypto.getRandomValues(new Uint8Array(n));
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const aes = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
const params = (iv, name) => ({ name: 'AES-GCM', iv, additionalData: encoder.encode('yunjian-v1/' + name) });
const overhead = 12 + 8 + 16; // IV, encrypted modification time, tag
// Large plugin packages have an independently readable manifest tail.
// Authenticate its exact ciphertext in the main part to prevent splicing.
const tailSize = 8192;
const tailWire = tailSize + 12 + 16;
const splitTail = (path, size) => path.startsWith(PLUGIN_PREFIX) && size > tailSize;
const keyName = id => 'yunjian-e2ee-' + id.slice(0, 32);

export function savedUnlockKey(storage, id) {
  const value = id && storage.getSecret(keyName(id));
  if (value && /^[\w-]{43}$/.test(value)) return value;
}

async function readHeader(raw, migrating = false) {
  const page = await raw.page(null, '1', migrating ? headerKey : ENCRYPTED_PREFIX);
  if (!migrating && page.files.has(SWITCH_KEY)) throw Error('此目录正在切换加密模式，请先在发起设备上继续切换。');
  if (!migrating && page.files.has(PLAIN_KEY)) throw Error('此目录已转为明文同步，请关闭端到端加密。');
  const mixed = !migrating && page.files.get(mixedKey);
  const item = mixed ? (await raw.page(null, '1', headerKey)).files.get(headerKey) : page.files.get(headerKey);
  if (!item && !page.files.size && !page.next) return null;
  if (!item || item.size !== headerSize) throw Error('加密信息缺失或损坏，已暂停同步。');
  const data = new Uint8Array(await raw.get(headerKey, item));
  return { data, id: await sha256(data), item, mixed };
}

async function derive(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt
  }, key, 256));
}

async function unwrap(data, secret) {
  try {
    return await crypto.subtle.decrypt(params(data.subarray(16, 28), 'key'),
      await aes(secret), data.subarray(28));
  } catch {
    throw Error('加密密码错误或云端密钥已损坏，请在设置中重新解锁。');
  }
}

async function unlock(data, secret) {
  const master = await unwrap(data, secret);
  const key = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const material = await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: data.subarray(0, 16), info: encoder.encode('yunjian-v1/keys')
  }, key, 768);
  return { names: new Uint8Array(material, 0, 64), content: await aes(material.slice(64)) };
}

async function wrap(salt, secret, master) {
  const iv = random(12);
  const wrapped = await crypto.subtle.encrypt(params(iv, 'key'), await aes(secret), master);
  return new Uint8Array([...salt, ...iv, ...new Uint8Array(wrapped)]);
}

// A password change gets a new pin. Only an explicit password entry can
// follow a change, never background sync. Keep prior headers inside an
// authenticated envelope, so they are not usable with an old password.
const changesKey = id => '.vault-s3-sync/key-changes-v1/' + id;
const changed = () => Error('云端加密信息已变化，无法核验改密记录，请核对同步目标。');
const changeLimit = 1024 * headerSize;
async function readChanges(raw, id, content, required = false) {
  const path = changesKey(id);
  const item = (await raw.page(null, '1', path)).files.get(path);
  if (!item && !required) return new Uint8Array();
  if (!item || item.size <= 28 || item.size > changeLimit + 28 || (item.size - 28) % headerSize) throw changed();
  const body = await raw.get(path, item);
  return new Uint8Array(await unseal(content, path, new Uint8Array(body)));
}

async function verifyChange(raw, storage, pinned, header, keys) {
  const history = await readChanges(raw, header.id, keys.content, true);
  for (let i = history.length; i > 0; i -= headerSize) {
    const old = history.subarray(i - headerSize, i);
    if (await sha256(old) !== pinned) continue;
    if (encode(old.subarray(0, 16)) !== encode(header.data.subarray(0, 16))) throw changed();
    const saved = savedUnlockKey(storage, pinned);
    if (saved && encode((await unlock(old, decode(saved))).names) !== encode(keys.names)) throw changed();
    return;
  }
  throw changed();
}

// A new device must use the same index and LAN scope as existing devices.
export async function originalId(remote, id) {
  const history = await readChanges(remote.raw, id, remote.keys.content);
  return history.length ? sha256(history.subarray(0, headerSize)) : id;
}

export async function resetPassword(raw, storage, pinned, password, confirmation, active, origin = pinned) {
  if (!pinned) throw Error('请在已解锁此目录的设备上重设密码。');
  if (Array.from(password.trim()).length < 12) throw Error('新密码请使用至少 12 个字符。');
  if (password !== confirmation) throw Error('两次输入的加密密码不一致。');
  const remote = await openRemote(raw, storage, pinned);
  const old = new Uint8Array(await raw.get(headerKey, remote.header));
  if (await sha256(old) !== pinned) throw changed();
  // The v1 salt also feeds HKDF for names and contents. Keep it and the
  // master unchanged, but always generate a fresh AES-GCM wrapping IV.
  const previous = savedUnlockKey(storage, pinned);
  if (!previous) throw Error('本机缺少密钥，请在已解锁的设备上重设密码。');
  const salt = old.subarray(0, 16);
  const secret = await derive(password, salt);
  if (encode(secret) === previous) throw Error('新密码与原密码相同，请换一个密码。');
  const data = await wrap(salt, secret, await unwrap(old, decode(previous)));
  const id = await sha256(data);
  const keys = await unlock(data, secret);
  if (encode(keys.names) !== encode(remote.keys.names)) throw changed();
  const history = await readChanges(raw, pinned, keys.content, origin !== pinned);
  if (history.length && await sha256(history.subarray(0, headerSize)) !== origin) throw changed();
  if (history.length + headerSize > changeLimit) throw Error('改密记录已达上限，未修改密码。');
  const path = changesKey(id);
  const body = await seal(keys.content, path, new Uint8Array([...history, ...old]));
  active();
  await remote.verifyWrites();
  storage.setSecret(keyName(id), encode(secret));
  if (storage.getSecret(keyName(id)) !== encode(secret)) throw Error('本机无法保存新解锁密钥，未修改密码。');
  active();
  await raw.put(path, body.buffer);
  await verifyChange(raw, storage, pinned, { data, id }, keys);
  await remote.assertMode();
  active();
  try {
    await raw.put(headerKey, data.buffer, remote.header);
    if ((await readHeader(raw))?.id !== id) throw changed();
  } catch (error) {
    throw Error('未能确认云端改密结果，请保留新密码并尝试「重新解锁」。' + error.message);
  }
  return id;
}

// Only a deliberate settings save may create a header. Never regenerate it
// during a sync, or replace a pinned vault when its header disappears.
export async function setupEncryption(raw, storage, password, confirmation, pinned, migrating = false) {
  if (!password) throw Error('请填写加密密码。');
  let header = await readHeader(raw, migrating);
  if (migrating && !header) throw Error('迁移使用的密钥文件已丢失，已暂停切换。');
  const repin = pinned && pinned !== header?.id;
  if (repin && (!header || migrating || confirmation || Boolean(header.mixed) !== Boolean(raw.mixed))) throw changed();
  if (confirmation && confirmation !== password) throw Error('两次输入的加密密码不一致。');
  const salt = header ? header.data.subarray(0, 16) : random(16);
  if (!header) {
    if (Array.from(password.trim()).length < 12) throw Error('新密码请使用至少 12 个字符。');
    if (!confirmation) throw Error('新建加密空间需要再次输入密码。');
  }
  const secret = await derive(password, salt);
  if (!header) {
    const data = await wrap(salt, secret, random(32));
    await raw.verifyWrites();
    await raw.put(headerKey, data.buffer);
    header = await readHeader(raw);
    if (header?.id !== await sha256(data)) throw Error('云端加密信息未获确认，请重新解锁。');
  }
  const keys = await unlock(header.data, secret);
  if (repin) {
    await verifyChange(raw, storage, pinned, header, keys);
    await raw.assertVersion(headerKey, header.item);
  }
  storage.setSecret(keyName(header.id), encode(secret));
  return header.id;
}

export async function openRemote(raw, storage, id, fullListing = false, migrating = false) {
  if (id === undefined) {
    if (raw.mixed) throw Error('混合同步需要开启端到端加密。');
    // A full S3 listing checks for the encrypted prefix itself.
    if (!fullListing) await raw.assertPlain();
    return raw;
  }
  const saved = savedUnlockKey(storage, id);
  if (!saved) throw Error('本机缺少密钥或密钥无效，请在端到端加密设置中输入密码解锁。');
  const header = await readHeader(raw, migrating);
  if (header?.id !== id) throw Error('云端加密信息缺失或已变化，已暂停同步。如已改密，请用新密码「重新解锁」。');
  if (!migrating && Boolean(raw.mixed) !== Boolean(header.mixed)) {
    throw Error(header.mixed ? '此目录已启用混合同步，请在加密设置中开启混合同步。' : '混合同步标记缺失，请核对云端模式后重新保存设置。');
  }
  const keys = await unlock(header.data, decode(saved));
  if (!header.mixed) return new EncryptedRemote(raw, keys, header.item, migrating);
  const remote = new MixedRemote(raw, keys, header.item, false);
  await remote.loadLegacy(header.mixed);
  return remote;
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
  }
  key(path) {
    const { dir, bytes } = encryptedPath(this.prefix, path);
    const cipher = aessiv(this.keys.names, encoder.encode(dir));
    return dir + encode(cipher.encrypt(bytes));
  }
  path(key) {
    const dir = key.startsWith(packages) ? packages : notes;
    try {
      const text = key.slice(dir.length);
      if (!key.startsWith(dir) || !/^[\w-]{1,1024}$/.test(text)) throw Error();
      const bytes = decode(text);
      if (encode(bytes) !== text) throw Error();
      const path = decoder.decode(aessiv(this.keys.names, encoder.encode(dir)).decrypt(bytes));
      if (!path || path.startsWith(PLUGIN_PREFIX) !== (dir === packages)) throw Error();
      return path;
    } catch { throw Error('云端文件名认证失败，已暂停同步。'); }
  }
  async list(beforePage, subdir = '', scan) {
    const pluginsOnly = subdir === PLUGIN_PREFIX;
    const files = await this.raw.list(beforePage, pluginsOnly ? packages : ENCRYPTED_PREFIX);
    return this.decodeListing(files, beforePage, pluginsOnly, scan);
  }
  async decodeListing(files, beforePage, pluginsOnly = false, scan) {
    if (!this.migrating && (files.has(SWITCH_KEY) || files.has(PLAIN_KEY) || (!this.mixed && files.has(mixedKey)))) throw Error('云端正在切换加密模式，请稍后再试。');
    if (!pluginsOnly) {
      this.files.clear();
      this.fullListing = true;
      await this.loadManifest(files.get(manifestKey), scan);
    }
    // Cache authenticated names only in this session and under the same name key.
    const names = scan && !pluginsOnly ? new Map() : null;
    const keyId = names && await sha256(this.keys.names);
    const cached = names && scan.decodedNames?.keyId === keyId ? scan.decodedNames.names : null;
    const result = new Map();
    for (const [key, entry] of files) {
      if (!key.startsWith(objects)) continue;
      if (beforePage && result.size && result.size % 500 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        await beforePage(files.size);
      }
      const path = cached?.get(key) ?? this.path(key);
      names?.set(key, path);
      const item = logical(entry, path);
      if (key.startsWith(notes) && !path.startsWith(CONFIG_PREFIX)) {
        const record = this.manifest?.get(path);
        if (record && record.etag === item.etag && record.size === item.size) item.digest = record.hash;
        this.files.set(path, item);
      }
      result.set(path, item);
    }
    if (names) scan.decodedNames = { keyId, names };
    return result;
  }
  async sealIndex(key, bytes) {
    return (await seal(this.keys.content, key, bytes)).buffer;
  }
  openIndex(key, body) {
    return unseal(this.keys.content, key, new Uint8Array(body));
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
  async startMixed(source) {
    const rows = Array.from(source, ([path, { etag, size }]) => [path, etag, size]);
    const data = encoder.encode(JSON.stringify(rows));
    if (data.byteLength + 28 > manifestLimit) throw Error('混合同步清单过大，请缩小同步目录。');
    const body = await seal(this.keys.content, mixedKey, data);
    await this.assertMode();
    await this.raw.verifyWrites();
    return this.raw.put(mixedKey, body.buffer);
  }
  async assertMode() {
    const { files } = await this.raw.page(null, '1', ENCRYPTED_PREFIX);
    if (files.has(SWITCH_KEY) || files.has(PLAIN_KEY) || files.has(mixedKey) || files.get(headerKey)?.etag !== this.header.etag) {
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
    if (!path.startsWith(PLUGIN_PREFIX) && !path.startsWith(CONFIG_PREFIX)) this.files.set(path, { etag, size: bytes.byteLength });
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

// Only plaintext versions explicitly admitted during setup are eligible.
// Never fall back to plaintext when decrypting an encrypted object fails.
class MixedRemote extends EncryptedRemote {
  mixed = true;
  legacy = new Map();

  async loadLegacy(marker) {
    this.marker = marker;
    if (marker.size < 28 || marker.size > manifestLimit) throw Error('混合同步清单大小无效。');
    const body = await this.raw.get(mixedKey, marker);
    const rows = JSON.parse(decoder.decode(await unseal(this.keys.content, mixedKey, new Uint8Array(body))));
    if (!Array.isArray(rows)) throw Error('混合同步清单格式错误。');
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 3) throw Error('混合同步条目无效。');
      const [path, etag, size] = row;
      if (typeof path !== 'string' || !path || this.legacy.has(path) || path.startsWith(ENCRYPTED_PREFIX) ||
          typeof etag !== 'string' || !etag || !Number.isSafeInteger(size) || size < 0) throw Error('混合同步条目无效。');
      this.legacy.set(path, { etag, size, plain: true });
    }
  }
  async assertMode() {
    const { files } = await this.raw.page(null, '1', ENCRYPTED_PREFIX);
    if (files.has(SWITCH_KEY) || files.has(PLAIN_KEY) || files.get(mixedKey)?.etag !== this.marker.etag) {
      throw Error('混合同步模式已变化，请重新预览。');
    }
    await this.raw.assertVersion(headerKey, this.header);
  }
  async list(beforePage, subdir = '', scan) {
    const all = await this.raw.listForMigration(beforePage);
    if (all.get(mixedKey)?.etag !== this.marker.etag || all.get(headerKey)?.etag !== this.header.etag) {
      throw Error('混合同步清单或密钥已变化，请重新预览。');
    }
    const result = await this.decodeListing(all, beforePage, subdir === PLUGIN_PREFIX, scan);
    for (const [path, item] of this.legacy) {
      if (!path.startsWith(subdir)) continue;
      const live = all.get(path);
      if (!live) continue;
      if (live.etag !== item.etag || live.size !== item.size) {
        throw Error(path + ' · 原明文已在云端被替换，请先核对两个版本。');
      }
      if (!result.has(path)) result.set(path, item);
      else {
        // A PUT can succeed just before the client loses its connection.
        // Keep the new version authoritative, never silently remove either copy.
        this.digestWarning = '同一路径还保留旧明文。请核对后通过关闭混合同步迁移剩余明文。';
      }
    }
    if (subdir) for (const path of result.keys()) if (!path.startsWith(subdir)) result.delete(path);
    return result;
  }
  async get(path, entry) {
    if (!entry.plain) return super.get(path, entry);
    const bytes = await this.raw.get(path, entry);
    await this.raw.assertMissing(this.key(path));
    return bytes;
  }
  async pluginTail(path, entry) {
    if (!entry.plain) return super.pluginTail(path, entry);
    const tail = await this.raw.pluginTail(path, entry);
    await this.raw.assertMissing(this.key(path));
    return tail;
  }
  getOssCrc64(path, entry) {
    return entry.plain ? this.raw.getOssCrc64?.(path, entry) : null;
  }
  async assertMissing(path) {
    await super.assertMissing(path);
    if (this.legacy.has(path)) await this.raw.assertMissing(path);
  }
  async assertVersion(path, item) {
    if (!item.plain) return super.assertVersion(path, item);
    await this.raw.assertVersion(path, item);
    await this.raw.assertMissing(this.key(path));
  }
  async put(path, bytes, previous, mtime) {
    await this.verifyWrites();
    if (!previous?.plain) {
      if (this.legacy.has(path) && (!previous || previous.deleted)) await this.raw.assertMissing(path);
      return super.put(path, bytes, previous, mtime);
    }
    if (previous.deleted) {
      const [marker] = (await this.raw.versionPage(path, null, 2)).versions;
      if (!marker?.deleted || marker.id !== previous.id) throw Error('明文删除标记已变化，请重新预览。');
      return super.put(path, bytes, undefined, mtime);
    }
    await this.assertVersion(path, previous);
    await this.raw.prepareDelete();
    const etag = await super.put(path, bytes, undefined, mtime);
    const current = { etag, size: bytes.byteLength };
    const saved = await super.get(path, current);
    if (await sha256(saved) !== await sha256(bytes)) throw Error('密文回读校验失败，已保留明文。');
    await this.raw.remove(path, previous, async () => {
      await this.assertMode();
      await super.assertVersion(path, current);
    });
    return etag;
  }
  async remove(path, item, check) {
    await this.assertMode();
    if (item.plain) {
      return this.raw.remove(path, item, async () => {
        await check();
        await this.raw.assertMissing(this.key(path));
      });
    }
    return super.remove(path, item, async () => {
      await check();
      if (this.legacy.has(path)) await this.raw.assertMissing(path);
    });
  }
  async versionPage(path, cursor, limit) {
    if (!this.legacy.has(path)) return super.versionPage(path, cursor, limit);
    // Ciphertext generations follow the original plaintext history. Keep
    // the cursor namespace separate from opaque OSS version IDs.
    if (!cursor?.plain) {
      const page = await super.versionPage(path, cursor?.id, limit);
      if (page.versions.length || page.next) {
        return { ...page, next: page.next ? { id: page.next } : limit === 2 ? null : { plain: true } };
      }
    }
    const page = await this.raw.versionPage(path, cursor?.id, limit);
    return { versions: page.versions.map(v => ({ ...v, plain: true })), next: page.next ? { plain: true, id: page.next } : null };
  }
  readVersion(path, item) {
    return item.plain ? this.raw.readVersion(path, item) : super.readVersion(path, item);
  }
  async deletedNotes(progress) {
    const encrypted = await super.deletedNotes(progress);
    const all = await this.raw.listForMigration();
    const paths = new Set(encrypted.map(note => note.path));
    const plain = await this.raw.deletedNotes(progress, '', key => this.legacy.has(key) ? key : '');
    for (const note of plain) {
      if (!this.legacy.has(note.path) || paths.has(note.path) || all.has(this.key(note.path))) continue;
      encrypted.push({ ...note, marker: { ...note.marker, plain: true },
        versions: note.versions.map(v => ({ ...v, plain: true })) });
    }
    return encrypted.sort((a, b) => b.deletedAt - a.deletedAt);
  }
}
