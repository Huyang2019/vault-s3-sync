import test from 'node:test';
import assert from 'node:assert/strict';
import { planConfig, applyConfig, readConfigSelection, saveConfigSelection, configCatalog } from '../src/config-sync.js';
import { CONFIG_PREFIX } from '../src/config-schema.js';

const noop = () => {};
function fixture(ids = ['editor']) {
  const store = new Map(), files = new Map(), cloud = new Map(), entries = new Map();
  const app = { loadLocalStorage: key => store.get(key), saveLocalStorage: (key, value) => store.set(key, value) };
  const adapter = {
    stat: key => files.has(key) && { type: 'file', size: files.get(key).length },
    exists: key => files.has(key), read: key => files.get(key),
    write: (key, text) => files.set(key, text), mkdir: noop,
    process: (key, fn) => files.set(key, fn(files.get(key)))
  };
  const local = { configDir: '.custom', vault: { adapter } };
  const plugin = { app, local, settings: { uploadLimitMiB: 1, downloadLimitMiB: 1 } };
  let version = 0;
  const remote = {
    scope: 'test', verifyWrites: noop,
    assertVersion(key, entry) { if (entries.get(key)?.etag !== entry?.etag) throw Error('版本变化'); },
    get(key, entry) { this.assertVersion(key, entry); return cloud.get(key); },
    put(key, bytes, entry) {
      this.assertVersion(key, entry);
      const etag = String(++version);
      cloud.set(key, bytes);
      entries.set(key, { etag, size: bytes.byteLength });
      return etag;
    }
  };
  const set = (path, data) => files.set('.custom/' + path, JSON.stringify(data));
  const put = (id, data) => {
    const path = CONFIG_PREFIX + id + '.json';
    remote.put(path, new TextEncoder().encode(JSON.stringify(data)).buffer, entries.get(path));
  };
  const select = ids => saveConfigSelection(app, 'test', { enabled: true, ids });
  select(ids);
  return { app, plugin, adapter, files, cloud, entries, set, put, select, remote,
    plan: (manual = true) => planConfig(plugin, remote, entries, noop, manual),
    apply: rows => applyConfig(plugin, remote, rows, noop, noop) };
}

test('设置仅处理勾选的类别和合法的第三方插件，默认关闭，目标独立，空文件不上传', async () => {
  const f = fixture(['editor', 'editor', 'workspace', 'plugin:../fake', 'plugin:yunjian-vault-sync', 'plugin:VAULT-S3-SYNC', 'sync']);
  assert.deepEqual(readConfigSelection(f.app, 'other'), { enabled: false, ids: [] });
  assert.deepEqual(readConfigSelection(f.app, 'test'), { enabled: true, ids: ['editor'] });
  f.set('app.json', { promptDelete: false, unknown: '电脑', showInlineTitle: true });
  f.put('links', { promptDelete: true });
  f.put('../app', { bogus: true });
  assert.deepEqual(await f.plan(), []);
  f.select([]);
  assert.deepEqual(await f.plan(), []);
  f.adapter.exists = () => true;
  f.adapter.list = () => { throw Error(); };
  assert.match((await configCatalog(f.plugin.local, [])).warning, /权限/);
});

test('不同的 app.json 分组仅写入白名单字段，预览后非本组修改保留，同组修改中止', async () => {
  const f = fixture();
  f.put('editor', { showLineNumber: true });
  f.set('app.json', { showInlineTitle: false });
  const rows = await f.plan();
  f.set('app.json', { showInlineTitle: false, promptDelete: true });
  await f.apply(rows);
  assert.deepEqual(JSON.parse(f.files.get('.custom/app.json')), { showInlineTitle: false, promptDelete: true, showLineNumber: true });
  f.put('editor', { showLineNumber: false });
  const next = await f.plan();
  assert.equal(next[0].choice, 'down');
  f.set('app.json', { showLineNumber: true, tabSize: 2 });
  await assert.rejects(f.apply(next), /变化/);
  assert.equal(JSON.parse(f.files.get('.custom/app.json')).tabSize, 2);
  const [conflict] = await f.plan();
  assert.equal(conflict.choice, 'skip');
  conflict.choice = 'up';
  f.put('editor', { tabSize: 6 });
  await assert.rejects(f.apply([conflict]), /版本变化/);
  f.select(['links']);
  await assert.rejects(f.apply([conflict]), /变化/);
});

test('设置写入期间的并发修改、备份校验失败和云端超限均保留原件', async () => {
  const f = fixture();
  f.set('app.json', { showLineNumber: false });
  f.put('editor', { showLineNumber: true });
  const [row] = await f.plan();
  row.choice = 'down';
  const original = f.adapter.write;
  f.adapter.write = noop;
  await assert.rejects(f.apply([row]), /备份校验/);
  f.adapter.write = original;
  f.adapter.process = (key, fn) => {
    f.set('app.json', { tabSize: 3 });
    fn(f.files.get(key));
  };
  await assert.rejects(f.apply([row]), /变化/);
  assert.deepEqual(JSON.parse(f.files.get('.custom/app.json')), { tabSize: 3 });
  f.entries.get(CONFIG_PREFIX + 'editor.json').size = 2 ** 21;
  f.remote.get = assert.fail;
  assert.match((await f.plan())[0].reason, /上限/);
});

