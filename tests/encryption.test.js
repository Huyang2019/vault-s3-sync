import { planConfig, applyConfig, saveConfigSelection } from '../src/config-sync.js';
import { CONFIG_PREFIX } from '../src/config-schema.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { openIndex } from '../src/state.js';
import { DOMParser } from '@xmldom/xmldom';
import { S3, sha256, destination, PLUGIN_PREFIX, ENCRYPTED_PREFIX, SWITCH_KEY, PLAIN_KEY } from '../src/s3.js';
import { openRemote, setupEncryption, resetPassword, originalId, headerKey, manifestKey, mixedKey, objects } from '../src/encryption.js';
import { hasLegacyPlaintext, planSwitch, runSwitch } from '../src/migration.js';
import { planSync, applyPlan } from '../src/sync.js';
import { ScanSession } from '../src/scan.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { prepareMerge, mergedText, commitNote } from '../src/merge.js';
import { restoreDeletedNote } from '../src/recycle.js';
import { pluginCatalog, cleanPluginBackups } from '../src/plugins.js';
import { ui } from './ui-harness.js';

const settings = { bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true };
const pass = '一组独立的加密口令 🔐 abcde';
const data = value => new TextEncoder().encode(value).buffer;
const text = bytes => new TextDecoder().decode(bytes);
const note = '档案/私人笔记 + 你好.md';
const plugin = PLUGIN_PREFIX + 'example-plugin.json';
const noop = () => {};
function secrets() {
  const keys = new Map();
  return { keys, getSecret: k => keys.get(k), setSecret: (k, v) => keys.set(k, v) };
}

async function fixture(encrypted = true) {
  const history = new Map(), stored = secrets(), reads = [];
  let seq = 0;
  const versions = key => history.get(key) || [];
  const latest = key => versions(key)[0];
  const entries = prefix => new Map([...history].filter(([k, [v]]) => k.startsWith(prefix) && !v.deleted)
    .map(([key, [v]]) => [key, { size: v.size, etag: v.etag }]));
  const check = (key, item) => {
    assert.equal(item?.etag, latest(key)?.etag);
    assert.equal(item?.size, latest(key)?.size);
  };
  const raw = {
    ...destination(settings), oss: true,
    verifyWrites() {},
    prepareDelete() {},
    listForMigration: () => entries(''),
    page: (_token, _max, prefix) => ({ files: entries(prefix) }),
    list: (_progress, prefix) => entries(prefix),
    get(key, item) { reads.push(key); check(key, item); return latest(key).bytes; },
    put(key, bytes, item) {
      check(key, item);
      const value = { id: String(++seq), bytes, etag: '"v' + seq + '"', size: bytes.byteLength };
      history.set(key, [value, ...versions(key)]);
      return value.etag;
    },
    versionPage(key) {
      return { versions: versions(key).map(({ bytes, ...v }) => ({ ...v })), next: null };
    },
    readVersion(key, item) {
      const v = versions(key).find(v => v.id === item.id);
      assert.equal(item.size, v.size);
      return v.bytes;
    },
    assertVersion: check,
    assertMissing: key => assert.ok(!latest(key) || latest(key).deleted),
    async remove(key, item, validate) {
      check(key, item);
      await validate();
      history.get(key).unshift({ id: String(++seq), deleted: true });
    },
    deletedNotes(_progress, prefix, decode) {
      return [...history].filter(([k, [v]]) => k.startsWith(prefix) && v.deleted)
        .map(([key, [marker, ...rest]]) => ({ path: decode(key), marker, versions: rest }));
    }
  };
  if (!encrypted) return { raw, stored, history, latest, reads };
  const id = await setupEncryption(raw, stored, pass, pass);
  raw.scope = destination({ ...settings, encryptionId: id }).scope;
  return { raw, id, stored, history, latest, reads, remote: await openRemote(raw, stored, id) };
}

test('两台设备独立解锁，路径和内容保密，重传使用新密文，二进制和空文件往返一致', async () => {
  const { raw, id, stored, remote, history } = await fixture();
  assert.notEqual(destination(settings).scope, remote.scope);
  assert.notEqual([...stored.keys.values()][0], pass);
  const second = secrets();
  assert.equal(await setupEncryption(raw, second, pass), id);
  const reader = await openRemote(raw, second, id);
  const files = new Map([[note, data('只有设备能读到的正文')], [plugin, data('{"main.js":"example-plugin"}')],
    ['空白.md', new ArrayBuffer(0)], ['照片🌊.png', new Uint8Array([0, 1, 255, 3]).buffer]]);
  for (const [path, bytes] of files) await remote.put(path, bytes);
  const list = await reader.list();
  assert.deepEqual([...list.keys()], [...files.keys()]);
  for (const [path, bytes] of files) {
    assert.equal(list.get(path).size, bytes.byteLength);
    assert.deepEqual(await reader.get(path, list.get(path)), bytes);
  }
  assert.deepEqual([...(await reader.list(null, PLUGIN_PREFIX)).keys()], [plugin]);
  assert.deepEqual(await reader.pluginTail(plugin, list.get(plugin)), files.get(plugin));
  await reader.put(note, files.get(note), list.get(note));
  const versions = history.get(remote.key(note));
  assert.notDeepEqual(versions[0].bytes, versions[1].bytes);
  for (const [key, values] of history) {
    assert.ok(key.startsWith(ENCRYPTED_PREFIX));
    assert.doesNotMatch(key, /私人笔记|example-plugin|md$|照片/);
    for (const { bytes } of values) assert.doesNotMatch(text(bytes), /只有设备能读到的正文|example-plugin|独立的加密口令/);
  }
});

test('错误密码、错误目标、缺少密钥、损坏或消失的密钥文件均不允许重建', async () => {
  const { raw, id, stored, history } = await fixture();
  const other = secrets();
  await assert.rejects(setupEncryption(raw, other, 'wrong'), /密码错误/);
  assert.equal(other.keys.size, 0);
  await assert.rejects(openRemote(raw, other, id), /缺少密钥/);
  const [[key, [marker]]] = history;
  assert.equal(history.size, 1);
  new Uint8Array(marker.bytes)[0] ^= 1;
  await assert.rejects(openRemote(raw, stored, id), /加密信息/);
  await assert.rejects(setupEncryption(raw, stored, pass, pass, id), /加密信息/);
  history.delete(key);
  await assert.rejects(openRemote(raw, stored, id), /加密信息/);
  await assert.rejects(setupEncryption(raw, stored, pass, pass, id), /加密信息/);
  await assert.rejects(setupEncryption(raw, other, 'short', 'short'), /12/);
  await assert.rejects(setupEncryption(raw, other, pass), /再次输入/);
  await assert.rejects(setupEncryption(raw, other, pass, pass + '1'), /不一致/);
  assert.equal(history.size, 0);
});

test('密文被篡改、调换、截断、路径被篡改均中止，本地不写入', async () => {
  const { remote, latest, history } = await fixture();
  for (const path of [note, 'b']) await remote.put(path, data('content'));
  const list = await remote.list();
  const a = latest(remote.key(note));
  const b = latest(remote.key('b'));
  a.bytes = b.bytes.slice(0);
  await assert.rejects(remote.get(note, list.get(note)), /认证失败/);
  new Uint8Array(b.bytes)[12] ^= 1;
  await assert.rejects(remote.get('b', list.get('b')), /认证失败/);
  const rows = await planSync({ files: () => new Map(), normal: p => p, folders: () => [] }, remote, new Map());
  await assert.rejects(applyPlan(rows, { write: assert.fail }, remote, new Map(), assert.fail), /认证失败/);
  a.size = 1;
  await assert.rejects(remote.list(), /不完整/);
  a.size = b.size;
  history.set(remote.key('b') + 'x', [b]);
  await assert.rejects(remote.list(), /文件名认证失败/);
  await assert.rejects(remote.put('资料'.repeat(200), data('x')), /过长|1024/);
});

test('桌面首次无清单可下载核对，云端改名复用本机内容重新加密并刷新清单', async () => {
  const { remote, latest, reads } = await fixture();
  const bytes = data('secret note');
  const etag = await remote.put(note, bytes);
  const original = latest(remote.key(note)).bytes;
  const local = { files: () => new Map([[note, { size: bytes.byteLength }]]), normal: p => p, folders: () => [],
    read: () => bytes, assertMissing: noop };
  assert.equal((await planSync(local, remote, new Map()))[0].action, 'same');
  local.read = () => data('other notes');
  assert.equal((await planSync(local, remote, new Map()))[0].action, 'conflict');
  const target = '新路径.md';
  local.read = () => bytes;
  local.files = () => new Map([[target, { size: bytes.byteLength }]]);
  local.renames = new Map([[note, { path: target }]]);
  const baseline = new Map([[note, { hash: await sha256(bytes), etag }]]);
  reads.length = 0;
  const rows = await planSync(local, remote, baseline);
  assert.equal(rows.find(r => r.path === target).action, 'move');
  await applyPlan(rows, local, remote, baseline, noop);
  const list = await remote.list();
  assert.deepEqual([...list.keys()], [target]);
  assert.equal(list.get(target).digest, await sha256(bytes));
  assert.ok(!reads.includes(remote.key(note)));
  assert.deepEqual(await remote.get(target, list.get(target)), bytes);
  assert.notDeepEqual(latest(remote.key(target)).bytes, original);
});

test('OSS 加密版本保留原编辑时间，支持共同旧稿合并及回收站恢复', async () => {
  const { remote } = await fixture();
  const base = data('one\ntwo'), local = data('1\ntwo'), cloud = data('one\n2');
  const etag = await remote.put(note, base, null, 10);
  await remote.put(note, cloud, (await remote.list()).get(note), 30);
  const entry = (await remote.list()).get(note);
  const plan = await prepareMerge({ path: note, entry, hash: await sha256(local) },
    { etag, hash: await sha256(base) }, { size: local.byteLength, mtime: 20 },
    { read: () => local }, remote, 100, noop);
  assert.equal(mergedText(plan), '1\n2');
  assert.equal(plan.cloudTime, 30);
  await remote.remove(note, entry, noop);
  assert.equal((await remote.ossVersions(note))[0].deleted, true);
  const [removed] = await remote.deletedNotes();
  assert.equal(removed.path, note);
  const bytes = await remote.readVersion(note, removed.versions[0]);
  assert.deepEqual(bytes, cloud);
  await restoreDeletedNote({ note: removed, bytes }, { normal: p => p, assertMissing: noop,
    create: (p, data) => { assert.equal(p, note); assert.deepEqual(data, bytes); } }, remote,
    { save: noop }, { uploadLimitMiB: 1 }, noop, noop);
  const restored = (await remote.list()).get(note);
  assert.equal(restored.digest, await sha256(cloud));
  assert.deepEqual(await remote.get(note, restored), cloud);
});

test('普通模式的全量预览和插件、历史独立入口均拒绝加密目标', async () => {
  globalThis.DOMParser = DOMParser;
  const raw = new S3(settings, { accessKeyId: 'test', secretAccessKey: 'test' }, req => {
    assert.equal(req.method, 'GET');
    return { status: 200, text: '<ListBucketResult><Contents><Key>folder/' + ENCRYPTED_PREFIX +
      '0-key</Key><ETag>"abc"</ETag><Size>76</Size></Contents></ListBucketResult>' };
  });
  await assert.rejects(raw.list(), /已加密/);
  await assert.rejects(openRemote(raw, secrets()), /已加密/);
});

test('加密插件只读取认证包尾，跨过分段边界更新及替换旧包尾校验', async () => {
  const { raw, remote, latest } = await fixture();
  let ranges = 0;
  raw.pluginTail = (key, item, length) => {
    ranges++;
    assert.equal(length, 8192 + 28);
    assert.equal(item.size, latest(key).bytes.byteLength);
    return latest(key).bytes.slice(-length);
  };
  let entry;
  for (const size of [8192, 8193, 25000]) {
    const bytes = new Uint8Array(size).fill(size % 251).buffer;
    await remote.put(plugin, bytes, entry);
    entry = (await remote.list(null, PLUGIN_PREFIX)).get(plugin);
    assert.equal(entry.size, size);
    assert.deepEqual(await remote.get(plugin, entry), bytes);
    assert.deepEqual(await remote.pluginTail(plugin, entry), bytes.slice(-8192));
  }
  assert.equal(ranges, 2);
  const old = latest(remote.key(plugin)).bytes.slice(-8220);
  await remote.put(plugin, new Uint8Array(25000).buffer, entry);
  const next = (await remote.list()).get(plugin);
  const current = latest(remote.key(plugin)).bytes;
  new Uint8Array(current, current.byteLength - 8220).set(new Uint8Array(old));
  await assert.rejects(remote.get(plugin, next), /认证失败/);
  new Uint8Array(current)[current.byteLength - 1] ^= 1;
  await assert.rejects(remote.pluginTail(plugin, next), /认证失败/);
});

test('经真实 S3 签名层模拟两端往返，网络不出现明文和密码，原明文对象保持原样', async () => {
  globalThis.DOMParser = DOMParser;
  const old = data('旧副本');
  const values = new Map([['folder/旧副本.md', old]]);
  const request = async req => {
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname).slice('/notes/'.length);
    const fields = JSON.stringify([decodeURIComponent(url.href), req.headers, req.body && text(req.body)]);
    for (const snippet of [note, '私人笔记', '只能在设备上阅读', pass]) {
      assert.ok(!fields.includes(snippet));
    }
    if (url.searchParams.has('list-type')) {
      const prefix = url.searchParams.get('prefix');
      const rows = [...values].filter(([k]) => k.startsWith(prefix)).sort().map(([k, v]) =>
        '<Contents><Key>' + k + '</Key><Size>' + v.byteLength + '</Size><ETag>"ok"</ETag></Contents>');
      return { status: 200, text: '<ListBucketResult>' + rows.join('') + '</ListBucketResult>' };
    }
    assert.ok(key.startsWith('folder/.vault-s3-sync/'));
    if (req.method === 'PUT') {
      if (req.headers['if-match'] || values.has(key)) return { status: 412 };
      values.set(key, req.body);
      return { status: 200, headers: { etag: '"ok"' } };
    }
    assert.equal(req.method, 'GET');
    assert.equal(req.headers['if-match'], '"ok"');
    return { status: 200, headers: { etag: '"ok"' }, arrayBuffer: values.get(key) };
  };
  const client = id => new S3({ ...settings, encryptionId: id }, { accessKeyId: 'test', secretAccessKey: 'test' }, request);
  const a = secrets(), b = secrets();
  const id = await setupEncryption(client(), a, pass, pass);
  const sender = await openRemote(client(id), a, id);
  await sender.put(note, data('只能在设备上阅读'));
  const second = await setupEncryption(client(), b, pass);
  const reader = await openRemote(client(second), b, second);
  const items = await reader.list();
  assert.deepEqual([...items.keys()], [note]);
  assert.equal(text(await reader.get(note, items.get(note))), '只能在设备上阅读');
  assert.equal(values.get('folder/旧副本.md'), old);
});

test('OSS 删除标记本身不能触发加密库的自动本地移除', async () => {
  const { remote } = await fixture();
  const bytes = data('keep me');
  const etag = await remote.put(note, bytes);
  const baseline = new Map([[note, { hash: await sha256(bytes), etag }]]);
  await remote.remove(note, (await remote.list()).get(note), noop);
  let trashed = false;
  const local = { files: () => new Map([[note, { size: bytes.byteLength }]]), normal: p => p,
    folders: () => [], read: () => bytes, stamp: () => 'stable', trash: () => { trashed = true; } };
  const rows = await planSync(local, remote, baseline);
  const result = await applyPlan(rows, local, remote, baseline, noop, noop, { manual: false, deleteMode: 'scheduled' });
  assert.equal(result.pendingTrash, 1);
  assert.equal(trashed, false);
  await applyPlan(rows, local, remote, baseline, noop);
  assert.equal(trashed, true);
});

