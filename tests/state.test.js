import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { openIndex, forgetMatchingBaselines } from '../src/state.js';

const path = '资料/同步.md';
const base = { hash: 'a'.repeat(64), etag: '"1"', pendingDelete: true, renamedTo: '归档/同步.md' };
const digest = { hash: base.hash, stamp: 'device', size: 20 };
const receipt = { etag: '"2"', size: 20, hash: base.hash, copies: [{ path: '原稿.md', ...base }] };

test('同步基线和历史按库、目标隔离，摘要仅同库共享，清空只作用于当前目标', async t => {
  const vault = crypto.randomUUID();
  const plain = await openIndex(vault, 'plain');
  const encrypted = await openIndex(vault, 'encrypted');
  const other = await openIndex(crypto.randomUUID(), 'plain');
  t.after(() => { plain.close(); encrypted.close(); other.close(); });
  assert.deepEqual(await plain.load(), new Map());
  await plain.save(new Map([[path, base]]));
  await plain.saveDigests(new Map([[path, digest]]));
  await plain.archive(path, { text: '原稿' });
  assert.equal((await encrypted.load()).size, 0);
  assert.equal((await other.load()).size, 0);
  assert.equal((await encrypted.history(path)).size, 0);
  assert.equal((await plain.history('其它.md')).size, 0);
  assert.deepEqual((await encrypted.loadDigests()).get(path), digest);
  assert.equal((await other.loadDigests()).size, 0);
  await encrypted.save(new Map([[path, receipt]]));
  await plain.clear();
  assert.equal((await plain.load()).size, 0);
  assert.deepEqual((await encrypted.load()).get(path), receipt);
  assert.equal([...(await plain.history(path)).values()][0].text, '原稿');
  await plain.saveDigests(new Map([[path, null]]));
  assert.equal((await encrypted.loadDigests()).size, 0);
});

test('排除规则变化只清理匹配基线，保留本地摘要、笔记历史和切换断点', async t => {
  const vault = crypto.randomUUID();
  const first = await openIndex(vault, 'one'), second = await openIndex(vault, 'two');
  const journal = await openIndex(vault, 'switch:task');
  t.after(() => { first.close(); second.close(); journal.close(); });
  const keep = new Map([['其它.md', { ...base, pendingTrash: true }]]);
  for (const index of [first, second]) await index.save(new Map([[path, base], ...keep]));
  await journal.save(new Map([[path, receipt]]));
  await first.archive(path, { text: '历史' });
  await first.saveDigests(new Map([[path, digest]]));
  await forgetMatchingBaselines(vault, name => name.startsWith('资料/'));
  for (const index of [first, second]) assert.deepEqual(await index.load(), keep);
  assert.deepEqual((await journal.load()).get(path), receipt);
  assert.deepEqual((await first.loadDigests()).get(path), digest);
  assert.equal((await first.history(path)).size, 1);
});

test('打开新连接后可续用迁移断点，删除单条和清空不影响其他任务', async t => {
  const vault = crypto.randomUUID();
  const first = await openIndex(vault, 'switch:task');
  const pending = { expected: base.hash, writing: { path: '副本.md', hash: base.hash }, copies: [] };
  const entries = new Map([[path, receipt], ['草稿.md', pending]]);
  await first.save(entries);
  first.close();
  const resumed = await openIndex(vault, 'switch:task');
  const other = await openIndex(vault, 'switch:task2');
  t.after(() => { resumed.close(); other.close(); });
  assert.deepEqual(await resumed.load(), entries);
  await other.save(entries);
  await resumed.save(new Map([['草稿.md', null]]));
  assert.deepEqual(await resumed.load(), new Map([[path, receipt]]));
  await resumed.clear();
  assert.equal((await resumed.load()).size, 0);
  assert.deepEqual(await other.load(), entries);
});

test('批量写入中途发生结构化克隆错误时，之前排队的更新与删除一并回滚', async t => {
  const index = await openIndex(crypto.randomUUID(), 'plain');
  t.after(() => index.close());
  const original = new Map([[path, base]]);
  await index.save(original);
  await assert.rejects(index.save(new Map([
    [path, null], ['新.md', base], ['错误.md', { invalid: () => {} }]
  ])), { name: 'DataCloneError' });
  assert.deepEqual(await index.load(), original);
});

test('笔记中断记录写入失败时，历史归档和原同步记录一起回滚', async t => {
  const index = await openIndex(crypto.randomUUID(), 'plain');
  t.after(() => index.close());
  await index.save(new Map([[path, base]]));
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    const request = put.call(this, value, key);
    if (value.pendingNote) request.onsuccess = () => this.transaction.abort();
    return request;
  });
  await assert.rejects(index.archive(path, { text: '原稿' }, { before: base.hash, result: 'b'.repeat(64) }), /保存失败/);
  assert.equal((await index.history(path)).size, 0);
  assert.deepEqual((await index.load()).get(path), base);
});

test('摘要事务在请求成功后被中止时仍报告失败，保留原值', async t => {
  const index = await openIndex(crypto.randomUUID(), 'plain');
  t.after(() => index.close());
  await index.saveDigests(new Map([[path, digest]]));
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (...args) {
    const request = put.apply(this, args);
    request.onsuccess = () => this.transaction.abort();
    return request;
  });
  await assert.rejects(index.saveDigests(new Map([[path, { ...digest, size: 30 }]])), /保存失败/);
  assert.deepEqual((await index.loadDigests()).get(path), digest);
});
