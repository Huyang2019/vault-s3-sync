import { PLUGIN_PREFIX, sha256 } from './s3.js';
import { MIB, pathIssue } from './sync.js';

const names = ['main.js', 'styles.css', 'manifest.json'];
const root = local => local.configDir + '/plugins';
const backupRoot = local => local.configDir + '/yunjian-plugin-backups';
const installKey = 'vault-s3-sync-install-v1';
const objectKey = id => PLUGIN_PREFIX + id + '.json';
const preferenceKey = scope => 'vault-s3-sync-plugins-v1-' + scope;
const recordKey = (scope, id) => 'vault-s3-sync-package-v1-' + JSON.stringify([scope, id]);
const infoKey = (scope, id) => 'vault-s3-sync-manifest-v1-' + JSON.stringify([scope, id]);
const previews = new WeakMap();
const limit = (settings, direction) => settings[direction + 'LimitMiB'] * MIB;

export function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) &&
    !pathIssue(id) && id.toLowerCase() !== 'yunjian-vault-sync';
}

function selection(value) {
  const ids = [...new Set(Array.isArray(value?.ids) ? value.ids.filter(validId) : [])];
  return { enabled: value?.enabled === true, ids };
}

export function readSelection(app, scope, fallback) {
  const value = app.loadLocalStorage(preferenceKey(scope));
  return value == null && fallback ? fallback : selection(value);
}
export function saveSelection(app, scope, value) {
  const next = selection(value);
  app.saveLocalStorage(preferenceKey(scope), next);
  if (JSON.stringify(readSelection(app, scope)) !== JSON.stringify(next)) throw Error('本机未能保存插件选择。');
}

// Compare numeric releases (including short versions) and SemVer prereleases.
// Build metadata never decides which copy to overwrite.
function compareVersions(local, cloud) {
  const parse = text => /^v?(\d+(?:\.\d+){0,2})(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i.exec(text.trim());
  const a = parse(local), b = parse(cloud);
  if (!a || !b) return null;
  const numbers = match => match[1].split('.').map(Number);
  const left = numbers(a), right = numbers(b);
  if (![...left, ...right].every(Number.isSafeInteger)) return null;
  for (let i = 0; i < 3; i++) {
    const order = (left[i] || 0) - (right[i] || 0);
    if (order) return order;
  }
  if (!a[2] || !b[2]) return Number(!a[2]) - Number(!b[2]);
  const x = a[2].split('.'), y = b[2].split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx && x[i].length !== y[i].length) return x[i].length - y[i].length;
    return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

export function manifest(id, text) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (data?.id !== id || typeof data.name !== 'string' || !data.name.trim() ||
      typeof data.version !== 'string' || !data.version.trim()) throw Error('插件清单与目录不匹配');
  return data;
}

// v1 packages place the manifest last. A missing or unreadable name must
// never hide a cloud package. Full validation still happens during preview.
async function cloudInfo(remote, id, entry) {
  const text = new TextDecoder().decode(await remote.pluginTail(objectKey(id), entry));
  const start = text.lastIndexOf('"manifest.json":');
  if (start < 0) return;
  return manifest(id, JSON.parse('{' + text.slice(start))['manifest.json']);
}

