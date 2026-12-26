import test from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_PREFIX } from '../src/s3.js';
import { planSync, MIB } from '../src/sync.js';
import { applyPlugins, planPlugins, pluginCatalog, readSelection, saveSelection } from '../src/plugins.js';

const id = 'example', dir = 'config/plugins/', key = PLUGIN_PREFIX + id + '.json';
const noop = () => {};
function program(version, styles = true) {
  const files = { 'main.js': '// 程序 ' + version, 'manifest.json': JSON.stringify({ id, name: '示例', version }) };
  if (styles) files['styles.css'] = '/* ' + version + ' */';
  return files;
}
function device() {
  const storage = new Map(), files = new Map(), dirs = new Set(['config', 'config/plugins']), reads = [];
  const app = { loadLocalStorage: k => storage.get(k), saveLocalStorage: (k, v) => storage.set(k, structuredClone(v)) };
  const adapter = {
    exists: p => files.has(p) || dirs.has(p),
    mkdir: p => dirs.add(p),
    read(p) { reads.push(p); if (!files.has(p)) throw Error('不存在'); return files.get(p); },
    stat: p => files.has(p) ? { type: 'file', size: Buffer.byteLength(files.get(p)) } : null,
    list: p => ({ folders: [...dirs].filter(d => d.slice(0, d.lastIndexOf('/')) === p) }),
    write: (p, v) => files.set(p, v),
    rename(from, to) {
      assert.ok(!adapter.exists(to));
      if (dirs.has(from)) {
        dirs.add(to);
        for (const p of [...files.keys()]) if (p.startsWith(from + '/')) adapter.rename(p, to + p.slice(from.length));
        dirs.delete(from);
      } else {
        assert.ok(files.has(from), from);
        files.set(to, files.get(from));
        files.delete(from);
      }
    }
  };
  const local = { configDir: 'config', vault: { adapter } };
  const plugin = { app, local, settings: { uploadLimitMiB: 5, downloadLimitMiB: 5 } };
  const set = (data, name = id) => {
    dirs.add(dir + name);
    for (const [file, value] of Object.entries(data)) files.set(dir + name + '/' + file, value);
  };
  const select = (ids, enabled = true) => saveSelection(app, 'target', { enabled, ids });
  select([id]);
  return { plugin, app, local, adapter, files, reads, set, select };
}

function service() {
  const objects = new Map(), entries = new Map(), calls = [];
  let version = 0;
  const remote = {
    scope: 'target', verifyWrites() { calls.push('verify'); },
    list: () => new Map(entries),
    get(path, entry) {
      calls.push('get');
      if (entry.etag !== entries.get(path)?.etag) throw Error('云端已变化');
      return objects.get(path);
    },
    put(path, bytes, entry) {
      calls.push('put');
      if (entry?.etag !== entries.get(path)?.etag) throw Error('云端已变化');
      const etag = String(++version);
      entries.set(path, { etag, size: bytes.byteLength });
      objects.set(path, bytes);
      return etag;
    }
  };
  const publish = data => remote.put(key, new TextEncoder().encode(JSON.stringify(data)).buffer, entries.get(key));
  const plan = d => planPlugins(d.plugin, remote, entries, readSelection(d.app, 'target').ids, noop);
  const apply = (d, rows) => applyPlugins(d.plugin, remote, rows, noop, noop);
  return { remote, objects, entries, publish, plan, apply, calls };
}

test('手机未勾选插件也能保持启用，关闭时保留选择，保存失败可识别', () => {
  const d = device();
  d.local.mobile = true;
  d.select([]);
  assert.deepEqual(readSelection(d.app, 'target'), { enabled: true, ids: [] });
  d.select([id], false);
  assert.deepEqual(readSelection(d.app, 'target'), { enabled: false, ids: [id] });
  d.app.saveLocalStorage = () => {};
  assert.throws(() => d.select([id]), /保存/);
});

