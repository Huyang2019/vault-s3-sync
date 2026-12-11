import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSync, applyPlan, DEFAULT_LIMIT_MIB, MIB } from '../src/sync.js';
import { sha256 } from '../src/s3.js';
import { DigestCache } from '../src/digests.js';

const bytes = value => new TextEncoder().encode(value).buffer;
function device(start = {}) {
  const content = new Map(Object.entries(start).map(([k, v]) => [k, bytes(v)]));
  return {
    content, configDir: '.obsidian', normal: p => p, folders: () => [], backups: [],
    files: () => new Map([...content].map(([p, v]) => [p, { size: v.byteLength }])),
    read: async p => { assert.ok(content.has(p)); return content.get(p); },
    async assertMissing(p) { if (content.has(p)) throw Error('本地文件已变更'); },
    backup(p, data, side) { this.backups.push([p, data, side]); },
    async write(p, data, expected, backup) {
      if (expected !== (content.has(p) ? await sha256(content.get(p)) : null)) throw Error('local changed');
      if (backup) this.backup(p, content.get(p), '本地');
      content.set(p, data);
    }
  };
}
function service() {
  const data = new Map();
  return {
    data, verifyWrites: async () => {},
    list: async () => new Map([...data].map(([p, {etag, bytes}]) => [p, {etag, size: bytes.byteLength}])),
    get: async (p, entry) => { assert.equal(data.get(p).etag, entry.etag); return data.get(p).bytes; },
    async remove(p, entry, beforeDelete) {
      await beforeDelete();
      if (data.get(p)?.etag !== entry.etag) throw Error('412');
      data.delete(p);
    },
    put: async (p, bytes, old) => {
      if (data.get(p)?.etag !== old?.etag) throw Error('412');
      const etag = '"' + createHash('md5').update(new Uint8Array(bytes)).digest('hex') + '"';
      data.set(p, { etag, bytes });
      return etag;
    }
  };
}
const apply = (rows, local, cloud, base) => applyPlan(rows, local, cloud, base, () => {});
async function sync(local, cloud, base) {
  const rows = await planSync(local, cloud, base);
  await apply(rows, local, cloud, base);
  return rows.map(r => r.action);
}
test('双设备首次同步、零字节、更新、无变更、单侧移除与手动恢复', async () => {
  const a = device({'港澳/笔记.md':'旅行', 'empty.txt':''}), b = device();
  const cloud = service(), ba = new Map(), bb = new Map();
  assert.deepEqual(await sync(a, cloud, ba), ['up', 'up']);
  assert.deepEqual(await sync(b, cloud, bb), ['down', 'down']);
  assert.deepEqual(await sync(a, cloud, ba), ['same', 'same']);
  b.content.set('港澳/笔记.md', bytes('更新'));
  await sync(b, cloud, bb);
  assert.deepEqual(await sync(a, cloud, ba), ['same', 'down']);
  assert.deepEqual(a.content, b.content);
  a.content.delete('empty.txt');
  const plan = await planSync(a, cloud, ba);
  assert.equal(plan[0].action, 'deleteRemote');
  plan[0].choice = 'skip';
  await apply(plan, a, cloud, ba);
  assert.equal(a.content.has('empty.txt'), false);
  assert.equal(cloud.data.has('empty.txt'), true);
  plan[0].choice = 'down';
  await apply(plan, a, cloud, ba);
  assert.deepEqual(a.content.get('empty.txt'), bytes(''));

  a.content.delete('empty.txt');
  const deletion = await planSync(a, cloud, ba);
  const persisted = new Map();
  const counts = await applyPlan(deletion, a, cloud, ba, changes => {
    for (const [path, value] of changes) persisted.set(path, value);
  });
  assert.equal(counts.deleteRemote, 1);
  assert.equal(cloud.data.has('empty.txt'), false);
  assert.equal(ba.has('empty.txt'), false);
  assert.deepEqual([...persisted], [['empty.txt', null]]);
  assert.deepEqual(await sync(a, cloud, ba), ['same']);
  assert.deepEqual(await sync(b, cloud, bb), ['missing', 'same']);
  assert.equal(b.content.has('empty.txt'), true);
});
test('本地删除只传播到未改动的已同步文件，预览后的本地恢复和云端更新都会阻止删除', async () => {
  const local = device({ a: 'original' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('a');
  const plan = await planSync(local, cloud, base);
  local.content.set('a', bytes('restored'));
  await assert.rejects(apply(plan, local, cloud, base), /本地文件已变更/);
  assert.deepEqual(cloud.data.get('a').bytes, bytes('original'));
  local.content.delete('a');
  await cloud.put('a', bytes('remote edit'), cloud.data.get('a'));
  await assert.rejects(apply(plan, local, cloud, base), /412/);
  assert.equal(base.get('a').etag, plan[0].entry.etag);
  assert.deepEqual(await sync(local, cloud, base), ['missing']);
  assert.deepEqual(cloud.data.get('a').bytes, bytes('remote edit'));
  assert.deepEqual(await sync(device(), cloud, new Map()), ['down']);
});
test('重命名先上传新路径，上传失败时保留云端旧路径', async () => {
  const local = device({ a: 'note' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('z', local.content.get('a'));
  local.content.delete('a');
  const plan = await planSync(local, cloud, base);
  assert.deepEqual(plan.map(row => row.action), ['deleteRemote', 'up']);
  const put = cloud.put;
  cloud.put = async () => { throw Error('upload failed'); };
  await assert.rejects(apply(plan, local, cloud, base), /upload failed/);
  assert.equal(cloud.data.has('a'), true);
  cloud.put = put;
  await apply(plan, local, cloud, base);
  assert.deepEqual([...cloud.data.keys()], ['z']);
});
for (const choice of ['up', 'down']) test('双端离线修改，保留另一个版本再' + choice, async () => {
  const a = device({'note.md':'v1'}), cloud = service(), base = new Map();
  await sync(a, cloud, base);
  await cloud.put('note.md', bytes('v2'), cloud.data.get('note.md'));
  a.content.set('note.md', bytes('v3'));
  const rows = await planSync(a, cloud, base);
  assert.equal(rows[0].action, 'conflict');
  await apply(rows, a, cloud, base);
  assert.deepEqual(a.content.get('note.md'), bytes('v3'));
  assert.deepEqual(cloud.data.get('note.md').bytes, bytes('v2'));
  rows[0].choice = choice;
  await apply(rows, a, cloud, base);
  assert.deepEqual(a.backups[0][1], bytes(choice === 'up' ? 'v2' : 'v3'));
  assert.deepEqual(a.content.get('note.md'), cloud.data.get('note.md').bytes);
  assert.deepEqual(await sync(a, cloud, base), ['same']);
});
test('首次预览只读取清单，区分一致、待核对和大小冲突', async () => {
  const a = device({a:'abc',b:'abc',c:'abc',d:'abc',e:''}), cloud = service();
  for (const [k,v] of Object.entries({a:'def',b:'abc',c:'abcd',d:'abc',e:''})) await cloud.put(k,bytes(v));
  cloud.data.get('b').etag=cloud.data.get('b').etag.toUpperCase();
  cloud.data.get('d').etag='"opaque-multipart-2"';
  cloud.data.get('e').etag='"opaque-empty"';
  cloud.get=async () => assert.fail('预览不得读取对象正文');
  const rows=await planSync(a,cloud,new Map());
  assert.deepEqual(rows.map(r => r.action),['review','same','conflict','review','same']);
  const baseline=new Map();
  const counts=await apply(rows,a,cloud,baseline);
  assert.equal(counts.review,2);
  assert.deepEqual([...baseline.keys()],['b','e']);
});
for (const choice of ['up','down']) test('手动解决待核对文件时保留另一份：'+choice,async () => {
  const local=device({a:'123'}), cloud=service(), baseline=new Map();
  await cloud.put('a',bytes('456'));
  const rows=await planSync(local,cloud,baseline);
  assert.equal(rows[0].action,'review');
  rows[0].choice=choice;
  await apply(rows,local,cloud,baseline);
  assert.deepEqual(local.backups[0][1],bytes(choice==='up'?'456':'123'));
  assert.deepEqual(cloud.data.get('a').bytes,local.content.get('a'));
});
test('预览后本地或远端变更，停止并保留已完成进度', async () => {
  const a = device({a:'A', b:'B'}), cloud = service(), base = new Map();
  const rows = await planSync(a, cloud, base);
  a.content.set('b', bytes('C'));
  const persisted = new Map();
  await assert.rejects(applyPlan(rows,a,cloud,base, changes => { for (const [k,v] of changes) persisted.set(k,v); }), /本地文件已变更/);
  assert.deepEqual([...persisted.keys()], ['a']);
  const next = await planSync(a,cloud,base);
  await cloud.put('b', bytes('D'));
  await assert.rejects(apply(next, a, cloud, base), /412/);
  assert.deepEqual(cloud.data.get('b').bytes, bytes('D'));
});
test('预览后新出现的本地文件不会被下载覆盖', async () => {
  const a = device(), cloud = service();
  await cloud.put('a', bytes('remote'));
  const rows = await planSync(a,cloud,new Map());
  a.content.set('a',bytes('local'));
  await assert.rejects(apply(rows,a,cloud,new Map()), /local changed/);
  assert.deepEqual(a.content.get('a'),bytes('local'));
});
test('忽略配置和备份，跳过穿越、大小写别名、目录冲突和超大对象', async () => {
  const a = device({'Folder/Note.md':'a','f':'f','.obsidian/x':'x','云笺冲突副本/a':'a'}), cloud = service();
  const paths = ['folder/other.md','f/child','../bad','.vault-s3-sync/probe-v1','NUL.txt','big'];
  const list = new Map(paths.map(p => [p,{size:p==='big'? DEFAULT_LIMIT_MIB * MIB + 1:1,etag:'"x"'}]));
  cloud.list = async () => list;
  const rows = await planSync(a,cloud,new Map());
  assert.equal(rows.length,7);
  assert.ok(rows.every(r => r.action === 'skip'));
});

test('分别使用上传和下载上限，边界文件可传输，超限新增文件无需读取内容', async () => {
  const local = device(), cloud = service();
  local.files = () => new Map([
    ['upload-at-limit', { size: 256 * MIB }],
    ['upload-over-limit', { size: 256 * MIB + 1 }],
    ['update-with-large-remote', { size: MIB }]
  ]);
  cloud.list = async () => new Map([
    ['download-at-limit', { size: 2 * MIB, etag: '"cloud"' }],
    ['download-over-limit', { size: 2 * MIB + 1, etag: '"cloud"' }],
    ['update-with-large-remote', { size: 4 * MIB, etag: '"unchanged"' }]
  ]);
  const reads = [];
  local.digests = async path => { reads.push(path); return { hash: 'local', md5: 'local-md5' }; };
  const base = new Map([['update-with-large-remote', { hash: 'previous', etag: '"unchanged"' }]]);
  const rows = await planSync(local, cloud, base, undefined, undefined, { uploadLimitMiB: 256, downloadLimitMiB: 2 });
  assert.deepEqual(rows.map(({ path, action }) => [path, action]), [
    ['download-at-limit', 'down'], ['download-over-limit', 'skip'], ['update-with-large-remote', 'up'],
    ['upload-at-limit', 'up'], ['upload-over-limit', 'skip']
  ]);
  assert.match(rows[1].reason, /2 MiB 下载上限/);
  assert.match(rows[4].reason, /256 MiB 上传上限/);
  assert.deepEqual(reads, ['update-with-large-remote', 'upload-at-limit']);
});

test('下载可处理超过上传上限的本地旧文件，超限的云端备份不能绕过下载上限', async () => {
  const local = device(), cloud = service();
  local.files = () => new Map([
    ['conflict', { size: MIB }],
    ['cloud-changed', { size: 2 * MIB }]
  ]);
  local.digests = async path => ({ hash: path === 'cloud-changed' ? 'previous' : 'edited', md5: 'local-md5' });
  cloud.list = async () => new Map([
    ['conflict', { size: 4 * MIB, etag: '"edited"' }],
    ['cloud-changed', { size: MIB, etag: '"edited"' }],
    ['deleted-local', { size: 4 * MIB, etag: '"unchanged"' }]
  ]);
  const base = new Map([
    ['conflict', { hash: 'previous', etag: '"unchanged"' }],
    ['cloud-changed', { hash: 'previous', etag: '"unchanged"' }],
    ['deleted-local', { hash: 'previous', etag: '"unchanged"' }]
  ]);
  const rows = await planSync(local, cloud, base, undefined, undefined, { uploadLimitMiB: 1, downloadLimitMiB: 2 });
  assert.deepEqual(rows.map(row => row.action), ['down', 'skip', 'deleteRemote']);
  assert.match(rows[1].blocked.up, /备份云端文件/);
  assert.match(rows[2].blocked.down, /下载上限/);
  rows[1].choice = 'up';
  cloud.get = async () => assert.fail('超限时不读取云端数据');
  await assert.rejects(apply([rows[1]], local, cloud, base), /备份云端文件.*下载上限/);
});

test('仅预览也可复用持久摘要，云端清单每轮刷新，只重读改动和新增文件', async () => {
  const local = device({a:'abc',b:'abc',gone:'gone'}), cloud = service(), baseline = new Map();
  const versions = new Map([['a','v1'],['b','v1'],['gone','v1']]);
  local.stamp = async p => versions.get(p);
  const reads = [], originalRead = local.read, list = cloud.list;
  let listings = 0;
  local.read = async p => { reads.push(p); return originalRead(p); };
  cloud.list = async () => { listings++; return list(); };
  cloud.get = async () => assert.fail('预览不得下载对象');
  await cloud.put('a',bytes('abc'));
  const first = new DigestCache();
  await planSync(local,cloud,baseline,undefined,first);
  assert.deepEqual(reads,['a','b','gone']);
  assert.equal(baseline.size,0);
  const persisted = structuredClone(first.entries);
  const second = new DigestCache(structuredClone(persisted));
  reads.length = 0;
  await cloud.put('new-remote',bytes('hi'));
  const warm = await planSync(local,cloud,baseline,undefined,second);
  assert.deepEqual(reads,[]);
  assert.equal(second.hits,3);
  assert.equal(second.changes.size,0);
  assert.equal(warm.find(r => r.path === 'new-remote').action,'down');
  local.content.set('b',bytes('def')); versions.set('b','v2');
  local.content.set('c',bytes('new')); versions.set('c','v1');
  local.content.delete('gone');
  const third = new DigestCache(persisted);
  await planSync(local,cloud,baseline,undefined,third);
  assert.deepEqual(reads,['b','c']);
  assert.equal(third.changes.get('gone'),null);
  assert.equal(third.entries.get('b').hash,await sha256(bytes('def')));
  assert.equal(listings,3);
});
test('校验期间文件变化时不缓存，缓存命中也不能绕过写入前校验', async () => {
  const local=device({a:'one'}), cloud=service(), cache=new DigestCache(), baseline=new Map();
  let rev=0;
  local.stamp=async () => String(++rev);
  await assert.rejects(planSync(local,cloud,baseline,undefined,cache),/校验期间/);
  assert.equal(cache.changes.size,0);
  local.stamp=async () => 'steady';
  await planSync(local,cloud,baseline,undefined,cache);
  const rows=await planSync(local,cloud,baseline,undefined,cache);
  assert.equal(cache.hits,1);
  local.content.set('a',bytes('two'));
  await assert.rejects(apply(rows,local,cloud,baseline),/本地文件已变更/);
  assert.equal(cloud.data.size,0);
});

