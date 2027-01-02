import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { destination, sha256, PLUGIN_PREFIX, ENCRYPTED_PREFIX, SWITCH_KEY, PLAIN_KEY, headerKey, headerSize } from '../src/s3.js';
import { CONFIG_PREFIX } from '../src/config-schema.js';
import { readConfigSelection, saveConfigSelection } from '../src/config-sync.js';
import { readSelection, saveSelection } from '../src/plugins.js';
import { setupEncryption } from '../src/encryption.js';
import { SyncProgress, SyncCancelled } from '../src/progress.js';
import { ui } from './ui-harness.js';

// Run the plugin, scheduler and vault adapter together, without touching disk or S3.
const { outputFiles } = await build({
  loader: { '.css': 'text' },
  entryPoints: [fileURLToPath(new URL('../src/plugin.js', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'node',
  external: ['obsidian', './s3.js', './state.js', './ui.js', './progress.js']
});

async function harness(settings, ready = true, mobile = false) {
  const events = new Map(), timers = new Map(), calls = [], document = { hidden: false, head: {
    createEl(tag, { text }) {
      assert.equal(tag, 'style');
      document.styles = text;
      return { remove() { document.styles = null; } };
    }
  } };
  const window = { setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn) };
  window.requestAnimationFrame = fn => window.setTimeout(fn, 16);
  window.cancelAnimationFrame = window.clearTimeout;
  const on = (name, fn) => { events.set(name, fn); return () => events.delete(name); };
  const emit = (name, ...args) => events.get(name)(...args);
  const fire = async ms => {
    for (const [fn, delay] of [...timers]) if (delay === ms) { timers.delete(fn); fn(); }
    await settle();
  };
  class Plugin {
    cleanup = [];
    register(fn) { this.cleanup.push(fn); }
    registerEvent(off) { this.cleanup.push(off); }
    registerDomEvent(target, name, fn) { this.registerEvent(on(name, fn)); }
    unload() { this.onunload(); this.cleanup.forEach(off => off()); }
    commands = new Map();
    addRibbonIcon() {} addCommand(command) { this.commands.set(command.id, command.callback); } addSettingTab() {}
  }
  class TFile {}
  const file = new TFile(), data = new Uint8Array([1, 2]).buffer;
  const vault = {
    on, getName: () => '笔记', getFiles: () => [], getAllFolders: () => [],
    adapter: { exists: () => false }, getAbstractFileByPath: path => file.path === path ? file : null,
    createBinary(path) { Object.assign(file, { path, stat: { size: data.byteLength } }); emit('create', file); },
    readBinary: () => data, modifyBinary() { emit('modify', file); },
    rename(f, path) { const old = f.path; f.path = path; emit('rename', f, old); }
  };
  const store = new Map([['vault-s3-sync-settings', { bucket: 'notes', ...settings }], ['vault-s3-sync-ready-test', ready]]);
  const app = {
    notices: [], vault, workspace: { on, getLeavesOfType: () => [], onLayoutReady(fn) { app.ready = fn; } }, secretStorage: { getSecret: () => 'test' },
    loadLocalStorage: k => store.get(k), saveLocalStorage: (k, v) => store.set(k, v)
  };
  const deps = {
    obsidian: { Plugin, normalizePath: path => path, TFile, TFolder: class {}, Platform: { isMobile: mobile },
      Notice: class { constructor(text) { app.notices.push(text); } hide() {} } },
    './s3.js': { destination, sha256, PLUGIN_PREFIX, ENCRYPTED_PREFIX, SWITCH_KEY, PLAIN_KEY, headerKey, headerSize, S3: class { scope = 'test'; list() { calls.push('list'); return new Map(); } } },
    './state.js': { openIndex: (_, scope) => {
      if (app.indexes && !app.indexes.has(scope)) app.indexes.set(scope, new Map());
      const records = app.indexes?.get(scope);
      return {
        load: () => new Map(records ?? app.baseline), loadDigests: () => new Map(app.digests),
        saveDigests(changes) {
          app.digests ??= new Map();
          for (const [path, value] of changes) {
            if (value === null) app.digests.delete(path);
            else app.digests.set(path, value);
          }
        },
        save(changes) {
          if (records) for (const [path, value] of changes) {
            if (value === null) records.delete(path);
            else records.set(path, value);
          }
        },
        clear() { records?.clear(); }, close() { app.onIndexClose?.(); }
      };
    } },
    './ui.js': { SyncSettings: class {}, PluginPicker: ui.PluginPicker, ConfigPicker: ui.ConfigPicker, confirmSwitch: () => Boolean(app.approveSwitch),
      resolveSwitchConflicts: (_plugin, details) => app.resolveSwitch?.(details), preview: (...args) => {
      if (app.preview) return app.preview(...args);
      return app.cancelPreview ? null : new Promise(resolve => { app.confirm = resolve; });
    } },
    './progress.js': { SyncCancelled, ProgressPanel: class { job = new SyncProgress(() => {}); hide() {} show() {} } }
  };
  const module = {};
  runInNewContext(outputFiles[0].text, { module, require: id => deps[id], crypto, TextEncoder, TextDecoder, btoa, atob, window, document });
  const plugin = new module.exports.default();
  plugin.app = app;
  await plugin.onload();
  return { plugin, app, fire, emit, calls, timers, events, document, file, data };
}

test('清理同步索引出错也会释放任务，后续同步可继续', async () => {
  const { plugin, app, calls } = await harness({});
  app.cancelPreview = true;
  app.onIndexClose = () => { throw Error('索引关闭失败'); };
  await assert.rejects(plugin.run(true), /索引关闭失败/);
  assert.equal(plugin.busy, false);
  assert.equal(plugin.scheduler.busy, false);
  app.onIndexClose = undefined;
  await plugin.run(true);
  assert.deepEqual(calls, ['list', 'list']);
  assert.equal(plugin.busy, false);
  assert.equal(plugin.scheduler.busy, false);
});

test('布局就绪后开库同步，后台不触发，卸载清理监听与定时器', async () => {
  const { plugin, app, fire, emit, calls, timers, events, document } = await harness({ autoOpen: true, autoFocus: true });
  emit('focus');
  assert.equal(timers.size, 0);
  app.ready();
  await fire(1000);
  assert.equal(calls.length, 1);
  await fire(30000);
  document.hidden = true;
  emit('visibilitychange');
  emit('focus');
  assert.equal(timers.size, 0);
  document.hidden = false;
  emit('visibilitychange');
  emit('focus');
  await fire(1000);
  assert.equal(calls.length, 2);
  assert.match(document.styles, /\.yj-settings/);
  plugin.unload();
  assert.equal(document.styles, null);
  app.ready();
  assert.deepEqual([timers.size, events.size], [0, 0]);
});

test('首次手动同步前不请求，预览期间修改合并到确认后，取消预览会清掉排队任务', async () => {
  const { plugin, app, fire, emit, calls } = await harness({ autoOpen: true, idleSeconds: 10 }, false);
  app.ready();
  await fire(1000);
  assert.equal(calls.length, 0);
  for (const approval of [{}, null]) {
    const before = calls.length;
    const run = plugin.run(true);
    await settle();
    emit('modify', { path: '新笔记.md' });
    await fire(10000);
    assert.equal(calls.length, before + 1);
    app.confirm(approval);
    await run;
    await settle();
    assert.equal(calls.length, before + (approval ? 2 : 1));
  }
});

test('下载新建、覆盖及本地移动不触发回传，忽略排除项，移出同步范围仍触发', async () => {
  const { plugin, app, emit, timers, file, data } = await harness({ idleSeconds: 10, excludedFolders: '归档/', excludedExtensions: 'zip' });
  app.ready();
  const local = plugin.local;
  await local.create('a.bin', data);
  await local.write('a.bin', data, await sha256(data), false, data.byteLength);
  await local.move('a.bin', 'b.bin', data.byteLength, null, () => {});
  emit('create', { path: '项目.ZIP' });
  emit('delete', { path: '归档/笔记.md' });
  emit('modify', { path: '.obsidian/config' });
  assert.deepEqual([local.writing.size, local.renames.size, timers.size], [0, 0, 0]);
  app.vault.rename(file, '归档/b.bin');
  assert.equal(local.renames.get('b.bin'), file);
  assert.deepEqual([...timers.values()], [10000]);
});

test('开库索引已有文件不清空移动端缓存，就绪后新建同路径文件会重新核对', async () => {
  const { plugin, app, file, events, emit } = await harness({});
  Object.assign(file, { path: '笔记.md', stat: { size: 2, mtime: 10, ctime: 5 } });
  const old = crypto.randomUUID() + '/10/5/2';
  events.get('create')?.(file);
  app.ready();
  assert.equal(await plugin.local.stamp(file.path, 2, old), old);
  emit('create', file);
  assert.notEqual(await plugin.local.stamp(file.path, 2, old), old);
  plugin.unload();
  assert.equal(events.size, 0);
});

test('开关和下拉框独立持久化，未配置存储桶也可保存，定时器立即生效', async () => {
  const { plugin, app, timers } = await harness({ bucket: '' });
  app.ready();
  plugin.saveOption('autoFocus', true);
  plugin.saveOption('idleSeconds', 30);
  plugin.saveOption('pathStyle', false);
  plugin.saveOption('deleteMode', 'scheduled');
  const saved = app.loadLocalStorage('vault-s3-sync-settings');
  assert.deepEqual([saved.autoFocus, saved.idleSeconds, saved.pathStyle, saved.deleteMode], [true, 30, false, 'scheduled']);
  assert.equal(plugin.scheduler.settings.idleSeconds, 30);
  plugin.scheduler.timers.setInterval = (fn, delay) => { timers.set(fn, delay); return fn; };
  plugin.scheduler.timers.clearInterval = fn => timers.delete(fn);
  plugin.saveOption('minutes', 15);
  assert.deepEqual([...timers.values()], [900000]);
  plugin.saveOption('minutes', 0);
  assert.equal(timers.size, 0);
  app.saveLocalStorage = () => { throw Error('存储失败'); };
  assert.throws(() => plugin.saveOption('autoFocus', false), /存储失败/);
  assert.equal(plugin.settings.autoFocus, true);
  plugin.unload();
});

test('部分同步失败按实际结果记录文件、时间和错误，不把取消预览算作同步', async () => {
  const { plugin, app, data } = await harness({});
  app.ready();
  const history = () => app.loadLocalStorage('vault-s3-sync-activity-v1');
  const preview = plugin.run(true);
  await settle();
  app.confirm(null);
  await preview;
  assert.equal(history(), undefined);
  plugin.client = () => ({
    scope: 'test',
    list: async () => new Map(['a.md', 'b.md'].map(path => [path, { size: 2, etag: 'tag' }])),
    get: async path => {
      if (path === 'b.md') throw Error('403 拒绝访问 https://example.test/?token=private');
      return data;
    }
  });
  plugin.local.write = async () => {};
  await plugin.run(false);
  const [run] = history();
  assert.equal(run.status, 'failed');
  assert.equal(run.kind, 'auto');
  assert.equal(run.total, 1, run.reason);
  assert.equal(run.files[0].action, 'down');
  assert.equal(run.files[0].path, 'a.md');
  assert.ok(run.start <= run.files[0].time && run.files[0].time <= run.end);
  assert.match(run.reason, /b.md.*403/);
  assert.doesNotMatch(run.reason, /private/);
  assert.equal(plugin.busy, false);
});

test('空检查不写入历史，无有效记录时不弹出历史页', async () => {
  const { plugin, app } = await harness({});
  app.ready();
  await plugin.run(false);
  await plugin.run(false);
  assert.equal(app.loadLocalStorage('vault-s3-sync-activity-v1'), undefined);
  app.saveLocalStorage('vault-s3-sync-activity-v1', [{ total: 0, files: [], status: 'failed' }]);
  plugin.commands.get('sync-history')();
  assert.ok(!plugin.browserPage);
  assert.match(plugin.summary, /↑0 ↓0/);
});

test('非空记录保存失败不改变同步结果', async () => {
  const { plugin, app, data } = await harness({});
  app.ready();
  plugin.client = () => ({
    scope: 'test', list: async () => new Map([['a.md', { size: 2, etag: 'tag' }]]), get: async () => data
  });
  plugin.local.write = async () => {};
  let attempted = false;
  const save = app.saveLocalStorage;
  app.saveLocalStorage = (key, value) => {
    if (key.endsWith('activity-v1')) { attempted = true; throw Error('quota'); }
    save(key, value);
  };
  await plugin.run(false);
  assert.ok(attempted);
  assert.equal(plugin.busy, false);
  assert.match(plugin.summary, /↑0 ↓1/);
});

test('仅手机缓存云端超限占位，取消预览不传输，切换目标、改名和本地补齐时更新', async () => {
  const key = 'vault-s3-sync-cloud-only-v1', size = 10 * 1024 * 1024;
  const options = { downloadLimitMiB: 5, uploadLimitMiB: 5, excludedExtensions: 'zip' };
  const { plugin, app, emit, file, fire } = await harness(options, true, true);
  app.ready();
  const scope = destination(plugin.settings).scope;
  app.saveLocalStorage('vault-s3-sync-ready-' + scope, 1);
  const cloud = new Map(['视频/原片.mov', '存档.zip', '.隐藏/视频.mov', '坏?.mov', '已下载.mov'].map(
    name => [name, { size, etag: 'private-tag' }]));
  cloud.set('小文件.md', { size: 1, etag: 'small' });
  Object.assign(file, { path: '已下载.mov', stat: { size } });
  app.vault.getFiles = () => [file];
  plugin.client = () => ({ scope, list: () => cloud });
  app.cancelPreview = true;
  await plugin.run(true);
  const paths = () => Array.from(plugin.placeholders.files, f => f.path);
  assert.deepEqual(paths(), ['视频/原片.mov']);
  const saved = app.loadLocalStorage(key);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), { scope, files: [{ path: '视频/原片.mov', size }] });
  assert.equal(app.loadLocalStorage('vault-s3-sync-activity-v1'), undefined);
  const offline = await harness(options, true, true);
  offline.app.saveLocalStorage(key, saved);
  offline.app.ready();
  assert.equal(offline.plugin.placeholders.files[0].path, '视频/原片.mov');
  offline.plugin.saveOption('pathStyle', false);
  assert.equal(offline.plugin.placeholders.files.length, 0);
  offline.plugin.unload();
  assert.equal(offline.timers.size, 0);
  cloud.clear();
  cloud.set('新名.mov', { size, etag: 'new' });
  app.vault.getFiles = () => [];
  await plugin.run(false);
  assert.deepEqual(paths(), ['新名.mov']);
  plugin.client = () => ({ scope, list() { throw Error('offline'); } });
  await plugin.run(false);
  assert.deepEqual(paths(), ['新名.mov']);
  file.path = '新名.mov';
  emit('create', file);
  await fire(16);
  assert.deepEqual(paths(), []);
  cloud.clear();
  plugin.client = () => ({ scope, list: () => cloud });
  await plugin.run(false);
  assert.equal(app.loadLocalStorage(key).files.length, 0);
  plugin.unload();
  const desktop = await harness(options);
  desktop.app.ready();
  desktop.plugin.client = () => ({ scope, list: () => new Map([['a.mov', { size, etag: 'a' }]]) });
  await desktop.plugin.run(false);
  assert.equal(desktop.app.loadLocalStorage(key), undefined);
  desktop.plugin.unload();
});

