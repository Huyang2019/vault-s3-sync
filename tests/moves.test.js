import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';
import * as digests from '../src/digests.js';
import * as s3 from '../src/s3.js';
import * as sync from '../src/sync.js';
import { applyLocalMove, groupLocalMoves } from '../src/moves.js';

// Use the real local adapter against a memory-only Obsidian vault.
class TFile {}
class TFolder {}
const obsidian = { TFile, TFolder, Platform: { isDesktopApp: false }, normalizePath: path => path };
const deps = { obsidian, './sync.js': sync, './s3.js': s3, './digests.js': digests };
const { code } = await transform(await readFile(new URL('../src/local.js', import.meta.url)), { format: 'cjs' });
const module = {};
runInNewContext(code, { module, require: id => deps[id], crypto, TextDecoder });
const { LocalVault } = module.exports;
const source = '原稿.md', path = '归档/新稿.md';
const data = new TextEncoder().encode('一段笔记').buffer;
const size = data.byteLength;
const { hash, md5 } = await digests.digestBytes(data, size);
const etag = '"' + md5 + '"';

async function fixture() {
  const file = Object.assign(new TFile(), { path: source, stat: { size, mtime: 1, ctime: 1 } });
  const files = new Map([[source, file]]);
  const local = new LocalVault({
    adapter: { exists: async p => files.has(p) },
    getAbstractFileByPath: p => files.get(p),
    getFiles: () => [...files.values()].filter(f => f instanceof TFile),
    getAllFolders: () => [],
    createFolder: p => files.set(p, Object.assign(new TFolder(), { path: p })),
    readBinary: async f => { assert.equal(f, file); return data; },
    async rename(f, dest) {
      assert.ok(local.writing.has(dest));
      assert.equal(f, file);
      assert.equal(files.has(dest), false);
      files.delete(f.path);
      f.path = dest;
      files.set(dest, f);
    }
  });
  const remote = {
    list: async () => new Map([[path, { etag, size }]]),
    assertMissing: async p => assert.equal(p, source),
    assertVersion: async (p, entry) => { assert.equal(p, path); assert.deepEqual(entry, { etag, size }); },
    get: () => assert.fail('改名不应下载文件')
  };
  const base = new Map([[source, { hash, etag }]]);
  const old = { path: source, action: 'missing', hash, md5, localSize: size, stamp: await local.stamp(source, size) };
  const dest = { path, action: 'down', entry: { etag, size } };
  return { old, dest, local, remote, base, file, files };
}

test('唯一匹配同一分片 ETag 可识别改名，普通 MD5 目标与分片目标并存时回退', async () => {
  const multipart = '"' + 'a'.repeat(32) + '-3"';
  const { old, dest, local, remote, base } = await fixture();
  base.get(source).etag = multipart;
  dest.entry.etag = multipart;
  groupLocalMoves([old, dest, { path: '副本.md', action: 'down', entry: { etag, size } }], base, local, remote);
  assert.equal(dest.action, 'down');
  groupLocalMoves([old, dest], base, local, remote);
  assert.equal(old.action, 'moveLocalSource');
  assert.equal(dest.action, 'moveLocal');
  assert.equal(dest.source, source);
});

test('重复内容、空文件、改动、冲突、排除、路径已用或无法核验时不自动改名', async () => {
  for (const alter of [
    ({ rows, old }) => rows.push({ ...old, path: '副本.md' }),
    ({ rows, dest }) => rows.push({ ...dest, path: '另一个.md' }),
    ({ old, dest }) => { old.localSize = dest.entry.size = 0; },
    ({ old }) => { old.hash = 'changed'; },
    ({ dest }) => { dest.entry.size++; },
    ({ dest }) => { dest.entry.etag = '"opaque"'; },
    ({ old }) => { old.action = 'excluded'; },
    ({ dest }) => { dest.action = 'conflict'; },
    ({ dest }) => { dest.action = 'skip'; },
    ({ dest }) => { dest.localSize = size; },
    ({ base }) => { base.set(path, { etag, hash }); },
    ({ remote }) => { remote.assertMissing = undefined; }
  ]) {
    const f = await fixture();
    const rows = [f.old, f.dest];
    alter({ ...f, rows });
    groupLocalMoves(rows, f.base, f.local, f.remote);
    assert.ok(rows.every(row => !row.action.startsWith('moveLocal')), String(alter));
  }
});

