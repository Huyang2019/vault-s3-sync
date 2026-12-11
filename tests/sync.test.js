import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSync, applyPlan, LIMIT } from '../src/sync.js';
import { sha256 } from '../src/s3.js';
import { DigestCache } from '../src/digests.js';

const bytes = value => new TextEncoder().encode(value).buffer;
function device(start = {}) {
  const content = new Map(Object.entries(start).map(([k, v]) => [k, bytes(v)]));
  return {
    content, configDir: '.obsidian', normal: p => p, folders: () => [], backups: [],
    files: () => new Map([...content].map(([p, v]) => [p, { size: v.byteLength }])),
    read: async p => { assert.ok(content.has(p)); return content.get(p); },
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
  assert.equal(plan[0].action, 'missing');
  await apply(plan, a, cloud, ba);
  assert.equal(a.content.has('empty.txt'), false);
  assert.equal(cloud.data.has('empty.txt'), true);
  plan[0].choice = 'down';
  await apply(plan, a, cloud, ba);
  assert.deepEqual(a.content.get('empty.txt'), bytes(''));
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
  const list = new Map(paths.map(p => [p,{size:p==='big'? LIMIT+1:1,etag:'"x"'}]));
  cloud.list = async () => list;
  const rows = await planSync(a,cloud,new Map());
  assert.equal(rows.length,7);
  assert.ok(rows.every(r => r.action === 'skip'));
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