test('电脑加密后删 24 篇，手机沿用明文记录并在批量确认后移入废纸篓，重启不回传', async () => {
  const env = await fixture(false);
  const { raw, stored } = env;
  const files = new Map(), previousBaseline = new Map();
  for (let i = 0; i < 144; i++) {
    const path = '笔记/' + i + '.md', bytes = data('原稿' + i);
    files.set(path, bytes);
    previousBaseline.set(path, { etag: raw.put(path, bytes), hash: await sha256(bytes) });
  }
  const { id } = await migrationTest(env, true).run();
  raw.scope = destination({ ...settings, encryptionId: id }).scope;
  const desktop = await openRemote(raw, stored, id);
  const computerFiles = new Map(files), computer = device(computerFiles);
  const { baseline } = await sync(computer, desktop);
  const removed = [...files.keys()].slice(0, 24);
  for (const path of removed) computerFiles.delete(path);
  const deletion = await planSync(computer, desktop, baseline);
  const counts = await applyPlan(deletion, computer, desktop, baseline, noop, noop, { batchApproved: true });
  assert.equal(counts.deleteRemote, 24);

  const phone = device(files, true), trash = new Map();
  for (let i = 0; i < 4; i++) files.set(i + '.mov', new ArrayBuffer(1024 * 1024 + 1));
  phone.stamp = path => path;
  phone.trash = (path, size, stamp) => {
    assert.equal(stamp, path);
    assert.equal(files.get(path).byteLength, size);
    trash.set(path, files.get(path));
    files.delete(path);
  };
  const mobile = await openRemote(raw, stored, id);
  const options = { manual: true, uploadLimitMiB: 1 };
  const inherited = new Map();
  const rows = await planSync(phone, mobile, inherited, noop, undefined, { ...options, previousBaseline });
  assert.equal(rows.filter(r => r.action === 'same').length, 120);
  assert.equal(rows.filter(r => r.action === 'skip').length, 4);
  assert.equal(rows.filter(r => r.action === 'trashLocal' && r.manualTrash).length, 24);
  assert.equal(rows.filter(r => r.action === 'missing' || r.action === 'up').length, 0);
  assert.equal((await applyPlan(rows, phone, mobile, inherited, noop)).pendingTrash, 24);
  assert.equal(trash.size, 0);
  // 1.0.24 already saved these hash-only records on phones that skipped the batch.
  const saved = new Map(inherited);
  assert.equal(saved.get(removed[0]).etag, null);
  const again = await planSync(phone, mobile, saved, noop, undefined, options);
  const done = await applyPlan(again, phone, mobile, saved, noop, noop, { batchApproved: true });
  assert.deepEqual([done.trashLocal, done.up, done.down, done.missing], [24, 0, 0, 0]);
  assert.deepEqual(new Set(trash.keys()), new Set(removed));
  assert.equal(saved.size, 120);
  assert.equal((await mobile.list()).size, 120);
  assert.ok((await planSync(phone, mobile, saved, noop, undefined, options)).every(r => ['same', 'skip'].includes(r.action)));
});

test('跨模式接收删除须核验紧邻旧稿，手机改动、认证失败、超限或仅有标记均保留文件', async () => {
  const { remote, history } = await fixture();
  const bytes = data('v1');
  const files = new Map([[note, bytes]]);
  const local = device(files, true);
  local.stamp = () => 'stable';
  local.trash = assert.fail;
  const base = new Map([[note, { hash: await sha256(bytes), etag: null }]]);
  const plan = async (options = {}) => (await planSync(local, remote, base, noop, undefined,
    { manual: true, ...options }))[0];
  await remote.put(note, bytes);
  await remote.put(note, data('v2'), (await remote.list()).get(note));
  await remote.remove(note, (await remote.list()).get(note), noop);
  const versions = history.get(remote.key(note));
  const original = remote.readVersion.bind(remote);
  let reads = 0;
  remote.readVersion = (...args) => { reads++; return original(...args); };
  assert.equal((await plan({ manual: false })).action, 'missing');
  files.set(note, data('v3'));
  assert.equal((await plan()).action, 'missing');
  files.set(note, bytes);
  assert.equal(reads, 0);
  const mismatch = await plan();
  assert.equal(mismatch.action, 'missing');
  assert.match(mismatch.reason, /不同/);
  assert.equal(reads, 1);
  // The older v1 matches, but v2 is the only eligible version.
  new Uint8Array(versions[1].bytes)[12] ^= 1;
  const invalid = await plan();
  assert.equal(invalid.action, 'missing');
  assert.match(invalid.reason, /认证失败/);
  assert.equal(reads, 2);
  const large = new ArrayBuffer(1024 * 1024 + 1);
  files.set(note, large);
  base.get(note).hash = await sha256(large);
  versions[1].size = large.byteLength + 36;
  assert.equal((await plan({ downloadLimitMiB: 1 })).action, 'missing');
  versions.length = 1;
  assert.equal((await plan()).action, 'missing');
  assert.equal(reads, 2);
});

test('已核验的加密删除仍须手动确认，跳过、标记或旧稿变动时不得移除手机副本', async () => {
  const { remote, history } = await fixture();
  const files = new Map([[note, data('memo')]]);
  const local = device(files, true);
  local.stamp = () => 'stable';
  local.trash = assert.fail;
  const { baseline } = await sync(local, remote);
  baseline.get(note).pendingDelete = true;
  await remote.remove(note, (await remote.list()).get(note), noop);
  const rows = await planSync(local, remote, baseline, noop, undefined, { manual: true });
  assert.equal(rows[0].action, 'trashLocal');
  const apply = options => applyPlan(rows, local, remote, baseline, noop, noop, options);
  assert.equal((await apply({ manual: false, deleteMode: 'scheduled' })).pendingTrash, 1);
  rows[0].choice = 'skip';
  assert.equal((await apply()).skip, 1);
  rows[0].choice = '';
  const versions = history.get(remote.key(note));
  const prior = versions[1];
  versions[1] = { ...prior, id: 'other' };
  await assert.rejects(apply(), /删除状态已变化/);
  versions[1] = prior;
  versions[0].id = 'new marker';
  await assert.rejects(apply(), /删除状态已变化/);
  assert.ok(baseline.has(note));
});

test('加密改名不能绕过上传上限，也不能误删旧路径', async () => {
  const { remote } = await fixture();
  const bytes = new ArrayBuffer(1024 * 1024 + 1);
  const etag = await remote.put(note, bytes);
  const baseline = new Map([[note, { hash: await sha256(bytes), etag }]]);
  const target = '新名.md';
  const local = { files: () => new Map([[target, { size: bytes.byteLength }]]), normal: p => p,
    folders: () => [], read: () => bytes, canStreamDigests: true, renames: new Map([[note, { path: target }]]) };
  const rows = await planSync(local, remote, baseline, noop, undefined, { uploadLimitMiB: 1, downloadLimitMiB: 2 });
  assert.ok(rows.every(row => row.action === 'skip'));
  await applyPlan(rows, local, remote, baseline, noop);
  assert.deepEqual([...(await remote.list()).keys()], [note]);
});

function device(files, mobile = false) {
  return {
    mobile, folders: () => [], normal: path => path,
    files: () => new Map([...files].map(([path, bytes]) => [path, { size: bytes.byteLength }])),
    read: path => files.get(path), assertMissing: path => assert.ok(!files.has(path)),
    write: assert.fail, move: (from, to) => { files.set(to, files.get(from)); files.delete(from); }
  };
}
async function sync(local, remote, baseline = new Map(), options = {}) {
  const cache = new DigestCache();
  const rows = await planSync(local, remote, baseline, noop, cache, options);
  const counts = await applyPlan(rows, local, remote, baseline, noop);
  return { rows, counts, cache, baseline };
}

for (const encrypted of [false, true]) for (const merge of [false, true]) {
  test((encrypted ? '加密' : '明文') + (merge ? '合并' : '恢复') + '只写成云端时，重启核对原稿再补写，不重复上传', async t => {
    const env = await fixture(encrypted);
    const remote = env.remote || env.raw;
    env.raw.getOssCrc64 = () => null;
    const vault = crypto.randomUUID();
    let index = await openIndex(vault, remote.scope);
    t.after(() => index.close());
    const files = new Map([[note, data('A\nB')]]), local = device(files);
    const { baseline } = await sync(local, remote);
    await index.save(baseline);
    const before = data('local\nB');
    files.set(note, before);
    local.write = () => { throw Error('磁盘已满'); };
    const entry = (await remote.list(null, '')).get(note);
    if (merge) {
      await remote.put(note, data('A\nold'), entry);
      const rows = await planSync(local, remote, baseline);
      assert.equal(rows[0].action, 'merge');
      await assert.rejects(applyPlan(rows, local, remote, baseline, index.save, noop,
        { archive: index.archive, manual: false }), /磁盘已满/);
    } else {
      await assert.rejects(commitNote({ path: note, text: 'A\nold', hash: await sha256(before),
        size: before.byteLength, entry }, local, remote, index.archive, noop, 1024), /磁盘已满/);
    }
    index.close();
    index = await openIndex(vault, remote.scope);
    const resumed = await index.load();
    const versions = env.history.get(encrypted ? remote.key(note) : note);
    const count = versions.length;
    assert.equal([...(await index.history(note)).values()][0].text, 'local\nB');
    const result = data(merge ? 'local\nold' : 'A\nold');
    const preview = await planSync(local, remote, resumed, noop, undefined, { manual: true });
    assert.equal(preview[0].action, 'down');
    assert.deepEqual(files.get(note), before);
    const originalGet = remote.get;
    remote.get = () => { throw Error('403'); };
    const unavailable = await planSync(local, remote, resumed);
    assert.equal(unavailable[0].action, 'skip');
    assert.match(unavailable[0].reason, /403/);
    remote.get = assert.fail;
    files.set(note, data('newer\nB'));
    const changed = await planSync(local, remote, resumed);
    assert.equal(changed[0].action, 'review');
    await applyPlan(changed, local, remote, resumed, index.save, noop, { manual: false });
    assert.equal(text(files.get(note)), 'newer\nB');
    files.set(note, before);
    remote.get = () => data('新云端稿');
    await assert.rejects(applyPlan(preview, local, remote, resumed, index.save), /云端.*变/);
    assert.equal((await planSync(local, remote, resumed))[0].action, 'review');
    remote.get = originalGet;
    files.set(note, result);
    assert.equal((await planSync(local, remote, resumed))[0].action, 'same');
    files.set(note, before);
    local.write = async (path, body, hash) => {
      assert.equal(hash, await sha256(files.get(path)));
      files.set(path, body);
    };
    const retry = await planSync(local, remote, resumed);
    const counts = await applyPlan(retry, local, remote, resumed, index.save, noop, { manual: false });
    assert.equal(counts.down, 1);
    assert.deepEqual(files.get(note), result);
    assert.deepEqual((await index.load()).get(note), { hash: await sha256(result), etag: versions[0].etag });
    assert.equal((await planSync(local, remote, resumed))[0].action, 'same');
    assert.equal(env.history.get(encrypted ? remote.key(note) : note).length, count);
  });
}

for (const encrypted of [false, true]) test((encrypted ? '加密' : '明文') + '改名保护贯穿电脑、云端、手机和预览确认', async () => {
  const env = await fixture(encrypted);
  const remote = env.remote || env.raw;
  const files = new Map([[note, data('原始内容')]]);
  const desktop = device(files);
  const { baseline } = await sync(desktop, remote);
  const phoneFiles = new Map(), phone = device(phoneFiles, true);
  phone.write = (path, bytes) => phoneFiles.set(path, bytes);
  const mobileRemote = encrypted ? await openRemote(env.raw, env.stored, env.id) : remote;
  const mobile = await sync(phone, mobileRemote);
  assert.equal(mobile.counts.down, 1);
  assert.deepEqual(phoneFiles, files);

  const target = '归档/新名.md';
  const settings = { manual: true, excludedFolders: '归档/', deleteBatchLimit: 10 };
  const plugin = { settings };
  for (const [local, contents, cloud, base] of [
    [desktop, files, remote, baseline], [phone, phoneFiles, mobileRemote, mobile.baseline]
  ]) {
    contents.set(target, contents.get(note));
    contents.delete(note);
    local.renames = new Map([[note, { path: target }]]);
    const rows = await planSync(local, cloud, base, noop, undefined, settings);
    const old = rows.find(row => row.path === note);
    assert.equal(old.holdDelete, true);
    assert.equal(old.choice, 'skip');
    const approval = ui.preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
    const { execute, summary } = plugin.dialog;
    execute.click();
    const n = await applyPlan(rows, local, cloud, base, noop, noop, { ...settings, ...await approval });
    assert.equal(n.up + n.down + n.deleteRemote + n.move, 0);
    assert.equal(old.choice, 'skip');
    assert.doesNotMatch(summary.text, /删除云端/);
    assert.deepEqual([...(await cloud.list(null, '')).keys()], [note]);
    assert.ok(base.has(note));
    assert.deepEqual(contents.get(target), data('原始内容'));
  }
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '明文') + '解除排除后电脑移动、手机跟随并回传修改，预览和实际操作一致', async () => {
  const { raw, remote, id, history, latest } = await fixture(encrypted);
  const storage = secrets();
  if (encrypted) await setupEncryption(raw, storage, pass);
  raw.copy = (from, entry, path) => {
    raw.assertVersion(from, entry);
    raw.assertMissing(path);
    return raw.put(path, latest(from).bytes);
  };
  raw.getOssCrc64 = async (path, entry) => (await digestBytes(latest(path).bytes, entry.size, { crc64: true })).crc64;
  const desktop = new Map([[note, data('电脑原稿')]]), phone = new Map();
  function client(files, cloud, mobile) {
    const local = device(files, mobile), baseline = new Map();
    local.write = (path, bytes) => files.set(path, bytes);
    return async (expected, excludedFolders = '') => {
      const settings = { manual: true, deleteBatchLimit: 1, excludedFolders };
      const rows = await planSync(local, cloud, baseline, noop, undefined, settings);
      const plugin = { settings };
      const approval = ui.preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
      const { items, execute } = plugin.dialog;
      assert.deepEqual(Array.from(items, r => r.choice || r.action).sort(), expected);
      execute.click();
      const actual = [];
      await applyPlan(rows, local, cloud, baseline, noop, noop, {
        ...settings, ...await approval, onFile: action => actual.push(action)
      });
      assert.deepEqual(actual, expected.filter(a => a !== 'excluded' && a !== 'skip'));
    };
  }
  const pcSync = client(desktop, remote || raw, false);
  const phoneSync = client(phone, encrypted ? await openRemote(raw, storage, id) : raw, true);
  await pcSync(['up']);
  await phoneSync(['down']);
  const next = '归档/改名.md';
  desktop.set(next, desktop.get(note));
  desktop.delete(note);
  await pcSync(['excluded', 'skip'], '归档/');
  await phoneSync([]);
  assert.deepEqual(phone.get(note), data('电脑原稿'));
  await pcSync(['move']);
  await phoneSync(['moveLocal']);
  assert.deepEqual(phone, desktop);
  phone.set(next, data('手机确认后的新内容'));
  await phoneSync(['up']);
  await pcSync(['down']);
  await phoneSync([]);
  await pcSync([]);
  assert.deepEqual(desktop, new Map([[next, data('手机确认后的新内容')]]));
  assert.deepEqual(phone, desktop);
  const versions = path => history.get(encrypted ? remote.key(path) : path);
  assert.equal(versions(note).length, 2);
  assert.equal(versions(note)[0].deleted, true);
  assert.equal(versions(next).length, 2);
});

