import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleNote, restoreDeletedNote } from '../src/recycle.js';
import { sha256 } from '../src/s3.js';

function setup() {
  const calls = [];
  const note = { path: '旧目录/a.md', marker: { id: 'marker', deleted: true } };
  const bytes = new TextEncoder().encode('旧稿').buffer;
  const local = {
    normal: path => path, configDir: '.obsidian',
    assertMissing() { calls.push('missing'); },
    create(path, data) { assert.equal(path, note.path); assert.equal(data, bytes); calls.push('create'); }
  };
  const remote = { oss: true, put(path, data, previous) {
    assert.equal(path, note.path);
    assert.equal(previous, note.marker);
    assert.equal(data, bytes);
    calls.push('put');
    return 'restored';
  } };
  const index = { save(map) { calls.push(map.get(note.path)); } };
  const run = () => restoreDeletedNote({ note, bytes }, local, remote, index, { uploadLimitMiB: 5 }, () => false, () => {});
  return { run, note, local, remote, calls, bytes };
}

test('恢复原位置使用预览时的删除标记，保留版本并重新建立基线', async () => {
  const { run, calls, bytes } = setup();
  await run();
  assert.deepEqual(calls, ['missing', 'put', 'create', { hash: await sha256(bytes), etag: 'restored' }]);
});

test('过滤配置、备份、排除目录和不安全路径，阻止覆盖新文件', async () => {
  const { local, calls, run, remote } = setup();
  for (const path of ['../a.md', '.obsidian/a.md', '云笺冲突副本/a.md', '排除/a.md', 'a.pdf']) {
    assert.equal(eligibleNote(path, local, p => p.startsWith('排除')), false);
  }
  local.assertMissing = () => { throw Error('本地占用'); };
  await assert.rejects(run(), /本地占用/);
  local.assertMissing = () => {};
  remote.put = () => { throw Error('云端已变更'); };
  await assert.rejects(run(), /云端已变更/);
  assert.deepEqual(calls, []);
});

test('OSS 已恢复但本地写入发生冲突，不覆盖本地，不沿用可能误删的旧基线', async () => {
  const { local, calls, run } = setup();
  local.create = () => { throw Error('目录冲突'); };
  await assert.rejects(run(), /OSS 已恢复.*目录冲突/);
  assert.deepEqual(calls, ['missing', 'put', null]);
});
