import test from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_PREFIX } from '../src/s3.js';
import { planSync, MIB } from '../src/sync.js';
import { cleanPluginBackups, applyPlugins, planPlugins, pluginCatalog, readSelection, saveSelection, recoverPluginInstall } from '../src/plugins.js';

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
  return { plugin, app, local, adapter, files, dirs, storage, reads, set, select };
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

test('已同步插件云端缺失时仅手动补传，另一台设备先上传新版时不能覆盖', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  await s.apply(d, await s.plan(d));
  s.entries.delete(key);
  s.objects.delete(key);
  const refill = await planPlugins(d.plugin, s.remote, s.entries, [id], noop, false);
  assert.equal(refill[0].choice, 'skip');
  assert.ok(refill[0].up);
  refill[0].choice = 'up';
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
  assert.deepEqual(await s.apply(a, upload), { up: 1, down: 0, removed: 0 });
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

async function interruptedUpdates(before, after) {
  const d = device(), s = service(), snapshots = [];
  d.set({ ...before, 'data.json': '本机设置' });
  s.publish(after);
  const rows = await s.plan(d);
  rows[0].choice = 'down';
  const move = d.adapter.rename;
  d.adapter.rename = (from, to) => {
    move(from, to);
    // Simulate abrupt termination, without executing the error handler.
    const restart = device();
    for (const p of d.dirs) restart.dirs.add(p);
    for (const [p, v] of d.files) restart.files.set(p, v);
    for (const [k, v] of d.storage) restart.storage.set(k, structuredClone(v));
    snapshots.push(restart);
  };
  await s.apply(d, rows);
  return { snapshots, s };
}

test('覆盖安装在任一步中断，重启后恢复完整插件，同版本仍需手动选择', async () => {
  for (const [oldStyle, newStyle] of [[true, true], [true, false], [false, true], [false, false]]) {
    for (const upgrade of [true, false]) {
      const before = program('1', oldStyle);
      const after = { ...program('2', newStyle) };
      if (!upgrade) after['manifest.json'] = before['manifest.json'];
      const { snapshots, s } = await interruptedUpdates(before, after);
      assert.equal(snapshots.length, 4 + Number(oldStyle) + Number(newStyle));
      for (const [step, restart] of snapshots.entries()) {
        const done = step === snapshots.length - 1;
        const expected = done ? after : before;
        const rows = await planPlugins(restart.plugin, s.remote, s.entries, [id], noop, false);
        for (const name of ['main.js', 'styles.css', 'manifest.json']) {
          assert.equal(restart.files.get(dir + id + '/' + name), expected[name], '第 ' + (step + 1) + ' 次移动后 ' + name);
        }
        assert.equal(restart.files.get(dir + id + '/data.json'), '本机设置');
        assert.equal(rows[0]?.choice, done ? undefined : upgrade ? 'down' : 'skip');
        const manual = await s.plan(restart);
        if (!done) assert.equal(manual[0].down, true);
        assert.ok(!restart.reads.some(p => p.endsWith('/data.json')));
      }
    }
  }
});

test('覆盖安装中断后本机或暂存稿被改动，禁止回滚或继续覆盖', async () => {
  const { snapshots, s } = await interruptedUpdates(program('1'), program('2'));
  for (const [index, suffix] of [[1, 'plugins/example/main.js'], [2, 'incoming/manifest.json'], [3, '/main.js']]) {
    const restart = snapshots[index];
    const path = [...restart.files.keys()].find(p => p.endsWith(suffix) && (index !== 3 || p.includes('backups')));
    assert.ok(path);
    restart.files.set(path, '外部修改');
    const before = new Map(restart.files);
    const [row] = await s.plan(restart);
    assert.equal(row.choice, 'skip');
    assert.ok(!row.up && !row.down);
    assert.match(row.reason, /未完成|变化|校验/);
    assert.deepEqual(restart.files, before);
  }
});

test('一个插件异常待处理时，另一个所选插件仍可安全更新', async () => {
  const { snapshots, s } = await interruptedUpdates(program('1'), program('2'));
  const d = snapshots[1], other = 'other';
  d.files.set(dir + id + '/main.js', '用户改动');
  const pack = version => ({ ...program(version), 'manifest.json': JSON.stringify({ id: other, name: other, version }) });
  d.set(pack('1'), other);
  d.select([id, other]);
  s.remote.put(PLUGIN_PREFIX + other + '.json', new TextEncoder().encode(JSON.stringify(pack('2'))).buffer);
  const rows = await s.plan(d);
  assert.deepEqual(rows.map(row => row.choice), ['skip', 'down']);
  assert.equal((await s.apply(d, rows)).down, 1);
  assert.equal(d.files.get(dir + other + '/main.js'), pack('2')['main.js']);
  assert.equal(d.files.get(dir + id + '/main.js'), '用户改动');
  assert.match((await s.plan(d))[0].reason, /未完成/);
});

test('安装记录写入失败时不移动原件，恢复再次中断可续，错误路径和链接不进入恢复', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  s.publish(program('2'));
  const rows = await s.plan(d);
  d.app.saveLocalStorage = noop;
  d.adapter.rename = assert.fail;
  await assert.rejects(s.apply(d, rows), /安装记录/);
  const { snapshots } = await interruptedUpdates(program('1'), program('2'));
  const restart = snapshots[4], move = restart.adapter.rename;
  let n = 0;
  restart.adapter.rename = (from, to) => {
    if (++n === 2) throw Error('再次中断');
    move(from, to);
  };
  await assert.rejects(recoverPluginInstall(restart.plugin), /再次中断/);
  assert.equal(await recoverPluginInstall(restart.plugin), id);
  assert.equal(await recoverPluginInstall(restart.plugin), undefined);
  for (const [name, value] of Object.entries(program('1'))) assert.equal(restart.files.get(dir + id + '/' + name), value);
  const invalid = snapshots[0];
  const marker = [...invalid.storage.values()].flat().find(v => v?.backup);
  marker.backup += '/../elsewhere';
  await assert.rejects(recoverPluginInstall(invalid.plugin), /记录无效/);
  assert.equal(invalid.reads.length, 0);
  const linked = snapshots[1];
  linked.adapter.getFullPath = path => path;
  linked.local.fs = { promises: { lstat: path => ({ isSymbolicLink: () => path.endsWith('/incoming') }) } };
  await assert.rejects(recoverPluginInstall(linked.plugin), /符号链接/);
  assert.equal(linked.reads.length, 0);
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

test('卸载后仅清理未变化的备份，重新安装、版本改变和新设备均受保护', async () => {
  const d = device(), s = service();
  d.set(program('1'));
  await s.apply(d, await s.plan(d));
  d.dirs.delete(dir + id);
  assert.equal((await s.plan(device()))[0].choice, 'skip');
  const rows = await s.plan(d);
  assert.equal(rows[0].choice, 'deleteRemote');
  const apply = () => applyPlugins(d.plugin, s.remote, rows, noop, noop, true);
  d.set(program('1'));
  await assert.rejects(apply(), /本机插件已变化/);
  d.dirs.delete(dir + id);
  s.publish(program('2'));
  await assert.rejects(apply(), /云端已变化/);
  assert.equal((await s.plan(d))[0].choice, 'skip');
});

test('清理排除不完整的安装、超限包与读取异常，云端变更、备份失败、临时重装均不删除', async () => {
  const d = device(), s = service();
  s.publish(program('1'));
  const list = async (max = 5) => (await pluginCatalog(d.local, s.remote, [], max, d.app)).cleanup;
  assert.ok((await list(0))[0].blocked);
  d.dirs.add(dir + id);
  assert.deepEqual(await list(), []);
  d.dirs.delete(dir + id);
  const rows = await list();
  s.remote.assertPlain = noop;
  s.remote.remove = async (path, entry, check) => {
    d.set(program('1'));
    await check();
    assert.fail('重装后不应继续删除');
  };
  const clean = () => cleanPluginBackups(d.plugin, s.remote, rows, noop, noop);
  const write = d.adapter.write;
  d.adapter.write = () => { throw Error('空间不足'); };
  await assert.rejects(clean(), /空间不足/);
  d.adapter.write = write;
  await assert.rejects(clean(), /安装状态/);
  d.dirs.delete(dir + id);
  s.publish(program('2'));
  await assert.rejects(clean(), /云端已变化/);
  d.adapter.list = () => { throw Error('读取失败'); };
  assert.equal(await list(), undefined);
  assert.ok(s.objects.has(key));
});