test('新手机只取一次加密清单，同路径笔记、空文件和超过下载上限的附件均零正文请求', async () => {
  const { raw, id, stored, remote, reads, latest, history } = await fixture();
  const files = new Map([[note, data('不公开内容')], ['空白.md', data('')],
    ['附件/图片.jpg', new ArrayBuffer(1024 * 1024 + 1)]]);
  const desktop = await sync(device(files), remote);
  assert.equal(desktop.counts.up, 3);
  const manifest = latest(manifestKey);
  assert.ok(manifest && !remote.digestWarning);
  assert.ok(!text(manifest.bytes).includes(note));
  assert.ok(!text(manifest.bytes).includes(desktop.baseline.get(note).hash));
  const mobile = device(files, true), scan = new ScanSession();
  const phone = await openRemote(raw, stored, id);
  reads.length = 0;
  const first = await sync(mobile, phone, new Map(), { scan, downloadLimitMiB: 1 });
  assert.deepEqual(reads, [manifestKey]);
  assert.equal(first.cache.digestMatches, 3);
  assert.equal(first.counts.down + first.counts.up, 0);
  assert.ok(first.rows.every(row => row.action === 'same'));
  assert.deepEqual(first.baseline, desktop.baseline);
  const again = await openRemote(raw, stored, id);
  reads.length = 0;
  await sync(mobile, again, first.baseline, { scan, downloadLimitMiB: 1 });
  assert.deepEqual(reads, []);
  assert.equal(history.get(manifestKey).length, 1);
});

test('加密与明文手动预览对未核实的同名文件提供相同操作，确认核对后才读取正文', async () => {
  const { remote, reads } = await fixture();
  const bytes = data('same data');
  await remote.put(note, bytes);
  await remote.put('下载.md', bytes);
  const plain = { list: () => new Map([note, '下载.md'].map(path =>
    [path, { size: bytes.byteLength, etag: 'opaque' }])) };
  for (const mobile of [false, true]) {
    const local = device(new Map([[note, bytes], ['上传.md', bytes]]), mobile);
    const base = new Map();
    const plan = target => planSync(local, target, base, noop, undefined, { manual: true });
    const actions = rows => rows.map(({ path, action }) => [path, action]);
    const rows = await plan(remote);
    assert.deepEqual(actions(rows), actions(await plan(plain)));
    const review = rows.find(row => row.path === note);
    assert.equal(review.action, 'review');
    assert.ok(review.hash);
    assert.ok(!reads.includes(remote.key(note)));
  }
  const local = device(new Map([[note, bytes]]));
  const base = new Map();
  const rows = await planSync(local, remote, base, noop, undefined, { manual: true });
  for (const row of rows) row.choice = row.path === note ? 'verify' : 'skip';
  const result = await applyPlan(rows, local, remote, base, noop);
  assert.equal(result.verify, 1);
  assert.equal(base.get(note).hash, await sha256(bytes));
  assert.ok(reads.includes(remote.key(note)));
});

test('加密 OSS 缺摘要时已读到的两端原始字节相同，仅更新旧基线，混合换行不改写', async () => {
  const old = data('a\nb\nc'), body = data('A\r\nb\nC');
  for (const manual of [true, false]) {
    const { remote, raw, stored, id, history } = await fixture();
    const etag = await remote.put(note, old);
    const current = await remote.put(note, body, (await remote.list()).get(note));
    const key = remote.key(note);
    const reader = await openRemote(raw, stored, id);
    const baseline = new Map([[note, { hash: await sha256(old), etag }]]);
    const other = device(new Map([[note, data('a\r\nB\nc')]]));
    assert.equal((await planSync(other, reader, baseline))[0].action, 'merge');
    const local = device(new Map([[note, body]]), manual);
    const rows = await planSync(local, reader, baseline, noop, undefined, { manual });
    assert.equal(rows[0].entry.digest, undefined);
    assert.equal(rows[0].action, 'same');
    const result = await applyPlan(rows, local, reader, baseline, noop, noop, { manual, archive: assert.fail });
    assert.equal(result.merge + result.up + result.down, 0);
    assert.deepEqual(baseline.get(note), { hash: await sha256(body), etag: current });
    assert.deepEqual(await reader.get(note, rows[0].entry), body);
    assert.equal(history.get(key).length, 2);
    assert.equal((await reader.list()).get(note).digest, await sha256(body));
  }
});

test('普通 S3 加密文件缺少新摘要、两端都变时可只核对，预览和后台不额外下载', async () => {
  const initial = data('old'), body = data('new');
  for (const same of [true, false]) {
    const { remote, raw, stored, id, history, reads } = await fixture();
    raw.oss = false;
    const etag = await remote.put(note, initial);
    const current = await remote.put(note, body, (await remote.list()).get(note));
    const reader = await openRemote(raw, stored, id);
    const baseline = new Map([[note, { hash: await sha256(initial), etag }]]);
    const local = device(new Map([[note, same ? body : data('xyz')]]));
    reads.length = 0;
    const auto = await planSync(local, reader, baseline, noop, undefined, { manual: false });
    await applyPlan(auto, local, reader, baseline, noop, noop, { manual: false });
    const rows = await planSync(local, reader, baseline, noop, undefined, { manual: true });
    assert.equal(rows[0].entry.digest, undefined);
    assert.equal(rows[0].action, 'review');
    assert.ok(!reads.includes(remote.key(note)));
    rows[0].choice = 'verify';
    const counts = await applyPlan(rows, local, reader, baseline, noop);
    assert.equal(counts.verify, 1);
    assert.equal(counts.conflict, Number(!same));
    assert.equal(baseline.get(note).etag, same ? current : etag);
    assert.equal(history.get(remote.key(note)).length, 2);
  }
});

test('旧库从原设备已确认记录补建，不回下载也不重传；手机无清单时首次同大小默认待核对', async () => {
  const { remote, reads, history, raw, stored, id } = await fixture();
  const bytes = data('same data');
  const files = new Map([[note, bytes]]);
  const etag = await remote.put(note, bytes);
  const base = new Map([[note, { etag, hash: await sha256(bytes) }]]);
  const phone = await openRemote(raw, stored, id);
  reads.length = 0;
  const mobileRows = await planSync(device(files, true), phone, new Map());
  assert.equal(mobileRows[0].action, 'review');
  assert.match(mobileRows[0].reason, /加密摘要/);
  assert.ok(!history.has(manifestKey));
  const seed = await sync(device(files), remote, base);
  assert.equal(seed.counts.up, 0);
  assert.deepEqual(reads, []);
  assert.equal(history.get(remote.key(note)).length, 1);
  const result = await sync(device(files, true), phone);
  assert.equal(result.cache.digestMatches, 1);
  assert.deepEqual(reads, [manifestKey]);
});

test('同大小不同内容保留冲突，重新加密的同内容可更新旧基线，旧清单不能认可新 ETag', async () => {
  const { remote, raw, id, stored, reads, latest } = await fixture();
  const bytes = data('abc'), files = new Map([[note, bytes]]);
  const desktop = await sync(device(files), remote);
  const phone = await openRemote(raw, stored, id);
  const baseline = new Map(desktop.baseline);
  reads.length = 0;
  const different = await sync(device(new Map([[note, data('xyz')]]), true), phone);
  assert.equal(different.rows[0].action, 'conflict');
  assert.equal(different.baseline.size, 0);
  assert.deepEqual(reads, [manifestKey]);
  const old = latest(manifestKey);
  const etag = await remote.put(note, bytes, (await remote.list()).get(note));
  const missing = await planSync(device(files, true), phone, new Map());
  assert.equal(missing[0].action, 'review');
  await remote.publishDigests(new Map([[note, { etag, hash: await sha256(bytes) }]]), noop);
  assert.notEqual(latest(manifestKey).etag, old.etag);
  const result = await sync(device(files, true), phone, baseline);
  assert.equal(result.cache.digestMatches, 1);
  assert.equal(baseline.get(note).etag, etag);
  assert.ok(!reads.includes(remote.key(note)));
});

test('同一内容重新加密后本地删除、编辑、改名与明文同向，使用新密文版本执行并保留批量保护', async () => {
  const { remote, reads, latest } = await fixture();
  const files = new Map([[note, data('before')], ['编辑.md', data('one')], ['旧名.md', data('moved')]]);
  const local = device(files);
  const { baseline } = await sync(local, remote);
  const newVersions = new Map();
  for (const [path, bytes] of files) {
    const etag = await remote.put(path, bytes, (await remote.list()).get(path));
    newVersions.set(path, { etag, hash: baseline.get(path).hash });
  }
  files.delete(note);
  files.set('编辑.md', data('two'));
  files.set('新名.md', files.get('旧名.md'));
  files.delete('旧名.md');
  const plan = () => planSync(local, remote, baseline, noop, undefined, { manual: true });
  const stale = await plan();
  assert.equal(stale.find(r => r.path === note).action, 'missing');
  assert.ok(!stale.some(r => ['deleteRemote', 'move'].includes(r.action)));
  await remote.publishDigests(newVersions, noop);
  reads.length = 0;
  const rows = await plan();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.path, r.action])),
    { [note]: 'deleteRemote', '编辑.md': 'up', '旧名.md': 'moveSource', '新名.md': 'move' });
  assert.ok(reads.every(k => k === manifestKey));
  const pending = await applyPlan(rows, local, remote, baseline, noop, noop, { deleteBatchLimit: 1 });
  assert.deepEqual([pending.up, pending.pendingDelete, pending.move], [1, 1, 1]);
  assert.equal(latest(remote.key(note)).etag, newVersions.get(note).etag);
  const done = await applyPlan(await plan(), local, remote, baseline, noop, noop, { deleteBatchLimit: 1, batchApproved: true });
  assert.deepEqual([done.deleteRemote, done.move, done.down], [1, 0, 0]);
  assert.ok(latest(remote.key(note)).deleted && latest(remote.key('旧名.md')).deleted);
  const list = await remote.list();
  assert.equal(list.get('新名.md').digest, await sha256(files.get('新名.md')));
  assert.equal(list.get('编辑.md').digest, await sha256(files.get('编辑.md')));
});

test('首次加密预览只认本机同路径记录，清单缺失、排除、超限或预览后变化均不误删', async () => {
  const { remote, latest, reads } = await fixture();
  const files = new Map([[note, data('abc')], ['未同步.md', data('abc')], ['排除.bin', data('bin')],
    ['超限.mov', new ArrayBuffer(1024 * 1024 + 1)]]);
  const { baseline: seed } = await sync(device(files), remote);
  const previousBaseline = new Map([...seed].map(([path, v]) => [path, { hash: v.hash, etag: 'plain' }]));
  previousBaseline.delete('未同步.md');
  const absent = new Map(), local = device(absent, true);
  const settings = { manual: true, previousBaseline, excludedExtensions: 'bin', downloadLimitMiB: 1 };
  const plan = base => planSync(local, remote, base, noop, undefined, settings);
  const baseline = new Map();
  reads.length = 0;
  const rows = await plan(baseline);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.path, r.action])),
    { [note]: 'deleteRemote', '未同步.md': 'down', '排除.bin': 'excluded', '超限.mov': 'skip' });
  assert.deepEqual(reads, [manifestKey]);
  const old = rows.filter(r => r.path === note);
  const apply = () => applyPlan(old, local, remote, baseline, noop);
  const scheduled = await applyPlan(old, local, remote, baseline, noop, noop, { manual: false, deleteMode: 'scheduled' });
  assert.equal(scheduled.pendingDelete, 1);
  absent.set(note, data('恢复'));
  await assert.rejects(apply());
  absent.delete(note);
  await remote.put(note, data('def'), old[0].entry);
  await assert.rejects(apply());
  assert.ok(!latest(remote.key(note)).deleted);
  const unverified = await plan(new Map());
  assert.equal(unverified.find(r => r.path === note).action, 'missing');
  new Uint8Array(latest(manifestKey).bytes)[15] ^= 1;
  assert.ok(!(await plan(new Map())).some(r => r.action === 'deleteRemote'));
});

test('另一设备加密后又编辑、改名或移除，首次预览不重传旧路径，不凭跨模式的删除标记移除本地', async () => {
  const { remote, reads } = await fixture();
  const files = new Map([['旧路径.md', data('move')], ['编辑.md', data('old')], ['缺失.md', data('keep')]]);
  const previousBaseline = new Map();
  for (const [path, bytes] of files) previousBaseline.set(path, { hash: await sha256(bytes), etag: 'plain' });
  await sync(device(new Map([['新路径.md', data('move')], ['编辑.md', data('new')]])), remote);
  const local = device(files);
  local.stamp = () => 'stable';
  local.trash = assert.fail;
  remote.ossVersions = async () => [{ deleted: true, id: 'marker-only' }];
  reads.length = 0;
  const rows = await planSync(local, remote, new Map(), noop, undefined, { manual: true, previousBaseline });
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.path, r.action])),
    { '旧路径.md': 'moveLocalSource', '新路径.md': 'moveLocal', '编辑.md': 'down', '缺失.md': 'missing' });
  assert.deepEqual(reads, [manifestKey]);
});

test('手机唯一匹配跨目录复用本地文件；有重复候选时不自动移动', async () => {
  const { remote, reads } = await fixture();
  const bytes = data('unique contents');
  await sync(device(new Map([[note, bytes]])), remote);
  const files = new Map([['原路径.md', bytes], ['另一个.md', bytes]]);
  const local = device(files, true);
  reads.length = 0;
  const ambiguous = await planSync(local, remote, new Map());
  assert.ok(!ambiguous.some(r => r.action === 'moveLocal'));
  files.delete('另一个.md');
  const moved = await sync(local, remote);
  assert.equal(moved.counts.moveLocal, 1);
  assert.deepEqual([...files.keys()], [note]);
  assert.ok(!reads.includes(remote.key(note)));
});

test('损坏的摘要清单不作为依据、不覆盖，手动核对仍可用', async () => {
  const { remote, latest, history, reads } = await fixture();
  const files = new Map([[note, data('abc')]]);
  await sync(device(files), remote);
  new Uint8Array(latest(manifestKey).bytes)[15] ^= 1;
  const phone = device(files, true);
  reads.length = 0;
  const baseline = new Map();
  const rows = await planSync(phone, remote, baseline);
  assert.equal(rows[0].action, 'review');
  assert.match(remote.digestWarning, /无法核验/);
  assert.deepEqual(reads, [manifestKey]);
  rows[0].choice = 'verify';
  await applyPlan(rows, phone, remote, baseline, noop);
  assert.equal(baseline.get(note).hash, await sha256(files.get(note)));
  assert.equal(history.get(manifestKey).length, 1);
});

test('两台设备并发上传不覆盖对方清单，下一次同步补齐，删除后不复活旧行', async () => {
  const { raw, remote, id, stored, latest, history } = await fixture();
  const a = device(new Map([[note, data('abc')]]));
  const bFiles = new Map([['b.md', data('xyz')]]);
  const b = device(bFiles);
  const second = await openRemote(raw, stored, id);
  const baseline = new Map();
  const bRows = await planSync(b, second, baseline);
  await sync(a, remote);
  const original = latest(manifestKey);
  await applyPlan(bRows, b, second, baseline, noop);
  assert.match(second.digestWarning, /未更新/);
  assert.equal(latest(manifestKey), original);
  assert.equal(baseline.size, 1);
  bFiles.set(note, data('abc'));
  await sync(b, second, baseline);
  const combined = await remote.list();
  assert.ok(combined.get(note).digest && combined.get('b.md').digest);
  bFiles.delete(note);
  await sync(b, second, baseline);
  assert.equal(history.get(manifestKey).length, 3);
  const remaining = await remote.list();
  assert.equal(remaining.size, 1);
  assert.ok(remaining.get('b.md').digest);
  assert.equal(remote.manifest.has(note), false);
});

