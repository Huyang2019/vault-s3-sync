import test from 'node:test';
import assert from 'node:assert/strict';
import { ScanSession } from '../src/scan.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { planSync, applyPlan, MIB } from '../src/sync.js';

const bytes = new Uint8Array([1, 2]).buffer;
const { hash, md5 } = await digestBytes(bytes, 2);
const etag = '"' + md5 + '"';

function fixture(count = 3) {
  const files = new Map(), cloud = new Map(), baseline = new Map(), stored = new Map();
  const scan = new ScanSession(), stats = { lists: 0, inventory: 0, digests: 0, stamps: 0, reads: 0 };
  for (let i = 0; i < count; i++) {
    const path = i + '.md';
    files.set(path, { path, stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 'original', data: bytes });
    baseline.set(path, { hash, etag });
    stored.set(path, { size: 2, hash, md5, stamp: 'original' });
    cloud.set(path, { size: 2, etag });
  }
  const local = {
    folders: () => [], normal: p => p,
    files() {
      stats.inventory++;
      return new Map([...files].map(([path, ref]) => [path, { ref, ...ref.stat }]));
    },
    stamp(path) { stats.stamps++; return files.get(path).stamp; },
    read(path) { stats.reads++; return files.get(path).data; }
  };
  const remote = { scope: 'one', list() { stats.lists++; return new Map(cloud); } };
  async function run(options) {
    const cache = new DigestCache();
    const compared = [];
    const rows = await planSync(local, remote, baseline, undefined, cache, {
      scan, loadDigests() { stats.digests++; return stored; },
      progress: { step(info) { if (info.stage === 'scan') compared.push(info.path); } }, ...options
    });
    return { rows, compared, cache };
  }
  return { local, remote, files, cloud, baseline, scan, stats, run };
}

test('2907 个文件：无变更不枚举本地、不取摘要；同大小同时间的编辑只查 1 个', async () => {
  const { run, stats, files, scan } = fixture(2907);
  assert.equal((await run()).compared.length, 2907);
  const second = await run();
  assert.deepEqual(second.compared, []);
  assert.equal(second.cache.unchanged, 2907);
  assert.deepEqual(stats, { lists: 2, inventory: 1, digests: 1, stamps: 2907, reads: 0 });
  const path = '100.md';
  Object.assign(files.get(path), { data: new Uint8Array([2, 1]).buffer, stamp: 'edit' });
  scan.changed(path);
  const third = await run();
  assert.deepEqual(third.compared, [path]);
  assert.equal(third.cache.unchanged, 2906);
  assert.equal(third.rows.find(r => r.path === path).action, 'up');
  assert.equal(stats.reads, 1);
  assert.equal(stats.lists, 3);
  assert.deepEqual((await run()).compared, [path], '未执行的上传不能当成已同步');
});

test('探测文件、冲突副本和规则排除项不影响无变更快速检查，保留排除列表', async () => {
  const { run, files, cloud, stats, scan } = fixture(2907);
  const settings = { excludedExtensions: 'mov', excludedFolders: '归档' };
  cloud.set('.vault-s3-sync/probe-v1', { size: 0, etag: 'probe' });
  cloud.set('视频.mov', { size: 9, etag: 'video' });
  for (const path of ['云笺冲突副本/旧.md', '归档/新.md']) {
    files.set(path, { path, stat: { size: 2, mtime: 2, ctime: 1 }, stamp: 'old', data: bytes });
  }
  const first = await run(settings);
  const second = await run(settings);
  assert.deepEqual(second.compared, []);
  assert.equal(second.cache.unchanged, 2907);
  assert.deepEqual(second.rows, first.rows.filter(row => row.action === 'excluded'));
  assert.equal(second.rows.length, 2);
  assert.deepEqual(stats, { lists: 2, inventory: 1, digests: 1, stamps: 2907, reads: 0 });
  // Equal length listings may still replace a hidden key with a visible one.
  cloud.delete('.vault-s3-sync/probe-v1');
  cloud.set('新增.md', { size: 4, etag: 'new' });
  assert.equal((await run(settings)).rows.find(r => r.path === '新增.md').action, 'down');
  cloud.delete('新增.md');
  await run(settings);
  files.delete('0.md');
  scan.changed('0.md');
  const old = (await run(settings)).rows.find(r => r.path === '0.md');
  assert.equal(old.holdDelete, true);
  assert.equal(old.choice, 'skip');
  const included = await run();
  assert.equal(included.rows.find(r => r.path === '视频.mov').action, 'down');
  assert.equal(included.rows.find(r => r.path === '归档/新.md').action, 'up');
});

