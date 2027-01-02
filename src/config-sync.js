import { snippetPart, snippetParts, snippetSettings, snippetStatus, checkOptionalLink } from './snippets.js';
import { sha256 } from './s3.js';
import { MIB } from './sync.js';
import { validId, manifest, checkLink } from './plugins.js';
import { CONFIG_PREFIX, configGroups, configParts, describeChanges } from './config-schema.js';

const choicesKey = scope => 'vault-s3-sync-config-v1-' + scope;
const recordKey = (scope, id) => 'vault-s3-sync-config-base-v1-' + JSON.stringify([scope, id]);
const objectKey = id => CONFIG_PREFIX + id + '.json';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const pluginId = id => id.slice('plugin:'.length);
const allowedPlugin = id => validId(id) && id.toLowerCase() !== 'vault-s3-sync';
const validChoice = id => typeof id === 'string' && (configGroups.some(([key]) => id === key) ||
  (id.startsWith('plugin:') && allowedPlugin(pluginId(id))));
const selection = value => ({ enabled: value?.enabled === true,
  ids: [...new Set(Array.isArray(value?.ids) ? value.ids.filter(validChoice) : [])] });

export function readConfigSelection(app, scope, fallback) {
  const value = app.loadLocalStorage(choicesKey(scope));
  return value == null && fallback ? fallback : selection(value);
}
export function saveConfigSelection(app, scope, value) {
  const next = selection(value);
  app.saveLocalStorage(choicesKey(scope), next);
  if (JSON.stringify(readConfigSelection(app, scope)) !== JSON.stringify(next)) throw Error('未能保存设置选择。');
}

function parts(ids) {
  const items = configParts.filter(item => ids.includes(item.group));
  for (const group of ids) {
    if (!group.startsWith('plugin:')) continue;
    const plugin = pluginId(group);
    items.push({ group, id: 'plugin-' + plugin, plugin, name: '第三方插件 · ' + plugin,
      file: 'plugins/' + plugin + '/data.json' });
  }
  return items;
}

async function installed(local, id) {
  const dir = local.configDir + '/plugins/' + id;
  const path = dir + '/manifest.json';
  await checkLink(local, local.configDir + '/plugins');
  await checkLink(local, dir);
  await checkLink(local, path);
  const info = manifest(id, await local.vault.adapter.read(path));
  if (local.mobile && info.isDesktopOnly) throw Error('仅支持桌面端');
  return info.name;
}

// Only offer installed plugins, including ones that haven't saved data.json yet.
export async function configCatalog(local, selected) {
  const { adapter } = local.vault;
  const root = local.configDir + '/plugins';
  const items = new Map();
  for (const part of parts(selected.filter(validChoice))) {
    if (part.plugin) items.set(part.group, { id: part.group, name: part.plugin, blocked: '未找到可用插件，可取消选择' });
  }
  let warning = '';
  try {
    await checkLink(local, local.configDir);
    if (await adapter.exists(root)) {
      await checkLink(local, root);
      for (const dir of (await adapter.list(root)).folders) {
        const id = dir.slice(root.length + 1);
        if (!allowedPlugin(id) || dir !== root + '/' + id) continue;
        try {
          const name = await installed(local, id);
          items.set('plugin:' + id, { id: 'plugin:' + id, name, desc: id });
        } catch { /* Incomplete and incompatible plugins are not selectable. */ }
      }
    }
  } catch { warning = '无法读取本机插件列表，请检查目录权限。'; }
  return { items: [...items.values()].sort((a, b) => a.name.localeCompare(b.name)), warning };
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => Error('设置格式异常，保留两端原件');
const changed = () => Error('设置已变化，请重新预览');
function parse(text) {
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (object(data)) return data;
  } catch { /* JSON errors can contain fragments of private settings. */ }
  throw invalid();
}