export async function pluginCatalog(local, remote, selected, downloadLimitMiB, app) {
  const { adapter } = local.vault;
  const dir = root(local);
  const items = new Map(selected.filter(validId).map(id => [id, { id }]));
  const warnings = [];
  let installed, packages;
  try {
    if (!await adapter.exists(dir)) throw Error('未找到插件目录');
    const folders = (await adapter.list(dir)).folders;
    for (const folder of folders) {
      const id = folder.slice(dir.length + 1);
      if (!validId(id) || folder !== dir + '/' + id) continue;
      try {
        const data = manifest(id, await adapter.read(folder + '/manifest.json'));
        items.set(id, { id, name: data.name, version: data.version, desktop: data.isDesktopOnly === true });
      } catch { /* Ignore incomplete installations; keep previously selected IDs removable. */ }
    }
    installed = new Set(folders);
  } catch (error) { warnings.push('本机列表暂不可用 · ' + error.message); }
  let cloudCount = 0;
  try {
    const entries = await remote.list(null, PLUGIN_PREFIX);
    const pending = [];
    for (const [key, entry] of entries) {
      const id = key.slice(PLUGIN_PREFIX.length, -5);
      if (!validId(id) || key !== objectKey(id)) continue;
      const item = { id, ...items.get(id), cloud: true };
      items.set(id, item);
      cloudCount++;
      if (entry.size > downloadLimitMiB * MIB) item.blocked = '超过下载上限';
      else if (entry.size > 0 && remote.pluginTail) pending.push({ item, entry });
    }
    for (let i = 0; i < pending.length; i += 4) {
      await Promise.all(pending.slice(i, i + 4).map(async ({ item, entry }) => {
        try {
          const key = infoKey(remote.scope, item.id);
          const cached = app?.loadLocalStorage(key);
          const hit = cached && cached.etag === entry.etag && cached.size === entry.size;
          const info = hit ? cached : await cloudInfo(remote, item.id, entry);
          if (!info) return;
          item.name ||= info.name;
          item.cloudVersion = info.version;
          item.desktop = item.desktop === true || info.isDesktopOnly === true;
          if (!hit) app?.saveLocalStorage(key, { etag: entry.etag, size: entry.size,
            name: info.name, version: info.version, isDesktopOnly: info.isDesktopOnly === true });
        } catch { /* Still show the ID if range requests or metadata are unavailable. */ }
      }));
    }
    packages = entries;
    if (!cloudCount) warnings.push('云端还没有插件。先在装有插件的设备上勾选并上传，其他设备再打开此页。');
  } catch (error) { warnings.push('云端列表暂不可用 · ' + error.message); }
  for (const item of items.values()) {
    if (local.mobile && item.desktop) item.blocked = '仅支持桌面端';
  }
  const missing = item => item.cloud && !item.version ? 1 : 0;
  const sorted = [...items.values()].sort((a, b) => missing(b) - missing(a) || (a.name || a.id).localeCompare(b.name || b.id));
  // A broken manifest or an unreadable listing is not evidence of an uninstall.
  const cleanup = installed && packages && sorted.filter(item => missing(item) &&
    !installed.has(dir + '/' + item.id) && !app?.plugins?.manifests?.[item.id]).map(item => {
      const entry = packages.get(objectKey(item.id));
      const blocked = !entry.etag || !entry.size ? '无法核实云端版本' :
        entry.size > downloadLimitMiB * MIB ? '超过下载上限，无法备份' : '';
      return { ...item, entry, blocked };
    });
  return { items: sorted, cleanup,
    warning: warnings.join(' · '), cloudCount, prefix: remote.prefix || '/' };
}

async function pack(id, files) {
  if (!validId(id) || typeof files?.['manifest.json'] !== 'string' || typeof files['main.js'] !== 'string' ||
      !files['main.js'].trim() || Object.keys(files).some(k => !names.includes(k) || typeof files[k] !== 'string')) {
    throw Error('插件包不完整或包含非插件文件');
  }
  const info = manifest(id, files['manifest.json']);
  const ordered = Object.fromEntries(names.filter(k => Object.hasOwn(files, k)).map(k => [k, files[k]]));
  const bytes = new TextEncoder().encode(JSON.stringify(ordered)).buffer;
  return { files: ordered, bytes, hash: await sha256(bytes), info };
}

// Do not read or replace files in a linked development checkout.
export async function checkLink(local, path) {
  if (local.fs && (await local.fs.promises.lstat(local.vault.adapter.getFullPath(path))).isSymbolicLink()) {
    throw Error('本机使用符号链接，保留原文件');
  }
}

async function localPackage(local, id, max) {
  const { adapter } = local.vault;
  const dir = root(local) + '/' + id;
  if (!await adapter.exists(dir)) return null;
  await checkLink(local, root(local));
  await checkLink(local, dir);
  const files = {};
  let size = 0;
  for (const name of names) {
    const path = dir + '/' + name;
    const stat = await adapter.stat(path);
    if (!stat && name === 'styles.css') continue;
    if (stat?.type !== 'file') throw Error('本机插件目录不完整 · ' + name);
    await checkLink(local, path);
    size += stat.size;
    if (size > max) throw Error('本机插件包超过传输上限');
    files[name] = await adapter.read(path);
  }
  return pack(id, files);
}

