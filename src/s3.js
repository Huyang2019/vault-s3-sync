import { isHistoryPath } from './history.js';
import { AwsV4Signer } from 'aws4fetch';
import SparkMD5 from 'spark-md5';
import { parseCrc64 } from './crc64.js';

const PROBE_DIR = '.vault-s3-sync/';
export const ENCRYPTED_PREFIX = PROBE_DIR + 'e2ee-v1/';
// Sort before 0-key so older clients also refuse to open a partial vault.
export const SWITCH_KEY = ENCRYPTED_PREFIX + '-switch-v1';
// Ordered after the switch lock and before the header. Older clients fail closed.
export const PLAIN_KEY = ENCRYPTED_PREFIX + '-z-plain-v1';
export const headerKey = ENCRYPTED_PREFIX + '0-key';
export const headerSize = 16 + 12 + 32 + 16; // salt, wrapping IV, wrapped random master key, tag
export const PLUGIN_PREFIX = PROBE_DIR + 'plugins-v1/';
const WRITE_PROBE = PROBE_DIR + 'probe-v1';
const PROBE_MISMATCH = '"vault-s3-sync-invalid-etag"';

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function component(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function destination(settings) {
  const { bucket, region } = settings;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..')) throw Error('请填写有效的 Bucket 名称。');
  if (!/^[a-z0-9-]+$/.test(region)) throw Error('请填写服务商提供的 Region。');
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const url = new URL(settings.endpoint || ('https://s3.' + region + '.' + suffix));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Endpoint 应填写服务地址，可包含端口或路径。');
  if (!settings.pathStyle) url.hostname = bucket + '.' + url.hostname;
  const root = url.href.replace(/\/+$/, '') + (settings.pathStyle ? '/' + bucket : '');
  const input = settings.prefix.trim();
  const dir = input === '/' ? '' : input.replace(/^\/+|\/+$/g, '');
  // eslint-disable-next-line no-control-regex -- Reject control characters in user-supplied S3 prefixes.
  if (input !== '/' && dir.split('/').some(p => !p || p === '.' || p === '..' || p === '.vault-s3-sync' || /[\\\x00-\x1f]/.test(p))) throw Error('请为此库填写独立的远端目录，例如 obsidian/生活。');
  const scope = [root, dir];
  if (settings.encryptionId !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(settings.encryptionId)) throw Error('加密配置无效，请重新解锁。');
    const scopeId = settings.encryptionScopeId ?? settings.encryptionId;
    if (!/^[a-f0-9]{64}$/.test(scopeId)) throw Error('加密空间标识无效。');
    scope.push('e2ee-v1', scopeId);
  }
  return { root, prefix: dir ? dir + '/' : '', scope: JSON.stringify(scope) };
}

function xml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (!doc.documentElement || doc.getElementsByTagName('parsererror').length) throw Error('服务返回的 XML 无效，请核对 Endpoint。');
  return doc.documentElement;
}

function field(node, key) {
  return node.getElementsByTagName(key)[0]?.textContent ?? '';
}

function header(response, key) {
  return Object.entries(response.headers || {}).find(([name]) => name.toLowerCase() === key)?.[1];
}

function versionId(response) {
  return header(response, 'x-amz-version-id') || header(response, 'x-oss-version-id');
}

function deleteETag(etag) {
  if (!/^"[!#-~]+"$/.test(etag)) throw Error('云端 ETag 无法用于条件删除。');
  return etag;
}

function expected(response, statuses) {
  if (statuses.includes(response.status)) return;
  const code = response.text?.match(/<Code>([A-Za-z0-9_-]+)<\/Code>/)?.[1] || '';
  const hint = {
    301: '请核对 Endpoint 和 Region。', 400: '请核对服务地址、Region 和签名设置。',
    403: '请核对密钥、权限、Region 和设备时间。', 404: '请核对 Bucket，或重新预览文件。',
    409: '远端正在变更，请重新预览。', 412: '远端文件已变更，请重新预览。'
  }[response.status] || '请检查服务后重试。';
  throw Error(['S3', response.status, code, hint].filter(Boolean).join(' '));
}