test('插件默认按数字版本和预发布顺序双向升级，版本相同或无法比较时保留两端', async () => {
  const d = device(), s = service();
  for (const [here, there, expected] of [
    ['1.0.9', '1.0.10', 'down'], ['2.0.0', '1.9.9', 'up'], ['1.10', '1.2', 'up'],
    ['1.0.0-rc.2', '1.0.0-rc.10', 'down'], ['1.0.0', '1.0.0-beta', 'up'],
    ['1.0.0+abc', '1.0.0+def', 'skip'], ['1.0', '1.0.0', 'skip'], ['dev', '1.0.0', 'skip'],
    ['1.0.0', '1.0.0', 'skip']
  ]) {
    d.set({ ...program(here), 'main.js': '本机' });
    s.publish(program(there));
    const [row] = await s.plan(d);
    assert.equal(row.choice, expected, here + ' vs ' + there);
  }
});

test('已选插件云端缺失时补传，另一台设备先上传新版时不能覆盖', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  await s.apply(d, await s.plan(d));
  s.entries.delete(key);
  s.objects.delete(key);
  const refill = await planPlugins(d.plugin, s.remote, s.entries, [id], noop, false);
  assert.equal(refill[0].choice, 'up');
  s.publish(program('2'));
  await assert.rejects(s.apply(d, refill), /云端已变化/);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(s.objects.get(key))), program('2'));
  assert.equal((await s.plan(d))[0].choice, 'down');
});

test('已同步后本机降级不回传，同版本仅本机发生变化也不自动覆盖', async () => {
  const d = device(), s = service();
  d.set(program('2'));
  await s.apply(d, await s.plan(d));
  d.set(program('1'));
  assert.equal((await s.plan(d))[0].choice, 'down');
  d.set({ ...program('2'), 'main.js': '// changed' });
  assert.equal((await s.plan(d))[0].choice, 'skip');
});

test('按目标保存插件选择，过滤路径穿越和云笺自身，云端独有插件可见，选择器只读清单', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  d.set({ 'manifest.json': '{"id":"yunjian-vault-sync","name":"云笺","version":"1"}' }, 'yunjian-vault-sync');
  d.select([id, id, '../secret', 'yunjian-vault-sync', 'YUNJIAN-VAULT-SYNC', 'x/y', 'bad.']);
  assert.deepEqual(readSelection(d.app, 'target'), { enabled: true, ids: [id] });
  assert.deepEqual(readSelection(d.app, 'other'), { enabled: false, ids: [] });
  for (const name of ['cloud-only', 'a/b', '../xx', 'yunjian-vault-sync']) s.entries.set(PLUGIN_PREFIX + name + '.json', {});
  const { items } = await pluginCatalog(d.local, s.remote, []);
  assert.deepEqual(items.map(i => i.id).sort(), ['cloud-only', id]);
  assert.deepEqual(d.reads, [dir + id + '/manifest.json']);
  assert.deepEqual(s.calls, []);
  const notes = await planSync({ files: () => new Map(), folders: () => [] }, s.remote, new Map());
  assert.deepEqual(notes, []);
});

test('跨设备上传及选择安装，默认不装，不读取设置和其他插件，已一致不重复下载', async () => {
  const a = device(), b = device(), s = service();
  a.set({ ...program('1'), 'data.json': 'secret', 'extra.js': 'unrelated' });
  a.set(program('2'), 'other');
  const upload = await s.plan(a);
  assert.equal(upload[0].choice, 'up');
  assert.deepEqual(await s.apply(a, upload), { up: 1, down: 0 });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(s.objects.get(key))), program('1'));
  assert.ok(!a.reads.some(p => /data.json|extra.js|other/.test(p)));
  const install = await s.plan(b);
  assert.equal(install[0].choice, 'skip');
  await s.apply(b, install);
  assert.equal(b.files.size, 0);
  install[0].choice = 'down';
  await s.apply(b, install);
  for (const [name, text] of Object.entries(program('1'))) assert.equal(b.files.get(dir + id + '/' + name), text);
  assert.equal(b.files.size, 3);
  s.calls.length = 0;
  assert.deepEqual(await s.plan(b), []);
  assert.deepEqual(s.calls, []);
  b.select([]);
  assert.deepEqual(await s.plan(b), []);
  assert.equal(s.objects.size, 1);
  assert.equal(b.files.size, 3);
});