test('增量仍发现云端改动、新增、删除、路径冲突与本地移除', async () => {
  const { run, cloud, files, scan } = fixture(5);
  await run();
  cloud.set('1.md', { size: 3, etag: '"new"' });
  cloud.delete('2.md');
  cloud.set('3.MD', { size: 1, etag: '"collision"' });
  cloud.set('新增.md', { size: 1, etag: '"new"' });
  files.delete('4.md');
  scan.changed('4.md');
  const { rows, compared } = await run();
  assert.equal(compared.includes('0.md'), false);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.path, r.action])), {
    '0.md': 'same', '1.md': 'down', '2.md': 'missing', '3.md': 'skip',
    '3.MD': 'skip', '4.md': 'deleteRemote', '新增.md': 'down'
  });
});

test('大文件占位保留，设置或目标变化、过期、待删除、文件元数据变化时重新检查', async () => {
  const { run, scan, remote, files, cloud, baseline } = fixture();
  cloud.set('视频.mov', { size: 140 * MIB, etag: '"big"' });
  await run();
  const warm = await run();
  assert.deepEqual(warm.compared, []);
  assert.deepEqual(warm.rows.map(r => [r.path, r.action]), [['视频.mov', 'skip']]);
  files.get('1.md').stat.mtime++;
  assert.deepEqual((await run()).compared, ['1.md']);
  baseline.get('0.md').pendingDelete = true;
  assert.deepEqual((await run()).compared, ['0.md']);
  delete baseline.get('0.md').pendingDelete;
  scan.started -= 12 * 60 * 60 * 1000;
  assert.equal((await run()).compared.length, 4);
  remote.scope = 'other';
  assert.equal((await run()).compared.length, 4);
  const raised = await run({ downloadLimitMiB: 256 });
  assert.equal(raised.rows.find(r => r.path === '视频.mov').action, 'down');
  const excluded = await run({ excludedExtensions: 'mov' });
  assert.equal(excluded.rows.find(r => r.path === '视频.mov').action, 'excluded');
});

test('手机满12小时后完整重读，仍遵守排除规则和大文件限制', async () => {
  const { run, scan, local, files, stats, cloud, baseline } = fixture(90);
  local.mobile = true;
  const options = { uploadLimitMiB: 1, downloadLimitMiB: 1, excludedFolders: '隐私' };
  for (const path of ['隐私/笔记.md', '大文件.md']) {
    const size = path.startsWith('隐私') ? 2 : MIB + 1;
    files.set(path, { path, stat: { size, mtime: 1, ctime: 1 }, stamp: 'untouched' });
    cloud.set(path, { size, etag: 'large' });
    baseline.set(path, { hash, etag: 'large' });
  }
  await run(options);
  assert.equal(stats.reads, 0);
  files.get('89.md').data = new Uint8Array([3, 4]).buffer;
  scan.started -= 600001;
  await run(options);
  assert.equal(stats.reads, 0);
  scan.started -= 12 * 60 * 60 * 1000;
  const next = await run(options);
  assert.equal(next.cache.reads, 90);
  assert.equal(next.rows.find(r => r.path === '89.md').action, 'up');
  const full = await run({ ...options, forceDigests: true });
  assert.equal(full.cache.reads, 90);
  assert.equal(full.rows.find(r => r.path === '大文件.md').action, 'skip');
  assert.equal(full.rows.find(r => r.path.startsWith('隐私')).action, 'excluded');
});

test('检查期间收到的编辑不能被结尾的快照覆盖，改名只重新比对新旧路径', async () => {
  const { run, remote, scan, files } = fixture();
  remote.copy = () => {};
  await run({ progress: { step({ path }) { if (path === '2.md') scan.changed('0.md'); } } });
  assert.equal((await run()).compared.length, 3);
  const file = files.get('0.md');
  files.delete('0.md');
  file.path = '改名.md';
  files.set(file.path, file);
  scan.changed(file.path, '0.md');
  const moved = await run();
  assert.deepEqual(moved.compared, ['0.md', '改名.md']);
  assert.equal(moved.rows.find(r => r.path === file.path).action, 'move');
});

test('仅云端变更也能打破快速检查，复用项仍参与重名内容判断，手机保留空目录预览', async () => {
  const { run, local, remote, cloud } = fixture();
  local.mobile = true;
  local.move = remote.assertVersion = remote.assertMissing = () => {};
  await run();
  local.emptyFolders = () => ['空目录'];
  const manual = await run({ manual: true });
  assert.equal(manual.rows.find(r => r.folder)?.path, '空目录');
  cloud.delete('0.md');
  cloud.set('改名.md', { size: 2, etag });
  const moved = await run();
  assert.deepEqual(moved.compared, ['0.md', '改名.md']);
  assert.equal(moved.rows.find(r => r.path === '改名.md').action, 'down');
  assert.equal(moved.rows.find(r => r.path === '0.md').action, 'missing');
});

