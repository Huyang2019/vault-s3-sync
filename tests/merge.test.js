import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeNotes, mergedText, noteText, commitNote } from '../src/merge.js';
import { planSync, applyPlan } from '../src/sync.js';
import { sha256 } from '../src/s3.js';

const bytes = s => new TextEncoder().encode(s).buffer;

test('分段合并保留空行、末尾换行和相邻段落，双方同改只出现一次', () => {
  for (const [base, a, b, expected] of [
    ['甲\n\n乙\n', 'A\n\n乙\n', '甲\n\nB\n', 'A\n\nB\n'],
    ['甲\n乙', 'A\n乙', '甲\nB', 'A\nB'],
    ['甲\r\n乙', 'A\r\n乙', '甲\r\nB', 'A\r\nB'],
    ['甲\n乙', '前\n甲\n乙', '甲\n乙\n后', '前\n甲\n乙\n后'],
    ['甲\n乙', '乙', '甲\nB', 'B'],
    ['甲', '同改', '同改', '同改']
  ]) {
    const plan = mergeNotes(base, a, b, 'local');
    assert.equal(plan.conflicts, 0);
    assert.equal(mergedText(plan), expected);
  }
});

test('两处重叠分别改选，不影响相邻的独立改动和删除', () => {
  const plan = mergeNotes('a\nb\nc\nd', 'A\nB\nc\nD', '手机\nb\nc\n末', 'cloud');
  assert.equal(plan.conflicts, 2);
  assert.equal(mergedText(plan), '手机\nB\nc\n末');
  plan.parts[0].choice = 'local';
  assert.equal(mergedText(plan), 'A\nB\nc\n末');
  assert.equal(mergedText(mergeNotes('a', '', 'b', 'local')), '');
  assert.equal(mergeNotes('a', 'a\nx', 'a\ny', 'cloud').conflicts, 1);
});

async function setup(mtime = 30) {
  const path = '一.md', original = bytes('一\n二\n三'), cloud = bytes('一\n手机\n丙');
  let data = bytes('甲\n电脑\n三');
  const baseline = new Map([[path, { hash: await sha256(original), etag: 'old' }]]);
  const local = {
    files: () => new Map([[path, { size: data.byteLength, mtime }]]), folders: () => [], normal: p => p,
    read: () => data, write(p, next) { data = next; }
  };
  const entry = { size: cloud.byteLength, etag: 'now', id: 'v2', modified: 20 };
  const remote = {
    oss: true, getOssCrc64: () => null, list: () => new Map([[path, { size: entry.size, etag: entry.etag }]]),
    versionPage: (p, cursor) => cursor ? { versions: [{ id: 'v1', etag: 'old', size: original.byteLength }] }
      : { versions: [entry], next: 'v2' },
    readVersion: (p, v) => v.id === 'v1' ? original : cloud,
    put(p, body, prev) { assert.equal(prev.id, 'v2'); this.body = body; return 'new'; }
  };
  return { path, local, remote, baseline, rows: () => planSync(local, remote, baseline) };
}

test('自动同步跨页定位共同稿，保存可改选的本地原稿并更新基线', async () => {
  for (const mtime of [10, 30]) {
    const { path, local, remote, baseline, rows } = await setup(mtime);
    const plan = await rows();
    assert.equal(plan[0].action, 'merge');
    let saved;
    const n = await applyPlan(plan, local, remote, baseline, () => {}, () => {},
      { manual: false, archive(p, draft) { saved = draft; } });
    assert.equal(n.merge, 1);
    assert.equal(saved.text, '甲\n电脑\n三');
    assert.equal(saved.plan.conflicts, 1);
    assert.equal(noteText(remote.body), mtime === 30 ? '甲\n电脑\n丙' : '甲\n手机\n丙');
    assert.deepEqual(local.read(), remote.body);
    assert.deepEqual(baseline.get(path), { hash: await sha256(remote.body), etag: 'new' });
  }
});

test('旧稿不匹配、无版本权限或没有共同记录时不自动覆盖', async () => {
  const { path, remote, baseline, rows } = await setup();
  remote.readVersion = () => bytes('wrong');
  assert.equal((await rows())[0].action, 'conflict');
  remote.versionPage = () => { throw Error('403'); };
  assert.match((await rows())[0].reason, /403/);
  baseline.delete(path);
  assert.equal((await rows())[0].action, 'review');
});

test('恢复时保护本地新编辑、归档失败及云端并发更新，允许恢复空笔记', async () => {
  const { path, local, remote } = await setup();
  const before = local.read(), hash = await sha256(before);
  const input = { path, text: '', hash, size: before.byteLength, entry: { id: 'v2' } };
  const restore = (args, save = () => {}) => commitNote(args, local, remote, save, () => {}, 1024);
  await assert.rejects(restore({ ...input, hash: 'wrong' }), /已变化/);
  await assert.rejects(restore(input, () => { throw Error('quota'); }), /quota/);
  assert.equal(remote.body, undefined);
  const put = remote.put;
  remote.put = () => { throw Error('changed'); };
  await assert.rejects(restore(input), /changed/);
  assert.deepEqual(local.read(), before);
  remote.put = put;
  await restore(input);
  assert.equal(local.read().byteLength, 0);
});