function migrationTest(env, encrypt, pinned = env.id) {
  const records = new Map();
  const opts = { encrypt, pinned, configDir: '.obsidian', limitMiB: 2,
    password: encrypt && !pinned ? pass : '', confirmation: encrypt && !pinned ? pass : '' };
  const hooks = {
    token: crypto.randomUUID(), active: noop, remember(task) { env.pending = task; },
    progress: { step: noop, complete: noop },
    journal: { load: () => new Map(records), save: rows => { for (const [key, value] of rows) records.set(key, value); } }
  };
  const preview = () => planSwitch(env.raw, env.stored, opts, env.pending);
  return { opts, hooks, records, preview, run: async () => runSwitch(await preview(), opts, hooks) };
}

test('遗留明文检查按迁移规则翻页，排除密文、隐藏文件和配置，识别明文插件包', async () => {
  const first = [headerKey, objects + 'n/abc', '.hidden', 'config/app.json', '.vault-s3-sync/probe-v1'];
  for (const [path, expected] of [['.hidden/a', false], [note, true], [plugin, true]]) {
    const raw = { page(token) {
      const paths = token ? [path] : first;
      return { files: new Map(paths.map(key => [key, { size: 123 }])), next: token ? null : 'next' };
    } };
    assert.equal(await hasLegacyPlaintext(raw, 'config', () => true), expected);
  }
});

test('原目录双向切换包括仅云端文件、空文件、二进制和大插件包，保留历史，手机可直接核对摘要', async () => {
  const env = await fixture(false);
  const { raw, stored, latest, history } = env;
  const files = new Map([[note, data('只在云端')], ['空白.md', data('')],
    ['目录/照片.png', Uint8Array.of(0, 255, 1).buffer], [plugin, data('x'.repeat(10000))]]);
  for (const [path, bytes] of files) raw.put(path, bytes);
  raw.put('.obsidian/app.json', data('{}'));
  raw.put('.vault-s3-sync/probe-v1', data(''));
  const first = migrationTest(env, true);
  assert.deepEqual([...(await first.preview()).source.keys()], [...files.keys()]);
  assert.equal(latest(headerKey), undefined);
  const { id, count } = await first.run();
  assert.equal(count, files.size);
  assert.ok(latest(SWITCH_KEY).deleted);
  assert.equal(text(latest('.obsidian/app.json').bytes), '{}');
  assert.ok(latest(manifestKey).bytes);
  const secure = await openRemote(raw, stored, id);
  const list = await secure.list();
  for (const [path, bytes] of files) {
    assert.ok(latest(path).deleted);
    assert.deepEqual(history.get(path)[1].bytes, bytes);
    assert.deepEqual(await secure.get(path, list.get(path)), bytes);
    if (path !== plugin) assert.equal(list.get(path).digest, await sha256(bytes));
  }
  env.pending = null;
  const reverse = migrationTest(env, false, id);
  assert.equal((await reverse.run()).count, files.size);
  for (const [path, bytes] of files) {
    assert.deepEqual(latest(path).bytes, bytes);
    assert.ok(latest(secure.key(path)).deleted);
  }
  assert.ok(![...raw.listForMigration().keys()].some(k => k.startsWith(ENCRYPTED_PREFIX)));
  assert.equal(await sha256(latest('.vault-s3-sync/retired-keys-v1/' + id).bytes), id);
  env.pending = null;
  assert.equal((await reverse.preview()).source.size, 0);
});

test('中断时拦截其他设备，重启后跳过完成项，回读已写但尚未校验的副本，不重复上传', async () => {
  const env = await fixture(false);
  const { raw, stored, history, latest, reads } = env;
  raw.put('A.md', data('A'));
  raw.put('B.md', data('B'));
  const { hooks, run, opts, records } = migrationTest(env, true);
  hooks.progress.step = ({ action, path }) => {
    if (path === 'B.md' && action === 'verify') throw Error('断线');
  };
  await assert.rejects(run(), /断线/);
  assert.ok(latest('A.md').deleted);
  assert.deepEqual([...records.keys()], ['A.md']);
  assert.equal(text(latest('B.md').bytes), 'B');
  assert.ok(latest(SWITCH_KEY).bytes);
  assert.ok(!JSON.stringify(env.pending).includes(pass));
  await assert.rejects(openRemote(raw, stored, env.pending.id), /正在切换/);
  await assert.rejects(planSwitch(raw, stored, opts), /发起设备/);
  await assert.rejects(planSwitch(raw, stored, opts, { ...env.pending, token: crypto.randomUUID() }), /发起设备/);
  opts.password = opts.confirmation = '';
  hooks.progress.step = noop;
  reads.length = 0;
  const { id, count } = await run();
  assert.equal(count, 2);
  const secure = await openRemote(raw, stored, id);
  assert.ok(!reads.includes(secure.key('A.md')));
  assert.ok(reads.includes(secure.key('B.md')));
  assert.equal(history.get(secure.key('B.md')).length, 1);
  assert.ok(latest('B.md').deleted);
  const list = await secure.list();
  assert.equal(list.get('A.md').digest, await sha256(data('A')));
  assert.equal(list.get('B.md').digest, await sha256(data('B')));
});

test('大小相同或不同的冲突都留到最后处理，跳过后保留双方和断点，一致项无需重传', async () => {
  const env = await fixture();
  const { raw, remote, latest, history } = env;
  raw.put(note, data('a'));
  await remote.put(note, data('b'));
  raw.put('large.md', data('a longer note'));
  await remote.put('large.md', data('b'));
  raw.put('last.md', data('a'));
  const { run, hooks } = migrationTest(env, true);
  hooks.resolveConflicts = async ({ conflicts, readNote }) => {
    assert.ok(latest('last.md').deleted);
    assert.deepEqual(conflicts.map(r => r.path), [note, 'large.md']);
    assert.deepEqual(await readNote(conflicts[0]), { plain: 'a', encrypted: 'b' });
    return new Map([['large.md', { choice: 'both' }]]);
  };
  assert.deepEqual(await run(), { count: 2, remaining: 1 });
  assert.ok(latest(SWITCH_KEY).bytes);
  assert.ok(latest('large.md').deleted);
  assert.ok(latest(remote.key('last.md')).bytes);
  assert.equal(text(latest(note).bytes), 'a');
  raw.put(note, data('b'), latest(note));
  hooks.resolveConflicts = () => assert.fail('内容相同时直接继续');
  assert.equal((await run()).count, 3);
  assert.ok(latest(note).deleted);
  assert.equal(history.get(remote.key(note)).length, 1);
  assert.equal(history.get(remote.key('last.md')).length, 1);
  const files = await remote.list();
  assert.equal(files.get('large（明文副本）.md').digest, await sha256(data('a longer note')));
  assert.equal(text(await remote.get('large.md', files.get('large.md'))), 'b');
});

test('解密副本回读内容错误时保留密文，已校验的目标被改写时禁止清理', async () => {
  const env = await fixture();
  const { raw, remote, latest } = env;
  await remote.put(note, data('a'));
  const { hooks, run, records } = migrationTest(env, false);
  const get = raw.get;
  raw.get = (key, item) => key === note ? data('b') : get(key, item);
  await assert.rejects(run(), /内容不同/);
  assert.ok(latest(remote.key(note)).bytes);
  assert.equal(records.size, 0);
  raw.get = get;
  hooks.progress.step = ({ action }) => {
    if (action === 'cleanup') raw.put(note, data('c'), latest(note));
  };
  await assert.rejects(run());
  assert.equal(text(latest(note).bytes), 'c');
  assert.ok(latest(remote.key(note)).bytes);
  assert.ok(latest(headerKey).bytes);
  assert.ok(latest(SWITCH_KEY).bytes);
});

test('断点必须可靠落盘，清理前源文件有新版本或断点后目标变化都会暂停', async () => {
  const env = await fixture();
  const { raw, remote, latest } = env;
  raw.put(note, data('a'));
  const { hooks, run } = migrationTest(env, true);
  const save = hooks.journal.save;
  hooks.journal.save = () => { throw Error('存储空间不足'); };
  await assert.rejects(run(), /存储空间不足/);
  assert.ok(latest(note).bytes);
  hooks.journal.save = save;
  hooks.progress.step = ({ action }) => {
    if (action === 'cleanup') raw.put(note, data('b'), latest(note));
  };
  await assert.rejects(run());
  assert.equal(text(latest(note).bytes), 'b');
  raw.put(note, data('a'), latest(note));
  hooks.progress.step = ({ action }) => { if (action === 'finish') throw Error('断电'); };
  await assert.rejects(run(), /断电/);
  assert.ok(latest(note).deleted);
  await assert.rejects(remote.list(), /正在切换/);
  await remote.put(note, data('c'), { ...latest(remote.key(note)), size: 1 });
  await assert.rejects(run(), /已校验的目标发生变化/);
});

test('解密收尾在清理密钥后中断，先验证归档再解锁，无需重复传输', async () => {
  const env = await fixture();
  const { raw, remote, latest, history, id } = env;
  await remote.put(note, data('内容'));
  const { run } = migrationTest(env, false);
  const remove = raw.remove;
  raw.remove = (key, item, guard) => {
    if (key === SWITCH_KEY) throw Error('断电');
    return remove(key, item, guard);
  };
  await assert.rejects(run(), /断电/);
  assert.ok(latest(headerKey).deleted);
  assert.ok(latest(SWITCH_KEY).bytes);
  const wrapped = new Uint8Array(latest('.vault-s3-sync/retired-keys-v1/' + id).bytes);
  wrapped[0] ^= 1;
  raw.remove = remove;
  await assert.rejects(run(), /归档/);
  assert.ok(latest(SWITCH_KEY).bytes);
  wrapped[0] ^= 1;
  await run();
  assert.ok(latest(SWITCH_KEY).deleted);
  assert.equal(history.get(note).length, 1);
});

test('超长路径和不支持条件删除的服务在创建密钥前拦截，错误密码无法开始解密', async () => {
  const long = await fixture(false);
  long.raw.put('图'.repeat(300) + '.md', data('ok'));
  await assert.rejects(migrationTest(long, true).run(), /1024/);
  assert.equal(long.history.size, 1);
  const incompatible = await fixture(false);
  incompatible.raw.put(note, data('ok'));
  incompatible.raw.prepareDelete = () => { throw Error('不支持条件删除'); };
  await assert.rejects(migrationTest(incompatible, true).run(), /不支持条件删除/);
  assert.equal(incompatible.history.size, 1);
  assert.equal(incompatible.pending, undefined);
  const secure = await fixture();
  const decrypt = migrationTest(secure, false);
  decrypt.opts.password = '不正确的密码';
  await assert.rejects(decrypt.run(), /密码错误/);
  assert.equal(secure.latest(SWITCH_KEY), undefined);
});

test('签名层分页迁移时锁定两种同步入口，回读后才按源版本删除，其他目录不变', async () => {
  globalThis.DOMParser = DOMParser;
  const values = new Map([['folder/A.md', data('a')], ['folder/B.md', data('b')], ['other/A.md', data('x')]]);
  const calls = [];
  const request = async ({ method, url, headers, body }) => {
    const parsed = new URL(url);
    const key = decodeURIComponent(parsed.pathname).slice('/notes/'.length);
    const query = parsed.searchParams;
    if (query.has('list-type')) {
      const keys = [...values.keys()].filter(k => k.startsWith(query.get('prefix'))).sort();
      const start = Number(query.get('continuation-token'));
      const end = start + Math.min(2, Number(query.get('max-keys')));
      const rows = keys.slice(start, end).map(k => '<Contents><Key>' + k + '</Key><Size>' +
        values.get(k).byteLength + '</Size><ETag>"' + values.get(k).byteLength + '"</ETag></Contents>');
      const next = end < keys.length ? '<IsTruncated>true</IsTruncated><NextContinuationToken>' +
        end + '</NextContinuationToken>' : '';
      return { status: 200, text: '<ListBucketResult>' + rows.join('') + next + '</ListBucketResult>' };
    }
    const bytes = values.get(key);
    const etag = bytes && '"' + bytes.byteLength + '"';
    calls.push([method, key, headers['if-match']]);
    if ((headers['if-none-match'] === '*' && bytes) || (headers['if-match'] && headers['if-match'] !== etag)) return { status: 412 };
    if (method === 'PUT') {
      values.set(key, body);
      return { status: 200, headers: { etag: '"' + body.byteLength + '"' } };
    }
    if (!bytes) return { status: 404 };
    if (method === 'DELETE') {
      assert.ok(headers['if-match']);
      values.delete(key);
      return { status: 204 };
    }
    return { status: 200, headers: { etag, 'content-length': String(bytes.byteLength) }, arrayBuffer: bytes };
  };
  const raw = new S3(settings, { accessKeyId: 'test', secretAccessKey: 'test' }, request);
  const env = { raw, stored: secrets() };
  const encrypt = migrationTest(env, true);
  encrypt.hooks.progress.step = async ({ action }) => {
    if (action !== 'cleanup') return;
    await assert.rejects(raw.list(), /正在切换/);
    await assert.rejects(raw.assertPlain(), /正在切换/);
    await assert.rejects(openRemote(raw, env.stored, env.pending.id), /正在切换/);
  };
  const { id } = await encrypt.run();
  const remote = await openRemote(raw, env.stored, id);
  for (const path of ['A.md', 'B.md']) {
    const copy = 'folder/' + remote.key(path);
    const read = calls.findIndex(([m, k]) => m === 'GET' && k === copy);
    const check = calls.findIndex(([m, k]) => m === 'HEAD' && k === copy);
    const remove = calls.findIndex(([m, k, tag]) => m === 'DELETE' && k === 'folder/' + path && tag === '"1"');
    assert.ok(read > 0 && read < check && check < remove);
  }
  env.pending = null;
  const big = new ArrayBuffer(2 * 1024 * 1024 + 1);
  await remote.put('big.bin', big);
  assert.equal((await migrationTest(env, false, id).run()).skipped, 1);
  await raw.assertPlain();
  assert.deepEqual([...(await raw.list()).keys()], ['.vault-s3-sync/probe-v1', 'A.md', 'B.md']);
  await assert.rejects(openRemote(raw, env.stored, id), /明文同步/);
  const marker = new Uint8Array(values.get('folder/' + PLAIN_KEY));
  marker[0] ^= 1;
  await assert.rejects(raw.list(), /无法核验明文模式/);
  await assert.rejects(raw.assertPlain(), /无法核验明文模式/);
  marker[0] ^= 1;
  env.pending = null;
  await migrationTest(env, true, id).run();
  const restored = await openRemote(raw, env.stored, id);
  assert.deepEqual(await restored.get('big.bin', (await restored.list()).get('big.bin')), big);
  env.pending = null;
  const decrypt = migrationTest(env, false, id);
  decrypt.opts.limitMiB = 3;
  await decrypt.run();
  await raw.assertPlain();
  assert.equal(text(values.get('folder/A.md')), 'a');
  assert.equal(text(values.get('folder/B.md')), 'b');
  assert.equal(text(values.get('other/A.md')), 'x');
  assert.ok(![...values.keys()].some(k => k.startsWith('folder/' + ENCRYPTED_PREFIX)));
});

