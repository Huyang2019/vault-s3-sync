import { FileSystemAdapter, normalizePath, Platform, TFile, TFolder } from 'obsidian';
import { BACKUPS, pathIssue } from './sync.js';
import { sha256 } from './s3.js';
import { digestBytes } from './digests.js';
import { Crc64 } from './crc64.js';

const changed = () => Error('本地文件已变更，请重新预览。');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class LocalVault {
  constructor(vault) {
    this.vault = vault;
    this.mobile = Platform.isMobile;
    this.configDir = vault.configDir;
    this.normal = normalizePath;
    if (Platform.isDesktopApp && vault.adapter instanceof FileSystemAdapter) {
      this.fs = require('fs');
      this.crypto = require('crypto');
    }
    this.revisions = new WeakMap();
    this.renames = new Map();
    this.writing = new Set();
  }
  files() {
    return new Map(this.vault.getFiles().map(f => [f.path, { size: f.stat.size, mtime: f.stat.mtime }]));
  }
  folders() {
    return this.vault.getAllFolders().map(f => f.path);
  }
  get canStreamDigests() {
    return Boolean(this.fs);
  }
  file(path, expectedSize) {
    const f = this.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile) || f.path !== path || (expectedSize !== undefined && f.stat.size !== expectedSize)) throw changed();
    return f;
  }
  async read(path, expectedSize) {
    return this.vault.readBinary(this.file(path, expectedSize));
  }
  async assertMissing(path) {
    if (await this.vault.adapter.exists(path) || this.vault.getAbstractFileByPath(path)) throw changed();
  }
  invalidate(file) {
    this.revisions.delete(file);
  }
  renamed(file, oldPath) {
    this.invalidate(file);
    if (file instanceof TFolder) {
      for (const child of file.children) this.renamed(child, oldPath + '/' + child.name);
    } else {
      // The same TFile follows subsequent moves, including moves of its parent.
      this.renames.set(oldPath, file);
    }
  }
  async stamp(path, size) {
    const file = this.file(path);
    if (this.fs) {
      const stat = await this.fs.promises.stat(this.vault.adapter.getFullPath(path), { bigint: true });
      if (stat.size !== BigInt(size) || !stat.isFile()) throw changed();
      return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/');
    }
    // Mobile adapters expose coarser timestamps. Trust a file instance only within this session.
    if (file.stat.size !== size) throw changed();
    if (!this.revisions.has(file)) this.revisions.set(file, crypto.randomUUID());
    return [this.revisions.get(file), file.stat.mtime, file.stat.ctime, size].join('/');
  }
  async digests(path, size, { crc64 = false } = {}) {
    if (!this.fs) return digestBytes(await this.read(path, size), size, { crc64 });
    const hash = this.crypto.createHash('sha256');
    const md5 = this.crypto.createHash('md5');
    const checksum = crc64 ? new Crc64() : null;
    let length = 0;
    const stream = this.fs.createReadStream(this.vault.adapter.getFullPath(path), { end: size, highWaterMark: 512 * 1024 });
    for await (const chunk of stream) {
      length += chunk.length;
      hash.update(chunk);
      md5.update(chunk);
      checksum?.update(chunk);
    }
    if (length !== size) throw changed();
    const result = { hash: hash.digest('hex'), md5: md5.digest('hex') };
    if (checksum) result.crc64 = checksum.digest();
    return result;
  }
  async ensureParent(path) {
    const parts = path.split('/');
    let dir = '';
    for (const part of parts.slice(0, -1)) {
      dir = dir ? dir + '/' + part : part;
      const existing = this.vault.getAbstractFileByPath(dir);
      if (existing instanceof TFolder && existing.path === dir) continue;
      if (existing || await this.vault.adapter.exists(dir)) throw Error('目录名称发生冲突，请检查 ' + dir);
      await this.vault.createFolder(dir);
    }
  }
  async withWrite(path, task) {
    if (this.writing.has(path)) throw changed();
    this.writing.add(path);
    try { return await task(); }
    finally { this.writing.delete(path); }
  }
  emptyFolders() {
    if (!this.mobile) return [];
    return this.vault.getAllFolders().filter(folder => folder.children.length === 0).map(folder => folder.path);
  }
  async trashEmptyFolders(paths, excluded, active) {
    if (!this.mobile) return 0;
    const dirs = new Set();
    for (const path of paths) {
      for (let dir = path; dir; dir = dir.substring(0, dir.lastIndexOf('/'))) dirs.add(dir);
    }
    let count = 0;
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      active();
      if (pathIssue(dir, this.configDir) || excluded(dir + '/') || this.normal(dir) !== dir) continue;
      const folder = this.vault.getAbstractFileByPath(dir);
      if (!(folder instanceof TFolder) || folder.path !== dir || folder.children.length) continue;
      // The Obsidian index can omit hidden or unsupported files. Check storage too.
      const listing = await this.vault.adapter.list(dir);
      if (listing.files.length || listing.folders.length || folder.children.length ||
          folder.path !== dir || this.vault.getAbstractFileByPath(dir) !== folder) continue;
      active();
      await this.withWrite(dir, () => this.vault.trash(folder, false));
      count++;
    }
    return count;
  }
  async trash(path, size, stamp, hash, active) {
    const file = this.file(path, size);
    if (!stamp || await this.stamp(path, size) !== stamp ||
        (await this.digests(path, size)).hash !== hash ||
        await this.stamp(path, size) !== stamp || this.file(path, size) !== file) throw changed();
    active();
    // false selects the vault's recoverable .trash on desktop and mobile.
    await this.withWrite(path, () => this.vault.trash(file, false));
  }
  async move(source, path, size, stamp, active) {
    const file = this.file(source, size);
    await this.ensureParent(path);
    if (stamp && await this.stamp(source, size) !== stamp) throw changed();
    await this.assertMissing(path);
    if (this.file(source, size) !== file) throw changed();
    active();
    await this.withWrite(path, () => this.vault.rename(file, path));
  }
  async create(path, data) {
    await this.ensureParent(path);
    if (this.vault.getAbstractFileByPath(path) || await this.vault.adapter.exists(path)) throw changed();
    await this.withWrite(path, () => this.vault.createBinary(path, data));
  }
  async backup(path, data, side) {
    const stamp = new Date().toISOString().replace(/:/g, '-') + '-' + crypto.randomUUID().slice(0, 8);
    await this.create([BACKUPS, stamp + '-' + side, path].join('/'), data);
  }
  async write(path, data, hash, backup, expectedSize) {
    if (hash === null) { await this.create(path, data); return; }
    const file = this.file(path, expectedSize);
    const previous = await this.read(path, expectedSize);
    if (await sha256(previous) !== hash) throw changed();
    if (backup) await this.backup(path, previous, '本地');
    if (/\.(md|txt|base|canvas|json|csv|svg|css|html|xml|ya?ml)$/i.test(path)) {
      let before, after;
      try { before = decoder.decode(previous); after = decoder.decode(data); }
      catch { /* Non-UTF-8 text follows the binary path. */ }
      if (after !== undefined) {
        await this.withWrite(path, () => this.vault.process(file, current => {
          if (file.path !== path || current !== before) throw changed();
          return after;
        }));
        return;
      }
    }
    const { mtime, size } = file.stat;
    const latest = await this.read(path, expectedSize);
    if (await sha256(latest) !== hash || file !== this.file(path) ||
        file.stat.mtime !== mtime || file.stat.size !== size) throw changed();
    await this.withWrite(path, () => this.vault.modifyBinary(file, data));
  }
}