test('预览后两端原文件或目标变化、暂停均不覆盖或移走原笔记', async () => {
  for (const alter of [
    ({ local }) => { local.vault.readBinary = async () => new ArrayBuffer(size); },
    ({ file }) => { file.stat.mtime++; },
    ({ remote }) => { remote.assertMissing = async () => { throw Error('原路径已恢复'); }; },
    ({ remote }) => { remote.assertVersion = async () => { throw Error('新版本已变化'); }; },
    ({ remote, files }) => { remote.assertVersion = async () => files.set(path, new TFile()); },
    ({ local }) => { local.vault.rename = async () => { throw Error('改名失败'); }; },
    f => { f.active = () => { throw Error('暂停'); }; }
  ]) {
    const f = await fixture();
    groupLocalMoves([f.old, f.dest], f.base, f.local, f.remote);
    alter(f);
    await assert.rejects(applyLocalMove(f.dest, f.local, f.remote, f.active), /变更|已恢复|变化|暂停|失败/);
    assert.equal(f.files.get(source), f.file);
    assert.notEqual(f.files.get(path), f.file);
    assert.equal(f.local.writing.size, 0);
  }
});

test('跨设备自动同步识别云端改名，本地移动后仅保留新路径和新同步记录', async () => {
  const { local, remote, base, file, files } = await fixture();
  const rows = await sync.planSync(local, remote, base);
  const dest = rows.find(row => row.path === path);
  assert.equal(dest.action, 'moveLocal');
  dest.choice = 'skip';
  await sync.applyPlan(rows, local, remote, base, () => {});
  assert.ok(files.has(source) && !files.has(path) && base.has(source));
  dest.choice = '';
  await sync.applyPlan(rows, local, remote, base, () => {}, undefined, { manual: false });
  assert.equal(files.get(path), file);
  assert.equal(files.has(source), false);
  assert.equal(local.writing.size, 0);
  assert.deepEqual([...base], [[path, { hash, etag }]]);
  assert.deepEqual((await sync.planSync(local, remote, base)).map(row => row.action), ['same']);
});

test('创建和更新只在插件写入期间标记目标，异常后不屏蔽后续编辑', async () => {
  const { local, file, files } = await fixture();
  const touched = [];
  const check = p => {
    assert.deepEqual([...local.writing], [p]);
    touched.push(p);
  };
  local.vault.createBinary = async p => check(p);
  local.vault.process = async f => check(f.path);
  local.vault.modifyBinary = async f => { check(f.path); throw Error('写入失败'); };
  await local.create('新增.md', data);
  await local.write(source, data, hash, false, size);
  file.path = '附件.pdf';
  files.set(file.path, file);
  await assert.rejects(local.write(file.path, data, hash, false, size), /写入失败/);
  assert.deepEqual(touched, ['新增.md', source, '附件.pdf']);
  assert.equal(local.writing.size, 0);
});

async function deletedOnComputer() {
  const env = await fixture();
  const { local, remote, file, files } = env;
  const trashed = [];
  local.vault.trash = async (target, system) => {
    assert.equal(target, file);
    assert.equal(system, false);
    assert.ok(local.writing.has(source));
    trashed.push(target);
    files.delete(source);
  };
  remote.list = async () => new Map();
  remote.oss = true;
  remote.ossVersions = async p => {
    assert.equal(p, source);
    return [{ deleted: true, id: 'marker' }, { etag, size }];
  };
  return { ...env, trashed, plan: () => sync.planSync(local, remote, env.base) };
}