test('增量检查监听编辑，完整检查命令可立即绕过本轮缓存', async () => {
  const { plugin, app, file, data, emit } = await harness({});
  app.ready();
  const path = '本机.md', etag = '"same"';
  Object.assign(file, { path, stat: { size: 2, mtime: 100, ctime: 50 } });
  app.baseline = [[path, { hash: await sha256(data), etag }]];
  let checks = 0;
  app.vault.getFiles = () => { checks++; return [file]; };
  plugin.client = () => ({ scope: 'test', list: () => new Map([[path, { size: 2, etag }]]) });
  await plugin.run(false);
  assert.match(plugin.summary, /↑0 ↓0/);
  await plugin.run(false);
  assert.equal(checks, 1);
  emit('modify', file);
  await plugin.run(false);
  assert.equal(checks, 2);
  app.cancelPreview = true;
  await plugin.commands.get('full-preview-sync')();
  assert.equal(checks, 3);
  plugin.unload();
});

test('手机漏收同大小同时间的编辑，完整检查命令重读正文并更新缓存，取消预览不上传', async () => {
  const { plugin, app, file, data } = await harness({}, true, true);
  app.ready();
  const path = '笔记.md', etag = '"v1"';
  Object.assign(file, { path, stat: { size: 2, mtime: 100, ctime: 50 } });
  app.baseline = [[path, { hash: await sha256(data), etag }]];
  let body = data, reads = 0;
  const previews = [];
  app.preview = (_, rows) => { previews.push(rows[0]?.action); return null; };
  app.vault.getFiles = () => [file];
  app.vault.readBinary = () => { reads++; return body; };
  plugin.client = () => ({ scope: 'test', list: () => new Map([[path, { size: 2, etag }]]), put: assert.fail });
  const preview = plugin.commands.get('preview-sync');
  await preview();
  body = new Uint8Array([8, 9]).buffer;
  await preview();
  assert.equal(reads, 1);
  await plugin.commands.get('full-preview-sync')();
  await preview();
  assert.deepEqual(previews, ['same', undefined, 'up', 'up']);
  assert.equal(reads, 2);
  assert.equal(app.digests.get(path).hash, await sha256(body));
  plugin.unload();
});