test('预选云端新版，更新保留本机配置和备份，可撤销选择，写入失败还原旧版', async () => {
  const d = device(), s = service();
  d.set({ ...program('1'), 'data.json': 'local' });
  s.publish(program('2', false));
  const rows = await s.plan(d);
  assert.equal(rows[0].choice, 'down');
  d.select([id], false);
  await assert.rejects(s.apply(d, rows), /选择/);
  d.select([id]);
  const move = d.adapter.rename;
  d.adapter.rename = (from, to) => {
    if (from.endsWith('incoming/manifest.json')) throw Error('模拟磁盘写入失败');
    move(from, to);
  };
  await assert.rejects(s.apply(d, rows), /模拟磁盘/);
  for (const [name, text] of Object.entries(program('1'))) assert.equal(d.files.get(dir + id + '/' + name), text);
  d.adapter.rename = move;
  await s.apply(d, rows);
  assert.equal(d.files.get(dir + id + '/main.js'), '// 程序 2');
  assert.equal(d.files.get(dir + id + '/data.json'), 'local');
  assert.ok(!d.files.has(dir + id + '/styles.css'));
  assert.ok([...d.files].some(([p, v]) => p.startsWith('config/yunjian-plugin-backups/') && v === '// 程序 1'));
});

test('预览后本机、云端变化均中止，超限、桌面专用、清单不匹配或附加文件禁止安装', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  const rows = await s.plan(d);
  d.set(program('2'));
  await assert.rejects(s.apply(d, rows), /本机插件已变化/);
  s.publish(program('3'));
  const update = await s.plan(d);
  update[0].choice = 'down';
  s.publish(program('4'));
  await assert.rejects(s.apply(d, update), /云端已变化/);
  d.local.mobile = true;
  for (const invalid of [{ 'data.json': 'secret' }, { '../main.js': 'unsafe' },
      { 'manifest.json': '{"id":"other","name":"x","version":"3"}' },
      { 'manifest.json': '{"id":"example","name":"x","version":"3","isDesktopOnly":true}' }]) {
    s.publish({ ...program('3'), ...invalid });
    const [row] = await s.plan(d);
    assert.ok(!row.down && !row.up && row.choice === 'skip');
  }
  s.entries.set(key, { size: 6 * MIB, etag: 'large' });
  s.calls.length = 0;
  assert.match((await s.plan(d))[0].reason, /下载上限/);
  assert.deepEqual(s.calls, []);
  assert.equal(d.files.get(dir + id + '/main.js'), '// 程序 2');
});

test('覆盖云端前备份原包，若备份失败或云端已变化则拒绝覆盖', async () => {
  const d = device(), s = service();
  d.set(program('2'));
  s.publish(program('1'));
  const rows = await s.plan(d);
  rows[0].choice = 'up';
  const write = d.adapter.write;
  d.adapter.write = () => { throw Error('无法写入备份'); };
  await assert.rejects(s.apply(d, rows), /无法写入备份/);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(s.objects.get(key))), program('1'));
  d.adapter.write = write;
  await s.apply(d, rows);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(s.objects.get(key))), program('2'));
  assert.ok([...d.files].some(([p, v]) => p.startsWith('config/yunjian-plugin-backups/') && v === '// 程序 1'));
  d.set(program('3'));
  const update = await s.plan(d);
  assert.equal(update[0].choice, 'up');
  s.publish(program('4'));
  await assert.rejects(s.apply(d, update), /云端已变化/);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(s.objects.get(key))), program('4'));
});