export class S3 {
  constructor(settings, credentials, transport) {
    Object.assign(this, destination(settings));
    this.bucket = settings.bucket;
    this.mixed = settings.mixed === true;
    this.oss = /(?:^|\.)oss(?:-[a-z0-9-]+)?(?:\.dualstack)?\.aliyuncs\.com(?:\.cn)?$/i.test(new URL(this.root).hostname);
    this.request = transport;
    this.signing = { ...credentials, service: 's3', region: settings.region, cache: new Map() };
  }

  async send(method, key, { query, headers = {}, body } = {}) {
    const url = new URL(this.root + (key === null ? '/' : '/' + (this.prefix + key).split('/').map(component).join('/')));
    for (const [name, value] of Object.entries(query || {})) url.searchParams.set(name, value);
    const signed = await new AwsV4Signer({ ...this.signing, method, url: url.href,
      headers: { ...headers, 'x-amz-content-sha256': body ? await sha256(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }, body }).sign();
    return this.request({ method, url: signed.url.href, headers: Object.fromEntries(signed.headers), body, throw: false });
  }

  async page(token, max = '1000', subdir = '') {
    const query = { 'list-type': '2', 'max-keys': max };
    if (this.prefix || subdir) query.prefix = this.prefix + subdir;
    if (token) query['continuation-token'] = token;
    const read = async params => {
      const response = await this.send('GET', null, { query: params });
      expected(response, [200]);
      return response.text;
    };
    const rawListing = await read(query);
    let root;
    try {
      root = xml(rawListing);
    } catch {
      // Some S3 keys contain characters that cannot appear in XML 1.0.
      root = xml(await read({ ...query, 'encoding-type': 'url' }));
    }
    if (root.localName !== 'ListBucketResult') throw Error('Endpoint 未返回 S3 对象列表。');
    const encoded = field(root, 'EncodingType') === 'url';
    const files = new Map();
    for (const entry of root.getElementsByTagName('Contents')) {
      const raw = field(entry, 'Key');
      // Form-encoded listings use "+" for space and "%2B" for a literal plus.
      const key = encoded ? decodeURIComponent(raw.replace(/\+/g, ' ')) : raw;
      if (!key.startsWith(this.prefix + subdir)) throw Error('服务返回了远端目录以外的对象。');
      if (key.endsWith('/')) continue;
      const etag = field(entry, 'ETag');
      const sizeText = field(entry, 'Size');
      const size = Number(sizeText);
      if (!etag || !sizeText || !Number.isSafeInteger(size) || size < 0) throw Error('S3 对象信息不完整。');
      files.set(key.slice(this.prefix.length), { etag, size });
    }
    const next = field(root, 'IsTruncated') === 'true' ? field(root, 'NextContinuationToken') : null;
    if (next === '') throw Error('S3 分页信息不完整。');
    return { files, next };
  }

  async list(beforePage, subdir = '') {
    return this.listPages(beforePage, subdir, !subdir);
  }

  async listForMigration(beforePage) {
    return this.listPages(beforePage, '', false);
  }

  async listPages(beforePage, subdir, requirePlain) {
    const files = new Map();
    const seen = new Set();
    let token, retainedCiphertext = false;
    do {
      if (beforePage) await beforePage(files.size);
      const page = await this.page(token, '1000', subdir);
      for (const [path, item] of page.files) {
        if (requirePlain && path === SWITCH_KEY) throw Error('此目录正在切换加密模式，请先在发起设备上继续切换。');
        if (requirePlain && path.startsWith(ENCRYPTED_PREFIX)) {
          if (!retainedCiphertext) await this.checkPlainMarker(path === PLAIN_KEY && item);
          retainedCiphertext = true;
          continue;
        }
        files.set(path, item);
      }
      token = page.next;
      if (token && seen.has(token)) throw Error('S3 返回了重复的分页标记。');
      seen.add(token);
    } while (token);
    return files;
  }

  async assertPlain() {
    const page = await this.page(null, '1', ENCRYPTED_PREFIX);
    if (page.files.has(SWITCH_KEY)) throw Error('此目录正在切换加密模式，请先在发起设备上继续切换。');
    if (page.files.size || page.next) await this.checkPlainMarker(page.files.get(PLAIN_KEY));
  }

  async checkPlainMarker(marker) {
    if (marker?.size !== 64) throw Error('此目录已加密，请在端到端加密设置中解锁。');
    const header = (await this.page(null, '1', headerKey)).files.get(headerKey);
    if (header?.size !== headerSize ||
        new TextDecoder().decode(await this.get(PLAIN_KEY, marker)) !== await sha256(await this.get(headerKey, header))) {
      throw Error('无法核验明文模式标记，已暂停同步。');
    }
  }

  async get(path, item) {
    const res = await this.send('GET', path, { headers: { 'if-match': item.etag } });
    expected(res, [200]);
    const bytes = res.arrayBuffer;
    if (header(res, 'etag') !== item.etag || bytes.byteLength !== item.size) throw Error('云端版本或大小已变更，请重新预览。');
    return bytes;
  }

  // The v1 package ends with manifest.json. Read only its tail for the picker.
  async pluginTail(path, item, length = 8192) {
    const start = Math.max(0, item.size - length);
    if (!start) return this.get(path, item);
    const res = await this.send('GET', path, { headers: {
      'if-match': item.etag, range: 'bytes=' + start + '-' + (item.size - 1)
    } });
    expected(res, [200, 206]);
    const offset = res.status === 206 ? start : 0;
    if (header(res, 'etag') !== item.etag || res.arrayBuffer.byteLength !== item.size - offset ||
        (offset && header(res, 'content-range') !== `bytes ${start}-${item.size - 1}/${item.size}`)) {
      throw Error('云端插件信息已变化');
    }
    return res.arrayBuffer.slice(start - offset);
  }

  async getOssCrc64(path, item) {
    if (!this.oss) return null;
    const response = await this.send('HEAD', path, { headers: { 'if-match': item.etag } }).catch(() => null);
    if (response?.status !== 200 || header(response, 'etag') !== item.etag) return null;
    const size = header(response, 'content-length');
    if (!/^\d+$/.test(size) || Number(size) !== item.size) return null;
    return parseCrc64(header(response, 'x-oss-hash-crc64ecma'));
  }

  copySource(path) {
    return '/' + [this.bucket, ...(this.prefix + path).split('/')].map(component).join('/');
  }

  async assertVersion(path, item) {
    const res = await this.send('HEAD', path, { headers: { 'if-match': item.etag } });
    expected(res, [200]);
    const size = header(res, 'content-length');
    if (header(res, 'etag') !== item.etag || !/^\d+$/.test(size) || Number(size) !== item.size) {
      throw Error('云端目标已变更，请重新预览。');
    }
  }

  async assertMissing(path) {
    const res = await this.send('HEAD', path);
    if (res.status === 200) throw Error('云端原路径已恢复，请重新预览。');
    expected(res, [404]);
  }

  async copy(source, item, path) {
    let from = this.copySource(source), before;
    if (this.oss) {
      await this.checkOssVersioning();
      const [version] = await this.ossVersions(source);
      if (!version || version.deleted || version.etag !== item.etag || version.size !== item.size) {
        throw Error('云端原文件已变更，请重新预览。');
      }
      from += '?versionId=' + component(version.id);
      [before] = await this.ossVersions(path);
      if (before && !before.deleted) throw Error('云端目标已存在，请重新预览。');
    } else if (!this.copyVerified) {
      await this.verifyWrites();
      const probe = await this.send('PUT', WRITE_PROBE, { headers: {
        'x-amz-copy-source': this.copySource(WRITE_PROBE), 'x-amz-metadata-directive': 'REPLACE', 'if-none-match': '*'
      } });
      if (probe.status !== 412) throw Error('服务未验证云端复制的目标保护条件，已保留原文件。');
      this.copyVerified = true;
    }
    const headers = { 'x-amz-copy-source': from, 'x-amz-copy-source-if-match': item.etag };
    if (!this.oss) headers['if-none-match'] = '*';
    const res = await this.send('PUT', path, { headers });
    expected(res, [200]);
    const root = xml(res.text);
    const etag = field(root, 'ETag');
    if (root.localName !== 'CopyObjectResult' || !etag) throw Error('云端复制未获确认，请重新预览。');
    if (this.oss) {
      const id = versionId(res);
      const [current, parent] = await this.ossVersions(path);
      if (!id || id === 'null' || id === before?.id || current?.id !== id || current.deleted ||
          current.etag !== etag || current.size !== item.size) throw Error('OSS 复制版本未获确认，请重新预览。');
      if (before?.id !== parent?.id) await this.undoOssVersion(path, id, parent?.id, '复制');
    }
    return etag;
  }

  async put(path, bytes, previous, mtime) {
    if (this.oss) return (await this.putOssVersion(path, bytes, previous, mtime)).etag;
    const headers = previous ? { 'if-match': previous.etag } : { 'if-none-match': '*' };
    const res = await this.send('PUT', path, { headers, body: bytes });
    expected(res, [200, 201, 204]);
    const etag = header(res, 'etag');
    if (!etag) throw Error('上传响应缺少 ETag，请重新预览。');
    return etag;
  }

  async verifyWrites(path = WRITE_PROBE) {
    if (this.oss) {
      await this.checkOssVersioning();
      return;
    }
    // Probe only a reserved marker. Some compatible services silently ignore preconditions.
    const probe = headers => this.send('PUT', path, { headers, body: new ArrayBuffer(0) });
    const create = { 'if-none-match': '*' };
    const first = await probe(create);
    expected(first, [200, 201, 204, 412]);
    if (first.status !== 412 && (await probe(create)).status !== 412) throw Error('服务未执行 If-None-Match 条件，已暂停上传。');
    const mismatch = await probe({ 'if-match': PROBE_MISMATCH });
    if (mismatch.status !== 412) throw Error('服务未执行 If-Match 条件，已暂停上传。');
  }

  async remove(path, item, beforeDelete = () => {}) {
    if (this.oss) return this.removeOssVersion(path, item, beforeDelete);
    const etag = deleteETag(item.etag);
    await this.prepareDelete();
    await beforeDelete();
    await this.deleteMatching(path, etag);
  }

  async prepareDelete() {
    if (this.oss) return this.checkOssVersioning();
    if (this.deleteVerified) return;
    const marker = await this.send('PUT', WRITE_PROBE, { headers: { 'if-none-match': '*' }, body: new ArrayBuffer(0) });
    expected(marker, [200, 201, 204, 412]);
    await this.verifyDeleteCondition(WRITE_PROBE);
    this.deleteVerified = true;
  }

  async verifyDeleteCondition(path) {
    const probe = await this.send('DELETE', path, { headers: { 'if-match': PROBE_MISMATCH } });
    if (probe.status === 403) throw Error('请核对 s3:DeleteObject 与 s3:GetObject 权限。');
    if (probe.status !== 412) throw Error('服务未能验证 If-Match 条件删除（S3 ' + probe.status + '），已暂停云端删除。');
  }

  async deleteMatching(path, etag) {
    const res = await this.send('DELETE', path, { headers: { 'if-match': deleteETag(etag) } });
    expected(res, [204]);
  }

  async diagnose() {
    const results = [];
    const check = async (name, detail, run) => {
      try {
        const value = await run();
        results.push({ name, status: 'ok', detail });
        return value;
      } catch (error) {
        results.push({ name, status: 'failed', detail: error.message });
      }
    };
    const skip = (name, detail) => results.push({ name, status: 'skipped', detail });
    const listing = await check('列出', '可以列出远端目录。', () => this.page(null, '10'));
    const versioned = !this.oss || await check('OSS 版本控制', '已启用。', async () => {
      await this.checkOssVersioning();
      return true;
    });
    const path = PROBE_DIR + 'connection-test-' + crypto.randomUUID();
    const bytes = new ArrayBuffer(0);
    let item, version, marker;
    if (versioned) {
      await check('上传', this.oss ? '已验证版本化上传。' : '已验证条件创建和覆盖。', async () => {
        if (this.oss) {
          version = await this.putOssVersion(path, bytes);
          item = version;
        } else {
          item = { etag: await this.put(path, bytes), size: bytes.byteLength };
          await this.verifyWrites(path);
          item.etag = await this.put(path, bytes, item);
        }
      });
    } else skip('上传', '请先通过 OSS 版本控制检查。');

    if (item) {
      await check('读取', '可以下载测试对象。', () => this.get(path, item));
    } else {
      // HEAD can check read permission without downloading an existing attachment.
      const sample = listing && [...listing.files.keys()].find(key =>
        key.split('/').every(part => part && part !== '.' && part !== '..'));
      if (sample) await check('读取', '可以读取远端对象的元数据。', async () => {
        expected(await this.send('HEAD', sample), [200]);
      });
      else skip('读取', '没有可用的远端样本。');
    }

    const deleteName = this.oss ? 'OSS 版本化删除' : '条件删除';
    if (item) {
      await check(deleteName, '测试对象已删除。', async () => {
        if (this.oss) marker = await this.removeOssVersion(path, item, () => {});
        else {
          await this.verifyDeleteCondition(path);
          await this.deleteMatching(path, item.etag);
        }
      });
    } else skip(deleteName, versioned ? '需要先成功创建测试对象。' : '请先通过 OSS 版本控制检查。');

    if (version) await check('OSS 清理测试版本', '已验证删除指定版本的权限。', async () => {
      await this.deleteOssVersion(path, version.id);
      if (marker) await this.deleteOssVersion(path, marker.id);
    });
    return results;
  }

  async checkOssVersioning() {
    const res = await this.send('GET', null, { query: { versioning: '' } });
    if (res.status === 403) throw Error('需要 OSS 权限 oss:GetBucketVersioning 才能验证版本控制。');
    expected(res, [200]);
    const root = xml(res.text);
    if (root.localName !== 'VersioningConfiguration' || field(root, 'Status') !== 'Enabled') {
      throw Error('请在阿里云 OSS 为此桶开启版本控制，再重新同步。');
    }
  }

  async deletedNotes(beforePage = () => {}, subdir = '', decode = path => path) {
    if (!this.oss) throw Error('云端回收站需要使用阿里云 OSS。');
    const notes = new Map(), seen = new Set();
    const query = { versions: '', 'max-keys': '1000' };
    const prefix = this.prefix + subdir;
    if (prefix) query.prefix = prefix;
    for (;;) {
      beforePage(seen.size + 1);
      const res = await this.send('GET', null, { query });
      if (res.status === 403) throw Error('查看回收站需要 OSS 权限 oss:ListObjectVersions。');
      expected(res, [200]);
      const root = xml(res.text);
      const truncated = field(root, 'IsTruncated');
      if (root.localName !== 'ListVersionsResult' || field(root, 'Prefix') !== prefix ||
          !['true', 'false'].includes(truncated)) throw Error('OSS 返回的版本列表与当前同步目录不符。');
      // A key can span pages. Only its current delete marker puts it in the bin.
      for (const node of root.getElementsByTagName('DeleteMarker')) {
        if (field(node, 'IsLatest') !== 'true') continue;
        const key = field(node, 'Key'), id = field(node, 'VersionId');
        if (!key.startsWith(prefix) || !id) throw Error('OSS 删除标记不完整或超出同步目录。');
        const path = decode(key.slice(this.prefix.length));
        if (!isHistoryPath(path)) continue;
        notes.set(key, { path, marker: { id, deleted: true },
          deletedAt: Date.parse(field(node, 'LastModified')), versions: [] });
      }
      for (const node of root.getElementsByTagName('Version')) {
        const key = field(node, 'Key'), note = notes.get(key);
        if (!note) continue;
        if (field(node, 'IsLatest') === 'true') { notes.delete(key); continue; }
        const id = field(node, 'VersionId'), etag = field(node, 'ETag'), raw = field(node, 'Size');
        const size = Number(raw);
        if (!id || !etag || !raw || !Number.isSafeInteger(size) || size < 0) throw Error('OSS 历史版本信息不完整。');
        note.versions.push({ id, etag, size, modified: Date.parse(field(node, 'LastModified')) });
      }
      if (truncated === 'false') break;
      const key = field(root, 'NextKeyMarker'), version = field(root, 'NextVersionIdMarker');
      const token = JSON.stringify([key, version]);
      if (!key || !key.startsWith(prefix) || seen.has(token)) throw Error('OSS 回收站分页标记异常。');
      seen.add(token);
      query['key-marker'] = key;
      if (version) query['version-id-marker'] = version;
      else delete query['version-id-marker'];
    }
    return [...notes.values()].sort((a, b) => b.deletedAt - a.deletedAt);
  }

  async ossVersions(path) {
    return (await this.versionPage(path, null, 2)).versions;
  }

  async versionPage(path, cursor, limit = 50) {
    const key = this.prefix + path;
    // An exact key sorts before longer keys with the same prefix. OSS returns newest revisions first.
    const query = { versions: '', prefix: key, 'max-keys': String(limit) };
    if (cursor) Object.assign(query, { 'key-marker': key, 'version-id-marker': cursor });
    const res = await this.send('GET', null, { query });
    if (res.status === 403) throw Error('需要 OSS 权限 oss:ListObjectVersions 才能核对远端版本。');
    expected(res, [200]);
    const root = xml(res.text);
    const truncated = field(root, 'IsTruncated');
    if (root.localName !== 'ListVersionsResult' || field(root, 'Prefix') !== key || !['true', 'false'].includes(truncated)) {
      throw Error('OSS 返回的版本列表与目标路径不符。');
    }
    const versions = [];
    let listed = 0;
    for (const node of root.childNodes) {
      if (node.localName !== 'Version' && node.localName !== 'DeleteMarker') continue;
      const name = field(node, 'Key');
      if (!name.startsWith(key)) throw Error('OSS 返回了目标前缀以外的版本。');
      listed++;
      if (name !== key) continue;
      const id = field(node, 'VersionId');
      const deleted = node.localName === 'DeleteMarker';
      const etag = field(node, 'ETag');
      const rawSize = field(node, 'Size');
      const size = Number(rawSize);
      if (!id || field(node, 'IsLatest') !== String(!cursor && versions.length === 0) ||
          (!deleted && (!etag || !rawSize || !Number.isSafeInteger(size) || size < 0))) {
        throw Error('OSS 返回的版本信息不完整，请重新预览。');
      }
      const modified = Date.parse(field(node, 'LastModified'));
      versions.push({ id, deleted, etag, size, modified });
    }
    if (truncated === 'true' && listed < 2 && limit === 2) throw Error('OSS 版本页不完整，请重新预览。');
    let next = null;
    if (limit !== 2 && truncated === 'true' && listed === versions.length) {
      next = field(root, 'NextVersionIdMarker');
      if (!next || next === cursor || field(root, 'NextKeyMarker') !== key) throw Error('OSS 历史分页信息不完整。');
    }
    return { versions, next };
  }

  async readVersion(path, item) {
    if (!item.id || item.deleted) throw Error('无法读取删除标记。');
    const res = await this.send('GET', path, { query: { versionId: item.id } });
    if (res.status === 403) throw Error('读取历史需要 OSS 权限 oss:GetObjectVersion。');
    expected(res, [200]);
    const data = res.arrayBuffer;
    if (versionId(res) !== item.id || header(res, 'etag') !== item.etag || data.byteLength !== item.size) {
      throw Error('OSS 返回的历史版本不匹配。');
    }
    const modified = Number(header(res, 'x-amz-meta-yunjian-mtime') || header(res, 'x-oss-meta-yunjian-mtime'));
    if (Number.isSafeInteger(modified) && modified > 0) item.modified = modified;
    return data;
  }

  async putOssVersion(path, bytes, previous, mtime) {
    const md5 = btoa(SparkMD5.ArrayBuffer.hash(bytes, true));
    await this.checkOssVersioning();
    const [before] = await this.ossVersions(path);
    const existed = !!before && !before.deleted;
    if ((previous?.id && before?.id !== previous.id) || existed !== (!!previous && !previous.deleted) || (existed && (before.etag !== previous.etag ||
        (previous.size !== undefined && previous.size !== before.size)))) {
      throw Error('OSS 远端文件已变更，请重新预览。');
    }

    const headers = { 'content-md5': md5 };
    if (/\.md$/i.test(path) && Number.isFinite(mtime)) headers['x-amz-meta-yunjian-mtime'] = String(Math.floor(mtime));
    const res = await this.send('PUT', path, { body: bytes, headers });
    expected(res, [200, 201, 204]);
    const id = versionId(res);
    const etag = header(res, 'etag');
    if (!id || id === 'null' || id === before?.id || !etag) throw Error('OSS 写入回执缺少版本号或有效 ETag，请核对桶的版本历史。');

    const [current, parent] = await this.ossVersions(path);
    if (!current || current.id !== id || current.deleted) {
      throw Error('上传后 OSS 出现了更新的版本，请重新预览。');
    }
    if (current.etag !== etag || current.size !== bytes.byteLength) {
      throw Error('OSS 写入后的 ETag 或大小不符，请核对版本历史。');
    }
    if (parent?.id !== before?.id) await this.undoOssVersion(path, id, parent?.id, '写入');
    return current;
  }

  async removeOssVersion(path, item, beforeDelete) {
    await this.checkOssVersioning();
    const [before] = await this.ossVersions(path);
    if (!before || before.deleted || before.etag !== item.etag || before.size !== item.size) {
      throw Error('OSS 远端文件已变更，请重新预览。');
    }
    await beforeDelete();
    const res = await this.send('DELETE', path);
    if (res.status === 403) throw Error('需要 oss:DeleteObject 权限才能删除云端文件。');
    expected(res, [204]);
    const id = versionId(res);
    const marker = header(res, 'x-oss-delete-marker') || header(res, 'x-amz-delete-marker');
    if (!id || id === 'null' || id === before.id || marker !== 'true') {
      throw Error('OSS 删除回执缺少有效的删除标记，请核对桶的版本历史。');
    }
    const [current, parent] = await this.ossVersions(path);
    if (current?.id !== id || !current.deleted || parent?.id !== before.id) {
      await this.undoOssVersion(path, id, current?.id === id ? parent?.id : current?.id, '删除');
    }
    return current;
  }

  async deleteOssVersion(path, id) {
    const res = await this.send('DELETE', path, { query: { versionId: id } });
    if (res.status === 403) throw Error('需要 oss:DeleteObjectVersion 权限才能删除指定版本。');
    expected(res, [200, 204]);
    if (versionId(res) !== id) throw Error('OSS 未确认删除指定版本。');
  }

  async undoOssVersion(path, id, concurrentId, operation) {
    // Address only our version so rollback protects newer writes as well.
    try {
      await this.deleteOssVersion(path, id);
    } catch {
      throw Error('OSS 发生并发' + operation + '，撤回结果未确认。请在版本历史中核对本次版本 ' + id +
        ' 和并发版本 ' + (concurrentId || '（目标已变化）') + '。');
    }
    throw Error('OSS 发生并发' + operation + '，已撤回本次版本并保留其他设备的改动，请重新预览。');
  }
}