test('保存并预览首次一致在设置页确认，取消不启用，完成后跳过一致预览', async () => {
  const { app, plugin, file, data } = await harness({}, false, true);
  app.ready();
  const events = [];
  app.preview = (_app, rows) => { events.push(rows[0]?.action); return null; };
  const check = () => plugin.run(true, false, () => events.push('close'));
  await check();
  const path = '笔记.md', etag = '0cb988d042a7f28dd5fe2b55b3f5ac7a';
  Object.assign(file, { path, stat: { size: 2, mtime: 100, ctime: 50 } });
  let scans = 0;
  app.vault.getFiles = () => { scans++; return [file]; };
  const entry = { size: 2, etag };
  plugin.client = () => ({ scope: 'test', list: () => new Map([[path, entry]]) });
  await check();
  assert.equal(app.loadLocalStorage('vault-s3-sync-ready-test'), false);
  app.baseline = [[path, { hash: await sha256(data), etag }]];
  await check();
  assert.equal(scans, 1);
  assert.deepEqual(events, [undefined, 'same', undefined]);
  assert.equal(app.loadLocalStorage('vault-s3-sync-activity-v1'), undefined);
  events.length = 0;
  const cancel = app.preview;
  app.preview = () => ({});
  await check();
  assert.ok(app.loadLocalStorage('vault-s3-sync-ready-test'));
  app.preview = cancel;
  app.notices.length = 0;
  await check();
  assert.deepEqual(events, []);
  assert.deepEqual(app.notices, ['两端文件内容一致。']);
  assert.equal(plugin.busy, false);
  assert.equal(plugin.progress, null);
  entry.etag = 'changed';
  await check();
  app.baseline = [];
  await check();
  assert.deepEqual(events, ['close', 'down', 'close', 'review']);
  assert.equal(app.notices.length, 1);
  plugin.unload();
});

test('手机插件选择页直接关闭后可读回开关和勾选，停用后仍保留勾选并按目标隔离', async () => {
  const { app, plugin } = await harness({}, false, true);
  app.ready();
  plugin.client = () => ({ ...destination(plugin.settings), assertPlain() {},
    list: () => new Map([[PLUGIN_PREFIX + 'demo.json', { size: 10, etag: 'one' }]]) });
  const open = async () => {
    await plugin.pickPlugins();
    return plugin.browserPage;
  };
  let picker = await open();
  picker.toggle.change(true);
  picker.close();
  assert.equal(plugin.pluginSelection().enabled, true);
  picker = await open();
  assert.equal(picker.toggle.value, true);
  picker.contentEl.children.at(-1).children[0].children[0].fields[0].change(true);
  picker.close();
  assert.deepEqual([...plugin.pluginSelection().ids], ['demo']);
  picker = await open();
  assert.equal(picker.preview.disabled, false);
  picker.toggle.change(false);
  picker.close();
  assert.equal(plugin.pluginSelection().enabled, false);
  assert.deepEqual([...plugin.pluginSelection().ids], ['demo']);
  plugin.settings.prefix = 'another';
  assert.equal(plugin.pluginSelection().ids.length, 0);
  plugin.unload();
});

test('所选插件全部一致只提示，有差异或读取失败时仍预览，普通笔记预览不受影响', async () => {
  const { app, plugin } = await harness({}, false, true);
  app.ready();
  const id = 'demo', key = PLUGIN_PREFIX + id + '.json';
  const files = { 'manifest.json': '{"id":"demo","version":"1","name":"示例"}', 'main.js': '// source' };
  const entry = { size: 100, etag: 'same' };
  const events = [];
  plugin.local.configDir = '.custom';
  app.vault.adapter = {
    exists: path => path === '.custom/plugins/demo',
    stat: path => files[path.split('/').at(-1)] && { type: 'file', size: 50 },
    read: path => files[path.split('/').at(-1)]
  };
  plugin.client = () => ({
    scope: 'test', assertPlain() {}, list: () => new Map([[key, entry]]),
    get() {
      if (entry.etag === 'error') throw Error('读取失败');
      const cloud = entry.etag === 'same' ? files : { ...files, 'main.js': '// different' };
      return new TextEncoder().encode(JSON.stringify(cloud)).buffer;
    }
  });
  app.preview = (_app, rows, target, plugin, stats) => { events.push(stats); return null; };
  saveSelection(app, 'test', { enabled: true, ids: [id] });
  const check = () => plugin.run(true, true, () => events.push('close'));
  await check();
  await check(); // cached match
  assert.deepEqual(events, []);
  assert.deepEqual(app.notices, ['所选插件已一致。', '所选插件已一致。']);
  assert.equal(plugin.busy, false);
  assert.equal(plugin.progress, null);
  assert.equal(app.loadLocalStorage('vault-s3-sync-activity-v1'), undefined);
  assert.equal(app.loadLocalStorage('vault-s3-sync-ready-test'), false);
  await plugin.run(true);
  assert.equal(events.pop().pluginsOnly, false);
  await plugin.run(true, false, () => events.push('close'));
  assert.equal(events.pop().firstSync, true);
  assert.deepEqual(events, []);
  for (const etag of ['changed', 'error']) {
    entry.etag = etag;
    for (const pluginsOnly of [true, false]) {
      await plugin.run(true, pluginsOnly, () => events.push('close'));
      assert.equal(events.shift(), 'close');
      const [row] = events.shift().plugins;
      assert.match(row.reason, etag === 'error' ? /读取失败/ : /仅云端有改动/);
    }
  }
  assert.equal(app.notices.length, 2);
  plugin.unload();
});

test('独立同步不触碰笔记或首次同步标记，完成首次同步后所选插件随笔记自动同步', async () => {
  const { app, plugin } = await harness({}, false);
  app.ready();
  const id = 'demo', key = PLUGIN_PREFIX + id + '.json', uploaded = [];
  let scans = 0, reads = 0, last;
  app.vault.getFiles = () => { scans++; return []; };
  plugin.local.configDir = '.custom';
  const files = new Map([
    ['.custom/plugins/demo/manifest.json', '{"id":"demo","version":"2","name":"示例"}'],
    ['.custom/plugins/demo/main.js', '// main']
  ]);
  app.vault.adapter = {
    exists: path => path === '.custom/plugins/demo',
    stat: path => files.has(path) && { type: 'file', size: files.get(path).length },
    read(path) { reads++; return files.get(path); }
  };
  plugin.client = () => ({
    scope: 'test', list: () => new Map(uploaded.map(path => [path, { etag: 'ok' }])),
    assertPlain() {}, verifyWrites() {}, put(path) { uploaded.push(path); return 'ok'; }
  });
  app.preview = (_app, rows, _target, _plugin, stats) => { last = { rows, stats }; return null; };
  await plugin.run(true);
  assert.equal(last.stats.plugins.length, 0);
  assert.equal(reads, 0);
  saveSelection(app, 'test', { enabled: true, ids: [id] });
  await plugin.run(true);
  assert.equal(last.stats.plugins[0].choice, 'up');
  assert.deepEqual(uploaded, []);
  app.preview = () => ({});
  const beforePlugins = scans;
  await plugin.run(true, true);
  assert.equal(scans, beforePlugins);
  assert.deepEqual(uploaded, [key]);
  assert.equal(app.loadLocalStorage('vault-s3-sync-ready-test'), false);
  const before = reads;
  await plugin.run(false);
  assert.equal(reads, before);
  app.saveLocalStorage('vault-s3-sync-ready-test', 1);
  plugin.scan.reset();
  await plugin.run(false);
  assert.equal(scans, beforePlugins + 1);
  assert.ok(reads > before);
  assert.deepEqual(uploaded, [key]);
  saveSelection(app, 'test', { enabled: false, ids: [id] });
  const after = reads;
  await plugin.run(false);
  assert.equal(reads, after);
  plugin.unload();
});

