import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSync, applyPlan, compileExclusions, DEFAULT_LIMIT_MIB, MIB } from '../src/sync.js';
import { sha256 } from '../src/s3.js';
import { DigestCache, digestBytes } from '../src/digests.js';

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

test('定时同步默认等待手动删除，允许定时删除后可执行未达到阈值的删除', async () => {
  const local = device({ a: 'note' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('a');
  const rows = await planSync(local, cloud, base);
  const pending = await applyPlan(rows, local, cloud, base, () => {}, undefined, { manual: false });
  assert.equal(pending.pendingDelete, 1);
  assert.equal(cloud.data.has('a'), true);
  const done = await applyPlan(rows, local, cloud, base, () => {}, undefined, { manual: false, deleteMode: 'scheduled' });
  assert.equal(done.deleteRemote, 1);
  assert.equal(cloud.data.has('a'), false);
});

test('定时批量保护保留待删记录并照常上传和下载，数量降低后仍需手动确认', async () => {
  const local = device({ a: 'A', b: 'B' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('a');
  local.content.delete('b');
  local.content.set('upload', bytes('new local'));
  await cloud.put('download', bytes('new remote'));
  const rows = await planSync(local, cloud, base);
  const persisted = new Map(base);
  const checkpoint = changes => {
    for (const [path, value] of changes) {
      if (value === null) persisted.delete(path);
      else persisted.set(path, value);
    }
  };
  const policy = { manual: false, deleteMode: 'scheduled', deleteBatchLimit: 2 };
  const pending = await applyPlan(rows, local, cloud, base, checkpoint, undefined, policy);
  assert.deepEqual([pending.up, pending.down, pending.pendingDelete, pending.deleteRemote], [1, 1, 2, 0]);
  assert.ok(persisted.get('a').pendingDelete && persisted.get('b').pendingDelete);
  assert.ok(cloud.data.has('upload') && local.content.has('download'));

  local.content.set('a', bytes('A'));
  const restarted = new Map(persisted);
  const next = await planSync(local, cloud, restarted);
  const stillPending = await applyPlan(next, local, cloud, restarted, checkpoint, undefined, policy);
  assert.equal(stillPending.pendingDelete, 1);
  assert.equal(cloud.data.has('b'), true);
  assert.equal(persisted.get('a').pendingDelete, undefined);
  assert.match(next.find(r => r.path === 'b').reason, /等待手动确认/);

  const approved = await applyPlan(next, local, cloud, restarted, checkpoint, undefined, { ...policy, manual: true });
  assert.equal(approved.deleteRemote, 1);
  assert.equal(persisted.has('b'), false);
  assert.equal(cloud.data.has('b'), false);
});

test('手动同步达到删除阈值时，需要确认本批删除才会执行', async () => {
  const local = device({ a: 'A', b: 'B' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  const rows = await planSync(local, cloud, base);
  const policy = { manual: true, deleteBatchLimit: 2 };
  const pending = await applyPlan(rows, local, cloud, base, () => {}, undefined, policy);
  assert.equal(pending.pendingDelete, 2);
  assert.equal(cloud.data.size, 2);
  const done = await applyPlan(rows, local, cloud, base, () => {}, undefined, { ...policy, batchApproved: true });
  assert.equal(done.deleteRemote, 2);
  assert.equal(cloud.data.size, 0);
  assert.equal(base.size, 0);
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

test('同步范围匹配完整目录路径和文件扩展名，兼容大小写与 Unicode 文件名', () => {
  const excludes = compileExclusions({ excludedFolders: '视频/\r\n素材\\Café/', excludedExtensions: 'mp4，.tar.gz\n.PDF' });
  assert.match(excludes('视频/原片/a.png'), /排除目录/);
  assert.match(excludes('素材/Cafe\u0301/a.png'), /排除目录/);
  assert.match(excludes('笔记/附件.MP4'), /排除文件类型 .mp4/);
  assert.match(excludes('归档/archive.TAR.GZ'), /排除文件类型 .tar.gz/);
  assert.match(excludes('手册.Pdf'), /排除文件类型 .pdf/);
  for (const path of ['视频备份/a.png', '其他/视频/a.png', '视频.md', '档案.tar', '素材/Café备份/a.png']) {
    assert.equal(excludes(path), '', path);
  }
  assert.throws(() => compileExclusions({ excludedFolders: '../视频' }), /相对笔记库的路径/);
  assert.throws(() => compileExclusions({ excludedFolders: '/视频/' }), /相对笔记库的路径/);
  assert.throws(() => compileExclusions({ excludedExtensions: '*.mp4' }), /填写扩展名/);
});

test('排除项同时跳过上传、下载和云端删除，并保留原文件与同步记录', async () => {
  const local = device({ '视频/本地.png': 'local', 'local.MP4': 'local', 'notes.md': 'notes' });
  const cloud = service();
  await cloud.put('视频/云端.png', bytes('remote folder copy'));
  const etag = await cloud.put('synced.mp4', bytes('remote only'));
  await cloud.put('image.png', bytes('included'));
  const baseline = new Map([['synced.mp4', { hash: await sha256(bytes('remote only')), etag, pendingDelete: true }]]);
  const read = local.read;
  const reads = [];
  local.read = async path => { reads.push(path); return read(path); };
  const rules = { excludedFolders: '视频/', excludedExtensions: '.mp4' };
  const rows = await planSync(local, cloud, baseline, undefined, undefined, rules);
  const byPath = new Map(rows.map(row => [row.path, row]));
  for (const path of ['视频/本地.png', 'local.MP4', '视频/云端.png', 'synced.mp4']) {
    assert.equal(byPath.get(path).action, 'excluded');
  }
  assert.deepEqual(reads, ['notes.md']);
  const result = await applyPlan(rows, local, cloud, baseline, () => {}, undefined, { manual: false, deleteMode: 'scheduled' });
  assert.deepEqual([result.up, result.down, result.deleteRemote, result.excluded], [1, 1, 0, 4]);
  assert.ok(local.content.has('视频/本地.png') && local.content.has('local.MP4'));
  assert.ok(cloud.data.has('视频/云端.png') && cloud.data.has('synced.mp4'));
  assert.ok(!cloud.data.has('local.MP4') && !local.content.has('synced.mp4'));
  assert.equal(baseline.get('synced.mp4').etag, etag);
});

test('被排除的已有文件仍参与路径碰撞检查，保护现存副本', async () => {
  const local = device({ 'Attachments/clip.mp4': 'video' }), cloud = service();
  await cloud.put('attachments/note.md', bytes('note'));
  const rows = await planSync(local, cloud, new Map(), undefined, undefined, { excludedExtensions: '.mp4' });
  assert.deepEqual(rows.map(row => [row.path, row.action]), [
    ['Attachments/clip.mp4', 'excluded'], ['attachments/note.md', 'skip']
  ]);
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

test('同尺寸分片对象超限时仍标为待核对，有匹配的缓存时可识别两端一致', async () => {
  const local = device(), cloud = service();
  const sizes = new Map([
    ['cold.mov', 431 * MIB], ['small-enough-to-upload.mov', 135 * MIB], ['verified.mov', 450 * MIB]
  ]);
  local.files = () => new Map([...sizes].map(([path, size]) => [path, { size }]));
  local.stamp = async path => path;
  const md5 = 'f'.repeat(32), hash = 'a'.repeat(64);
  const reads = [];
  local.digests = async (path, size) => {
    assert.equal(size, sizes.get(path));
    reads.push(path);
    return { hash, md5 };
  };
  const multipart = '"' + 'e'.repeat(32) + '-10"';
  cloud.list = async () => new Map([...sizes].map(([path, size]) => [path, { size, etag: path === 'verified.mov' ? '"' + md5 + '"' : multipart }]));
  const cached = new DigestCache(new Map([['verified.mov', { stamp: 'verified.mov', size: sizes.get('verified.mov'), hash, md5 }]]));
  const policy = { uploadLimitMiB: 420, downloadLimitMiB: 128 };
  const rows = await planSync(local, cloud, new Map(), undefined, cached, policy);
  assert.deepEqual(rows.map(row => row.action), ['review', 'review', 'same']);
  assert.deepEqual(reads, ['small-enough-to-upload.mov']);
  assert.match(rows[0].reason, /431 MiB.*分片上传.*420 MiB 上传上限.*128 MiB 下载上限/);
  assert.match(rows[1].reason, /135 MiB.*分片上传.*128 MiB 下载上限/);
  assert.equal(rows[2].hash, hash);
  cloud.get = async () => assert.fail('待核对文件默认保留两端');
  const counts = await apply(rows, local, cloud, new Map());
  assert.equal(counts.review, 2);
  assert.equal(counts.skip, 0);
});

test('OSS 核对超限分片对象后保存基线，下一轮复用结果且无需传输', async () => {
  const local = device({ 'small.mov': '123456789' }), cloud = service();
  const small = local.files().get('small.mov');
  const large = { size: 814 * MIB };
  local.files = () => new Map([['small.mov', small], ['large.mov', large]]);
  local.canStreamDigests = true;
  local.stamp = async path => path;
  const checksum = 0x995dc9bbdf1939fan.toString();
  const streamed = [];
  const read = local.read;
  local.digests = async (path, size, options) => {
    if (path === 'small.mov') return digestBytes(await read(path), size, options);
    assert.equal(size, large.size);
    assert.equal(options.crc64, true);
    streamed.push(path);
    return { hash: 'a'.repeat(64), md5: 'b'.repeat(32), crc64: checksum };
  };
  cloud.oss = true;
  let etag = '"' + 'c'.repeat(32) + '-9"';
  cloud.list = async () => new Map([['small.mov', { ...small, etag }], ['large.mov', { ...large, etag }]]);
  const head = [];
  cloud.getOssCrc64 = async (path, entry) => { head.push(path); assert.equal(entry.etag, etag); return checksum; };
  cloud.get = cloud.put = cloud.remove = async () => assert.fail('内容一致的对象不得传输或删除');
  const initialCache = new DigestCache();
  const baseline = new Map();
  const first = await planSync(local, cloud, baseline, undefined, initialCache);
  assert.deepEqual(first.map(row => [row.action, row.verifiedByOssCrc64]), [['same', true], ['same', true]]);
  assert.deepEqual(streamed, ['large.mov']);
  assert.deepEqual(head, ['large.mov', 'small.mov']);
  const saved = new Map();
  await applyPlan(first, local, cloud, baseline, changes => {
    for (const [path, entry] of changes) saved.set(path, entry);
  });
  assert.equal(saved.get('large.mov').etag, etag);
  assert.equal(saved.get('small.mov').hash, await sha256(bytes('123456789')));

  const warmCache = new DigestCache(structuredClone(initialCache.entries));
  head.length = 0;
  const next = await planSync(local, cloud, new Map(saved), undefined, warmCache);
  assert.ok(next.every(row => row.action === 'same' && !row.verifiedByOssCrc64));
  assert.deepEqual(head, []);
  assert.equal(warmCache.reads, 0);
  etag = '"' + 'd'.repeat(32) + '-12"';
  const rechecked = await planSync(local, cloud, new Map(saved), undefined, warmCache);
  assert.ok(rechecked.every(row => row.action === 'same' && row.verifiedByOssCrc64));
  assert.deepEqual(head, ['large.mov', 'small.mov']);
  assert.equal(warmCache.reads, 0);
});

test('OSS 校验值缺失或不同时保留现有副本，移动端避免整块读取超限文件', async () => {
  const local = device({ 'different.mov': 'original', 'missing-crc.mov': 'original' }), cloud = service();
  const files = local.files();
  files.set('oversized.mov', { size: 814 * MIB });
  local.files = () => files;
  local.canStreamDigests = false;
  cloud.oss = true;
  cloud.list = async () => new Map([...files].map(([path, file]) => [path, { ...file, etag: '"' + 'e'.repeat(32) + '-2"' }]));
  const head = [];
  cloud.getOssCrc64 = async path => {
    head.push(path);
    return path === 'different.mov' ? '0' : null;
  };
  cloud.get = cloud.put = cloud.remove = async () => assert.fail('未知或冲突的对象默认保留两端');
  const base = new Map();
  const rows = await planSync(local, cloud, base);
  assert.deepEqual(rows.map(row => row.action), ['conflict', 'review', 'review']);
  assert.match(rows[0].reason, /CRC-64 校验值不同/);
  assert.deepEqual(head, ['different.mov', 'missing-crc.mov']);
  await apply(rows, local, cloud, base);
  assert.equal(base.size, 0);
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
  assert.deepEqual(rows.map(row => row.action), ['down', 'conflict', 'deleteRemote']);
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