test('电脑删除并同步到 OSS，手机下次自动同步只移入库内废纸篓，不再上传', async () => {
  const { local, remote, base, plan, trashed, file } = await deletedOnComputer();
  const rows = await plan();
  assert.equal(rows[0].action, 'trashLocal');
  const changes = new Map();
  const counts = await sync.applyPlan(rows, local, remote, base, dirty => {
    for (const [key, value] of dirty) changes.set(key, value);
  }, undefined, { manual: false });
  assert.equal(counts.trashLocal, 1);
  assert.deepEqual(trashed, [file]);
  assert.equal(base.has(source), false);
  assert.deepEqual([...changes], [[source, null]]);
  assert.deepEqual(await plan(), []);
});

test('手机接收跨模式加密删除，确认前再次核对文件，只有未改动的副本进库内废纸篓', async () => {
  const { local, remote, base, file, trashed } = await deletedOnComputer();
  local.mobile = true;
  remote.encrypted = true;
  base.get(source).etag = null;
  remote.ossVersions = async () => [{ deleted: true, id: 'marker' }, { id: 'before', etag: 'cipher', size }];
  remote.readVersion = async () => data;
  const rows = await sync.planSync(local, remote, base, undefined, undefined, { manual: true });
  assert.equal(rows[0].action, 'trashLocal');
  const apply = () => sync.applyPlan(rows, local, remote, base, () => {});
  const read = local.vault.readBinary;
  local.vault.readBinary = async () => new ArrayBuffer(size);
  await assert.rejects(apply(), /已变更/);
  assert.equal(trashed.length, 0);
  local.vault.readBinary = read;
  assert.equal((await apply()).trashLocal, 1);
  assert.deepEqual(trashed, [file]);
  assert.equal(base.size, 0);
});

test('手机有改动、OSS 缺少删除标记或版本查询失败，均保留副本', async () => {
  for (const change of [
    env => env.base.get(source).hash = 'edited',
    env => env.remote.ossVersions = async () => [],
    env => env.remote.ossVersions = async () => [{ deleted: false, id: 'v2' }],
    env => env.remote.ossVersions = async () => { throw Error('403'); }
  ]) {
    const env = await deletedOnComputer();
    change(env);
    const rows = await env.plan();
    assert.equal(rows[0].action, 'missing');
    await sync.applyPlan(rows, env.local, env.remote, env.base, () => {});
    assert.equal(env.trashed.length, 0);
    assert.ok(env.base.has(source));
  }
});

test('预览后手机同大小修改、云端恢复或重新删除，均中止移入废纸篓', async () => {
  for (const change of [
    env => env.local.vault.readBinary = async () => new ArrayBuffer(size),
    env => env.remote.ossVersions = async () => [{ deleted: false, id: 'v2' }],
    env => env.remote.ossVersions = async () => [{ deleted: true, id: 'new' }]
  ]) {
    const env = await deletedOnComputer();
    const rows = await env.plan();
    change(env);
    await assert.rejects(sync.applyPlan(rows, env.local, env.remote, env.base, () => {}), /重新预览/);
    assert.equal(env.trashed.length, 0);
    assert.ok(env.base.has(source));
  }
});

test('批量接收删除即使开启自动云端删除也需手动确认，可跳过', async () => {
  const { local, remote, base, plan, trashed } = await deletedOnComputer();
  const run = async opts => sync.applyPlan(await plan(), local, remote, base, () => {}, undefined, opts);
  assert.equal((await run({ manual: false, deleteMode: 'scheduled', deleteBatchLimit: 1 })).pendingTrash, 1);
  assert.equal((await run({ manual: false })).pendingTrash, 1);
  const rows = await plan();
  rows[0].choice = 'skip';
  await sync.applyPlan(rows, local, remote, base, () => {});
  assert.equal(trashed.length, 0);
  assert.equal((await run({ manual: true, deleteBatchLimit: 1, batchApproved: true })).trashLocal, 1);
});

test('改名匹配先于删除标记，手机跟随移动，不移入废纸篓', async () => {
  const { remote, plan } = await deletedOnComputer();
  remote.list = async () => new Map([[path, { etag, size }]]);
  assert.deepEqual((await plan()).map(row => row.action).sort(), ['moveLocal', 'moveLocalSource']);
});

