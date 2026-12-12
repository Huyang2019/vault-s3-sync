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