// Reject the whole plugin file on a possible credential. Stripping secret
// fields and later replacing data.json would destroy device credentials.
function validate(value, plugin, depth = 0) {
  if (depth > 64 || (typeof value === 'number' && !Number.isFinite(value))) throw invalid();
  if (value === null || typeof value !== 'object') {
    if (plugin && typeof value === 'string' && /-----BEGIN [^\n]*PRIVATE KEY-----|:\/\/[^/\s]+:[^/\s]+@|^Bearer\s|[?&](?:token|key|signature|api_key)=/i.test(value)) {
      throw Error('可能包含凭据，已跳过整个插件设置');
    }
    return;
  }
  for (const [key, v] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw invalid();
    if (plugin && /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|credential|authorization|cookie|authkey|^key$|^auth$|^pwd$|密码|密钥|令牌/i.test(key.replace(/[^a-zA-Z\u4e00-\u9fff]/g, ''))) {
      throw Error('可能包含凭据，已跳过整个插件设置');
    }
    validate(v, plugin, depth + 1);
  }
}

function belongs(part, key) {
  if (part.fields) return Object.hasOwn(part.fields, key);
  return Boolean(part.plugin) || !/^(?:yunjian-vault-sync|vault-s3-sync):/i.test(key);
}

function project(part, data, cloud = false) {
  if (part.snippet) {
    if (!cloud && !Object.keys(data).length) return {};
    if (typeof data.css !== 'string' || typeof data.enabled !== 'boolean' || Object.keys(data).length !== 2) throw invalid();
    return data;
  }
  const values = [];
  for (const [key, value] of Object.entries(data)) {
    if (!belongs(part, key)) {
      if (cloud) throw invalid();
      continue;
    }
    if (part.fields) {
      if (part.fields[key] !== (Array.isArray(value) ? 'array' : typeof value)) throw invalid();
      if (Array.isArray(value) && !value.every(v => key === 'colorGroups' ?
        object(v) && typeof v.query === 'string' && object(v.color) : typeof v === 'string')) throw invalid();
    }
    if (part.id === 'hotkeys' && !(Array.isArray(value) && value.every(v => object(v) &&
      typeof v.key === 'string' && Array.isArray(v.modifiers) && v.modifiers.every(m => typeof m === 'string')))) throw invalid();
    values.push([key, value]);
  }
  const result = Object.fromEntries(values);
  validate(result, part.plugin);
  return result;
}