test('无旧路径记录时按 MD5 或 OSS CRC-64 直接移动，原文件不上传也不下载', async () => {
  for (const opaque of [false, true]) {
    const { local, remote, base, files, file } = await fixture();
    base.clear();
    local.mobile = true;
    if (opaque) {
      const entry = { size, etag: '"opaque-2"' };
      remote.oss = true;
      remote.list = async () => new Map([[path, entry]]);
      remote.getOssCrc64 = async () => (await digests.digestBytes(data, size, { crc64: true })).crc64;
      remote.assertVersion = async (p, e) => { assert.equal(p, path); assert.equal(e, entry); };
    }
    const rows = await sync.planSync(local, remote, base);
    assert.equal(rows.find(r => r.path === path).action, 'moveLocal');
    const n = await sync.applyPlan(rows, local, remote, base, () => {});
    assert.equal(n.moveLocal, 1);
    assert.equal(n.up + n.down + n.trashLocal, 0);
    assert.equal(files.get(path), file);
    assert.equal(base.get(path).hash, hash);
  }
});

test('同名同大小但校验不符、目标重复或本地刚改名，不猜测位置', async () => {
  for (const mode of ['different', 'duplicate', 'renamed']) {
    const { local, remote, base } = await fixture();
    base.clear();
    local.mobile = true;
    if (mode === 'renamed') local.renames.set('旧.md', { path: source });
    else {
      remote.oss = true;
      remote.list = async () => new Map([path, ...(mode === 'duplicate' ? ['另一个.md'] : [])]
        .map(p => [p, { size, etag: '"opaque"' }]));
      remote.getOssCrc64 = async () => mode === 'different' ? '123' : (await digests.digestBytes(data, size, { crc64: true })).crc64;
    }
    const rows = await sync.planSync(local, remote, base);
    assert.ok(rows.every(r => !r.action.startsWith('moveLocal')));
  }
});

test('手机移动后自下而上清理空目录，保留根目录、隐藏文件、排除项和新增内容', async () => {
  obsidian.Platform.isMobile = true;
  try {
    const { local, remote, files, file, base } = await fixture();
    const old = '旧/内/原稿.md';
    files.delete(source);
    file.path = old;
    files.set(old, file);
    base.clear();
    const trashed = [];
    for (const dir of ['旧', '旧/内', '.trash', '排除', '隐藏', '新增', '遗留', '跳过']) {
      const children = dir === '旧/内' ? [file] : dir === '旧' ? [files.get('旧/内')] : [];
      files.set(dir, Object.assign(new TFolder(), { path: dir, children }));
    }
    local.vault.getAllFolders = () => [...files.values()].filter(f => f instanceof TFolder);
    local.vault.adapter.list = async dir => ({ files: dir === '隐藏' ? ['隐藏/.file'] : [], folders: [] });
    const rename = local.vault.rename;
    local.vault.rename = async (f, dest) => {
      await rename(f, dest);
      files.get('旧/内').children = [];
    };
    local.vault.trash = async (folder, system) => {
      assert.ok(folder instanceof TFolder);
      assert.equal(system, false);
      trashed.push(folder.path);
      files.delete(folder.path);
      if (folder.path === '旧/内') files.get('旧').children = [];
    };
    remote.assertMissing = p => assert.equal(p, old);
    const settings = { manual: true, excludedFolders: '排除' };
    const rows = await sync.planSync(local, remote, base, undefined, undefined, settings);
    assert.ok(!rows.some(r => r.path === '排除' || r.path === '.trash'));
    rows.find(r => r.path === '跳过').choice = 'skip';
    files.get('新增').children.push(new TFile());
    const n = await sync.applyPlan(rows, local, remote, base, () => {}, undefined, settings);
    assert.equal(n.folders, 3);
    assert.deepEqual(trashed.sort(), ['旧/内', '旧', '遗留'].sort());
    assert.equal(files.get(path), file);
    assert.equal(base.size, 1);
  } finally { obsidian.Platform.isMobile = false; }
});