test('手机可从旧版包尾读取未安装插件的名称，目录读取失败不影响云端发现', async () => {
  const d = device(), s = service();
  d.local.mobile = true;
  d.set(program('1'), 'another');
  d.adapter.list = () => { throw Error('不能列出本机目录'); };
  const files = program('1.0.2', false);
  files['main.js'] = '中文'.repeat(5000);
  s.publish(files);
  s.remote.pluginTail = async k => s.objects.get(k).slice(-8192);
  const catalog = await pluginCatalog(d.local, s.remote, [], 3);
  assert.equal(catalog.cloudCount, 1);
  assert.equal(catalog.prefix, '/');
  assert.match(catalog.warning, /本机列表/);
  assert.deepEqual(catalog.items[0], { id, cloud: true, name: '示例', cloudVersion: '1.0.2', desktop: false });
  assert.deepEqual(d.reads, []);
  assert.equal(d.files.size, 3);
  assert.deepEqual(s.calls, ['put']);
});

test('云端未安装排在本机插件前，超限、读取失败或 ID 不匹配时仍可按原 ID 查找', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  s.publish(program('1'));
  for (const name of ['unreadable','mismatch','large']) {
    s.entries.set(PLUGIN_PREFIX + name + '.json', { size: name === 'large' ? 6 * MIB : 200, etag: 'a' });
  }
  const reads = [];
  s.remote.pluginTail = async path => {
    reads.push(path);
    if (path.includes('unreadable')) throw Error('Range not supported');
    return s.objects.get(key);
  };
  const result = await pluginCatalog(d.local, s.remote, [], 3);
  assert.deepEqual(result.items.map(item => item.id), ['large','mismatch','unreadable',id]);
  assert.ok(result.items.slice(0,3).every(item => !item.name && item.cloud));
  assert.equal(reads.length, 3);
  assert.equal(result.items.at(-1).cloudVersion, '1');
  assert.ok(!reads.some(path => path.includes('large')));
});

test('已安装插件显示双方版本，云端元数据按目标和版本复用，手机提示不兼容', async () => {
  const d = device(), s = service();
  d.local.mobile = true;
  d.set(program('1'));
  s.publish(program('2'));
  let requests = 0;
  s.remote.pluginTail = path => { requests++; return s.objects.get(path); };
  const read = async () => (await pluginCatalog(d.local, s.remote, [], 3, d.app)).items[0];
  assert.equal((await read()).version, '1');
  assert.equal((await read()).cloudVersion, '2');
  assert.equal(requests, 1);
  s.publish({ ...program('3'), 'manifest.json': '{"id":"example","name":"示例","version":"3","isDesktopOnly":true}' });
  assert.equal((await read()).cloudVersion, '3');
  assert.match((await read()).blocked, /桌面/);
  assert.equal(requests, 2);
  s.remote.scope = 'another';
  await read();
  assert.equal(requests, 3);
});

test('不论仅云端变动还是双方均有变动，都默认采用高版本', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  await s.apply(d, await s.plan(d));
  s.publish(program('2'));
  const [update] = await s.plan(d);
  assert.equal(update.choice, 'down');
  d.set(program('3'));
  const [conflict] = await s.plan(d);
  assert.equal(conflict.choice, 'up');
});

test('预览后只复核云端版本即可安装，发生并发更新时拒绝使用预览缓存', async () => {
  const d = device(), s = service();
  s.remote.assertVersion = (k, entry) => {
    s.calls.push('head');
    if (s.entries.get(k)?.etag !== entry.etag) throw Error('云端已变化');
  };
  s.publish(program('1'));
  const rows = await s.plan(d);
  rows[0].choice = 'down';
  await s.apply(d, rows);
  assert.deepEqual(s.calls, ['put', 'get', 'head']);
  s.publish(program('2'));
  const update = await s.plan(d);
  update[0].choice = 'down';
  s.publish(program('3'));
  await assert.rejects(s.apply(d, update), /云端已变化/);
  assert.equal(d.files.get(dir + id + '/main.js'), '// 程序 1');
});