async function snapshot(part, data, cloud) {
  const value = project(part, data, cloud);
  const bytes = encoder.encode(JSON.stringify(value, (_, v) => object(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).buffer;
  return { value, bytes, hash: await sha256(bytes), count: Object.keys(value).length };
}

async function localSnapshot(plugin, part) {
  const { local } = plugin, { adapter } = local.vault;
  await checkLink(local, local.configDir);
  if (part.plugin) {
    try { await installed(local, part.plugin); }
    catch { throw Error('本机插件不可用，请检查是否已安装且兼容'); }
  }
  const path = local.configDir + '/' + part.file;
  if (part.snippet) await checkOptionalLink(local, local.configDir + '/snippets');
  const stat = await adapter.stat(path);
  // A dangling link may appear absent through stat. Check the link itself
  // before allowing a first write to a desktop configuration file.
  if (!stat) await checkOptionalLink(local, path);
  let text;
  if (stat) {
    if (stat.type !== 'file' || stat.size > 4 * MIB) throw Error('本机设置文件异常或超过 4 MiB');
    await checkLink(local, path);
    text = await adapter.read(path);
  }
  if (part.snippet) {
    const appearance = await localSnapshot(plugin, snippetSettings);
    const enabled = appearance.value.enabledCssSnippets?.includes(part.snippet.slice(0, -4)) ?? false;
    const data = stat ? { css: text, enabled } : {};
    return { ...await snapshot(part, data, false), path, text, appearance };
  }
  const data = stat ? parse(text) : {};
  return { ...await snapshot(part, data, false), path, text, data };
}

async function cloudSnapshot(remote, part, entry, settings) {
  if (!entry) return;
  if (entry.size > Math.min(4, settings.downloadLimitMiB) * MIB) throw Error('超过设置下载上限');
  const bytes = await remote.get(objectKey(part.id), entry);
  return snapshot(part, parse(decoder.decode(bytes)), true);
}

export async function planConfig(plugin, remote, entries, active, manual = true) {
  const { app, settings } = plugin;
  const selected = readConfigSelection(app, remote.scope);
  if (!selected.enabled) return [];
  const rows = [];
  const items = parts(selected.ids);
  if (selected.ids.includes('snippets')) {
    try { items.push(...await snippetParts(plugin.local, entries)); }
    catch (error) { items.push({ name: 'CSS 代码片段', error: error.message }); }
  }
  for (const [done, part] of items.entries()) {
    const path = 'Obsidian 设置/' + part.name;
    await plugin.progress?.job.step({ stage: 'settings', done, total: items.length, path });
    active();
    const entry = entries.get(objectKey(part.id));
    const row = { id: part.id, name: part.name, path, entry, choice: 'skip' };
    try {
      if (part.error) throw Error(part.error);
      if (part.snippet) row.snippet = part.snippet;
      const base = app.loadLocalStorage(recordKey(remote.scope, part.id));
      const here = await localSnapshot(plugin, part);
      if (!entry && !here.count) continue;
      if (entry && base?.etag === entry.etag && base.hash === here.hash) continue;
      const there = await cloudSnapshot(remote, part, entry, settings);
      if (there?.hash === here.hash) {
        app.saveLocalStorage(recordKey(remote.scope, part.id), { hash: here.hash, etag: entry.etag });
        continue;
      }
      row.localHash = here.hash;
      row.cloudHash = there?.hash;
      row.up = Boolean(here.text !== undefined && (here.count || base) && here.bytes.byteLength <= Math.min(4, settings.uploadLimitMiB) * MIB);
      row.down = Boolean(there);
      row.reason = '本机 ' + here.count + ' 项 · 云端 ' + (there ? there.count + ' 项' : '暂无');
      if (part.snippet) {
        row.reason = '本机' + snippetStatus(here.count ? here.value : null) + ' · 云端' + snippetStatus(there?.value);
        if (here.count && there && here.value.css !== there.value.css) row.reason += ' · 内容不同';
      }
      if (!row.up && here.count) row.reason += ' · 超过设置上传上限';
      if (!base && !manual) row.reason += ' · 首次同步请手动预览';
      else if (!base && !entry && row.up) row.choice = 'up';
      else if (!base && !here.count && there?.count) row.choice = 'down';
      else if (!base) row.reason += ' · 首次同步，请选择';
      else if (!here.count || !there?.count) row.reason += ' · 一端为空，请确认';
      else if (base.hash === here.hash) row.choice = 'down';
      else if (base.hash === there.hash) row.choice = row.up ? 'up' : 'skip';
      else row.reason += ' · 两端均有改动，请选择';
      if (manual) row.reason += describeChanges(part, here.value, there?.value);
    } catch (error) { row.reason = '已跳过 · ' + error.message; }
    rows.push(row);
  }
  return rows;
}

async function backup(local, part, side, old) {
  if (!old?.count) return;
  const { adapter } = local.vault;
  const dir = local.configDir + '/yunjian-settings-backups';
  if (!await adapter.exists(dir)) await adapter.mkdir(dir);
  await checkLink(local, dir);
  const label = part.snippet ? 'css-' + await sha256(encoder.encode(part.snippet)) : part.id;
  const path = dir + '/' + label + '-' + side + '-' + old.hash + '.json';
  const text = decoder.decode(old.bytes);
  if (!await adapter.exists(path)) {
    if (local.fs) await local.fs.promises.writeFile(adapter.getFullPath(path), text, { flag: 'wx' });
    else await adapter.write(path, text);
  }
  await checkLink(local, path);
  if (await adapter.read(path) !== text) throw Error('设置备份校验失败');
}

async function writeLocal(plugin, here, text, active) {
  const { adapter } = plugin.local.vault;
  if (here.text === text) return;
  if (encoder.encode(text).byteLength > 4 * MIB) throw Error('合并后的设置超过 4 MiB');
  if (here.text === undefined) {
    if (await adapter.exists(here.path)) throw changed();
    active();
    if (plugin.local.fs) await plugin.local.fs.promises.writeFile(adapter.getFullPath(here.path), text, { flag: 'wx' });
    else await adapter.write(here.path, text);
  } else {
    await adapter.process(here.path, current => {
      active();
      if (current !== here.text) throw changed();
      return text;
    });
  }
}

async function replaceLocal(plugin, part, here, there, active) {
  if (!part.snippet) {
    const keep = Object.entries(here.data).filter(([key]) => !belongs(part, key));
    const text = JSON.stringify({ ...Object.fromEntries(keep), ...there.value }, null, 2);
    await writeLocal(plugin, here, text, active);
  } else {
    const { adapter } = plugin.local.vault;
    const root = plugin.local.configDir + '/snippets';
    if (!await adapter.exists(root)) await adapter.mkdir(root);
    await checkLink(plugin.local, root);
    await writeLocal(plugin, here, there.value.css, active);
    const name = part.snippet.slice(0, -4);
    const appearance = here.appearance;
    const ids = appearance.value.enabledCssSnippets || [];
    if (ids.includes(name) !== there.value.enabled) {
      const enabledCssSnippets = there.value.enabled ? [...ids, name] : ids.filter(id => id !== name);
      await replaceLocal(plugin, snippetSettings, appearance, await snapshot(snippetSettings, { enabledCssSnippets }), active);
    }
  }
  if ((await localSnapshot(plugin, part)).hash !== there.hash) throw Error('本机设置回读校验失败');
}

export async function applyConfig(plugin, remote, rows, active, record) {
  const { app, local, settings } = plugin;
  const work = rows.filter(row => row.choice !== 'skip');
  let up = 0, down = 0;
  for (const [done, row] of work.entries()) {
    const { id, entry, choice } = row;
    await plugin.progress?.job.step({ stage: 'sync', done, total: work.length, path: row.path, action: choice });
    active();
    const selected = readConfigSelection(app, remote.scope);
    const part = row.snippet && selected.ids.includes('snippets') ? snippetPart(row.snippet) :
      parts(selected.ids).find(item => item.id === id);
    if (!selected.enabled || !part || part.id !== id || !['up', 'down'].includes(choice) || !row[choice]) throw changed();
    try {
      const there = await cloudSnapshot(remote, part, entry, settings);
      if (there?.hash !== row.cloudHash) throw changed();
      const here = await localSnapshot(plugin, part);
      if (here.hash !== row.localHash) throw changed();
      active();
      let etag, hash;
      if (choice === 'up') {
        if (here.text === undefined || here.bytes.byteLength > Math.min(4, settings.uploadLimitMiB) * MIB) throw changed();
        await backup(local, part, 'cloud', there);
        await remote.verifyWrites();
        if ((await localSnapshot(plugin, part)).hash !== here.hash) throw changed();
        active();
        etag = await remote.put(objectKey(id), here.bytes, entry);
        hash = here.hash;
        up++;
      } else {
        await backup(local, part, 'local', here);
        await remote.assertVersion(objectKey(id), entry);
        active();
        if (part.snippet && (await localSnapshot(plugin, part)).hash !== here.hash) throw changed();
        await replaceLocal(plugin, part, here, there, active);
        etag = entry.etag;
        hash = there.hash;
        down++;
      }
      record(choice, row);
      app.saveLocalStorage(recordKey(remote.scope, id), { hash, etag });
    } catch (error) { throw Error(row.path + ' · ' + error.message); }
  }
  return { up, down, skipped: rows.length - up - down };
}