test('单独的云端同大小修改只检查对应文件，未确认下载下轮仍保留', async () => {
  const { run, cloud } = fixture();
  await run();
  cloud.set('2.md', { size: 2, etag: '"other"' });
  for (let i = 0; i < 2; i++) {
    const result = await run();
    assert.deepEqual(result.compared, ['2.md']);
    assert.equal(result.rows.find(r => r.path === '2.md').action, 'down');
  }
});

test('分层目录只检查编辑的笔记，保存相同内容整树跳过，云端替换仍可见', async () => {
  const { files, cloud, baseline, run, scan, stats } = fixture(0);
  for (const path of ['工作/周报/今天.md', '工作/昨天.md', '照片/旧图.png']) {
    files.set(path, { path, stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 'original', data: bytes });
    cloud.set(path, { size: 2, etag });
    baseline.set(path, { hash, etag });
  }
  await run();
  const path = '工作/周报/今天.md', file = files.get(path);
  file.stamp = 'saved';
  scan.modified(file);
  assert.deepEqual((await run()).rows, []);
  assert.equal(stats.inventory, 1);
  cloud.set('照片/旧图.png', { size: 2, etag: '"new"' });
  assert.deepEqual((await run()).rows.map(r => [r.path,r.action]), [['照片/旧图.png','down']]);
  assert.equal(stats.inventory, 1);
  cloud.set('照片/旧图.png', { size: 2, etag });
  await run();
  const before = stats.inventory;
  file.stamp = 'changed';
  file.data = new Uint8Array([2,1]).buffer;
  scan.modified(file);
  const edit = await run();
  assert.deepEqual(edit.rows.map(r => [r.path,r.action]), [[path,'up']]);
  assert.equal(stats.inventory, before);
  assert.equal(edit.cache.unchanged, 2);
  assert.equal((await run()).rows.find(r => r.path === path).action, 'up');
});

test('目录快照遇到改名、强制校验或检查中新增时回退，保留冲突保护', async () => {
  const { files, cloud, baseline, run, scan } = fixture(0);
  const path = '项目/笔记.md';
  const file = { path, stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 'one', data: bytes };
  files.set(path, file);
  cloud.set(path, { size: 2, etag });
  baseline.set(path, { hash, etag });
  await run();
  scan.modified(file);
  let added = false;
  const result = await run({ progress: { step() {
    if (added) return;
    added = true;
    files.set('项目/笔记.MD', { ...file, path: '项目/笔记.MD' });
    scan.changed('项目/笔记.MD');
  } } });
  assert.deepEqual(result.rows.map(r => r.action), ['skip', 'skip']);
  files.delete('项目/笔记.MD');
  scan.changed('项目/笔记.MD');
  await run();
  assert.equal((await run({ forceDigests: true })).cache.reads, 1);
  files.delete(path);
  file.path = '新目录/笔记.md';
  files.set(file.path, file);
  scan.changed('新目录', '项目', true);
  assert.equal((await run()).compared.length, 2);
});

test('云端目录树：3000 文件复查跳过分页，外部新增在缓存到期后可见，强制校验不走索引', async () => {
  const { local, remote, files, cloud, baseline, scan, run, stats } = fixture(0);
  for (let i = 0; i < 3000; i++) {
    const path = '资料/分类' + i % 30 + '/' + i + '.md';
    files.set(path, { path, stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 'original', data: bytes });
    cloud.set(path, { size: 2, etag });
    baseline.set(path, { hash, etag });
  }
  let saved, puts = 0;
  remote.page = () => ({ files: cloud });
  remote.verifyWrites = remote.assertPlain = () => {};
  remote.put = (key, body) => {
    assert.ok(key.startsWith('.vault-s3-sync/folder-index-v1/'));
    saved = JSON.parse(new TextDecoder().decode(body));
    cloud.set(key, { etag: 'index' + ++puts, size: body.byteLength });
    return 'index' + puts;
  };
  const options = { cloudIndex: true };
  const first = await run(options);
  assert.equal(puts, 0, '预览只读');
  await applyPlan(first.rows, local, remote, baseline, () => {}, undefined, options);
  assert.equal(saved.nodes.length, 32);
  assert.equal(saved.nodes[0][0], saved.root);
  assert.equal(puts, 1);
  const warm = await run(options);
  assert.equal(warm.cache.unchanged, 3000);
  assert.equal(warm.cache.reads, 0);
  assert.equal(stats.lists, 1);
  cloud.set('外部/补充.md', { size: 2, etag });
  scan.started -= 11 * 60 * 60 * 1000;
  assert.equal((await run({ ...options, manual: true })).cache.unchanged, 3000);
  assert.equal(stats.lists, 1);
  scan.started -= 60 * 60 * 1000;
  const next = await run(options);
  assert.equal(stats.lists, 2);
  assert.equal(next.rows.find(row => row.path === '外部/补充.md').action, 'down');
  await run({ ...options, forceDigests: true });
  assert.equal(stats.lists, 3);
  assert.equal(puts, 1);
});