test('手机自动同步不安装缺少的插件，插件上传失败不阻塞笔记', async () => {
  const { app, plugin, data, file } = await harness({}, true, true);
  app.ready();
  app.indexes = new Map();
  await app.vault.createBinary('单独笔记.md', data);
  app.vault.getFiles = () => [file];
  const writes = [], downloads = [];
  const demo = { 'manifest.json': '{"id":"demo","version":"1","name":"示例"}', 'main.js': '// main' };
  plugin.local.configDir = '.custom';
  app.vault.adapter = {
    exists: path => path === '.custom/plugins/demo',
    stat: path => demo[path.split('/').at(-1)] && { type: 'file', size: 20 },
    read: path => demo[path.split('/').at(-1)]
  };
  saveSelection(app, 'test', { enabled: true, ids: ['missing', 'demo'] });
  plugin.client = () => ({
    scope: 'test', verifyWrites() {},
    list: () => new Map([[PLUGIN_PREFIX + 'missing.json', { size: 100, etag: 'old' }]]),
    get(key) { downloads.push(key); },
    put(key) {
      if (key.startsWith(PLUGIN_PREFIX)) throw Error('插件上传失败');
      writes.push(key);
      return 'note';
    }
  });
  await plugin.run(false);
  assert.deepEqual(downloads, []);
  assert.deepEqual(writes, ['单独笔记.md']);
  assert.equal(app.indexes.get('test').get('单独笔记.md').etag, 'note');
  assert.match(plugin.summary, /插件上传失败/);
  plugin.unload();
});

async function pairedDevices(encrypted) {
  const pc = await harness({}, false), phone = await harness({}, false, true);
  const cloud = new Map(), entries = new Map(), writes = [], secrets = new Map();
  const list = (_, prefix = '') => new Map([...entries].filter(([key]) => key.startsWith(prefix)));
  const raw = {
    list, page: (_, limit, prefix) => ({ files: list(null, prefix) }), verifyWrites() {}, assertPlain() {},
    assertVersion(key, item) { assert.deepEqual(entries.get(key), { size: item.size, etag: item.etag }); },
    get(key, item) { this.assertVersion(key, item); return cloud.get(key); },
    async remove(key, item, guard) {
      await guard();
      this.assertVersion(key, item);
      entries.delete(key);
      cloud.delete(key);
    },
    put(key, bytes, previous) {
      assert.equal(previous?.etag, entries.get(key)?.etag);
      const etag = String(writes.push(key));
      entries.set(key, { etag, size: bytes.byteLength });
      cloud.set(key, bytes);
      return etag;
    }
  };
  const storage = { getSecret: k => secrets.get(k), setSecret: (k, v) => secrets.set(k, v) };
  const password = 'isolated sync test';
  const encryptionId = encrypted ? await setupEncryption(raw, storage, password, password) : undefined;
  return { pc, phone, cloud, entries, writes, raw, storage, encryptionId };
}

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '同步的插件预览与自动执行一致，电脑和手机双向升级不重复传输', async () => {
  const { pc, phone, cloud, entries, writes, raw, storage, encryptionId } = await pairedDevices(encrypted);
  const path = '.custom/plugins/demo/', note = '笔记.md';
  for (const d of [pc, phone]) {
    const { app, plugin, file } = d;
    app.indexes = new Map();
    app.secretStorage = storage;
    plugin.settings.encryptionId = encryptionId;
    const target = destination(plugin.settings);
    plugin.client = () => ({ ...raw, ...target });
    plugin.local.configDir = '.custom';
    app.vault.getFiles = () => file.path ? [file] : [];
    const files = d.files = new Map([[path + 'data.json', '本机设置']]);
    const folders = new Set(['.custom/plugins', path.slice(0, -1)]);
    d.uninstall = () => folders.delete(path.slice(0, -1));
    app.vault.adapter = {
      exists: key => files.has(key) || folders.has(key), mkdir: key => folders.add(key),
      stat: key => files.has(key) && { type: 'file', size: files.get(key).length },
      read: key => files.get(key), write: (key, data) => files.set(key, data),
      rename(from, to) {
        assert.ok(files.has(from) && !files.has(to));
        files.set(to, files.get(from));
        files.delete(from);
      }
    };
    d.setVersion = version => {
      files.set(path + 'main.js', '// ' + version);
      files.set(path + 'manifest.json', JSON.stringify({ id: 'demo', name: '示例', version }));
    };
    saveSelection(app, target.scope, { enabled: true, ids: ['demo'] });
    app.preview = (_app, rows, _target, _plugin, stats) => {
      d.preview = { notes: Array.from(rows, r => r.action), plugins: Array.from(stats.plugins, r => r.choice) };
      return d.confirm ? { batchApproved: d.approve } : null;
    };
    app.ready();
    // Confirm the first empty sync before any background transfer.
    d.confirm = true;
    await plugin.run(true);
    d.confirm = false;
    assert.ok(app.loadLocalStorage('vault-s3-sync-ready-' + target.scope), plugin.summary);
  }
  pc.setVersion('1.0.10');
  phone.setVersion('1.0.9');
  await pc.app.vault.createBinary(note, pc.data);
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview, { notes: ['up'], plugins: ['up'] });
  assert.equal(writes.length, Number(encrypted));
  await pc.plugin.run(false);
  assert.match(pc.plugin.summary, /插件 ↑1 ↓0/);
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview, { notes: ['down'], plugins: ['down'] });
  assert.equal(phone.files.get(path + 'main.js'), '// 1.0.9');
  await phone.plugin.run(false);
  assert.equal(phone.file.path, note);
  assert.equal(phone.files.get(path + 'main.js'), '// 1.0.10', phone.plugin.summary);
  phone.setVersion('2.0.0');
  await phone.plugin.run(false);
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview.plugins, ['down']);
  pc.confirm = true;
  await pc.plugin.run(true);
  assert.equal(pc.files.get(path + 'main.js'), '// 2.0.0', pc.plugin.summary);
  const packages = writes.filter(key => key.startsWith(encrypted ? ENCRYPTED_PREFIX + 'objects/p/' : PLUGIN_PREFIX));
  assert.equal(packages.length, 2);
  if (encrypted) assert.ok([...cloud.keys()].every(key => key.startsWith(ENCRYPTED_PREFIX) && !/demo|笔记/.test(key)));
  const key = packages[0], before = writes.length;
  pc.uninstall();
  pc.confirm = false;
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview.plugins, ['deleteRemote']);
  await pc.plugin.run(false);
  pc.confirm = true;
  await pc.plugin.run(true);
  assert.ok(cloud.has(key));
  pc.approve = true;
  await pc.plugin.run(true);
  assert.ok(!cloud.has(key), pc.plugin.summary);
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview.plugins, ['skip']);
  await phone.plugin.run(false);
  await pc.plugin.run(false);
  assert.equal(writes.length, before);
  assert.equal(phone.files.get(path + 'main.js'), '// 2.0.0');
  phone.files.set(path + 'main.js', '同版本的本地修改');
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview.plugins, ['skip']);
  for (const d of [phone, pc]) {
    await d.plugin.run(false);
    assert.equal(d.files.get(path + 'data.json'), '本机设置');
    assert.equal(d.file.path, note);
    assert.equal(d.app.indexes.values().next().value.size, 1);
    assert.ok([...d.files.keys()].some(p => p.startsWith('.custom/yunjian-plugin-backups/')));
    d.plugin.unload();
  }
  assert.equal(phone.files.get(path + 'main.js'), '同版本的本地修改');
  assert.equal(pc.files.get(path + 'main.js'), '// 2.0.0');
  assert.equal(writes.length, before);
});

async function encryptedVault() {
  const { plugin, app, file, data } = await harness({});
  app.ready();
  const secrets = new Map(), objects = new Map();
  app.secretStorage = { getSecret: k => secrets.get(k), setSecret: (k, v) => secrets.set(k, v) };
  const creds = { accessKeyId: 'id', secretAccessKey: 'secret' };
  const listing = prefix => new Map([...objects].filter(([k]) => k.startsWith(prefix))
    .map(([k, v]) => [k, { size: v.byteLength, etag: 'tag' }]));
  plugin.client = (settings = plugin.settings) => ({
    ...destination(settings), verifyWrites() {},
    page: (token, limit, prefix) => ({ files: listing(prefix) }),
    listForMigration: () => listing(''),
    prepareDelete() {},
    assertVersion: (key, item) => assert.equal(objects.get(key).byteLength, item.size),
    assertMissing: key => assert.ok(!objects.has(key)),
    async remove(key, item, guard) {
      await guard();
      if (app.offline) throw Error('连接中断');
      this.assertVersion(key, item);
      objects.delete(key);
    },
    list: (progress, prefix) => listing(prefix), get: key => objects.get(key),
    put: (key, value) => { objects.set(key, value); return 'tag'; }
  });
  const password = 'do not persist this phrase';
  const scope = destination(plugin.settings).scope;
  app.saveLocalStorage('vault-s3-sync-ready-' + scope, 1);
  saveSelection(app, scope, { enabled: false, ids: ['keep'] });
  const start = (value, enabled = true) => plugin.configure({ ...plugin.settings }, creds,
    { enabled, password: value, confirmation: value });
  return { plugin, app, file, data, objects, secrets, password, scope, start };
}