test('异常 JSON、跨类别字段、保留快捷键和不合法的类型均不可下载', async () => {
  const f = fixture();
  for (const value of [[], { showLineNumber: 'no' }, { showLineNumber: false, promptDelete: true }, { showRibbon: true },
    JSON.parse('{"__proto__":{"secret":1}}')]) {
    f.put('editor', value);
    const [row] = await f.plan();
    assert.match(row.reason, /格式异常/);
    assert.equal(row.down, undefined);
    await assert.rejects(f.apply([{ ...row, choice: 'down' }]), /变化/);
  }
  f.files.set('.custom/app.json', 'secret data, malformed');
  const [bad] = await f.plan();
  assert.doesNotMatch(bad.reason, /secret/);
  f.select(['hotkeys']);
  f.put('hotkeys', { 'yunjian-vault-sync:sync-settings': [] });
  assert.match((await f.plan())[0].reason, /格式异常/);
  assert.equal(f.files.size, 1);
});

test('第三方插件设置逐一勾选，检查嵌套凭据，本机与云端均不可用敏感内容覆盖另一端', async () => {
  const f = fixture(['plugin:demo']);
  f.set('plugins/demo/manifest.json', { id: 'demo', name: '示例', version: '1' });
  for (const value of [{ auth: 'hush' }, { sub: [{ api_key: 'hush' }] }, { sessionToken: 'hush' },
    { Password: 'hush' }, { address: 'https://user:hush@example.org/' }]) {
    f.set('plugins/demo/data.json', value);
    const [row] = await f.plan();
    assert.match(row.reason, /凭据/);
    assert.doesNotMatch(row.reason, /hush/);
    assert.equal(row.up, undefined);
    await f.apply([row]);
    assert.equal(f.cloud.size, 0);
  }
  f.set('plugins/demo/data.json', { defaultTitle: '本机' });
  f.put('plugin-demo', { accessKeyId: 'hush' });
  const [bad] = await f.plan();
  assert.match(bad.reason, /凭据/);
  assert.equal(bad.down, undefined);
  f.plugin.local.mobile = true;
  f.set('plugins/demo/manifest.json', { id: 'demo', name: '示例', version: '1', isDesktopOnly: true });
  assert.match((await f.plan())[0].reason, /不可用/);
});

test('设置初次自动同步待确认，已同步文件消失不传播删除，JSON 键顺序不会触发重传', async () => {
  const f = fixture();
  f.set('app.json', { tabSize: 2, showLineNumber: false });
  assert.equal((await f.plan(false))[0].choice, 'skip');
  await f.apply(await f.plan());
  f.set('app.json', { showLineNumber: false, tabSize: 2 });
  assert.deepEqual(await f.plan(false), []);
  f.files.delete('.custom/app.json');
  const [missing] = await f.plan(false);
  assert.equal(missing.choice, 'skip');
  assert.equal(missing.up, false);
  await f.apply([missing]);
  assert.equal(f.cloud.size, 1);
  assert.equal(f.files.size, 0);
});

test('常用字段在手动预览中展示中文差异，目录和插件自由文本值不显示', async () => {
  const f = fixture(['links', 'editor']);
  f.set('app.json', { showLineNumber: true, attachmentFolderPath: '本机私人路径' });
  f.put('editor', { showLineNumber: false });
  f.put('links', { attachmentFolderPath: '云端私人路径' });
  const [editor, links] = await f.plan();
  assert.match(editor.reason, /显示行号（本机开，云端关）/);
  assert.match(links.reason, /附件目录/);
  assert.doesNotMatch(links.reason, /私人路径/);
});

test('CSS 单独选择，拒绝越界路径、同名冲突和异常内容', async () => {
  const f = fixture(['appearance']);
  const key = name => 'css-' + Buffer.from(name).toString('hex');
  f.put(key('../outside.css'), { css: 'x', enabled: true });
  f.put(key('test.css'), { css: 'a', enabled: true });
  f.put(key('bad.css'), { css: 12, enabled: true });
  f.files.set('.custom/snippets/Test.css', 'b');
  f.adapter.exists = path => path === '.custom/snippets' || f.files.has(path);
  f.adapter.list = () => ({ files: ['.custom/snippets/Test.css'] });
  assert.deepEqual(await f.plan(), []);
  f.select(['snippets']);
  const rows = await f.plan();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.choice === 'skip' && !r.up && !r.down));
  assert.match(rows[0].reason, /冲突/);
  assert.equal((await f.apply(rows)).skipped, 3);
  assert.equal(f.files.size, 1);
});

test('CSS 仅切换启用状态保留片段原文、主题和其他启用项', async () => {
  const f = fixture(['snippets', 'appearance']);
  f.put('css-' + Buffer.from('test.css').toString('hex'), { css: 'a', enabled: true });
  f.files.set('.custom/snippets/test.css', 'a');
  f.set('appearance.json', { theme: 'dark', enabledCssSnippets: ['other'] });
  const rows = await f.plan();
  const row = rows.find(r => r.snippet);
  assert.equal(row.choice, 'skip');
  const process = f.adapter.process;
  f.adapter.process = (path, fn) => {
    assert.equal(path, '.custom/appearance.json');
    process(path, fn);
  };
  row.choice = 'down';
  await f.apply([row]);
  assert.deepEqual(JSON.parse(f.files.get('.custom/appearance.json')), { theme: 'dark', enabledCssSnippets: ['other', 'test'] });
  assert.deepEqual((await f.plan()).map(r => r.id), ['appearance']);
});