test('批量保留、选版和合并均按目标模式备份，含加密摘要，插件副本不进入安装清单', async () => {
  for (const encrypt of [true, false]) {
    const env = await fixture();
    const { raw, remote, latest } = env;
    const decisions = new Map([
      ['文件.md', { choice: 'both' }], ['甲.jpg', { choice: 'plain' }],
      ['文档/乙.pdf', { choice: 'encrypted' }], [note, { choice: 'merge', text: '合并后的正文' }],
      [plugin, { choice: 'both' }]
    ]);
    const original = encrypt ? '明文' : '加密', destination = encrypt ? '加密' : '明文';
    for (const path of decisions.keys()) {
      raw.put(path, data('明文版 ' + path));
      await remote.put(path, data('加密版 ' + path));
    }
    const collision = '文件（' + original + '副本）.md';
    await (encrypt ? remote : raw).put(collision, data('已有文件'));
    const { run, hooks } = migrationTest(env, encrypt);
    hooks.resolveConflicts = async ({ conflicts, readNote }) => {
      assert.equal(conflicts.length, 5);
      assert.deepEqual(await readNote(conflicts.find(r => r.path === note)),
        { plain: '明文版 ' + note, encrypted: '加密版 ' + note });
      assert.equal(conflicts.find(r => r.path === plugin).canMerge, false);
      return decisions;
    };
    const result = await run();
    assert.equal(result.count, 5);
    assert.ok(latest(SWITCH_KEY).deleted);
    const output = encrypt ? remote : raw;
    const list = encrypt ? await remote.list() : raw.listForMigration();
    const check = async (path, expected) => {
      assert.ok(list.has(path), path);
      assert.equal(text(await output.get(path, list.get(path))), expected);
      if (encrypt && path !== plugin && path !== collision) assert.equal(list.get(path).digest, await sha256(data(expected)));
    };
    await check(collision, '已有文件');
    await check('文件（' + original + '副本 2）.md', original + '版 文件.md');
    await check('文件.md', destination + '版 文件.md');
    await check('甲.jpg', '明文版 甲.jpg');
    await check('云笺迁移备份/甲（加密副本）.jpg', '加密版 甲.jpg');
    await check('文档/乙.pdf', '加密版 文档/乙.pdf');
    await check('云笺迁移备份/文档/乙（明文副本）.pdf', '明文版 文档/乙.pdf');
    await check(note, '合并后的正文');
    for (const side of ['明文', '加密']) {
      await check('云笺迁移备份/' + note.replace('.md', '（' + side + '副本）.md'), side + '版 ' + note);
    }
    await check(plugin, destination + '版 ' + plugin);
    await check('云笺迁移备份/插件包/example-plugin（' + original + '副本）.json', original + '版 ' + plugin);
    assert.equal([...list.keys()].filter(k => k.startsWith(PLUGIN_PREFIX)).length, 1);
    if (encrypt) assert.ok([...raw.listForMigration().keys()].every(k => k.startsWith(ENCRYPTED_PREFIX)));
    else assert.ok([...list.keys()].every(k => !k.startsWith(ENCRYPTED_PREFIX)));
  }
});

test('关闭冲突面板保留原件和切换锁，重开时只展示未决项，确认后才撤锁', async () => {
  const env = await fixture();
  const { raw, remote, latest } = env;
  raw.put(note, data('旧'));
  await remote.put(note, data('加密版本'));
  await remote.put('later.md', data('末项'));
  const { run, hooks } = migrationTest(env, false);
  hooks.resolveConflicts = () => undefined;
  assert.deepEqual(await run(), { count: 1, remaining: 1 });
  assert.ok(latest(SWITCH_KEY).bytes && latest(headerKey).bytes);
  assert.ok(latest(remote.key(note)).bytes);
  assert.equal(text(latest(note).bytes), '旧');
  assert.equal(text(latest('later.md').bytes), '末项');
  assert.equal(env.pending.remaining, 1);
  hooks.resolveConflicts = ({ conflicts }) => {
    assert.deepEqual(conflicts.map(c => c.path), [note]);
    return new Map([[note, { choice: 'encrypted' }]]);
  };
  assert.equal((await run()).count, 2);
  assert.equal(text(latest(note).bytes), '加密版本');
  assert.ok(latest(headerKey).deleted && latest(SWITCH_KEY).deleted);
});

test('合并覆盖成功但应答丢失，重启从校验断点继续，不再写副本或要求重做合并', async () => {
  const env = await fixture();
  const { raw, remote, latest, history } = env;
  raw.put(note, data('原始明文'));
  await remote.put(note, data('加密版'));
  const { run, hooks, records } = migrationTest(env, true);
  hooks.resolveConflicts = () => new Map([[note, { choice: 'merge', text: '用户编辑结果' }]]);
  const put = raw.put, key = remote.key(note);
  raw.put = (k, bytes, prior) => {
    const etag = put(k, bytes, prior);
    if (k === key) throw Error('写入响应丢失');
    return etag;
  };
  await assert.rejects(run(), /写入响应丢失/);
  assert.equal(text(latest(note).bytes), '原始明文');
  const record = records.get(note);
  assert.equal(record.copies.length, 2);
  assert.ok(!JSON.stringify(record).includes('用户编辑结果'));
  raw.put = put;
  hooks.resolveConflicts = () => assert.fail('不应再次询问已写入的合并结果');
  await run();
  assert.ok(latest(note).deleted);
  assert.equal(history.get(key).length, 2);
  const list = await remote.list();
  assert.equal(text(await remote.get(note, list.get(note))), '用户编辑结果');
  for (const copy of record.copies) assert.equal(history.get(remote.key(copy.path)).length, 1);
});

test('冲突副本回读失败时不覆盖目标，处理期间目标被外部修改时保留源', async () => {
  const env = await fixture();
  const { raw, remote, latest } = env;
  raw.put(note, data('明文'));
  await remote.put(note, data('加密版'));
  const { run, hooks } = migrationTest(env, false);
  hooks.resolveConflicts = () => new Map([[note, { choice: 'encrypted' }]]);
  const get = raw.get;
  raw.get = (key, item) => key.startsWith('云笺迁移备份/') ? data('错误') : get(key, item);
  await assert.rejects(run(), /回读内容不同/);
  assert.equal(text(latest(note).bytes), '明文');
  assert.ok(latest(remote.key(note)).bytes);
  raw.get = get;
  hooks.resolveConflicts = () => {
    raw.put(note, data('另一个版本'), latest(note));
    return new Map([[note, { choice: 'encrypted' }]]);
  };
  await assert.rejects(run());
  assert.equal(text(latest(note).bytes), '另一个版本');
  assert.ok(latest(remote.key(note)).bytes);
});

test('同名目标和合并结果超限时保留原件，只有未决定的普通冲突需要继续切换', async () => {
  const env = await fixture();
  const { raw, remote } = env;
  for (const path of ['big.md', 'merge.md', 'pending.md']) {
    raw.put(path, data('source'));
    await remote.put(path, path === 'big.md' ? new ArrayBuffer(3 * 1024 * 1024) : data('dest'));
  }
  const { hooks, run } = migrationTest(env, true);
  const choices = new Map([['merge.md', { choice: 'merge', text: '中'.repeat(1024 * 1024) }]]);
  hooks.resolveConflicts = ({ conflicts }) => {
    assert.deepEqual(conflicts.map(row => row.path), ['merge.md', 'pending.md']);
    return choices;
  };
  assert.deepEqual(await run(), { count: 0, remaining: 1 });
  choices.set('pending.md', { choice: 'both' });
  const result = await run();
  assert.equal(result.skipped, 2);
  assert.equal(result.count, 1);
  assert.ok(env.latest(SWITCH_KEY).deleted);
  for (const path of ['big.md', 'merge.md']) {
    assert.equal(text(env.latest(path).bytes), 'source');
    assert.equal(env.history.get(remote.key(path)).length, 1);
  }
});

test('超限明文及同名冲突不读不删，其他文件完成加密并释放锁', async () => {
  const env = await fixture();
  const large = new ArrayBuffer(2 * 1024 * 1024 + 1);
  env.raw.put(note, large);
  env.raw.put('超限.bin', large);
  await env.remote.put(note, data('x'));
  env.raw.put('小文件.md', data('继续'));
  const { run, hooks, preview } = migrationTest(env, true);
  hooks.resolveConflicts = () => assert.fail('超限项不得进入冲突面板');
  assert.deepEqual((await preview()).skipped, new Set([note, '超限.bin']));
  const result = await run();
  assert.equal(result.count, 1);
  assert.equal(result.skipped, 2);
  assert.equal(result.remaining, undefined);
  assert.ok(env.latest(SWITCH_KEY).deleted);
  assert.ok(env.latest('小文件.md').deleted);
  for (const path of [note, '超限.bin']) {
    assert.equal(env.latest(path).bytes, large);
    assert.ok(!env.reads.includes(path));
  }
});

test('关闭加密跳过超限密文，明文模式可用，再次开启后原密文可读', async () => {
  const env = await fixture();
  const { raw, remote, stored, id } = env;
  const large = new ArrayBuffer(2 * 1024 * 1024 + 1);
  await remote.put(note, large);
  const key = remote.key(note);
  const result = await migrationTest(env, false).run();
  assert.equal(result.skipped, 1);
  assert.ok(!env.reads.includes(key));
  assert.ok(env.latest(SWITCH_KEY).deleted);
  await S3.prototype.assertPlain.call({ ...raw, checkPlainMarker: S3.prototype.checkPlainMarker });
  await assert.rejects(openRemote(raw, stored, id), /明文同步/);
  env.pending = null;
  await migrationTest(env, true).run();
  const restored = await openRemote(raw, stored, id);
  assert.deepEqual(await restored.get(note, (await restored.list()).get(note)), large);
});

test('保留两份时避开同名目录，副本写入后丢失回执，继续时先验证并复用该副本', async () => {
  const env = await fixture();
  const { raw, remote, latest, history } = env;
  raw.put('原件.md', data('A'));
  await remote.put('原件.md', data('BB'));
  await remote.put('原件（明文副本）.md/目录内.md', data('已有目录'));
  const { run, hooks, records } = migrationTest(env, true);
  hooks.resolveConflicts = () => new Map([['原件.md', { choice: 'both' }]]);
  const put = raw.put, backup = '原件（明文副本 2）.md', key = remote.key(backup);
  raw.put = (k, bytes, prior) => {
    const etag = put(k, bytes, prior);
    if (k === key) throw Error('副本回执丢失');
    return etag;
  };
  await assert.rejects(run(), /副本回执丢失/);
  assert.equal(records.get('原件.md').writing.path, backup);
  assert.ok(latest('原件.md').bytes);
  raw.put = put;
  await run();
  assert.equal(history.get(key).length, 1);
  const list = await remote.list();
  assert.equal(list.size, 3);
  assert.equal(text(await remote.get(backup, list.get(backup))), 'A');
  assert.ok(latest('原件.md').deleted);
});

test('设置对象参与明文与加密双向迁移，不进入笔记清单，原始 Obsidian 目录仍排除', async () => {
  const env = await fixture(false);
  const path = '.vault-s3-sync/settings-v1/editor.json', bytes = data('{"showLineNumber":true}');
  env.raw.put(path, bytes);
  env.raw.put('.obsidian/app.json', data('{"ignored":true}'));
  const first = migrationTest(env, true);
  assert.deepEqual([...(await first.preview()).source.keys()], [path]);
  const { id } = await first.run();
  const secure = await openRemote(env.raw, env.stored, id);
  assert.ok(env.latest(path).deleted);
  const list = await secure.list();
  assert.deepEqual(await secure.get(path, list.get(path)), bytes);
  assert.equal(secure.files.has(path), false);
  env.pending = null;
  assert.equal((await migrationTest(env, false, id).run()).count, 1);
  assert.deepEqual(env.latest(path).bytes, bytes);
  assert.equal(text(env.latest('.obsidian/app.json').bytes), '{"ignored":true}');
});

test('迁移时的设置冲突副本保留在专属目录，不作为笔记下载或覆盖当前设置', async () => {
  const env = await fixture();
  const prefix = '.vault-s3-sync/settings-v1/', key = prefix + 'editor.json';
  env.raw.put(key, data('{"showLineNumber":true}'));
  await env.remote.put(key, data('{"showLineNumber":false}'));
  const migration = migrationTest(env, true);
  migration.hooks.resolveConflicts = () => new Map([[key, { choice: 'both' }]]);
  assert.equal((await migration.run()).count, 1);
  const list = await env.remote.list();
  const copy = [...list.keys()].find(k => k.startsWith(prefix + 'backup-'));
  assert.equal(list.size, 2);
  assert.ok(copy);
  assert.equal(text(await env.remote.get(copy, list.get(copy))), '{"showLineNumber":true}');
  assert.equal(text(await env.remote.get(key, list.get(key))), '{"showLineNumber":false}');
  const local = { files: () => new Map(), folders: () => [], normal: p => p };
  assert.deepEqual(await planSync(local, env.remote, new Map()), []);
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '明文') +
  '批量更改属性后电脑和手机逐篇同步，恢复旧版不影响其余笔记', async () => {
  const { raw, remote = raw, stored, id } = await fixture(encrypted);
  raw.getOssCrc64 = () => null;
  raw.remove = assert.fail;
  const mobile = encrypted ? await openRemote(raw, stored, id) : raw;
  const original = new Map(Array.from({ length: 12 }, (_, i) => ['日记/' + i + '.md', data('---\n天气: 晴\n---\n正文' + i)]));
  const pc = new Map(original), phone = new Map();
  function writable(files, mobile) {
    const local = device(files, mobile);
    local.write = async (p, bytes, hash) => {
      assert.equal(hash, files.has(p) ? await sha256(files.get(p)) : null);
      files.set(p, bytes);
    };
    return local;
  }
  const a = writable(pc, false), b = writable(phone, true);
  const ba = new Map(), bb = new Map();
  async function check(local, cloud, baseline, action, count) {
    const rows = await planSync(local, cloud, baseline, noop, undefined, { manual: true });
    assert.equal(rows.length, original.size);
    assert.equal(rows.filter(r => r.action === action).length, count);
    assert.ok(rows.every(r => r.action === action || r.action === 'same'));
    const result = await applyPlan(rows, local, cloud, baseline, noop);
    assert.equal(result[action], count);
  }
  await check(a, remote, ba, 'up', 12);
  await check(b, mobile, bb, 'down', 12);
  assert.deepEqual(phone, original);
  for (const [path, body] of pc) pc.set(path, data(text(body).replace('晴', '晴天☀️')));
  await check(a, remote, ba, 'up', 12);
  await check(b, mobile, bb, 'down', 12);
  assert.deepEqual(phone, pc);
  await check(a, remote, ba, 'up', 0);
  await check(b, mobile, bb, 'up', 0);
  const selected = '日记/3.md';
  for (const [path, body] of original) {
    const { versions } = await mobile.versionPage(path);
    assert.equal(versions.length, 2);
    assert.deepEqual(await mobile.readVersion(path, versions[1]), body);
    assert.deepEqual(await mobile.readVersion(path, versions[0]), pc.get(path));
  }
  const { versions: [current, old] } = await mobile.versionPage(selected);
  const previous = phone.get(selected);
  const restored = await commitNote({ path: selected, entry: current, size: previous.byteLength,
    hash: bb.get(selected).hash, text: text(await mobile.readVersion(selected, old)) },
    b, mobile, (path, snapshot) => { assert.equal(path, selected); assert.equal(snapshot.text, text(previous)); }, noop, 1024);
  bb.set(selected, restored);
  await mobile.publishDigests?.(bb, noop);
  await check(a, remote, ba, 'down', 1);
  assert.deepEqual(pc, phone);
  assert.deepEqual(pc.get(selected), original.get(selected));
  await check(b, mobile, bb, 'up', 0);
  for (const path of pc.keys()) {
    const { versions } = await remote.versionPage(path);
    assert.equal(versions.length, path === selected ? 3 : 2);
    if (path === selected) assert.deepEqual(await remote.readVersion(path, versions[1]), previous);
  }
});