test('加密设置只持久化标识，旧同步记录不触发上传，正确密码解锁后才允许同步', async () => {
  const { plugin, app, file, data, objects, secrets, password, scope, start } = await encryptedVault();
  await start(password);
  const saved = app.loadLocalStorage('vault-s3-sync-settings');
  assert.match(saved.encryptionId, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(saved).includes(password));
  assert.ok(![...secrets.values()].includes(password));
  assert.notEqual(destination(saved).scope, scope);
  assert.equal(plugin.pluginSelection().ids[0], 'keep');
  Object.assign(file, { path: '秘密.md', stat: { size: data.byteLength, mtime: 1, ctime: 1 } });
  app.vault.getFiles = () => [file];
  await plugin.run(false);
  assert.equal(objects.size, 1);
  await assert.rejects(start('wrong'), /密码错误/);
  await assert.rejects(start('', false), /取消切换/);
  assert.equal(plugin.settings.encryptionId, saved.encryptionId);
  app.preview = () => ({});
  await plugin.run(true);
  assert.equal(objects.size, 3, plugin.summary);
  assert.ok(objects.has(ENCRYPTED_PREFIX + 'digests-v1'));
  const phone = await harness(saved, false, true);
  phone.app.secretStorage = app.secretStorage;
  phone.app.ready();
  Object.assign(phone.file, { path: file.path, stat: { ...file.stat } });
  phone.app.vault.getFiles = () => [phone.file];
  const requests = [];
  phone.plugin.client = () => ({ ...plugin.client(), get(key) { requests.push(key); return objects.get(key); } });
  let preview;
  phone.app.preview = (_app, rows, _target, _plugin, stats) => {
    preview = { action: rows[0].action, matches: stats.digestMatches };
    return {};
  };
  await phone.plugin.run(true);
  assert.deepEqual(preview, { action: 'same', matches: 1 });
  assert.deepEqual(requests, [ENCRYPTED_PREFIX + '0-key', ENCRYPTED_PREFIX + 'digests-v1']);
  assert.match(phone.plugin.summary, /加密摘要一致 1/);
  phone.plugin.unload();
  for (const [k, value] of objects) {
    assert.ok(k.startsWith(ENCRYPTED_PREFIX) && !k.includes('秘密'));
    assert.ok(value.byteLength > data.byteLength);
  }
  secrets.clear();
  await plugin.run(false);
  assert.match(plugin.summary, /缺少密钥/);
  await start(password);
  await plugin.run(false);
  assert.match(plugin.summary, /↑0 ↓0/);
  app.approveSwitch = true;
  app.offline = true;
  await assert.rejects(start('', false), /连接中断/);
  assert.equal(plugin.settings.encryptionId, saved.encryptionId);
  assert.equal(plugin.pendingSwitch().encrypt, false);
  assert.ok(objects.has(SWITCH_KEY));
  app.preview = () => assert.fail('未完成切换时不能进入常规同步');
  await plugin.run(true);
  await plugin.run(false);
  await assert.rejects(start(password), /请先完成/);
  app.offline = false;
  await start('', false);
  assert.equal(plugin.settings.encryptionId, undefined);
  assert.deepEqual(new Uint8Array(objects.get(file.path)), new Uint8Array(data));
  assert.equal(plugin.pendingSwitch(), null);
  assert.equal(app.loadLocalStorage('vault-s3-sync-ready-' + scope), false);
  await start(password);
  assert.ok(plugin.settings.encryptionId && plugin.settings.encryptionId !== saved.encryptionId);
  assert.equal(objects.has(file.path), false);
  assert.ok(objects.has(ENCRYPTED_PREFIX + 'digests-v1'));
  assert.ok(!objects.has(SWITCH_KEY));
  const current = plugin.settings.encryptionId;
  objects.set(file.path, new TextEncoder().encode('另一个版本').buffer);
  const deferred = await start('', false);
  assert.match(deferred.pending, /剩余 1 项/);
  assert.equal(plugin.pendingSwitch().remaining, 1);
  assert.equal(plugin.settings.encryptionId, current);
  assert.ok(objects.has(SWITCH_KEY));
  app.resolveSwitch = ({ conflicts }) => {
    assert.equal(conflicts[0].path, file.path);
    return new Map([[file.path, { choice: 'encrypted' }]]);
  };
  await start('', false);
  assert.equal(plugin.settings.encryptionId, undefined);
  assert.equal(plugin.pendingSwitch(), null);
  assert.deepEqual(new Uint8Array(objects.get(file.path)), new Uint8Array(data));
  assert.equal(new TextDecoder().decode(objects.get('云笺迁移备份/秘密（明文副本）.md')), '另一个版本');
  plugin.unload();
});

test('已解锁但未首次同步的加密库从同一目标恢复记录，取消不写入，跳过的删除不会变下载', async () => {
  const { plugin, app, data, file, password, scope, start, objects } = await encryptedVault();
  const hash = await sha256(data);
  const previous = new Map(['旧.md', '移动前.md', '编辑.md', '改过.md'].map(path => [path, { etag: 'plain', hash }]));
  for (const path of ['旧.md', '编辑.md', '新增.md']) objects.set(path, data);
  const moved = new Uint8Array([0, 1, 2]).buffer;
  objects.set('移动前.md', moved);
  previous.get('移动前.md').hash = await sha256(moved);
  objects.set('改过.md', new Uint8Array([3, 4]).buffer);
  app.approveSwitch = true;
  await start(password);
  const target = destination(plugin.settings).scope;
  const current = new Map();
  // Simulate a vault that enabled encryption with an older build, or joined
  // an already migrated bucket on a second device.
  app.indexes = new Map([[scope, previous], [target, current]]);
  app.saveLocalStorage('vault-s3-sync-ready-' + target, null);
  app.saveLocalStorage('vault-s3-sync-initialized-' + target, null);
  const local = new Map([['移动后.md', moved], ['编辑.md', new Uint8Array([8, 9]).buffer]]);
  app.vault.getFiles = () => [...local].map(([path, bytes]) =>
    Object.assign(new file.constructor(), { path, stat: { size: bytes.byteLength, mtime: 2, ctime: 1 } }));
  app.vault.getAbstractFileByPath = path => app.vault.getFiles().find(f => f.path === path);
  plugin.local.read = path => local.get(path);
  plugin.local.stamp = path => path;
  const previews = [];
  app.preview = (_, rows) => {
    previews.push(Object.fromEntries(rows.map(r => [r.path, r.action])));
    for (const row of rows) row.choice = 'skip';
    return previews.length === 2 ? {} : null;
  };
  const before = new Map(objects);
  await plugin.run(false);
  assert.equal(previews.length, 0);
  await plugin.run(true);
  const expected = { '旧.md': 'deleteRemote', '新增.md': 'down', '改过.md': 'missing',
    '移动前.md': 'moveSource', '移动后.md': 'move', '编辑.md': 'up' };
  assert.deepEqual(previews[0], expected, plugin.summary);
  assert.equal(current.size, 0);
  assert.deepEqual(objects, before);
  await plugin.run(true);
  assert.deepEqual(previews[1], expected);
  assert.equal(current.get('旧.md').etag, 'tag');
  assert.equal(current.has('新增.md'), false);
  assert.equal(previous.get('旧.md').etag, 'plain');
  await plugin.run(true);
  assert.deepEqual(previews[2], expected);
  assert.deepEqual(objects, before);
  plugin.unload();
});

test('同机加密和解密后立即预览沿用已核验记录，旧目标残留记录不能触发删除', async () => {
  const { plugin, app, data, objects, password, scope, start } = await encryptedVault();
  const hash = await sha256(data);
  const previous = new Map([['旧.md', { etag: 'plain', hash }]]);
  app.indexes = new Map([[scope, previous]]);
  objects.set('旧.md', data);
  objects.set('仅云端.md', data);
  app.approveSwitch = true;
  let actions;
  app.preview = (_, rows) => { actions = Object.fromEntries(rows.map(r => [r.path, r.action])); return null; };
  await start(password);
  const target = destination(plugin.settings).scope;
  await plugin.run(true);
  assert.deepEqual(actions, { '旧.md': 'deleteRemote', '仅云端.md': 'down' }, plugin.summary);
  assert.equal(app.indexes.get(target).get('旧.md').etag, 'tag');
  app.saveLocalStorage('vault-s3-sync-ready-' + target, 2);
  previous.set('仅云端.md', { etag: 'tag', hash });
  await start('', false);
  actions = null;
  await plugin.run(true);
  assert.deepEqual(actions, { '旧.md': 'deleteRemote', '仅云端.md': 'down' }, plugin.summary);
  assert.equal(app.loadLocalStorage('vault-s3-sync-ready-' + scope), false);
  plugin.unload();
});

