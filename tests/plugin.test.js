import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { sha256 } from '../src/s3.js';
import { SyncProgress, SyncCancelled } from '../src/progress.js';

// Run the plugin, scheduler and vault adapter together, without touching disk or S3.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/plugin.js', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'node',
  external: ['obsidian', './s3.js', './state.js', './ui.js', './progress.js']
});

async function harness(settings, ready = true) {
  const events = new Map(), timers = new Map(), calls = [], document = { hidden: false };
  const window = { setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn) };
  const on = (name, fn) => { events.set(name, fn); return () => events.delete(name); };
  const emit = (name, ...args) => events.get(name)(...args);
  const fire = async ms => {
    for (const [fn, delay] of [...timers]) if (delay === ms) { timers.delete(fn); fn(); }
    await settle();
  };
  class Plugin {
    cleanup = [];
    registerEvent(off) { this.cleanup.push(off); }
    registerDomEvent(target, name, fn) { this.registerEvent(on(name, fn)); }
    unload() { this.onunload(); this.cleanup.forEach(off => off()); }
    addRibbonIcon() {} addCommand() {} addSettingTab() {}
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
    vault, workspace: { on, onLayoutReady(fn) { app.ready = fn; } }, secretStorage: { getSecret: () => 'test' },
    loadLocalStorage: k => store.get(k), saveLocalStorage: (k, v) => store.set(k, v)
  };
  const deps = {
    obsidian: { Plugin, normalizePath: path => path, TFile, TFolder: class {}, Platform: {}, Notice: class {} },
    './s3.js': { sha256, S3: class { scope = 'test'; list() { calls.push('list'); return new Map(); } } },
    './state.js': { openIndex: () => ({ load: () => new Map(), loadDigests: () => new Map(), saveDigests() {}, save() {}, close() {} }) },
    './ui.js': { SyncSettings: class {}, preview: () => new Promise(resolve => { app.confirm = resolve; }) },
    './progress.js': { SyncCancelled, ProgressPanel: class { job = new SyncProgress(() => {}); hide() {} } }
  };
  const module = {};
  runInNewContext(outputFiles[0].text, { module, require: id => deps[id], crypto, TextDecoder, window, document });
  const plugin = new module.exports.default();
  plugin.app = app;
  await plugin.onload();
  return { plugin, app, fire, emit, calls, timers, events, document, file, data };
}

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
  plugin.unload();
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

test('连续空检查合并，记录保存失败不改变同步结果', async () => {
  const { plugin, app } = await harness({});
  app.ready();
  await plugin.run(false);
  await plugin.run(false);
  assert.equal(app.loadLocalStorage('vault-s3-sync-activity-v1').length, 1);
  const save = app.saveLocalStorage;
  app.saveLocalStorage = (key, value) => {
    if (key.endsWith('activity-v1')) throw Error('quota');
    save(key, value);
  };
  await plugin.run(false);
  assert.equal(plugin.busy, false);
  assert.match(plugin.summary, /↑0 ↓0/);
});