for (const encrypted of [false, true]) {
  test((encrypted ? '加密' : '明文') + '单侧移除须手动确认，电脑删除云端后手机可移除独立修改的副本，无回传', async () => {
    const { raw, remote = raw, id, stored, history } = await fixture(encrypted);
    const mobile = encrypted ? await openRemote(raw, stored, id) : raw;
    const computerFiles = new Map([[note, data('原稿')]]), phoneFiles = new Map();
    const computer = device(computerFiles), phone = device(phoneFiles, true);
    phone.write = (path, bytes) => phoneFiles.set(path, bytes);
    phone.stamp = () => 'phone';
    const trash = new Map();
    phone.trash = (path, size, stamp) => {
      assert.equal(stamp, 'phone');
      trash.set(path, phoneFiles.get(path));
      phoneFiles.delete(path);
    };
    const { baseline: pc } = await sync(computer, remote);
    const { baseline: cell } = await sync(phone, mobile);
    computerFiles.delete(note);
    phoneFiles.set(note, data('手机上传'));
    assert.equal((await sync(phone, mobile, cell)).counts.up, 1);
    const key = encrypted ? remote.key(note) : note;
    const rows = await planSync(computer, remote, pc, noop, undefined, { manual: true });
    assert.equal(rows[0].action, 'missing');
    const apply = options => applyPlan(rows, computer, remote, pc, noop, noop, options);
    assert.equal((await apply({})).missing, 1);
    const approve = async (plan, choice) => {
      const plugin = { settings: { deleteBatchLimit: 10 } };
      const approval = ui.preview({}, plan, 'notes', plugin, { hits: 0, reads: 1 });
      const page = plugin.dialog;
      const field = page.list.children[0].fields[0];
      assert.ok(field.options.includes(choice));
      field.change(choice);
      assert.equal(page.deleteReview.settingEl.style.display, '');
      page.batchToggle.change(true);
      page.execute.click();
      return approval;
    };
    const accepted = await approve(rows, 'deleteRemote');
    assert.equal((await apply({ manual: false, deleteMode: 'scheduled', ...accepted })).missing, 1);
    assert.equal((await apply({})).pendingDelete, 1);
    assert.equal(history.get(key).length, 2);
    assert.equal((await apply(accepted)).deleteRemote, 1);
    assert.equal(pc.size, 0);
    phoneFiles.set(note, data('手机未上传的新稿'));
    const pending = await planSync(phone, mobile, cell, noop, undefined, { manual: true });
    assert.equal(pending[0].action, 'missing');
    const approved = await approve(pending, 'trashLocal');
    assert.equal((await applyPlan(pending, phone, mobile, cell, noop, noop, approved)).trashLocal, 1);
    assert.equal(text(trash.get(note)), '手机未上传的新稿');
    assert.equal(cell.size, 0);
    assert.deepEqual((await sync(phone, mobile, cell)).rows, []);
    assert.deepEqual((await sync(computer, remote, pc)).rows, []);
    assert.equal(history.get(key).length, 3);
    assert.equal(history.get(key)[0].deleted, true);
  });
}

async function startMixed(env) {
  const { opts, run } = migrationTest(env, true);
  env.raw.mixed = opts.mixed = true;
  const { id } = await run();
  env.raw.scope = destination({ ...settings, encryptionId: id }).scope;
  env.raw.getOssCrc64 = (path, entry) => digestBytes(env.latest(path).bytes, entry.size, { crc64: true }).then(d => d.crc64);
  return openRemote(env.raw, env.stored, id);
}

test('混合同步沿用明文，电脑仅上传新增和修改，手机能下载两种格式且不回传', async () => {
  const env = await fixture(false);
  const { raw, stored, latest, history } = env;
  const files = new Map([['保留.pdf', data('pdf')], [note, data('old')]]);
  for (const [path, bytes] of files) raw.put(path, bytes);
  const old = latest(note), kept = latest('保留.pdf');
  const desktop = await startMixed(env);
  assert.equal(latest(note), old);
  assert.equal(latest('保留.pdf'), kept);
  assert.ok(!env.reads.includes(note));
  const local = device(files);
  const first = await sync(local, desktop);
  assert.deepEqual(first.rows.map(row => row.action), ['same', 'same']);
  assert.equal(first.counts.up, 0);
  const phoneFiles = new Map(), phone = device(phoneFiles, true);
  phone.write = (path, bytes) => phoneFiles.set(path, bytes);
  const reader = async () => openRemote(raw, stored, await sha256(latest(headerKey).bytes));
  const initial = await sync(phone, await reader());
  assert.equal(initial.counts.down, 2);
  assert.deepEqual(phoneFiles, files);
  files.set(note, data('modified'));
  files.set('新增.md', data('new'));
  const edited = await sync(local, await reader(), first.baseline);
  assert.equal(edited.counts.up, 2);
  assert.ok(latest(note).deleted);
  assert.ok(!latest('新增.md'));
  assert.equal(latest('保留.pdf'), kept);
  for (const path of [note, '新增.md']) assert.ok(latest(desktop.key(path)));
  const follow = await sync(phone, await reader(), initial.baseline);
  assert.equal(follow.counts.down, 2);
  assert.equal(follow.counts.up, 0);
  assert.deepEqual(phoneFiles, files);
  assert.equal((await sync(local, await reader(), first.baseline)).counts.up, 0);
  assert.equal(history.get(desktop.key(note)).length, 1);
});

test('混合同步用原目录基线识别首轮修改，旧版或缺少模式标记时拒绝同步', async () => {
  const env = await fixture(false);
  const { raw, stored, latest, history } = env;
  const original = data('原稿');
  const etag = raw.put(note, original);
  const cloud = await startMixed(env);
  const id = await sha256(latest(headerKey).bytes);
  assert.ok(mixedKey < headerKey);
  assert.ok(!text(latest(mixedKey).bytes).includes(note));
  const previousBaseline = new Map([[note, { etag, hash: await sha256(original) }]]);
  const local = device(new Map([[note, data('在开启前修改')]]));
  const rows = await planSync(local, cloud, new Map(), noop, undefined, { manual: true, previousBaseline });
  assert.equal(rows[0].action, 'up');
  await assert.rejects(openRemote({ ...raw, mixed: false }, stored, id), /混合同步/);
  await assert.rejects(migrationTest({ ...env, id }, true).preview(), /混合同步/);
  const bytes = latest(mixedKey).bytes;
  new Uint8Array(bytes)[15] ^= 1;
  await assert.rejects(openRemote(raw, stored, id), /认证失败/);
  history.delete(mixedKey);
  await assert.rejects(openRemote(raw, stored, id), /标记缺失/);
  await assert.rejects(cloud.list(), /清单或密钥/);
});

test('混合同步仅接纳登记的明文，外部覆盖、并发写入或校验失败时不清理原件', async () => {
  const env = await fixture(false);
  const { raw, latest } = env;
  raw.put(note, data('原件'));
  const remote = await startMixed(env);
  raw.put('外来.md', data('未授权'));
  const entries = await remote.list();
  assert.deepEqual([...entries.keys()], [note]);
  const original = latest(note);
  const read = raw.get;
  raw.get = (key, item) => key === remote.key(note) ? new ArrayBuffer(item.size) : read(key, item);
  await assert.rejects(remote.put(note, data('改动'), entries.get(note)), /认证失败/);
  assert.equal(latest(note), original);
  raw.get = read;
  const again = await remote.list();
  assert.ok(!again.get(note).plain);
  assert.equal(text(await remote.get(note, again.get(note))), '改动');
  await assert.rejects(remote.put(note, data('第二台设备'), entries.get(note)));
  await assert.rejects(remote.remove(note, again.get(note), noop));
  assert.ok(!latest(remote.key(note)).deleted);
  raw.put(note, data('外部覆盖'), original);
  await assert.rejects(remote.list(), /原明文已在云端被替换/);
  assert.equal(text(latest(note).bytes), '外部覆盖');
});

test('混合同步从已有密文目录启用，拒绝同名双版本，支持退出到全量加密或明文', async () => {
  for (const encrypt of [true, false]) {
    const env = await fixture();
    const { raw, remote, stored, id, latest } = env;
    await remote.put(note, data('密文'));
    raw.put(note, data('冲突'));
    await assert.rejects(startMixed(env), /同名冲突/);
    await raw.remove(note, latest(note), noop);
    raw.put('老文件.md', data('旧文件'));
    const mixed = await startMixed(env);
    assert.equal((await mixed.list()).size, 2);
    await assert.rejects(remote.list(), /切换/);
    const { opts, run } = migrationTest(env, encrypt);
    opts.leavingMixed = true;
    await run();
    raw.mixed = false;
    const normal = encrypt ? await openRemote(raw, stored, id) : raw;
    const files = await normal.list(null, '');
    for (const [path, expected] of [[note, '密文'], ['老文件.md', '旧文件']]) {
      assert.equal(text(await normal.get(path, files.get(path))), expected);
      if (encrypt) assert.ok(latest(path).deleted);
    }
    await assert.rejects(mixed.assertMode(), /混合同步/);
  }
});

test('明文改为密文后仍可核对历史版本，云端回收站不把转换当成删除', async () => {
  const env = await fixture(false);
  const { raw, latest } = env;
  raw.put(note, data('旧稿'));
  raw.put('移除.md', data('移除'));
  const remote = await startMixed(env);
  const list = await remote.list();
  const old = (await remote.versionPage(note)).versions[0];
  assert.equal(text(await remote.readVersion(note, old)), '旧稿');
  await remote.put(note, data('新稿'), list.get(note));
  const current = await remote.versionPage(note);
  assert.equal(text(await remote.readVersion(note, current.versions[0])), '新稿');
  const previous = (await remote.versionPage(note, current.next)).versions.find(v => !v.deleted);
  assert.equal(text(await remote.readVersion(note, previous)), '旧稿');
  await remote.remove('移除.md', list.get('移除.md'), noop);
  const bin = await remote.deletedNotes(noop);
  assert.deepEqual(bin.map(row => row.path), ['移除.md']);
  await remote.put('移除.md', data('恢复'), bin[0].marker);
  assert.ok(latest('移除.md').deleted);
  assert.equal((await remote.deletedNotes(noop)).length, 0);
});

test('混合同步识别普通 S3 的 MD5，手机只下载缺失项，改名后只保留密文新路径', async () => {
  const env = await fixture(false);
  env.raw.oss = false;
  const bytes = data('same');
  env.raw.put(note, bytes);
  env.latest(note).etag = '"' + (await digestBytes(bytes, bytes.byteLength)).md5 + '"';
  const mixed = await startMixed(env);
  const files = new Map([[note, bytes]]);
  const local = device(files);
  const { baseline, counts } = await sync(local, mixed);
  assert.equal(counts.up + counts.down + counts.review, 0);
  const next = '改名.md';
  files.delete(note);
  files.set(next, bytes);
  const { rows } = await sync(local, mixed, baseline);
  assert.equal(rows.find(row => row.path === next).action, 'move');
  assert.ok(env.latest(note).deleted);
  assert.ok(!env.latest(next));
  const phone = device(new Map(), true);
  phone.write = (path, contents) => { assert.equal(path, next); assert.deepEqual(contents, bytes); };
  assert.equal((await sync(phone, mixed)).counts.down, 1);
});

test('混合同步保留超限附件及明文插件、设置，分类预览不混入笔记，更新后只写密文', async () => {
  const env = await fixture(false);
  const config = '.vault-s3-sync/settings-v1/editor.json';
  const huge = new ArrayBuffer(2 * 1024 * 1024 + 1);
  env.raw.put('大文件.pdf', huge);
  env.raw.put(plugin, data('original'));
  env.raw.put(config, data('old settings'));
  env.raw.pluginTail = env.raw.get;
  const remote = await startMixed(env);
  const rows = await planSync(device(new Map(), true), remote, new Map(), noop, undefined, { downloadLimitMiB: 1 });
  assert.deepEqual(rows.map(row => [row.path, row.action]), [['大文件.pdf', 'skip']]);
  assert.ok(!env.reads.includes('大文件.pdf'));
  const packages = await remote.list(null, PLUGIN_PREFIX);
  const configs = await remote.list(null, '.vault-s3-sync/settings-v1/');
  assert.deepEqual([...packages.keys()], [plugin]);
  assert.deepEqual([...configs.keys()], [config]);
  assert.equal(text(await remote.pluginTail(plugin, packages.get(plugin))), 'original');
  for (const [path, item] of [...packages, ...configs]) {
    assert.ok(item.plain);
    await remote.put(path, data('updated'), item);
    assert.ok(env.latest(path).deleted);
    assert.equal(text(await remote.get(path, (await remote.list()).get(path))), 'updated');
  }
  assert.equal(env.latest('大文件.pdf').bytes, huge);
});

const newPass = 'another independent password';
test('重设前核验本机密钥、目标和输入，缺失、损坏、切换中或无法保存时不改写密钥文件', async () => {
  const { raw, id, stored, history, latest } = await fixture();
  const reset = (storage, password = newPass, confirmation = password) =>
    resetPassword(raw, storage, id, password, confirmation, noop);
  await assert.rejects(reset(secrets()), /缺少密钥/);
  await assert.rejects(reset(stored, ''), /12/);
  await assert.rejects(reset(stored, ' short '), /12/);
  await assert.rejects(reset(stored, newPass, ''), /不一致/);
  await assert.rejects(reset(stored, pass), /相同/);
  const invalid = secrets();
  invalid.setSecret([...stored.keys.keys()][0], 'a'.repeat(43));
  await assert.rejects(reset(invalid), /密码错误/);
  await assert.rejects(reset({ ...stored, setSecret: noop }), /无法保存/);
  assert.equal(history.size, 1);
  assert.equal(history.get(headerKey).length, 1);
  const current = latest(headerKey);
  new Uint8Array(current.bytes)[15] ^= 1;
  await assert.rejects(reset(stored), /加密信息/);
  new Uint8Array(current.bytes)[15] ^= 1;
  raw.put(SWITCH_KEY, data('pending'));
  await assert.rejects(reset(stored), /正在切换/);
  history.clear();
  await assert.rejects(reset(stored), /加密信息/);
  assert.equal(history.size, 0);
});

test('连续重设后离线设备可跨次解锁，拒绝无关目标、损坏记录和回退，历史密文仍可读', async () => {
  const { raw, stored, id, remote, latest, history } = await fixture();
  const phone = secrets();
  await setupEncryption(raw, phone, pass);
  await remote.put(note, data('正文'));
  const first = await resetPassword(raw, stored, id, newPass, newPass, noop);
  const lastPass = newPass + ' 2';
  const second = await resetPassword(raw, stored, first, lastPass, lastPass, noop, id);
  const unlock = (storage, pin) => setupEncryption(raw, storage, lastPass, '', pin);
  await assert.rejects(openRemote(raw, phone, id), /重新解锁/);
  await assert.rejects(setupEncryption(raw, secrets(), newPass), /密码错误/);
  await assert.rejects(unlock(phone, '0'.repeat(64)), /改密记录/);
  const proof = latest('.vault-s3-sync/key-changes-v1/' + second);
  new Uint8Array(proof.bytes)[1] ^= 1;
  await assert.rejects(unlock(phone, id), /认证失败/);
  new Uint8Array(proof.bytes)[1] ^= 1;
  assert.equal(await unlock(phone, id), second);
  assert.equal(await unlock(secrets(), first), second);
  const reader = await openRemote(raw, phone, second);
  assert.equal(await originalId(reader, second), id);
  assert.equal(reader.key(note), remote.key(note));
  assert.equal(text(await reader.get(note, (await reader.list()).get(note))), '正文');
  assert.equal(history.get(reader.key(note)).length, 1);
  raw.put(headerKey, history.get(headerKey)[1].bytes, latest(headerKey));
  await assert.rejects(setupEncryption(raw, phone, newPass, '', second), /改密记录/);
});