test('迁移遗留明文时保留已有加密记录，已完成首次同步的目标不再回填旧明文记录', async () => {
  const { plugin, app, data, objects, password, scope, start } = await encryptedVault();
  const hash = await sha256(data);
  objects.set('本地删除.md', data);
  objects.set('仅云端.md', data);
  app.approveSwitch = true;
  await start(password);
  const target = destination(plugin.settings).scope;
  const current = new Map();
  app.indexes = new Map([[scope, new Map([['仅云端.md', { hash, etag: 'old' }]])], [target, current]]);
  app.saveLocalStorage('vault-s3-sync-ready-' + target, 2);
  let actions;
  app.preview = (_, rows) => { actions = Object.fromEntries(rows.map(r => [r.path, r.action])); return null; };
  await plugin.run(true);
  assert.equal(actions['仅云端.md'], 'down');
  current.set('本地删除.md', { hash, etag: 'tag' });
  objects.set('遗留.md', data);
  await plugin.configure({ ...plugin.settings }, plugin.secrets(), { enabled: true, cleanup: true });
  await plugin.run(true);
  assert.deepEqual(actions, { '本地删除.md': 'deleteRemote', '仅云端.md': 'down', '遗留.md': 'down' });
  current.clear();
  await plugin.run(true);
  assert.equal(actions['仅云端.md'], 'down');
  plugin.unload();
});

test('同一目标保留同步摘要，切换存储目标后不再显示旧结果', async () => {
  const { plugin, app } = await harness({});
  app.ready();
  app.secretStorage.setSecret = () => {};
  const summary = '云笺 · 10:00 ↑2 ↓3';
  plugin.summary = summary;
  app.saveLocalStorage('vault-s3-sync-summary', summary);
  await plugin.configure({ ...plugin.settings, uploadLimitMiB: 25 }, plugin.secrets(), {});
  assert.equal(plugin.summary, summary);
  await plugin.configure({ ...plugin.settings, prefix: 'other' }, plugin.secrets(), {});
  assert.equal(plugin.summary, '');
  assert.equal(app.loadLocalStorage('vault-s3-sync-summary'), '');
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '设置单独预览和随笔记同步，桌面手机双向变更、冲突、取消与范围隔离', async () => {
  const { pc, phone, cloud, entries, writes, raw, storage, encryptionId } = await pairedDevices(encrypted);
  const ids = ['editor', 'links', 'appearance', 'hotkeys', 'core', 'plugin:demo'];
  const desktop = {
    'app.json': { showLineNumber: true, tabSize: 4, promptDelete: true, attachmentFolderPath: '私人附件', showInlineTitle: false, ignored: '设备专属' },
    'appearance.json': { cssTheme: 'Sea', baseFontSize: 17, translucency: true },
    'daily-notes.json': { folder: '私密日记', template: '日记模板' },
    'hotkeys.json': { bold: [{ modifiers: ['Mod'], key: 'B' }], 'yunjian-vault-sync:preview-sync': [] },
    'plugins/demo/data.json': { color: 'blue' },
    'workspace.json': { open: true }, 'plugins/yunjian-vault-sync/data.json': { secret: '不要上传' }
  };
  const mobile = {
    'app.json': { showLineNumber: false, promptDelete: false, mobileOnly: 77 },
    'appearance.json': { translucency: false }, 'workspace-mobile.json': { opened: 'local' },
    'hotkeys.json': { 'yunjian-vault-sync:preview-sync': [{ modifiers: [], key: 'M' }] }
  };
  for (const d of [pc, phone]) {
    const { app, plugin, file } = d;
    app.indexes = new Map();
    app.secretStorage = storage;
    plugin.settings.encryptionId = encryptionId;
    const target = destination(plugin.settings);
    plugin.client = () => ({ ...raw, ...target });
    const root = d === pc ? '.custom/' : '.obsidian/';
    plugin.local.configDir = root.slice(0, -1);
    app.vault.getFiles = () => file.path ? [file] : [];
    const files = d.files = new Map();
    const folders = new Set([root + 'plugins']);
    const put = d.put = (key, value) => files.set(root + key, JSON.stringify(value));
    d.get = key => JSON.parse(files.get(root + key));
    for (const [key, value] of Object.entries(d === pc ? desktop : mobile)) put(key, value);
    put('plugins/demo/manifest.json', { name: '示例', id: 'demo', version: '1' });
    app.vault.adapter = {
      exists: path => files.has(path) || folders.has(path), mkdir: path => folders.add(path),
      list: () => ({ folders: [root + 'plugins/demo', root + 'plugins/yunjian-vault-sync'] }),
      stat: key => files.has(key) && { type: 'file', size: files.get(key).length },
      read: key => files.get(key), write: (key, value) => files.set(key, value),
      process: (key, fn) => files.set(key, fn(files.get(key)))
    };
    app.preview = (_app, rows, _target, _plugin, stats) => {
      d.preview = Object.fromEntries(stats.configs.map(row => [row.id, row.choice]));
      d.notes = Array.from(rows, row => row.action);
      for (const row of stats.configs) if (d.resolve?.[row.id]) row.choice = d.resolve[row.id];
      return d.confirm ? {} : null;
    };
    app.ready();
    d.scope = target.scope;
    await plugin.pickConfig();
    assert.equal(plugin.browserPage.catalog.items.length, 1);
    assert.equal(plugin.browserPage.preview.disabled, true);
    plugin.browserPage.close();
    d.select = ids => saveConfigSelection(app, target.scope, { enabled: true, ids });
    d.select(d === pc ? ids : ids.filter(id => id !== 'links'));
  }
  const count = writes.length;
  await pc.app.vault.createBinary('笔记.md', pc.data);
  await pc.plugin.run(true, 'settings');
  assert.deepEqual(pc.notes, []);
  assert.deepEqual(pc.preview, { editor: 'up', links: 'up', titles: 'up', appearance: 'up', 'daily-notes': 'up', hotkeys: 'up', 'plugin-demo': 'up' });
  assert.equal(writes.length, count);
  pc.confirm = true;
  await pc.plugin.run(true, 'settings');
  assert.equal(writes.length, count + 7, pc.plugin.summary);
  assert.equal(pc.app.loadLocalStorage('vault-s3-sync-ready-' + pc.scope), undefined);
  for (const [path, bytes] of cloud) {
    assert.doesNotMatch(new TextDecoder().decode(bytes), /设备专属|不要上传|translucency|yunjian-vault-sync/);
    if (encrypted) {
      assert.ok(path.startsWith(ENCRYPTED_PREFIX) && !path.includes('editor'));
      assert.doesNotMatch(new TextDecoder().decode(bytes), /showLineNumber|私人附件|私密日记/);
    } else assert.ok(path.startsWith(CONFIG_PREFIX));
  }
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview, {});
  assert.deepEqual(pc.notes, ['up']);
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview, { editor: 'skip', titles: 'down', appearance: 'down', 'daily-notes': 'down', hotkeys: 'down', 'plugin-demo': 'down' });
  assert.deepEqual(phone.get('app.json'), mobile['app.json']);
  assert.equal(phone.file.path, undefined);
  phone.resolve = { editor: 'down' };
  phone.confirm = true;
  await phone.plugin.run(true);
  phone.resolve = null;
  assert.equal(phone.file.path, '笔记.md', phone.plugin.summary);
  assert.deepEqual(phone.get('app.json'), { showLineNumber: true, tabSize: 4, showInlineTitle: false, promptDelete: false, mobileOnly: 77 });
  assert.deepEqual(phone.get('appearance.json'), { cssTheme: 'Sea', baseFontSize: 17, translucency: false });
  assert.deepEqual(phone.get('plugins/demo/data.json'), { color: 'blue' });
  assert.deepEqual(phone.get('hotkeys.json'), { ...mobile['hotkeys.json'], bold: desktop['hotkeys.json'].bold });
  assert.deepEqual(phone.get('daily-notes.json'), desktop['daily-notes.json']);
  assert.deepEqual(phone.get('workspace-mobile.json'), mobile['workspace-mobile.json']);
  assert.ok([...phone.files.keys()].some(k => k.startsWith('.obsidian/yunjian-settings-backups/editor-local-')));
  assert.ok([...phone.app.indexes.get(phone.scope).keys()].every(k => !k.startsWith(CONFIG_PREFIX)));
  const before = writes.length;
  await pc.plugin.run(false);
  await phone.plugin.run(false);
  assert.equal(writes.length, before);
  phone.put('app.json', { ...phone.get('app.json'), tabSize: 2 });
  await phone.plugin.run(false);
  assert.equal(writes.length, before + 1, phone.plugin.summary);
  pc.confirm = false;
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview, { editor: 'down' });
  assert.equal(pc.get('app.json').tabSize, 4);
  await pc.plugin.run(false);
  assert.deepEqual(pc.get('app.json'), { ...desktop['app.json'], tabSize: 2 });
  pc.put('app.json', { ...pc.get('app.json'), tabSize: 5 });
  phone.put('app.json', { ...phone.get('app.json'), tabSize: 3 });
  await pc.plugin.run(false);
  await phone.plugin.run(false);
  assert.equal(phone.get('app.json').tabSize, 3);
  assert.equal(writes.length, before + 2);
  await phone.plugin.run(true, 'settings');
  assert.deepEqual(phone.preview, { editor: 'skip' });
  phone.resolve = { editor: 'up' };
  await phone.plugin.run(true, 'settings');
  await pc.plugin.run(false);
  assert.equal(pc.get('app.json').tabSize, 3);
  await phone.plugin.run(false);
  assert.equal(writes.length, before + 3);
  // A missing cloud object must not cause a local removal or silent reupload.
  const key = writes.at(-1);
  entries.delete(key);
  cloud.delete(key);
  await pc.plugin.run(false);
  assert.equal(pc.get('app.json').tabSize, 3);
  assert.equal(writes.length, before + 3);
  saveConfigSelection(pc.app, pc.scope, { enabled: false, ids });
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview, {});
  assert.deepEqual(pc.get('workspace.json'), desktop['workspace.json']);
  pc.plugin.unload();
  phone.plugin.unload();
});

