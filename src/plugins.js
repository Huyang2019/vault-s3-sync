import { PLUGIN_PREFIX, sha256 } from './s3.js';
import { MIB, pathIssue } from './sync.js';

const names = ['main.js', 'styles.css', 'manifest.json'];
const root = local => local.configDir + '/plugins';
const objectKey = id => PLUGIN_PREFIX + id + '.json';
const preferenceKey = scope => 'vault-s3-sync-plugins-v1-' + scope;
const recordKey = (scope, id) => 'vault-s3-sync-package-v1-' + JSON.stringify([scope, id]);
const infoKey = (scope, id) => 'vault-s3-sync-manifest-v1-' + JSON.stringify([scope, id]);
const previews = new WeakMap();
const limit = (settings, direction) => settings[direction + 'LimitMiB'] * MIB;

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) &&
    !pathIssue(id) && id.toLowerCase() !== 'yunjian-vault-sync';
}

function selection(value) {
  const ids = [...new Set(Array.isArray(value?.ids) ? value.ids.filter(validId) : [])];
  return { enabled: value?.enabled === true, ids };
}

export const readSelection = (app, scope) => selection(app.loadLocalStorage(preferenceKey(scope)));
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

function manifest(id, text) {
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
  try {
    const folders = await adapter.exists(dir) ? (await adapter.list(dir)).folders : [];
    for (const folder of folders) {
      const id = folder.slice(dir.length + 1);
      if (!validId(id) || folder !== dir + '/' + id) continue;
      try {
        const data = manifest(id, await adapter.read(folder + '/manifest.json'));
        items.set(id, { id, name: data.name, version: data.version, desktop: data.isDesktopOnly === true });
      } catch { /* Ignore incomplete installations; keep previously selected IDs removable. */ }
    }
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
    if (!cloudCount) warnings.push('云端还没有插件。先在装有插件的设备上勾选并上传，其他设备再打开此页。');
  } catch (error) { warnings.push('云端列表暂不可用 · ' + error.message); }
  for (const item of items.values()) {
    if (local.mobile && item.desktop) item.blocked = '仅支持桌面端';
  }
  const missing = item => item.cloud && !item.version ? 1 : 0;
  return { items: [...items.values()].sort((a, b) => missing(b) - missing(a) || (a.name || a.id).localeCompare(b.name || b.id)),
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

async function localPackage(local, id, max) {
  const { adapter } = local.vault;
  const dir = root(local) + '/' + id;
  if (!await adapter.exists(dir)) return null;
  // Do not read or replace files in a linked development checkout.
  const checkLink = async path => {
    if (local.fs && (await local.fs.promises.lstat(adapter.getFullPath(path))).isSymbolicLink()) {
      throw Error('本机使用符号链接，保留原插件');
    }
  };
  await checkLink(root(local));
  await checkLink(dir);
  const files = {};
  let size = 0;
  for (const name of names) {
    const path = dir + '/' + name;
    const stat = await adapter.stat(path);
    if (!stat && name === 'styles.css') continue;
    if (stat?.type !== 'file') throw Error('本机插件目录不完整 · ' + name);
    await checkLink(path);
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
      const base = app.loadLocalStorage(recordKey(remote.scope, id));
      const here = await localPackage(local, id, limit(settings, 'upload'));
      if (!here && !entry) throw Error('本机和云端均未找到此插件');
      // New installations always require confirmation. Avoid downloading the
      // whole package on every automatic note sync while awaiting approval.
      if (!manual && !here) {
        row.reason = '本机未安装，请手动预览';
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
      } else if (row.up) row.choice = 'up';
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
  const backups = local.configDir + '/yunjian-plugin-backups';
  const dir = backups + '/' + id + '-' + crypto.randomUUID();
  await ensureDir(adapter, backups);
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

// Stage and verify the package before replacing any file. Keep previous files
// outside the active plugin directory. Never move data.json or the enable list.
async function install(local, id, next, previous, active) {
  const { adapter } = local.vault;
  const dir = root(local) + '/' + id;
  await ensureDir(adapter, root(local));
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
  const undo = [];
  const move = async (from, to) => {
    await adapter.rename(from, to);
    undo.push([to, from]);
  };
  try {
    for (const name of names) {
      const path = dir + '/' + name;
      const before = previous.files[name];
      if (before !== undefined ? await adapter.read(path) !== before : await adapter.exists(path)) {
        throw Error('本机插件已变化，请重新预览');
      }
      if (before !== undefined) await move(path, backup + '/' + name);
      if (next.files[name] !== undefined) await move(stage + '/' + name, path);
    }
  } catch (error) {
    for (const [from, to] of undo.reverse()) await adapter.rename(from, to);
    throw error;
  }
}

export async function applyPlugins(plugin, remote, rows, active, record) {
  const { app, local, settings } = plugin;
  const allowed = readSelection(app, remote.scope);
  let up = 0, down = 0;
  let verified = false;
  const work = rows.filter(row => row.choice !== 'skip');
  for (const [done, row] of work.entries()) {
    const { id, entry, choice } = row;
    if (!allowed.enabled || !allowed.ids.includes(id) || !['up', 'down'].includes(choice) || !row[choice]) {
      throw Error('插件选择已变更，请重新预览');
    }
    await plugin.progress?.job.step({ stage: 'sync', done, total: work.length, path: row.path, action: choice });
    active();
    try {
      const here = await localPackage(local, id, limit(settings, 'upload'));
      if (here?.hash !== row.localHash) throw Error('本机插件已变化，请重新预览');
      const key = objectKey(id);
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
        await install(local, id, there, here, active);
        hash = there.hash;
        etag = entry.etag;
        down++;
      }
      record(choice, row);
      app.saveLocalStorage(recordKey(remote.scope, id), { hash, etag });
    } catch (error) { throw Error('插件 ' + id + ' · ' + error.message); }
  }
  return { up, down };
}