test('重设写入前发生并发变更时停止，写入后回执丢失可用新密码恢复', async () => {
  for (const before of [true, false]) {
    const { raw, id, stored, history, latest } = await fixture();
    const put = raw.put;
    raw.put = (key, bytes, previous) => {
      if (key === headerKey) {
        assert.equal(previous.etag, latest(headerKey).etag);
        put(key, bytes, previous);
        throw Error('应答丢失');
      }
      const result = put(key, bytes, previous);
      if (before) put(SWITCH_KEY, data('切换中'));
      return result;
    };
    await assert.rejects(resetPassword(raw, stored, id, newPass, newPass, noop), before ? /切换/ : /应答丢失/);
    if (before) assert.equal(history.get(headerKey).length, 1);
    else {
      const fresh = await setupEncryption(raw, stored, newPass, '', id);
      assert.ok(await openRemote(raw, stored, fresh));
      assert.equal(history.get(headerKey).length, 2);
    }
  }
});

test('混合同步重设不重传明文、密文和清单，手机重新解锁后能继续双向同步', async () => {
  const env = await fixture(false);
  const { raw, stored, latest, history } = env;
  raw.put('已有.md', data('原文'));
  const desktop = await startMixed(env);
  const id = await sha256(latest(headerKey).bytes);
  const phoneStore = secrets();
  await setupEncryption(raw, phoneStore, pass);
  const pcFiles = new Map([['已有.md', data('原文')], [note, data('电脑原稿')]]);
  const pc = device(pcFiles);
  pc.write = (path, bytes) => pcFiles.set(path, bytes);
  const first = await sync(pc, desktop);
  const kept = [...history.keys()].filter(k => k !== headerKey).map(k => [k, latest(k)]);
  const next = await resetPassword(raw, stored, id, newPass, newPass, noop);
  for (const [k, v] of kept) assert.equal(latest(k), v);
  assert.equal(await setupEncryption(raw, phoneStore, newPass, '', id), next);
  const phoneFiles = new Map(), phone = device(phoneFiles, true);
  phone.write = (path, bytes) => phoneFiles.set(path, bytes);
  const initial = await sync(phone, await openRemote(raw, phoneStore, next));
  assert.equal(initial.counts.down, 2);
  assert.deepEqual(phoneFiles, pcFiles);
  phoneFiles.set(note, data('来自手机的新稿'));
  const upload = await sync(phone, await openRemote(raw, phoneStore, next), initial.baseline);
  assert.equal(upload.counts.up, 1);
  const download = await sync(pc, await openRemote(raw, stored, next), first.baseline);
  assert.equal(download.counts.down, 1);
  assert.deepEqual(pcFiles, phoneFiles);
  assert.equal((await sync(pc, await openRemote(raw, stored, next), first.baseline)).counts.up, 0);
  assert.equal(history.get(desktop.key(note)).length, 2);
  assert.equal(history.get('已有.md').length, 1);
});

test('混合模式批量清理旧明文和新密文插件，保留笔记及设置', async () => {
  const env = await fixture(false);
  const pack = id => data(JSON.stringify({ 'main.js': '// local', 'manifest.json': JSON.stringify({ id, name: id, version: '1' }) }));
  const config = '.vault-s3-sync/settings-v1/editor.json';
  env.raw.put(note, data('old'));
  env.raw.put(config, data('config'));
  env.raw.put(plugin, pack('example-plugin'));
  const remote = await startMixed(env);
  await remote.put(PLUGIN_PREFIX + 'another.json', pack('another'));
  const files = new Map([['.custom/plugins', true]]);
  const adapter = { list: () => ({ folders: [] }), exists: k => files.has(k), mkdir: k => files.set(k, true),
    write: (k, v) => files.set(k, v), read: k => files.get(k) };
  const local = { configDir: '.custom', vault: { adapter } };
  const app = { loadLocalStorage: noop, saveLocalStorage: noop };
  const { cleanup } = await pluginCatalog(local, remote, [], 5, app);
  assert.equal(cleanup.length, 2);
  assert.equal(cleanup.filter(r => r.entry.plain).length, 1);
  await cleanPluginBackups({ local, app, settings: { downloadLimitMiB: 5 } }, remote, cleanup, noop, noop);
  assert.equal((await remote.list(null, PLUGIN_PREFIX)).size, 0);
  assert.equal(text(env.latest(note).bytes), 'old');
  assert.equal(text(env.latest(config).bytes), 'config');
});

for (const indexed of [false, true]) for (const encrypted of [false, true]) test((indexed ? '云端索引' : '本地索引') + (encrypted ? '加密' : '明文') + '目录增量预览与应用：电脑、云端、手机双向更新', async () => {
  const { raw, remote = raw, history, stored, id } = await fixture(encrypted);
  raw.getOssCrc64 = () => null;
  let listings = 0;
  raw.assertPlain = noop;
  const list = raw.list;
  raw.list = (...args) => { listings++; return list(...args); };
  const options = { cloudIndex: indexed };
  const other = '附件/保留.png';
  function client(mobile, server) {
    const files = new Map(), scan = new ScanSession(), baseline = new Map();
    const local = device(files, mobile), refs = new Map();
    const write = (path, bytes) => {
      files.set(path, bytes);
      const ref = refs.get(path) ?? { path, stat: { mtime: 1, ctime: 1 } };
      ref.stat.size = bytes.byteLength;
      ref.stat.mtime++;
      if (refs.has(path)) scan.modified(ref);
      else scan.changed(path);
      refs.set(path, ref);
    };
    local.write = write;
    local.files = () => new Map([...refs].map(([path, ref]) => [path, { ref, ...ref.stat }]));
    local.stamp = path => String(refs.get(path).stat.mtime);
    const preview = (manual = !indexed) => planSync(local, server, baseline, noop, new DigestCache(), { scan, manual, ...options });
    const apply = rows => applyPlan(rows, local, server, baseline, noop, noop, options);
    return { preview, apply, files, write, scan, server };
  }
  const pc = client(false, remote);
  const phone = client(true, encrypted ? await openRemote(raw, stored, id) : { ...raw });
  assert.deepEqual(await pc.preview(), []);
  pc.write(note, data('one'));
  pc.write(other, data('keep'));
  assert.equal((await pc.apply(await pc.preview())).up, 2);
  assert.equal((await phone.apply(await phone.preview())).down, 2);
  for (const [source, target, value] of [[pc, phone, 'two'], [phone, pc, 'new']]) {
    for (const side of [pc, phone]) await side.apply(await side.preview());
    if (indexed) {
      const before = listings;
      assert.deepEqual(await target.preview(), []);
      assert.equal(listings, before, '无变化时不列举云端');
    }
    source.write(note, data(value));
    for (const [side, action] of [[source, 'up'], [target, 'down']]) {
      const before = listings;
      let preview = await side.preview(value === 'two');
      if (indexed && value === 'two') {
        assert.deepEqual(preview.map(r => [r.path, r.action]), [[note, action]]);
        preview = await side.preview(true);
      }
      if (indexed) assert.equal(listings, before, '取消后重新预览也只核验变化的文件');
      assert.deepEqual(preview.map(r => [r.path, r.action]), [[note, action]]);
      assert.equal((await side.apply(preview))[action], 1);
    }
    assert.deepEqual(pc.files, phone.files);
    assert.equal(text(pc.files.get(note)), value);
    assert.equal(text(pc.files.get(other)), 'keep');
  }
  for (const side of [pc, phone]) {
    const counts = await side.apply(await side.preview());
    assert.equal(counts.up + counts.down + counts.deleteRemote + counts.trashLocal, 0);
  }
  assert.equal(history.get(encrypted ? remote.key(note) : note).length, 3);
  assert.equal(history.get(encrypted ? remote.key(other) : other).length, 1);
  if (indexed) {
    const key = '.vault-s3-sync/folder-index-v1/' + (encrypted ? 'sealed' : 'plain');
    const body = history.get(key)[0].bytes;
    assert.equal(text(body).includes(note), false);
    if (encrypted) assert.equal(text(body).includes('"root"'), false);
    const before = listings;
    await phone.preview(true);
    assert.equal(listings, before, '普通手动预览复用目录索引');
    await raw.put(key, data('broken'), history.get(key)[0]);
    const rows = await phone.preview();
    assert.equal(listings, before + 1, '损坏索引回退完整清单');
    await phone.apply(rows);
    assert.equal(history.get(encrypted ? remote.key(note) : note).length, 3);

    // Both previews observe the same root. The second writer must not
    // replace the first writer's note or republish an older inventory.
    await pc.apply(await pc.preview());
    pc.write(note, data('pc!'));
    phone.write(other, data('edit'));
    const fromPC = await pc.preview(), fromPhone = await phone.preview();
    await pc.apply(fromPC);
    await phone.apply(fromPhone);
    const prior = listings;
    for (const side of [pc, phone]) {
      const changes = await side.preview();
      assert.equal(changes.filter(r => r.action === 'down').length, 1);
      const n = await side.apply(changes);
      assert.equal(n.up + n.trashLocal + n.deleteRemote, 0);
    }
    assert.ok(listings >= prior + 2, '并发覆盖目录索引后强制核对清单');
    assert.deepEqual(pc.files, phone.files);
    assert.equal(text(pc.files.get(note)), 'pc!');
    assert.equal(text(pc.files.get(other)), 'edit');

    // Interrupt a write after the pending marker and before the file PUT.
    pc.write(note, data('x'));
    const interrupted = await pc.preview();
    const put = remote.put;
    remote.put = function(path, ...args) {
      if (path === note) throw Error('断网');
      return put.call(this, path, ...args);
    };
    await assert.rejects(pc.apply(interrupted), /断网/);
    remote.put = put;
    const after = listings;
    await phone.preview();
    assert.equal(listings, after + 1);
    assert.equal(text(phone.files.get(note)), 'pc!');
    const actual = await remote.list(noop, '');
    await remote.put(note, data('external'), actual.get(note));
    const conflict = await pc.preview(true);
    assert.ok(['merge','conflict'].includes(conflict.find(r => r.path === note).action));
    assert.equal(text(pc.files.get(note)), 'x');
    assert.equal(text(await remote.get(note, (await remote.list(noop, '')).get(note))), 'external');
  }
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '同步：空笔记移动后继续编辑，无关空文件不阻碍清旧，手机跟随', async () => {
  const env = await fixture(encrypted);
  const remote = env.remote || env.raw;
  if (!encrypted) {
    remote.copy = assert.fail;
    remote.ossVersions = path => remote.versionPage(path).versions;
    remote.getOssCrc64 = () => null;
  }
  const old = '新建.md', path = '目录/新建.md', other = '无关.md';
  const files = new Map([[old, data('')], [other, data('')]]);
  const desktop = device(files), base = new Map();
  const auto = { manual: false, deleteMode: 'scheduled' };
  const plan = (local = desktop, index = base, options = auto) =>
    planSync(local, remote, index, noop, new DigestCache(), options);
  const apply = (rows, local = desktop, index = base, options = auto) =>
    applyPlan(rows, local, remote, index, noop, noop, options);
  await apply(await plan());
  const phoneFiles = new Map(), phone = device(phoneFiles, true), mobileBase = new Map();
  phone.write = (key, bytes) => phoneFiles.set(key, bytes);
  phone.stamp = key => 'stamp-' + key;
  phone.trash = key => { assert.equal(key, old); phoneFiles.delete(key); };
  await apply(await plan(phone, mobileBase), phone, mobileBase);
  files.delete(old);
  files.set(path, data('移动后继续编辑'));
  desktop.renames = new Map([[old, { path }]]);
  const preview = await plan(desktop, base, { manual: true });
  const source = preview.find(row => row.path === old);
  assert.equal(source.renamedTo, path);
  assert.equal(source.choice, undefined);
  assert.equal(preview.find(row => row.path === path).action, 'up');
  assert.equal(preview.find(row => row.path === other).action, 'same');
  const put = remote.put.bind(remote);
  remote.put = () => { throw Error('上传中断'); };
  await assert.rejects(apply(await plan()), /上传中断/);
  assert.ok((await remote.list(null, '')).has(old));
  remote.put = put;
  desktop.renames.clear();
  const done = await apply(await plan());
  assert.deepEqual([done.up, done.deleteRemote, done.pendingDelete], [1, 1, 0]);
  assert.deepEqual(new Set((await remote.list(null, '')).keys()), new Set([other, path]));
  const received = await apply(await plan(phone, mobileBase), phone, mobileBase);
  assert.deepEqual([received.down, received.up, received.pendingTrash], [1, 0, Number(encrypted)]);
  if (encrypted) {
    assert.ok(phoneFiles.has(old));
    const manual = { manual: true };
    const rows = await plan(phone, mobileBase, manual);
    assert.equal(rows.find(row => row.path === old).action, 'trashLocal');
    await apply(rows, phone, mobileBase, manual);
  }
  assert.deepEqual(phoneFiles, files);
  for (const [local, index] of [[desktop, base], [phone, mobileBase]]) {
    assert.ok((await plan(local, index)).every(row => row.action === 'same'));
  }
});

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '两台设备已有同名副本，删除一份不触发自动移动', async () => {
  const env = await fixture(encrypted);
  const remote = env.remote || env.raw;
  env.raw.copy = assert.fail;
  env.raw.getOssCrc64 = () => null;
  const files = new Map([['甲/计划.md', data('内容')], ['乙/计划.md', data('内容')]]);
  const desktop = device(files), mobileFiles = new Map(), phone = device(mobileFiles, true);
  phone.write = (p, bytes) => mobileFiles.set(p, bytes);
  const { baseline } = await sync(desktop, remote);
  const mobile = encrypted ? await openRemote(env.raw, env.stored, env.id) : remote;
  const initial = await sync(phone, mobile);
  assert.deepEqual(mobileFiles, files);
  files.delete('甲/计划.md');
  const settings = { deleteBatchLimit: 1 };
  const rows = await planSync(desktop, remote, baseline, noop, undefined, { ...settings, manual: true });
  const plugin = { settings };
  const preview = ui.preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  assert.deepEqual(Array.from(plugin.dialog.items, r => r.action), ['deleteRemote']);
  plugin.dialog.execute.click();
  const pending = await applyPlan(rows, desktop, remote, baseline, noop, noop, { ...settings, ...await preview });
  assert.equal(pending.pendingDelete, 1);
  const auto = await planSync(desktop, remote, baseline);
  const result = await applyPlan(auto, desktop, remote, baseline, noop, noop, { manual: false, deleteMode: 'scheduled' });
  assert.equal(result.pendingDelete, 1);
  assert.equal((await remote.list(noop, '')).size, 2);
  const after = await sync(phone, mobile, initial.baseline);
  assert.equal(after.counts.up + after.counts.down + after.counts.moveLocal, 0);
  assert.equal(mobileFiles.size, 2);
});