test('混合同步设置可取消，沿用原目录记录，手机独立解锁，预览及自动同步均不重传未改明文', async () => {
  const { pc, phone, cloud, entries, raw, writes } = await pairedDevices(false);
  const path = '以前.md', value = pc.data, password = 'isolated mixed sync';
  const etag = raw.put(path, value);
  const credentials = { accessKeyId: 'test', secretAccessKey: 'test' };
  const enable = async (d, first) => d.plugin.configure({ ...d.plugin.settings, mixed: true }, credentials,
    { enabled: true, password, confirmation: first ? password : '' });
  for (const d of [pc, phone]) {
    const { app, plugin, file } = d;
    const secrets = new Map();
    app.secretStorage = { getSecret: key => secrets.get(key), setSecret: (k, v) => secrets.set(k, v) };
    app.indexes = new Map();
    plugin.client = (s = plugin.settings) => ({
      ...raw, ...destination(s), mixed: s.mixed, listForMigration: () => raw.list(),
      prepareDelete() {}, assertMissing(key) { assert.ok(!entries.has(key)); },
      async remove(key, entry, guard) {
        this.assertVersion(key, entry);
        await guard();
        entries.delete(key);
        cloud.delete(key);
      }
    });
    app.vault.getFiles = () => file.path ? [file] : [];
    d.body = value;
    app.vault.readBinary = () => d.body;
    app.vault.modifyBinary = (_f, bytes) => { d.body = bytes; file.stat.mtime++; d.emit('modify', file); };
    app.vault.process = (f, change) => app.vault.modifyBinary(f, new TextEncoder().encode(change(new TextDecoder().decode(d.body))).buffer);
    const create = app.vault.createBinary;
    app.vault.createBinary = (path, bytes) => {
      d.body = bytes;
      create(path);
      file.stat.mtime = file.stat.ctime = 1;
    };
    app.preview = (_app, rows, target) => {
      assert.match(target, /混合同步/);
      d.preview = Array.from(rows, r => r.action);
      return d.cancel ? null : {};
    };
    app.ready();
  }
  await pc.app.vault.createBinary(path, value);
  const original = destination(pc.plugin.settings).scope;
  saveConfigSelection(pc.app, original, { enabled: false, ids: ['editor'] });
  saveSelection(pc.app, original, { enabled: false, ids: ['demo'] });
  pc.app.indexes.set(original, new Map([[path, { etag, hash: await sha256(value) }]]));
  pc.app.saveLocalStorage('vault-s3-sync-ready-' + original, 1);
  await assert.rejects(enable(pc, true), /已取消混合同步/);
  assert.equal(writes.length, 1);
  assert.ok(!pc.plugin.settings.mixed);
  pc.app.approveSwitch = true;
  await enable(pc, true);
  assert.equal(writes.length, 3);
  assert.equal(cloud.get(path), value);
  assert.ok(pc.plugin.settings.mixed);
  assert.deepEqual([...pc.plugin.configSelection().ids], ['editor']);
  assert.deepEqual([...pc.plugin.pluginSelection().ids], ['demo']);
  await pc.plugin.run(true, false, () => {});
  assert.deepEqual(pc.preview, ['same'], pc.plugin.summary);
  assert.equal(writes.length, 3);
  await enable(phone, false);
  phone.cancel = true;
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview, ['down'], phone.plugin.summary);
  assert.ok(!phone.file.path);
  await phone.plugin.run(false);
  assert.ok(!phone.file.path);
  phone.cancel = false;
  await phone.plugin.run(true);
  assert.equal(phone.file.path, path, phone.plugin.summary);
  await pc.app.vault.modifyBinary(pc.file, new Uint8Array([3, 4]).buffer);
  pc.cancel = true;
  await pc.plugin.run(true);
  assert.deepEqual(pc.preview, ['up'], pc.plugin.summary);
  assert.equal(writes.length, 3);
  await pc.plugin.run(false);
  assert.match(pc.plugin.summary, /↑1 ↓0/);
  assert.ok(!cloud.has(path));
  await phone.plugin.run(true);
  assert.deepEqual(phone.preview, ['down'], phone.plugin.summary);
  assert.deepEqual(phone.body, pc.body, phone.plugin.summary);
  const count = writes.length;
  for (const d of [phone, pc]) {
    await d.plugin.run(false);
    assert.match(d.plugin.summary, /↑0 ↓0/);
    d.plugin.unload();
  }
  assert.equal(writes.length, count);
});

test('忘记密码后已解锁电脑可重设，手机用新密码重新解锁并沿用原记录', async () => {
  const { plugin, app, password, objects, start, file, data } = await encryptedVault();
  await start(password);
  const before = { ...plugin.settings };
  const original = destination(before).scope;
  const phone = await harness(before, false, true);
  phone.app.ready();
  const keys = new Map();
  phone.app.secretStorage = { getSecret: k => keys.get(k), setSecret: (k, v) => keys.set(k, v) };
  phone.plugin.client = (s = phone.plugin.settings) => plugin.client(s);
  const unlock = password => phone.plugin.configure({ ...phone.plugin.settings }, plugin.secrets(), { enabled: true, password });
  await unlock(password);
  Object.assign(file, { path: '本地.md', stat: { size: data.byteLength, mtime: 1, ctime: 1 } });
  app.vault.getFiles = () => [file];
  app.indexes = new Map();
  phone.app.indexes = new Map();
  const actions = [];
  app.preview = phone.app.preview = (_, rows) => { actions.push(rows.map(r => r.action).join()); return {}; };
  await plugin.run(true);
  const files = [...objects].filter(([k]) => k !== headerKey);
  const next = '新密码 new passphrase 2027';
  await plugin.resetPassword(next, next);
  assert.notEqual(plugin.settings.encryptionId, before.encryptionId);
  assert.equal(destination(plugin.settings).scope, original);
  assert.equal(plugin.pluginSelection().ids[0], 'keep');
  assert.ok(!JSON.stringify(app.loadLocalStorage('vault-s3-sync-settings')).includes(next));
  await phone.plugin.run(true);
  assert.match(phone.plugin.summary, /加密信息/);
  await assert.rejects(unlock(password), /密码错误/);
  await unlock(next);
  assert.equal(destination(phone.plugin.settings).scope, original);
  assert.equal(phone.plugin.settings.encryptionId, plugin.settings.encryptionId);
  phone.app.vault.getFiles = () => phone.file.path ? [phone.file] : [];
  await phone.plugin.run(true);
  assert.equal(phone.file.path, file.path);
  await plugin.run(true);
  assert.deepEqual(actions, ['up', 'down', 'same']);
  for (const [key, value] of files) assert.equal(objects.get(key), value);
  plugin.unload();
  phone.plugin.unload();
});