async function cloudPackage(remote, id, entry, max) {
  if (entry.size > max) throw Error('云端插件包超过下载上限');
  const bytes = await remote.get(objectKey(id), entry);
  return pack(id, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

async function recheckPackage(remote, row, max) {
  const cached = previews.get(row);
  if (!cached) return cloudPackage(remote, row.id, row.entry, max);
  // The validated files stay in memory for this preview only. A conditional
  // HEAD must still confirm the version displayed to the user.
  await remote.assertVersion(objectKey(row.id), row.entry);
  return pack(row.id, cached);
}

export async function planPlugins(plugin, remote, entries, ids, active, manual = true) {
  const { app, local, settings } = plugin;
  const rows = [];
  let budget = 8 * MIB;
  const selected = [...new Set(ids.filter(validId))];
  for (const [done, id] of selected.entries()) {
    active();
    await plugin.progress?.job.step({ stage: 'plugins', done, total: selected.length, path: id });
    active();
    const entry = entries.get(objectKey(id));
    const row = { id, path: '插件/' + id, entry, choice: 'skip' };
    try {
      await recoverPluginInstall(plugin, id);
      const base = app.loadLocalStorage(recordKey(remote.scope, id));
      const here = await localPackage(local, id, limit(settings, 'upload'));
      if (!here && !entry && base) continue;
      if (!here && !entry) throw Error('本机和云端均未找到此插件');
      // New installations always require confirmation. Avoid downloading the
      // whole package on every automatic note sync while awaiting approval.
      if (!manual && !here) {
        row.reason = base?.hash ? '本机已卸载，请手动预览清理云端' : '本机未安装，请手动预览';
        rows.push(row);
        continue;
      }
      if (here && entry && base?.hash === here.hash && base.etag === entry.etag) continue;
      const there = entry && await cloudPackage(remote, id, entry, limit(settings, 'download'));
      if (here && here.hash === there?.hash) {
        app.saveLocalStorage(recordKey(remote.scope, id), { hash: here.hash, etag: entry.etag });
        continue;
      }
      const info = here?.info || there.info;
      if (local.mobile && (here?.info.isDesktopOnly || there?.info.isDesktopOnly)) throw Error('仅支持桌面端');
      row.name = info.name;
      row.localHash = here?.hash;
      row.cloudHash = there?.hash;
      row.up = Boolean(here && here.bytes.byteLength <= limit(settings, 'upload'));
      row.down = Boolean(there);
      if (there && remote.assertVersion && there.bytes.byteLength <= budget) {
        budget -= there.bytes.byteLength;
        previews.set(row, there.files);
      }
      row.reason = '本机 ' + (here?.info.version || '未安装') + ' · 云端 ' + (there?.info.version || '无');
      if (here && !row.up) row.reason += ' · 超过上传上限';
      if (here && there) {
        const order = compareVersions(here.info.version, there.info.version);
        if (order > 0 && row.up) row.choice = 'up';
        else if (order < 0) row.choice = 'down';
        else if (!order) {
          if (base?.hash === here.hash) row.reason += ' · 仅云端有改动';
          row.reason += order === null ? ' · 版本无法比较，请手动选择' : ' · 同版本内容不同，请手动选择';
        }
      } else if (row.up && base) {
        row.reason += ' · 云端已移除，需手动选择重新上传';
      } else if (row.up) row.choice = 'up';
      else if (!here && base?.hash === there.hash && base.etag === entry.etag && await local.vault.adapter.exists(root(local))) {
        row.reason += ' · 本机已卸载，确认后删除云端备份';
        row.deleteRemote = true;
        row.choice = 'deleteRemote';
      }
    } catch (error) { row.reason = '已跳过 · ' + error.message; }
    rows.push(row);
  }
  return rows;
}

async function ensureDir(adapter, path) {
  if (!await adapter.exists(path)) await adapter.mkdir(path);
}

async function backupDir(local, id) {
  const { adapter } = local.vault;
  const backups = backupRoot(local);
  const dir = backups + '/' + id + '-' + crypto.randomUUID();
  await ensureDir(adapter, backups);
  await checkLink(local, backups);
  await adapter.mkdir(dir);
  return dir;
}

async function writeFiles(adapter, dir, files) {
  for (const [name, text] of Object.entries(files)) {
    const path = dir + '/' + name;
    await adapter.write(path, text);
    if (await adapter.read(path) !== text) throw Error('暂存插件校验失败');
  }
}

const fileHash = text => text === undefined ? null : sha256(new TextEncoder().encode(text));
const hashes = files => Promise.all(names.map(name => fileHash(files[name])));

async function installedHash(local, path) {
  const { adapter } = local.vault;
  const stat = await adapter.stat(path);
  if (!stat) return null;
  if (stat.type !== 'file') throw Error('插件文件类型已变化');
  await checkLink(local, path);
  return fileHash(await adapter.read(path));
}

async function moveChecked(local, from, to, expected) {
  const { adapter } = local.vault;
  if (await installedHash(local, from) !== expected || await adapter.exists(to)) {
    throw Error('插件文件已变化，请核对本机和备份');
  }
  await adapter.rename(from, to);
}

function installations(app) {
  const records = app.loadLocalStorage(installKey) ?? [];
  if (!Array.isArray(records)) throw Error('未完成的插件安装记录无效');
  return records;
}

function saveInstall(app, pending, done = false) {
  const records = installations(app).filter(item => item.backup !== pending.backup);
  if (!done) {
    if (records.some(item => item.id === pending.id)) throw Error('此插件有未完成的安装，请先核对备份');
    records.push(pending);
  }
  app.saveLocalStorage(installKey, records.length ? records : null);
  if (JSON.stringify(installations(app)) !== JSON.stringify(records)) throw Error('本机未能保存插件安装记录');
}

export async function recoverPluginInstall({ app, local }, onlyId) {
  const recovered = [], errors = [];
  for (const pending of installations(app)) {
    if (onlyId && pending?.id !== onlyId) continue;
    try {
      await recoverFiles(local, pending);
      saveInstall(app, pending, true);
      recovered.push(pending.id);
    } catch (error) { errors.push(error.message); }
  }
  if (errors.length) throw Error(errors.join(' · '));
  return recovered.join('、') || undefined;
}

// Infer progress from the files, so a crash between a rename and a storage
// update cannot hide a partial swap. Never act on an arbitrary stored path.
async function recoverFiles(local, pending) {
  const { id, backup, before, after } = pending;
  const prefix = backupRoot(local) + '/' + id + '-';
  const valid = values => Array.isArray(values) && names.every((name, i) =>
    (name === 'styles.css' && values[i] === null) || typeof values[i] === 'string' && /^[0-9a-f]{64}$/.test(values[i]));
  if (!validId(id) || typeof backup !== 'string' || !backup.startsWith(prefix) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(backup.slice(prefix.length)) ||
      !valid(before) || !valid(after)) throw Error('未完成的插件安装记录无效');
  const dir = root(local) + '/' + id, stage = backup + '/incoming';
  for (const path of [root(local), dir, backupRoot(local), backup, stage]) await checkLink(local, path);
  const undo = [];
  let complete = true;
  for (const [i, name] of names.entries()) {
    const live = dir + '/' + name, saved = backup + '/' + name, staged = stage + '/' + name;
    const current = await installedHash(local, live);
    const old = await installedHash(local, saved);
    const incoming = await installedHash(local, staged);
    // Preflight every file before moving any. The same states also cover a
    // second interruption while undoing an incomplete installation.
    if (old === before[i] && current === after[i] && incoming === null) {
      if (current) undo.push([live, staged, current]);
    } else {
      complete = false;
      if (old === null && current === before[i] && incoming === after[i]) continue;
      if (old !== before[i] || current !== null || incoming !== after[i]) {
        throw Error(id + ' 安装未完成，文件已变化，请核对本机和备份');
      }
    }
    if (old) undo.push([saved, live, old]);
  }
  if (!complete) for (const move of undo) await moveChecked(local, ...move);
}

// Stage and verify the package before replacing any file. Keep previous files
// outside the active plugin directory. Never move data.json or the enable list.
async function install(plugin, id, next, previous, active) {
  const { app, local } = plugin;
  const { adapter } = local.vault;
  const dir = root(local) + '/' + id;
  await ensureDir(adapter, root(local));
  await checkLink(local, root(local));
  const backup = await backupDir(local, id);
  const stage = previous ? backup + '/incoming' : backup;
  if (previous) await adapter.mkdir(stage);
  await writeFiles(adapter, stage, next.files);
  active();
  if (!previous) {
    if (await adapter.exists(dir)) throw Error('本机插件目录已存在，请重新预览');
    await adapter.rename(stage, dir);
    return;
  }
  const pending = { id, backup, before: await hashes(previous.files), after: await hashes(next.files) };
  active();
  saveInstall(app, pending);
  try {
    for (const [i, name] of names.entries()) {
      const path = dir + '/' + name;
      if (pending.before[i]) await moveChecked(local, path, backup + '/' + name, pending.before[i]);
      else if (await adapter.exists(path)) throw Error('本机插件已变化，请重新预览');
      if (pending.after[i]) await moveChecked(local, stage + '/' + name, path, pending.after[i]);
    }
  } catch (error) {
    await recoverPluginInstall(plugin, id);
    throw error;
  }
  saveInstall(app, pending, true);
}

async function removeBackup(plugin, remote, row, active, requireBaseline, record) {
  const { app, local, settings } = plugin;
  const { id, entry } = row;
  if (!validId(id) || !entry?.etag || row.blocked) throw Error('无法核实插件备份');
  const guard = async () => {
    active();
    const { adapter } = local.vault;
    if (!await adapter.exists(root(local)) || await adapter.exists(root(local) + '/' + id) ||
        app.plugins?.manifests?.[id] || installations(app).some(item => item.id === id)) {
      throw Error('本机安装状态已变化，请重新预览');
    }
    if (requireBaseline) {
      const base = app.loadLocalStorage(recordKey(remote.scope, id));
      const selected = readSelection(app, remote.scope);
      if (!selected.enabled || !selected.ids.includes(id) || base?.etag !== entry.etag || base.hash !== row.cloudHash) {
        throw Error('插件状态已变化，请重新预览');
      }
    }
    active();
  };
  await guard();
  const old = await recheckPackage(remote, row, limit(settings, 'download'));
  if (requireBaseline && old.hash !== row.cloudHash) throw Error('云端插件已变化，请重新预览');
  active();
  await writeFiles(local.vault.adapter, await backupDir(local, id), old.files);
  await remote.remove(objectKey(id), entry, guard);
  record('deleteRemote', { path: '插件/' + id });
  app.saveLocalStorage(recordKey(remote.scope, id), { removed: true });
}

// Explicit cleanup uses the versions shown in its own confirmation list.
// It never changes sync selections or requires a previous sync on this device.
export async function cleanPluginBackups(plugin, remote, rows, active, record) {
  for (const [done, row] of rows.entries()) {
    await plugin.progress?.job.step({ stage: 'sync', done, total: rows.length, path: '插件/' + row.id, action: 'deleteRemote' });
    active();
    if (remote.encrypted) await remote.assertMode();
    else await remote.assertPlain();
    await removeBackup(plugin, remote, row, active, false, record);
  }
}

export async function applyPlugins(plugin, remote, rows, active, record, approved = false) {
  const { app, local, settings } = plugin;
  const allowed = readSelection(app, remote.scope);
  let up = 0, down = 0, removed = 0;
  let verified = false;
  const work = rows.filter(row => row.choice !== 'skip' && (approved || row.choice !== 'deleteRemote'));
  for (const [done, row] of work.entries()) {
    const { id, entry, choice } = row;
    if (!allowed.enabled || !allowed.ids.includes(id) || !['up', 'down', 'deleteRemote'].includes(choice) || !row[choice]) {
      throw Error('插件选择已变更，请重新预览');
    }
    await plugin.progress?.job.step({ stage: 'sync', done, total: work.length, path: row.path, action: choice });
    active();
    try {
      const here = await localPackage(local, id, limit(settings, 'upload'));
      if (here?.hash !== row.localHash) throw Error('本机插件已变化，请重新预览');
      const key = objectKey(id);
      if (choice === 'deleteRemote') {
        await removeBackup(plugin, remote, row, active, true, record);
        removed++;
        continue;
      }
      let hash, etag;
      if (choice === 'up') {
        if (here.bytes.byteLength > limit(settings, 'upload')) throw Error('超过上传上限');
        if (entry) {
          const old = await recheckPackage(remote, row, limit(settings, 'download'));
          if (old.hash !== row.cloudHash) throw Error('云端插件已变化，请重新预览');
          active();
          await writeFiles(local.vault.adapter, await backupDir(local, id), old.files);
        }
        if (!verified) { await remote.verifyWrites(); verified = true; }
        active();
        etag = await remote.put(key, here.bytes, entry);
        hash = here.hash;
        up++;
      } else {
        const there = await recheckPackage(remote, row, limit(settings, 'download'));
        if (there.hash !== row.cloudHash || (local.mobile && there.info.isDesktopOnly)) throw Error('云端插件已变化或不兼容');
        active();
        await install(plugin, id, there, here, active);
        hash = there.hash;
        etag = entry.etag;
        down++;
      }
      record(choice, row);
      app.saveLocalStorage(recordKey(remote.scope, id), { hash, etag });
    } catch (error) { throw Error('插件 ' + id + ' · ' + error.message); }
  }
  return { up, down, removed };
}