test('移动端重载插件后直接复用旧版摘要，重新打开库只读取新增及变化文件', async () => {
  const paths = Array.from({ length: 2907 }, (_, i) => '笔记/' + i + '.md');
  const stored = new Map(paths.map(p => [p, { hash, md5, size, stamp: crypto.randomUUID() + '/100/50/' + size }]));
  let listings = 0;
  const remote = { list() { listings++; return new Map(paths.map(p => [p, { size, etag }])); } };
  const reopen = async changes => {
    const files = new Map(paths.map(path => [path, Object.assign(new TFile(), { path, stat: { size, mtime: 100, ctime: 50 } })]));
    changes?.(files);
    const reads = [];
    const local = new LocalVault({
      getFiles: () => [...files.values()], getAllFolders: () => [],
      getAbstractFileByPath: p => files.get(p),
      readBinary: async file => { reads.push(file.path); return data; }
    });
    local.mobile = true;
    const cache = new digests.DigestCache(structuredClone(stored));
    await sync.planSync(local, remote, new Map(), undefined, cache);
    return { reads, cache };
  };
  const warm = await reopen();
  assert.equal(warm.cache.hits, 2907);
  assert.equal(warm.cache.changes.size, 0);
  assert.deepEqual(warm.reads, []);
  const edited = await reopen(files => {
    files.get(paths[0]).stat.mtime++;
    files.get(paths[1]).stat.ctime++;
    files.set('新增.md', Object.assign(new TFile(), { path: '新增.md', stat: { size, mtime: 100, ctime: 50 } }));
  });
  assert.deepEqual(edited.reads.sort(), [paths[0], paths[1], '新增.md'].sort());
  assert.equal(edited.cache.hits, 2905);
  assert.equal(listings, 2);
});

test('手机同时间同大小的编辑仍会使缓存失效，无效时间戳和桌面标识不能跨会话复用', async () => {
  const { local, file } = await fixture();
  const cache = new digests.DigestCache();
  await cache.get(local, source, size);
  local.invalidate(file);
  local.vault.readBinary = async () => new ArrayBuffer(size);
  assert.notEqual((await cache.get(local, source, size)).hash, hash);
  assert.equal(cache.reads, 2);
  for (const [mtime, stamp] of [[0, crypto.randomUUID() + '/0/1/' + size], [1, '1/2/1/1/' + size]]) {
    file.stat.mtime = mtime;
    const cold = new digests.DigestCache(new Map([[source, { hash, md5, size, stamp }]]));
    await cold.get(new LocalVault(local.vault), source, size);
    assert.equal(cold.reads, 1);
  }
});

test('单侧移除手动移入库内废纸篓，云端重现、无法核查或本地同大小修改时保留', async () => {
  for (const state of ['restored', 'unavailable', 'edited', 'ok']) {
    const { local, remote, plan, base, trashed, file } = await deletedOnComputer();
    remote.oss = false;
    remote.ossVersions = assert.fail;
    const rows = await plan();
    assert.equal(rows[0].action, 'missing');
    rows[0].choice = 'trashLocal';
    const apply = options => sync.applyPlan(rows, local, remote, base, () => {}, undefined, options);
    assert.equal((await apply({})).pendingTrash, 1);
    assert.equal((await apply({ manual: false, deleteMode: 'scheduled', batchApproved: true })).missing, 1);
    assert.equal(trashed.length, 0);
    if (state === 'edited') local.vault.readBinary = async () => new ArrayBuffer(size);
    if (state === 'restored' || state === 'unavailable') remote.assertMissing = () => { throw Error(state); };
    if (state === 'ok') {
      assert.equal((await apply({ batchApproved: true })).trashLocal, 1);
      assert.deepEqual(trashed, [file]);
      assert.equal(base.has(source), false);
    } else {
      await assert.rejects(apply({ batchApproved: true }), /restored|unavailable|重新预览/);
      assert.equal(trashed.length, 0);
      assert.ok(base.has(source));
    }
  }
});