test('改密后本机设置写入失败可恢复，新设备加入同一空间并能再次改密', async () => {
  const { plugin, app, start, password } = await encryptedVault();
  await start(password);
  const scope = destination(plugin.settings).scope;
  const save = app.saveLocalStorage;
  app.saveLocalStorage = () => { throw Error('写入失败'); };
  const next = '第二个独立的加密密码 2027';
  await assert.rejects(plugin.resetPassword(next, next), /云端密码已重设/);
  assert.equal(plugin.busy, false);
  app.saveLocalStorage = save;
  await plugin.configure({ ...plugin.settings }, plugin.secrets(), { enabled: true, password: next });
  assert.equal(destination(plugin.settings).scope, scope);
  const fresh = await harness({}, false, true);
  const keys = new Map();
  fresh.app.secretStorage = { getSecret: k => keys.get(k), setSecret: (k, v) => keys.set(k, v) };
  fresh.plugin.client = (s = fresh.plugin.settings) => plugin.client(s);
  fresh.app.ready();
  assert.equal(fresh.plugin.hasUnlockKey(), false);
  await fresh.plugin.configure({ ...fresh.plugin.settings }, plugin.secrets(), { enabled: true, password: next });
  assert.equal(fresh.plugin.hasUnlockKey(), true);
  assert.equal(destination(fresh.plugin.settings).scope, scope);
  await fresh.plugin.resetPassword(next + '!', next + '!');
  assert.equal(destination(fresh.plugin.settings).scope, scope);
  await plugin.configure({ ...plugin.settings }, plugin.secrets(), { enabled: true, password: next + '!' });
  assert.equal(fresh.plugin.settings.encryptionId, plugin.settings.encryptionId);
  plugin.unload();
  fresh.plugin.unload();
});

test('旧加密库首次打开回显原勾选，不自动开启或覆盖主动清空的选择', async () => {
  const { app, plugin } = await harness({}, false, true);
  app.ready();
  const original = destination(plugin.settings).scope;
  saveSelection(app, original, { enabled: true, ids: ['demo'] });
  saveConfigSelection(app, original, { enabled: true, ids: ['editor'] });
  plugin.settings.encryptionId = 'a'.repeat(64);
  const scope = destination(plugin.settings).scope;
  for (const [read, save, id] of [[readSelection, saveSelection, 'demo'], [readConfigSelection, saveConfigSelection, 'editor']]) {
    assert.deepEqual(plugin.pickerSelection(read, scope).ids, [id]);
    assert.equal(plugin.pickerSelection(read, scope).enabled, false);
    assert.deepEqual(read(app, scope).ids, []);
    save(app, scope, { enabled: true, ids: [] });
    assert.deepEqual(plugin.pickerSelection(read, scope), { enabled: true, ids: [] });
  }
  plugin.unload();
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '电脑分享插件，手机无同步记录时独立批量清理，电脑保留文件且不回传', async () => {
  const { pc, phone, cloud, writes, raw, storage, encryptionId } = await pairedDevices(encrypted);
  const names = ['first', 'second', 'keep'];
  for (const d of [pc, phone]) {
    const { app, plugin } = d;
    app.secretStorage = storage;
    app.indexes = new Map();
    plugin.settings.encryptionId = encryptionId;
    const target = destination(plugin.settings);
    plugin.client = () => ({ ...raw, ...target });
    plugin.local.configDir = '.custom';
    const files = d.files = new Map(), dirs = new Set(['.custom/plugins']);
    app.vault.adapter = {
      exists: key => files.has(key) || dirs.has(key), mkdir: key => dirs.add(key),
      list: () => ({ folders: [...dirs].filter(p => p.startsWith('.custom/plugins/')) }),
      stat: key => files.has(key) && { type: 'file', size: files.get(key).length },
      read: key => files.get(key), write: (key, value) => files.set(key, value)
    };
    for (const id of d === pc ? names : ['keep']) {
      const dir = '.custom/plugins/' + id;
      dirs.add(dir);
      files.set(dir + '/main.js', '// ' + id);
      files.set(dir + '/manifest.json', JSON.stringify({ id, name: id, version: '1' }));
    }
    if (d === pc) saveSelection(app, target.scope, { enabled: true, ids: names });
    app.preview = () => ({});
    app.ready();
  }
  await pc.plugin.run(true);
  const before = cloud.size, uploads = writes.length;
  const open = async () => {
    await phone.plugin.pickPlugins();
    const picker = phone.plugin.browserPage;
    assert.deepEqual(Array.from(picker.catalog.cleanup, r => r.id), ['first', 'second']);
    const click = label => picker.contentEl.children.flatMap(c => c.fields || []).find(f => f.text === label).click();
    click('选择清理');
    click('全选匹配项');
    click('核对所选（2）');
    return { picker, click };
  };
  (await open()).picker.close();
  assert.equal(cloud.size, before);
  const { click } = await open();
  await click('确认清理 2 个');
  assert.equal(cloud.size, before - 2, phone.app.notices.join(' '));
  assert.equal(phone.plugin.pluginSelection().enabled, false);
  assert.equal(phone.plugin.pluginSelection().ids.length, 0);
  assert.equal([...phone.files.keys()].filter(k => k.includes('yunjian-plugin-backups/')).length, 4);
  assert.equal(phone.files.get('.custom/plugins/keep/main.js'), '// keep');
  await pc.plugin.run(false);
  assert.equal(writes.length, uploads);
  assert.equal(pc.files.get('.custom/plugins/first/main.js'), '// first');
  await phone.plugin.pickPlugins();
  assert.equal(phone.plugin.browserPage.catalog.cleanup.length, 0);
  assert.equal(phone.plugin.browserPage.catalog.cloudCount, 1);
  pc.plugin.unload();
  phone.plugin.unload();
});

test('普通预览沿用12小时检查时间，重建会话不延后，完整检查立即重算', async () => {
  const { plugin, app, file, data } = await harness({}, true, true);
  app.ready();
  const path = '笔记.md', etag = '"v1"', key = 'vault-s3-sync-full-check-test';
  Object.assign(file, { path, stat: { size: 2, mtime: 100, ctime: 50 } });
  app.baseline = [[path, { hash: await sha256(data), etag }]];
  app.vault.getFiles = () => [file];
  let reads = 0;
  app.vault.readBinary = () => { reads++; return data; };
  app.preview = () => null;
  plugin.client = () => ({ scope: 'test', list: () => new Map([[path, { size: 2, etag }]]), put: assert.fail });
  const preview = plugin.commands.get('preview-sync');
  await preview();
  const prior = Date.now() - 11 * 3600000;
  app.saveLocalStorage(key, prior);
  await preview();
  assert.equal(reads, 1);
  assert.equal(app.loadLocalStorage(key), prior);
  plugin.scan.reset();
  app.saveLocalStorage(key, prior - 3600000);
  await preview();
  assert.equal(reads, 2);
  assert.ok(app.loadLocalStorage(key) > prior);
  await preview();
  assert.equal(reads, 2);
  await plugin.commands.get('full-preview-sync')();
  assert.equal(reads, 3);
  plugin.unload();
});

test('连续输入即使尚未保存也重置空闲倒计时，移动后仍只同步一次', async () => {
  const { plugin, app, file, emit, fire, calls, timers } = await harness({ idleSeconds: 10, excludedFolders: '忽略/' });
  app.ready();
  file.path = '新建.md';
  emit('create', file);
  const edit = file => emit('editor-change', {}, { file });
  for (let i = 0; i < 3; i++) {
    if (i === 1) app.vault.rename(file, '目录/新建.md');
    const previous = plugin.scheduler.trigger;
    edit(file);
    assert.notEqual(plugin.scheduler.trigger, previous);
    assert.deepEqual([...timers.values()], [10000]);
    assert.equal(calls.length, 0);
  }
  const current = plugin.scheduler.trigger;
  edit(null);
  edit({ path: '忽略/a.md' });
  plugin.local.writing.add(file.path);
  edit(file);
  plugin.local.writing.clear();
  assert.equal(plugin.scheduler.trigger, current);
  emit('modify', file);
  assert.notEqual(plugin.scheduler.trigger, current);
  await fire(10000);
  assert.deepEqual(calls, ['list']);
  plugin.saveOption('idleSeconds', 0);
  edit(file);
  assert.equal(timers.size, 0);
  plugin.unload();
});