for (const encrypted of [false, true]) for (const limit of [1, 10]) {
  test((encrypted ? '加密' : '普通') + '待确认删除跨重启不与新副本配对，阈值 ' + limit, async () => {
    const env = await fixture(encrypted), remote = env.remote || env.raw;
    env.raw.copy = assert.fail;
    env.raw.getOssCrc64 = () => null;
    const files = new Map([[note, data('相同内容')]]), pc = device(files);
    const { baseline } = await sync(pc, remote);
    const phoneFiles = new Map(), phone = device(phoneFiles, true);
    phone.write = (p, bytes) => phoneFiles.set(p, bytes);
    const mobile = encrypted ? await openRemote(env.raw, env.stored, env.id) : remote;
    const cell = await sync(phone, mobile);
    const saved = new Map(baseline);
    files.clear();
    const opts = { manual: false, deleteBatchLimit: limit };
    const first = await applyPlan(await planSync(pc, remote, baseline), pc, remote, baseline,
      changes => { for (const [p, v] of changes) saved.set(p, structuredClone(v)); }, noop, opts);
    assert.equal(first.pendingDelete, 1);
    const other = '独立副本.md';
    files.set(other, data('相同内容'));
    const rows = await planSync(pc, remote, saved, noop, undefined, { manual: true });
    assert.equal(rows.find(r => r.path === note).action, 'deleteRemote');
    assert.equal(rows.find(r => r.path === other).action, 'up');
    const auto = await planSync(pc, remote, saved, noop, undefined, opts);
    const result = await applyPlan(auto, pc, remote, saved, noop, noop, opts);
    assert.deepEqual([result.pendingDelete, result.up, result.move], [1, 1, 0]);
    assert.equal((await remote.list(noop, '')).size, 2);
    const follow = await sync(phone, mobile, cell.baseline);
    assert.deepEqual([follow.counts.down, follow.counts.up, phoneFiles.size], [1, 0, 2]);
    const next = await applyPlan(await planSync(pc, remote, saved), pc, remote, saved, noop, noop, opts);
    assert.equal(next.up + next.move + next.deleteRemote, 0);
  });
}

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + '复制后核验前断网，重启仅核对目标版本，手机跟随不重传', async () => {
  const env = await fixture(encrypted);
  const { raw, stored, id, history, latest } = env;
  const remote = env.remote || raw, destination = '归档/新.md';
  const connect = () => encrypted ? openRemote(raw, stored, id) : raw;
  raw.getOssCrc64 = () => null;
  raw.copy = (from, item, to) => {
    raw.assertVersion(from, item);
    raw.assertMissing(to);
    return raw.put(to, latest(from).bytes);
  };
  const files = new Map([[note, data('只写一次')]]), pc = device(files);
  const phoneFiles = new Map(), phone = device(phoneFiles, true);
  phone.write = (p, bytes) => phoneFiles.set(p, bytes);
  const { baseline } = await sync(pc, remote);
  const mobile = await connect(), cell = await sync(phone, mobile);
  files.set(destination, files.get(note));
  files.delete(note);
  const saved = new Map(baseline);
  const checkpoint = changes => {
    for (const [path, v] of changes) v ? saved.set(path, structuredClone(v)) : saved.delete(path);
  };
  const opts = { manual: false };
  const remove = raw.remove;
  raw.remove = () => {
    assert.equal(saved.get(note).copiedTo, destination);
    throw Error('核验前中断');
  };
  await assert.rejects(applyPlan(await planSync(pc, remote, baseline), pc, remote, baseline, checkpoint, noop, opts), /核验前中断/);
  raw.remove = remove;
  const restarted = await connect();
  const target = encrypted ? restarted.key(destination) : destination;
  const old = encrypted ? restarted.key(note) : note;
  env.reads.length = 0;
  const preview = await planSync(pc, restarted, saved, noop, undefined, { manual: true });
  const plugin = { settings: { deleteBatchLimit: 1 } };
  const approval = ui.preview({}, preview, 'notes', plugin, { hits: 0, reads: 0 });
  assert.deepEqual(Array.from(plugin.dialog.items, r => r.action), ['move']);
  plugin.dialog.close();
  assert.equal(await approval, null);
  assert.equal(history.get(old).length, 1);
  const rows = await planSync(pc, restarted, saved, noop, undefined, opts);
  const done = await applyPlan(rows, pc, restarted, saved, noop, noop, opts);
  assert.deepEqual([done.move, done.up, done.down], [1, 0, 0]);
  assert.ok(!env.reads.includes(target));
  assert.equal(history.get(target).length, 1);
  assert.ok(latest(old).deleted);
  if (!encrypted) raw.getOssCrc64 = async (p, item) => (await digestBytes(latest(p).bytes, item.size, { crc64: true })).crc64;
  const follow = await sync(phone, mobile, cell.baseline);
  assert.deepEqual([follow.counts.moveLocal, follow.counts.up, follow.counts.down], [1, 0, 0]);
  assert.deepEqual(phoneFiles, files);
  assert.equal(history.get(target).length, 1);
});

for (const encrypted of [false, true]) for (const scenario of ['再次改名', '再次中断', '清理中断', '核验后改名', '本地删除', '云端删除', '中间版本变更']) {
  test((encrypted ? '加密' : '普通') + '移动中断后' + scenario + '，预览与自动同步一致', async () => {
    const { raw, stored, id, latest, history } = await fixture(encrypted);
    const connect = () => encrypted ? openRemote(raw, stored, id) : raw;
    let remote = await connect();
    raw.getOssCrc64 = async (p, item) => (await digestBytes(latest(p).bytes, item.size, { crc64: true })).crc64;
    raw.copy = (from, item, to) => {
      raw.assertVersion(from, item);
      raw.assertMissing(to);
      return raw.put(to, latest(from).bytes);
    };
    const a = '旧.md', b = '中.md', c = '归档/新.md', bytes = data('连续移动');
    const files = new Map([[a, bytes]]), pc = device(files);
    pc.write = (path, value) => files.set(path, value);
    const { baseline } = await sync(pc, remote);
    const mobile = await connect(), phoneFiles = new Map(), phone = device(phoneFiles, true);
    phone.write = (path, value) => phoneFiles.set(path, value);
    const cell = await sync(phone, mobile);
    const key = path => encrypted ? remote.key(path) : path;
    const options = { manual: false, deleteMode: 'scheduled', deleteBatchLimit: 1 };
    const saved = new Map(baseline);
    const checkpoint = changes => {
      for (const [p, v] of changes) v ? saved.set(p, structuredClone(v)) : saved.delete(p);
    };
    const plan = manual => planSync(pc, remote, new Map(saved), noop, undefined, { ...options, manual });
    const run = (rows, opts = options) => applyPlan(rows, pc, remote, new Map(saved), checkpoint, noop, opts);
    const remove = raw.remove;
    const interrupt = async (partial = false) => {
      raw.remove = async (p, item, verify) => {
        if (partial && p === key(b)) return remove(p, item, verify);
        if (scenario === '核验后改名') await verify();
        throw Error('断网');
      };
      await assert.rejects(run(await plan(false)), /断网/);
      raw.remove = remove;
      remote = await connect();
    };
    files.delete(a);
    files.set(b, bytes);
    await interrupt();
    if (scenario === '云端删除') await remote.remove(b, (await remote.list(noop, '')).get(b), noop);
    else files.delete(b);
    const deletion = scenario.endsWith('删除');
    if (!deletion) {
      files.set(c, bytes);
      if (scenario !== '再次中断') pc.renames = new Map([[b, { path: c }]]);
    }
    if (scenario === '再次中断') await interrupt();
    if (scenario === '清理中断') await interrupt(true);
    const rows = await plan(true);
    const plugin = { settings: options };
    const approval = ui.preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
    if (deletion) {
      const target = rows.find(r => r.path === b);
      assert.equal(target.action, 'missing');
      plugin.dialog.close();
      assert.equal(await approval, null);
      const n = await run(await plan(false));
      assert.equal(n.up + n.down + n.move + n.deleteRemote + n.trashLocal, 0);
      assert.equal(files.has(b), scenario === '云端删除');
      assert.equal((await remote.list(noop, '')).has(b), scenario === '本地删除');
      assert.ok(!latest(key(a)).deleted);
      if (scenario === '本地删除') {
        files.set('另一个副本.md', bytes);
        const pending = await plan(false);
        assert.equal(pending.find(r => r.path === b).action, 'missing');
        files.delete('另一个副本.md');
      }
      target.choice = target.entry ? 'down' : 'up';
      const restored = await run(rows, { manual: true });
      assert.equal(restored.up + restored.down, 1);
      assert.ok(files.has(b) && (await remote.list(noop, '')).has(b));
      return;
    }
    assert.deepEqual(Array.from(plugin.dialog.items, r => r.action), ['move']);
    plugin.dialog.close();
    assert.equal(await approval, null);
    if (scenario === '中间版本变更') {
      await remote.put(b, data('其他设备'), (await remote.list(noop, '')).get(b));
      await assert.rejects(run(rows));
      assert.ok(!latest(key(a)).deleted && !latest(key(b)).deleted);
      assert.ok(!latest(key(c)));
      return;
    }
    const done = await run(await plan(false));
    assert.deepEqual([done.move, done.up, done.down], [1, 0, 0]);
    assert.deepEqual([...(await remote.list(noop, '')).keys()], [c]);
    assert.deepEqual([...files.keys()], [c]);
    assert.deepEqual([...saved.keys()], [c]);
    const follow = await sync(phone, mobile, cell.baseline);
    assert.deepEqual([follow.counts.moveLocal, follow.counts.up, follow.counts.down], [1, 0, 0]);
    assert.deepEqual(phoneFiles, files);
    const again = await run(await plan(false));
    assert.equal(again.up + again.down + again.move, 0);
    assert.deepEqual([a, b, c].map(p => history.get(key(p)).length), [2, 2, 1]);
  });
}

for (const encrypted of [false, true]) for (const restoreSource of [false, true]) for (const localOnly of [false, true]) {
  test((encrypted ? '加密' : '普通') + '移动原路径' + (restoreSource ? '恢复' : '消失') +
    '，重启后目标仍待确认 · ' + (localOnly ? '仅本地' : '仅云端'), async () => {
    const { raw, stored, id, latest, history } = await fixture(encrypted);
    const connect = () => encrypted ? openRemote(raw, stored, id) : raw;
    raw.getOssCrc64 = () => null;
    raw.copy = (from, item, to) => {
      raw.assertVersion(from, item);
      raw.assertMissing(to);
      return raw.put(to, latest(from).bytes);
    };
    let remote = await connect();
    const a = '原.md', b = '目标.md', bytes = data('原文');
    const files = new Map([[a, bytes]]), pc = device(files);
    pc.write = (path, value) => files.set(path, value);
    const { baseline } = await sync(pc, remote);
    const vault = crypto.randomUUID();
    let index = await openIndex(vault, remote.scope);
    await index.save(baseline);
    const opts = { manual: false, deleteMode: 'scheduled' };
    const plan = async manual => planSync(pc, remote, await index.load(), noop, undefined, { ...opts, manual });
    const run = async (rows, manual = false) => applyPlan(rows, pc, remote, await index.load(), index.save, noop, { ...opts, manual });
    files.delete(a);
    files.set(b, bytes);
    const remove = raw.remove;
    raw.remove = () => { throw Error('断网'); };
    await assert.rejects(run(await plan(false)), /断网/);
    raw.remove = remove;
    if (localOnly) await remote.remove(b, (await remote.list(noop, '')).get(b), noop);
    else files.delete(b);
    if (restoreSource) files.set(a, bytes);
    else await remote.remove(a, (await remote.list(noop, '')).get(a), noop);
    const key = encrypted ? remote.key(b) : b;
    const versions = history.get(key).length;
    for (let i = 0; i < 3; i++) {
      const rows = await plan(false);
      assert.equal(rows.find(r => r.path === b).action, 'missing', '第 ' + (i + 1) + ' 轮');
      const result = await run(rows);
      assert.equal(result.up + result.down + result.move + result.deleteRemote + result.trashLocal, 0);
      assert.equal(files.has(b), localOnly);
      assert.equal(history.get(key).length, versions);
      index.close();
      remote = await connect();
      index = await openIndex(vault, remote.scope);
    }
    const rows = await plan(true), plugin = { settings: { deleteBatchLimit: 10 } };
    const approval = ui.preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
    const item = plugin.dialog.items.findIndex(r => r.path === b);
    assert.equal(plugin.dialog.items[item].action, 'missing');
    plugin.dialog.list.children[item].fields[0].change(localOnly ? 'up' : 'down');
    plugin.dialog.execute.click();
    assert.ok(await approval);
    const result = await run(rows, true);
    assert.equal(result.up + result.down, 1);
    assert.equal((await index.load()).get(b).interruptedMove, undefined);
    const done = await run(await plan(false));
    assert.equal(done.up + done.down + done.missing, 0);
    index.close();
  });
}

function cssDevice(remote, mobile) {
  const files = new Map(), store = new Map(), folders = new Set();
  const app = { loadLocalStorage: k => store.get(k), saveLocalStorage: (k, v) => store.set(k, v) };
  const adapter = {
    stat: k => files.has(k) && { type: 'file', size: files.get(k).length },
    exists: k => folders.has(k) || files.has(k), mkdir: k => folders.add(k),
    list: k => ({ files: [...files.keys()].filter(path => path.startsWith(k + '/')) }),
    read: k => files.get(k), write: (k, v) => files.set(k, v),
    process: (k, fn) => files.set(k, fn(files.get(k)))
  };
  const local = { configDir: '.custom', mobile, vault: { adapter } };
  const plugin = { app, local, settings: { uploadLimitMiB: 2, downloadLimitMiB: 2 } };
  saveConfigSelection(app, remote.scope, { enabled: true, ids: ['snippets'] });
  return { files, folders,
    plan: async (manual = true) => planConfig(plugin, remote, await remote.list(null, CONFIG_PREFIX), noop, manual),
    apply: rows => applyConfig(plugin, remote, rows, noop, noop) };
}

for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + ' CSS 片段逐个往返、启停、冲突及删除保护', async () => {
  const env = await fixture(encrypted), remote = env.remote || env.raw;
  const pc = cssDevice(remote, false);
  const phone = cssDevice(encrypted ? await openRemote(env.raw, env.stored, env.id) : remote, true);
  const dir = '.custom/snippets', file = dir + '/中文 🌿.css', appearance = '.custom/appearance.json';
  assert.deepEqual(await phone.plan(), []);
  pc.folders.add(dir);
  pc.files.set(file, 'body { color: red }');
  pc.files.set(dir + '/空.css', '');
  pc.files.set(dir + '/other.txt', 'ignore');
  pc.files.set(appearance, JSON.stringify({ enabledCssSnippets: ['中文 🌿'] }));
  assert.deepEqual((await pc.plan(false)).map(r => r.choice), ['skip', 'skip']);
  const upload = await pc.plan();
  assert.deepEqual(upload.map(r => r.choice), ['up', 'up']);
  assert.equal((await pc.apply(upload)).up, 2);
  assert.deepEqual(await pc.plan(), []);
  phone.files.set(appearance, JSON.stringify({ theme: 'dark', enabledCssSnippets: ['手机'] }));
  const download = await phone.plan();
  assert.deepEqual(download.map(r => r.choice), ['down', 'down']);
  assert.match(download.find(r => r.snippet === '中文 🌿.css').reason, /云端已启用/);
  assert.equal((await phone.apply(download)).down, 2);
  assert.equal(phone.files.get(file), pc.files.get(file));
  assert.equal(phone.files.get(dir + '/空.css'), '');
  assert.deepEqual(JSON.parse(phone.files.get(appearance)), { theme: 'dark', enabledCssSnippets: ['手机', '中文 🌿'] });
  assert.deepEqual(await phone.plan(), []);
  phone.files.set(appearance, JSON.stringify({ enabledCssSnippets: ['手机'] }));
  assert.equal((await phone.apply(await phone.plan(false))).up, 1);
  assert.equal((await pc.apply(await pc.plan(false))).down, 1);
  assert.deepEqual(JSON.parse(pc.files.get(appearance)).enabledCssSnippets, []);
  pc.files.set(file, 'pc');
  phone.files.set(file, 'phone');
  await pc.apply(await pc.plan());
  const [conflict] = await phone.plan();
  assert.equal(conflict.choice, 'skip');
  assert.match(conflict.reason, /内容不同/);
  conflict.choice = 'down';
  phone.files.set(file, 'newer');
  await assert.rejects(phone.apply([conflict]), /变化/);
  assert.equal(phone.files.get(file), 'newer');
  phone.files.delete(file);
  assert.equal((await phone.plan())[0].choice, 'skip');
  assert.deepEqual(await pc.plan(), []);
});
