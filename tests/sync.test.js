import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSync, applyPlan, compileExclusions, DEFAULT_LIMIT_MIB, MIB } from '../src/sync.js';
import { sha256 } from '../src/s3.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { SyncProgress, SyncCancelled, progressText } from '../src/progress.js';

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

test('批量删除跳过一项并恢复一项后，不得绕开原始阈值，确认只删除所选项', async () => {
  const local = device({ a: 'A', b: 'B', c: 'C' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  const rows = await planSync(local, cloud, base);
  rows[0].choice = 'skip';
  rows[1].choice = 'down';
  const policy = { manual: true, deleteBatchLimit: 3 };
  const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, policy);
  assert.deepEqual([n.skip, n.down, n.pendingDelete, n.deleteRemote], [1, 1, 1, 0]);
  assert.deepEqual(local.content.get('b'), bytes('B'));
  assert.ok(base.get('a').pendingDelete && base.get('c').pendingDelete);
  assert.equal(base.get('b').pendingDelete, undefined);
  assert.equal(cloud.data.size, 3);
  const next = await planSync(local, cloud, base);
  const scheduled = await applyPlan(next, local, cloud, base, () => {}, undefined,
    { manual: false, deleteMode: 'scheduled', deleteBatchLimit: 3 });
  assert.equal(scheduled.pendingDelete, 2);
  assert.equal(cloud.data.size, 3);

  local.content.delete('b');
  const approved = await planSync(local, cloud, base);
  approved[0].choice = 'skip';
  approved[1].choice = 'down';
  const result = await applyPlan(approved, local, cloud, base, () => {}, undefined, { ...policy, batchApproved: true });
  assert.equal(result.deleteRemote, 1);
  assert.deepEqual([...cloud.data.keys()], ['a', 'b']);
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

test('已知改名只在新路径确实上传或校验一致后才自动清旧', async () => {
  const local = device({ a: 'note' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('z', local.content.get('a'));
  local.content.delete('a');
  local.renames = new Map([['a', { path: 'z' }]]);
  const policy = { manual: false, deleteMode: 'scheduled' };
  const plan = await planSync(local, cloud, base);
  const partial = await applyPlan([plan[0]], local, cloud, base, () => {}, undefined, policy);
  assert.equal(partial.pendingDelete, 1);
  assert.ok(cloud.data.has('a'));
  await cloud.put('z', local.content.get('z'));
  const next = await planSync(local, cloud, base);
  assert.equal(next[1].action, 'same');
  const n = await applyPlan(next, local, cloud, base, () => {}, undefined, policy);
  assert.equal(n.deleteRemote, 1);
  assert.deepEqual([...cloud.data.keys()], ['z']);
});

for (const [reason, settings] of [
  ['排除目录', { excludedFolders: '归档/' }],
  ['排除扩展名', { excludedExtensions: '.pdf' }],
  ['超过上传上限', { uploadLimitMiB: 1 }]
]) test('离线改名后新路径' + reason + '，定时和默认手动同步保留旧副本，解除限制才清旧', async () => {
  const local = device({ '普通删除.md': 'note' }), cloud = service(), base = new Map();
  const data = settings.uploadLimitMiB ? new ArrayBuffer(MIB + 1) : bytes('attachment');
  local.content.set('旧名.bin', data);
  await sync(local, cloud, base);
  local.content.clear();
  local.content.set('归档/新名.pdf', data);
  const policy = { manual: false, deleteMode: 'scheduled' };
  const read = local.read;
  local.read = async () => assert.fail('不得为识别改名读取被排除或超限的文件');
  for (const options of [policy, policy, { manual: true }]) {
    const plan = await planSync(local, cloud, base, undefined, undefined, settings);
    const old = plan.find(r => r.path === '旧名.bin');
    assert.equal(old.choice, 'skip');
    assert.match(old.reason, /改名或移动/);
    const n = await applyPlan(plan, local, cloud, base, () => {}, undefined, options);
    if (!options.manual) assert.equal(n.pendingDelete, 1);
    assert.deepEqual([...cloud.data.keys()], ['旧名.bin']);
    assert.ok(base.has('旧名.bin'));
    if (settings.excludedFolders) local.content.set('归档/新名.pdf', bytes('edited after first scan'));
  }
  local.read = read;
  const plan = await planSync(local, cloud, base);
  const n = await applyPlan(plan, local, cloud, base, () => {}, undefined, policy);
  assert.deepEqual([n.up, n.deleteRemote], [1, 1]);
  assert.deepEqual([...cloud.data.keys()], ['归档/新名.pdf']);
});

test('已知改名后又编辑，跨重启保留旧副本，可手动明确选择删除', async () => {
  const local = device({ '旧名.md': 'old' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  local.content.set('归档/新名.md', bytes('edited after rename'));
  local.renames = new Map([['旧名.md', { path: '归档/新名.md' }]]);
  const settings = { excludedFolders: '归档/', manual: false, deleteMode: 'scheduled' };
  const rows = await planSync(local, cloud, base, undefined, undefined, settings);
  const saved = new Map();
  const n = await applyPlan(rows, local, cloud, base, changes => {
    for (const [path, value] of changes) saved.set(path, value);
  }, undefined, settings);
  assert.equal(n.pendingDelete, 1);
  assert.equal(saved.get('旧名.md').renamedTo, '归档/新名.md');
  local.renames.clear();
  const next = await planSync(local, cloud, saved, undefined, undefined, settings);
  const old = next.find(r => r.path === '旧名.md');
  assert.equal(old.choice, 'skip');
  assert.match(old.reason, /归档\/新名.md/);
  old.choice = '';
  await applyPlan(next, local, cloud, saved, () => {}, undefined, settings);
  assert.ok(cloud.data.has('旧名.md'));
  await apply(next, local, cloud, saved);
  assert.ok(!cloud.data.has('旧名.md'));
});

test('离线改名又编辑导致大小变化时，近期未同步文件触发保护，后续仍需手动核对', async () => {
  const local = device({ '原稿.md': 'old' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  local.files = () => new Map([['归档/新稿.md', { size: 100, mtime: 150 }]]);
  const policy = { manual: false, deleteMode: 'scheduled', excludedFolders: '归档/' };
  const previewAt = lastSync => planSync(local, cloud, base, undefined, undefined, { ...policy, lastSync });
  const unrelated = await previewAt(200);
  assert.equal(unrelated.find(r => r.path === '原稿.md').choice, undefined);
  for (const lastSync of [100, 200]) {
    const plan = await previewAt(lastSync);
    const old = plan.find(r => r.path === '原稿.md');
    assert.equal(old.choice, 'skip');
    assert.match(old.reason, /手动核对/);
    const n = await applyPlan(plan, local, cloud, base, () => {}, undefined, policy);
    assert.equal(n.pendingDelete, 1);
    assert.ok(cloud.data.has('原稿.md'));
  }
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

test('单向超限的冲突自动跳过，同批后续文件继续上传和下载', async () => {
  const large = 'x'.repeat(MIB + 1);
  const local = device({ a: large, b: 'local', c: 'upload' }), cloud = service(), base = new Map();
  await cloud.put('a', bytes('cloud'));
  await cloud.put('b', bytes(large));
  await cloud.put('d', bytes('download'));
  const rows = await planSync(local, cloud, base, undefined, undefined, { uploadLimitMiB: 1, downloadLimitMiB: 1 });
  assert.deepEqual(rows.map(row => row.action), ['skip', 'skip', 'up', 'down']);
  const counts = await apply(rows, local, cloud, base);
  assert.equal(counts.skip, 2);
  assert.deepEqual([...base.keys()].sort(), ['c', 'd']);
  assert.deepEqual(cloud.data.get('c').bytes, bytes('upload'));
  assert.deepEqual(local.content.get('d'), bytes('download'));
  assert.deepEqual(cloud.data.get('a').bytes, bytes('cloud'));
  assert.deepEqual(local.content.get('b'), bytes('local'));
});

test('同尺寸分片对象超限时自动跳过，有匹配的缓存时可识别两端一致', async () => {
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
  assert.deepEqual(rows.map(row => row.action), ['skip', 'skip', 'same']);
  assert.deepEqual(reads, ['small-enough-to-upload.mov']);
  assert.match(rows[0].reason, /431 MiB.*420 MiB 上传上限.*128 MiB 下载上限/);
  assert.match(rows[1].reason, /135 MiB.*128 MiB 下载上限/);
  assert.equal(rows[2].hash, hash);
  cloud.get = async () => assert.fail('待核对文件默认保留两端');
  const counts = await apply(rows, local, cloud, new Map());
  assert.equal(counts.review, 0);
  assert.equal(counts.skip, 2);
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
  assert.deepEqual(rows.map(row => row.action), ['conflict', 'review', 'skip']);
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
  assert.deepEqual(rows.map(row => row.action), ['down', 'skip', 'skip']);
  assert.match(rows[1].reason, /下载上限/);
  assert.match(rows[2].blocked.down, /下载上限/);
  rows[1].choice = 'up';
  cloud.get = async () => assert.fail('超限时不读取云端数据');
  assert.equal((await apply([rows[1]], local, cloud, base)).skip, 1);
  assert.equal(base.get('conflict').hash, 'previous');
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


test('离线移动复用云端内容，已复制的目标可重试，旧路径最后清理', async () => {
  const local = device({ '旧/a.jpg': 'photo' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('新/a.jpg', local.content.get('旧/a.jpg'));
  local.content.delete('旧/a.jpg');
  let copies = 0;
  cloud.copy = async (source, entry, path) => {
    copies++;
    assert.equal(cloud.data.get(source).etag, entry.etag);
    cloud.data.set(path, cloud.data.get(source));
    return entry.etag;
  };
  cloud.put = cloud.get = () => assert.fail('移动不应传输文件');
  cloud.assertVersion = () => { throw Error('目标已变更'); };
  const first = await planSync(local, cloud, base);
  assert.equal(first.find(r => r.action === 'move').source, '旧/a.jpg');
  await assert.rejects(apply(first, local, cloud, base), /目标已变更/);
  assert.ok(cloud.data.has('旧/a.jpg'));
  cloud.assertVersion = (path, item) => assert.equal(cloud.data.get(path).etag, item.etag);
  const retry = await planSync(local, cloud, base);
  const n = await apply(retry, local, cloud, base);
  assert.equal(n.move, 1);
  assert.equal(copies, 1);
  assert.deepEqual([...base.keys()], ['新/a.jpg']);
  assert.deepEqual([...cloud.data.keys()], ['新/a.jpg']);
});

test('云端移动独立于删除策略和批量阈值，普通删除仍受保护', async () => {
  const local = device({ 'a.md': 'first', 'b.md': 'second' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('new.md', local.content.get('a.md'));
  local.content.delete('a.md');
  cloud.copy = async (from, entry, to) => {
    cloud.data.set(to, cloud.data.get(from));
    return entry.etag;
  };
  cloud.assertVersion = (p, e) => assert.equal(cloud.data.get(p).etag, e.etag);
  const run = async options => applyPlan(await planSync(local, cloud, base), local, cloud, base,
    () => {}, undefined, { manual: false, deleteBatchLimit: 2, ...options });
  local.content.delete('b.md');
  const held = await run({ deleteBatchLimit: 1 });
  assert.deepEqual([held.move, held.pendingDelete], [1, 1]);
  assert.deepEqual([...cloud.data.keys()], ['b.md', 'new.md']);
  local.content.set('b.md', bytes('second'));
  local.content.set('newer.md', local.content.get('new.md'));
  local.content.delete('new.md');
  local.content.delete('b.md');
  const done = await run({ manual: true });
  assert.deepEqual([done.move, done.deleteRemote], [1, 1]);
  assert.deepEqual([...cloud.data.keys()], ['newer.md']);
});

test('电脑改名后手机自动跟随，两端相同且不重复传输正文', async () => {
  const old = '待办/计划.md', path = '归档/本月计划.md';
  const a = device({ [old]: '本月计划' }), b = device(), cloud = service();
  const ba = new Map(), bb = new Map();
  await sync(a, cloud, ba);
  await sync(b, cloud, bb);
  cloud.copy = async (source, entry, target) => {
    assert.equal(cloud.data.get(source).etag, entry.etag);
    assert.ok(!cloud.data.has(target));
    cloud.data.set(target, cloud.data.get(source));
    return entry.etag;
  };
  cloud.assertMissing = p => assert.equal(cloud.data.has(p), false);
  cloud.assertVersion = (p, entry) => assert.equal(cloud.data.get(p).etag, entry.etag);
  cloud.get = cloud.put = () => assert.fail('改名无需上传和下载正文');
  b.move = async (source, target) => {
    assert.equal(source, old);
    assert.equal(target, path);
    b.content.set(target, b.content.get(source));
    b.content.delete(source);
  };
  a.content.set(path, a.content.get(old));
  a.content.delete(old);
  a.renames = new Map([[old, { path }]]);
  const auto = async (local, base) => applyPlan(await planSync(local, cloud, base), local, cloud, base,
    () => {}, undefined, { manual: false, deleteMode: 'scheduled' });
  assert.equal((await auto(a, ba)).move, 1);
  assert.equal((await auto(b, bb)).moveLocal, 1);
  assert.deepEqual([...b.content.keys()], [path]);
  assert.deepEqual(a.content, b.content);
  assert.deepEqual(ba, bb);
  assert.deepEqual(await sync(a, cloud, ba), ['same']);
  assert.deepEqual(await sync(b, cloud, bb), ['same']);
});

test('离线移动有多个未核对候选时，同内容的副本不能绕过旧路径保护', async () => {
  const local = device({ 'old.md': 'abc' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  for (const p of ['copy.md', 'a.tmp', 'b.tmp']) local.content.set(p, bytes('abc'));
  cloud.copy = cloud.remove = () => assert.fail('无法确定目标时应保留旧路径');
  const options = { manual: false, deleteMode: 'scheduled', excludedExtensions: 'tmp' };
  const rows = await planSync(local, cloud, base, undefined, undefined, options);
  const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, options);
  assert.deepEqual([n.pendingDelete, n.up], [1, 1]);
  assert.ok(cloud.data.has('old.md'));
});

test('复制后删除中断，目标 ETag 无法直接比较也能重试，不重复复制', async () => {
  const local = device({ 'old.md': 'abc' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('new.md', local.content.get('old.md'));
  local.content.delete('old.md');
  cloud.copy = async (source, entry, path) => {
    cloud.data.set(path, { ...cloud.data.get(source), etag: '"opaque"' });
    return '"opaque"';
  };
  cloud.assertVersion = (p, e) => assert.equal(cloud.data.get(p).etag, e.etag);
  const remove = cloud.remove;
  cloud.remove = async (p, item, before) => { await before(); throw Error('离线'); };
  const saved = new Map(base);
  const first = await planSync(local, cloud, base);
  await assert.rejects(applyPlan(first, local, cloud, base, changes => {
    for (const [path, value] of changes) saved.set(path, value);
  }), /离线/);
  assert.equal(saved.get('new.md').etag, '"opaque"');
  assert.equal(saved.get('old.md').renamedTo, 'new.md');
  cloud.copy = () => assert.fail('不重复复制');
  cloud.remove = remove;
  const retry = await planSync(local, cloud, saved);
  assert.equal((await apply(retry, local, cloud, saved)).move, 1);
  assert.deepEqual([...cloud.data.keys()], ['new.md']);
});

for (const next of ['继续', '结束', '修改后继续']) test('文件间暂停并保存已完成进度 · ' + next, async () => {
  const local = device({ a: 'abc', b: 'defg' }), cloud = service(), base = new Map();
  const rows = await planSync(local, cloud, base);
  let signal;
  const paused = new Promise(resolve => { signal = resolve; });
  const progress = new SyncProgress((info, state) => { if (state === 'paused') signal(info); });
  const put = cloud.put;
  cloud.put = async (...args) => {
    if (args[0] === 'a') progress.toggle();
    return put(...args);
  };
  const saved = new Map();
  const work = applyPlan(rows, local, cloud, base, changes => {
    for (const [path, value] of changes) saved.set(path, value);
  }, undefined, { progress });
  const info = await paused;
  assert.deepEqual([...cloud.data.keys()], ['a']);
  assert.deepEqual([...saved.keys()], ['a']);
  assert.deepEqual([info.done, info.total, info.path, info.bytes, info.totalBytes], [1, 2, 'b', 3, 7]);
  assert.match(progressText(info, 'paused').title, /已暂停 1\/2/);
  if (next === '结束') {
    progress.cancel();
    await assert.rejects(work, SyncCancelled);
    assert.deepEqual((await planSync(local, cloud, base)).map(r => r.action), ['same', 'up']);
  } else if (next === '修改后继续') {
    local.content.set('b', bytes('edit'));
    progress.toggle();
    await assert.rejects(work, /本地文件已变更/);
    assert.equal(cloud.data.has('b'), false);
  } else {
    progress.toggle();
    assert.equal((await work).up, 2);
    assert.equal(progress.info.bytes, 7);
    assert.equal(progress.info.done, 2);
    assert.deepEqual([...saved.keys()], ['a', 'b']);
  }
});

test('比较可暂停和结束，未确认删除及跳过项不计入传输总数，冲突备份计入字节', async () => {
  const local = device({ a: 'abc', b: 'removed' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('b');
  local.content.set('a', bytes('edit'));
  local.content.set('ignore.txt', bytes('ignore'));
  await cloud.put('a', bytes('cloud'), cloud.data.get('a'));
  const progress = new SyncProgress((info, state) => {
    if (info.stage === 'scan' && state === 'running') progress.toggle();
    if (state === 'paused') progress.cancel();
  });
  await assert.rejects(planSync(local, cloud, base, undefined, undefined, { progress }), SyncCancelled);
  const rows = await planSync(local, cloud, base, undefined, undefined, { excludedExtensions: 'txt' });
  rows.find(r => r.path === 'a').choice = 'up';
  const transfer = new SyncProgress(() => {});
  const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, { progress: transfer, deleteBatchLimit: 1 });
  assert.deepEqual([n.pendingDelete, n.excluded, n.up], [1, 1, 1]);
  assert.deepEqual([transfer.info.done, transfer.info.total, transfer.info.bytes, transfer.info.totalBytes], [1, 1, 9, 9]);
});

test('只核对内容时一致才记入同步基线，不同也不覆盖任何副本', async () => {
  for (const text of ['abc', 'xyz']) {
    const local = device({ a: 'abc' }), remote = service(), base = new Map();
    remote.data.set('a', { etag: '"opaque"', bytes: bytes(text) });
    const rows = await planSync(local, remote, base);
    assert.equal(rows[0].action, 'review');
    rows[0].choice = 'verify';
    const n = await apply(rows, local, remote, base);
    assert.equal(n.verify, 1);
    assert.equal(n.conflict, Number(text !== 'abc'));
    assert.equal(base.has('a'), text === 'abc');
    assert.deepEqual(local.content.get('a'), bytes('abc'));
    assert.deepEqual(remote.data.get('a').bytes, bytes(text));
  }
});

test('5 MiB 下载上限优先于旧删除记录，手动确认和自动删除均跳过超限视频', async () => {
  const local = device(), cloud = service();
  const files = new Map([['IMG_7283.mov', 47.05], ['IMG_7323.mov', 70.31]]);
  const base = new Map([...files.keys()].map(path => [path, { hash: 'old', etag: 'same', pendingDelete: true }]));
  cloud.list = async () => new Map([...files].map(([path, size]) => [path, { size: Math.round(size * MIB), etag: 'same' }]));
  cloud.get = cloud.remove = cloud.copy = () => assert.fail('超限视频不得下载、删除或移动云端版本');
  for (const manual of [true, false]) {
    const settings = { manual, downloadLimitMiB: 5, deleteMode: 'scheduled', batchApproved: true };
    const rows = await planSync(local, cloud, base, undefined, undefined, settings);
    assert.deepEqual(rows.map(row => row.action), ['skip', 'skip']);
    for (const row of rows) assert.match(row.reason, /超过 5 MiB 下载上限/);
    const n = await applyPlan(rows, local, cloud, base, () => assert.fail('保留原同步记录'), undefined, settings);
    assert.deepEqual([n.skip, n.pendingDelete, n.deleteRemote], [2, 0, 0]);
  }
  assert.equal(base.size, 2);
});

for (const mobile of [false, true]) test('小文件分批传输，未改动的笔记不打断批次，本地写入保持串行 · ' + (mobile ? '手机' : '电脑'), async () => {
  const cloud = service(), base = new Map(), files = {};
  for (let i = 0; i < 28; i++) files['日记/' + String(i).padStart(2, '0') + '.md'] = '旧稿' + i;
  const local = device(files), other = device(files);
  local.mobile = other.mobile = mobile;
  await sync(local, cloud, base);
  const otherBase = new Map(base);
  const edits = Object.keys(files).filter((_, i) => i % 2 === 0);
  for (const path of edits) local.content.set(path, bytes('新版 ' + path));
  let checks = 0;
  cloud.verifyWrites = async () => { checks++; };
  for (const [side, baseline, action, method] of [[local, base, 'up', 'put'], [other, otherBase, 'down', 'get']]) {
    const rows = await planSync(side, cloud, baseline);
    assert.deepEqual(rows.filter(r => r.action === action).map(r => r.path), edits);
    const transfer = cloud[method], write = side.write.bind(side);
    // Hold the first full batch until all requests arrive, regardless of digest timing.
    const width = mobile ? 2 : 4;
    const waiting = new Set(edits.slice(1, 1 + width));
    let pending = 0, peak = 0, writing = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    cloud[method] = async (...args) => {
      peak = Math.max(peak, ++pending);
      if (waiting.delete(args[0])) {
        if (!waiting.size) release();
        await gate;
      }
      pending--;
      return transfer(...args);
    };
    side.write = async (...args) => {
      assert.equal(writing, false);
      writing = true;
      await write(...args);
      writing = false;
    };
    const progress = new SyncProgress(() => {}), completed = [];
    const counts = await applyPlan(rows, side, cloud, baseline, () => {}, undefined,
      { manual: !mobile, progress, onFile: (_, row) => completed.push(row.path) });
    assert.equal(peak, width);
    assert.equal(checks, 1);
    assert.equal(counts[action], edits.length);
    assert.deepEqual(completed, edits);
    assert.equal(progress.info.done, edits.length);
    assert.equal(progress.info.bytes, edits.reduce((n, p) => n + local.content.get(p).byteLength, 0));
    assert.equal(progress.info.bytes, progress.info.totalBytes);
  }
  assert.deepEqual(other.content, local.content);
  assert.deepEqual(otherBase, base);
});

test('批量上传失败时收齐在途结果，保留成功项，阻止后续上传和删除，重试不重复写入', async () => {
  const cloud = service(), local = device({ old: '不能误删' }), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('old');
  for (const p of 'abcdefg') local.content.set(p, bytes(p));
  const rows = await planSync(local, cloud, base);
  const saved = new Map(base), done = [], put = cloud.put;
  let running = 0;
  cloud.put = async (p, ...args) => {
    if (p === 'c') throw Error('拒绝写入');
    running++;
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return put(p, ...args);
  };
  await assert.rejects(applyPlan(rows, local, cloud, base, changes => {
    assert.equal(running, 0);
    for (const [p, value] of changes) saved.set(p, value);
  }, undefined, { onFile: (_, row) => done.push(row.path) }), /c — 拒绝写入/);
  assert.deepEqual(done, ['a', 'b', 'd', 'e']);
  assert.deepEqual(saved, base);
  assert.deepEqual([...saved.keys()].sort(), ['a', 'b', 'd', 'e', 'old']);
  assert.deepEqual([...cloud.data.keys()].sort(), [...saved.keys()].sort());
  const retry = await planSync(local, cloud, saved);
  assert.deepEqual(retry.filter(r => r.action === 'up').map(r => r.path), ['c', 'f', 'g']);
  cloud.put = put;
  retry.find(r => r.path === 'old').choice = 'skip';
  assert.equal((await apply(retry, local, cloud, saved)).up, 3);
  assert.ok(cloud.data.has('old'));
});

test('批量下载后按顺序核对本地版本，不覆盖期间修改，也不写入后续预取项', async () => {
  const cloud = service(), base = new Map(), local = device({ a: 'a', b: 'b', c: 'c', d: 'd', e: 'e', f: 'f' });
  await sync(local, cloud, base);
  for (const [p, item] of cloud.data) await cloud.put(p, bytes('云端' + p), item);
  const rows = await planSync(local, cloud, base);
  const get = cloud.get, fetched = [], saved = [];
  cloud.get = async (p, entry) => {
    fetched.push(p);
    if (p === 'c') local.content.set('c', bytes('本地编辑'));
    return get(p, entry);
  };
  await assert.rejects(applyPlan(rows, local, cloud, base, changes => saved.push(...changes.keys())), /c — local changed/);
  assert.deepEqual(fetched, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(saved, ['a', 'b']);
  assert.deepEqual(local.content.get('c'), bytes('本地编辑'));
  for (const p of 'def') assert.deepEqual(local.content.get(p), bytes(p));
});

test('并行上传时暂停会先保存整批结果，结束后不启动下一批', async () => {
  const local = device({ a: 'a', b: 'b', c: 'c', d: 'd', e: 'e', f: 'f' }), cloud = service(), base = new Map();
  const rows = await planSync(local, cloud, base);
  const saved = [], put = cloud.put;
  let paused;
  const progress = new SyncProgress((info, state) => {
    if (state !== 'paused') return;
    paused = { ...info, saved: saved.slice() };
    progress.cancel();
  });
  cloud.put = async (p, ...args) => {
    if (p === 'b') progress.toggle();
    await new Promise(resolve => setImmediate(resolve));
    return put(p, ...args);
  };
  await assert.rejects(applyPlan(rows, local, cloud, base, changes => saved.push(...changes.keys()),
    undefined, { progress }), SyncCancelled);
  assert.deepEqual(paused.saved, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual([paused.done, paused.bytes, paused.total, paused.path], [5, 5, 6, 'f']);
  assert.equal(cloud.data.has('f'), false);
});

test('大文件、选版备份与跳过项不参与并行上传，预览后的云端更新不被覆盖', async () => {
  const local = device({ a: 'a', b: 'b', c: 'c', d: 'd', e: 'e', f: 'f', g: 'g', h: 'h', i: 'i' });
  const cloud = service(), base = new Map();
  await sync(local, cloud, base);
  for (const p of local.content.keys()) local.content.set(p, bytes('本地' + p));
  local.content.set('d', new ArrayBuffer(256 * 1024 + 1));
  await cloud.put('f', bytes('冲突'), cloud.data.get('f'));
  const rows = await planSync(local, cloud, base);
  rows.find(r => r.path === 'i').choice = 'skip';
  const conflict = rows.find(r => r.path === 'f');
  assert.equal(conflict.action, 'conflict');
  conflict.choice = 'up';
  const old = base.get('h');
  await cloud.put('h', bytes('另一台设备'), cloud.data.get('h'));
  const put = cloud.put, running = new Set();
  cloud.put = async (p, ...args) => {
    running.add(p);
    if (running.has('d') || running.has('f')) assert.equal(running.size, 1);
    await new Promise(resolve => setImmediate(resolve));
    running.delete(p);
    return put(p, ...args);
  };
  await assert.rejects(apply(rows, local, cloud, base), /h — 412/);
  assert.equal(running.size, 0);
  assert.equal(base.get('h'), old);
  assert.deepEqual(cloud.data.get('h').bytes, bytes('另一台设备'));
  assert.deepEqual(cloud.data.get('i').bytes, bytes('i'));
  assert.deepEqual(local.backups, [['f', bytes('冲突'), '云端']]);
  for (const p of 'abcdefg') assert.deepEqual(cloud.data.get(p).bytes, local.content.get(p));
});

test('单侧移除手动删云端仍校验两侧，错误方向和超限选择均不执行', async () => {
  const local = device({ a: '原稿' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('a');
  await cloud.put('a', bytes('云端改稿'), cloud.data.get('a'));
  const rows = await planSync(local, cloud, base);
  assert.equal(rows[0].action, 'missing');
  const apply = () => applyPlan(rows, local, cloud, base, () => {}, undefined, { batchApproved: true });
  rows[0].choice = 'trashLocal';
  assert.equal((await apply()).missing, 1);
  rows[0].choice = 'deleteRemote';
  rows[0].blocked = { down: '超限' };
  assert.equal((await apply()).missing, 1);
  rows[0].blocked = undefined;
  local.content.set('a', bytes('恢复'));
  await assert.rejects(apply(), /本地文件已变更/);
  local.content.delete('a');
  await cloud.put('a', bytes('再次编辑'), cloud.data.get('a'));
  await assert.rejects(apply(), /412/);
  assert.deepEqual(cloud.data.get('a').bytes, bytes('再次编辑'));
  assert.ok(base.has('a'));
});

test('明确移动并编辑也遵守删除策略，用户跳过新路径时保留旧副本', async () => {
  const local = device({ '旧.md': '原稿', '无关.md': '原稿' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  cloud.copy = assert.fail;
  local.content.delete('旧.md');
  local.content.set('新.md', bytes('新稿'));
  local.renames = new Map([['旧.md', { path: '新.md' }]]);
  const rows = await planSync(local, cloud, base);
  rows.find(r => r.path === '新.md').choice = 'skip';
  assert.equal((await apply(rows, local, cloud, base)).pendingDelete, 1);
  assert.ok(cloud.data.has('旧.md'));
  const next = await planSync(local, cloud, base);
  const result = await applyPlan(next, local, cloud, base, () => {}, undefined, { manual: false, deleteMode: 'manual' });
  assert.deepEqual([result.up, result.pendingDelete], [1, 1]);
  assert.ok(cloud.data.has('旧.md'));
});

test('删除已有同名同内容副本仍走删除保护，不当作云端移动', async () => {
  const local = device({ 'A/笔记.md': 'abc', 'B/笔记.md': 'abc' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.delete('A/笔记.md');
  cloud.copy = cloud.remove = () => assert.fail('不应移动或删除');
  const rows = await planSync(local, cloud, base);
  assert.deepEqual(rows.map(r => r.action), ['deleteRemote', 'same']);
  const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, { manual: false });
  assert.equal(n.pendingDelete, 1);
  assert.equal(cloud.data.size, 2);
});

test('普通云端移动超过下载上限仍可复用原件，单独删除仍跳过', async () => {
  const local = device({ old: 'a'.repeat(MIB + 1), keep: 'b'.repeat(MIB + 1) }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.set('new', local.content.get('old'));
  local.content.delete('old');
  local.content.delete('keep');
  cloud.copy = async (from, entry, to) => { cloud.data.set(to, cloud.data.get(from)); return entry.etag; };
  cloud.assertVersion = (p, e) => assert.equal(cloud.data.get(p).etag, e.etag);
  cloud.get = cloud.put = () => assert.fail('不得传输正文');
  const opts = { manual: false, downloadLimitMiB: 1, deleteMode: 'scheduled' };
  const rows = await planSync(local, cloud, base, undefined, undefined, opts);
  assert.deepEqual(rows.map(r => r.action), ['skip', 'move', 'moveSource']);
  const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, opts);
  assert.equal(n.move, 1);
  assert.deepEqual([...cloud.data.keys()], ['keep', 'new']);
});

test('已有空目录不计入删除阈值，文件等待确认时仍独立清理', async () => {
  const local = device({ a: 'abc' }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  local.content.clear();
  local.mobile = true;
  local.emptyFolders = () => ['空目录'];
  local.trashEmptyFolders = dirs => Number(dirs.has('空目录'));
  const rows = await planSync(local, cloud, base, undefined, undefined, { manual: true });
  for (const limit of [1, 2]) {
    const n = await applyPlan(rows, local, cloud, base, () => {}, undefined, { deleteBatchLimit: limit });
    assert.deepEqual([n.folders, n.pendingDelete, n.deleteRemote], [1, Number(limit === 1), Number(limit === 2)]);
  }
});

test('仅超上传上限可只核对内容，不允许覆盖', async () => {
  const local = device({ a: 'a'.repeat(MIB + 1) }), cloud = service(), base = new Map();
  cloud.data.set('a', { bytes: local.content.get('a'), etag: 'opaque' });
  const rows = await planSync(local, cloud, base, undefined, undefined, { manual: true, uploadLimitMiB: 1 });
  assert.equal(rows[0].action, 'review');
  for (const choice of ['up', 'down', 'verify']) {
    rows[0].choice = choice;
    const n = await apply(rows, local, cloud, base);
    assert.equal(choice === 'verify' ? n.verify : n.skip, 1);
  }
  assert.equal(base.get('a').etag, 'opaque');
});

test('待确认的大文件不能因下载超限变成自动云端移动', async () => {
  const local = device({ a: 'x'.repeat(MIB + 1) }), cloud = service(), base = new Map();
  await sync(local, cloud, base);
  const data = local.content.get('a');
  local.content.clear();
  await applyPlan(await planSync(local, cloud, base), local, cloud, base, () => {}, undefined,
    { manual: false, deleteBatchLimit: 1 });
  local.content.set('b', data);
  cloud.copy = cloud.remove = assert.fail;
  const opts = { manual: false, downloadLimitMiB: 1, deleteMode: 'scheduled' };
  const rows = await planSync(local, cloud, base, undefined, undefined, opts);
  assert.deepEqual(rows.map(r => r.action), ['skip', 'up']);
  await applyPlan(rows, local, cloud, base, () => {}, undefined, opts);
  assert.equal(cloud.data.size, 2);
});

for (const changed of ['不变', '预览前变更', '预览后变更', '本地变更']) {
  test('复制成功但核验前断网，重启后目标' + changed, async () => {
    const local = device({ old: 'abc' }), cloud = service(), base = new Map();
    await sync(local, cloud, base);
    local.content.set('new', local.content.get('old'));
    local.content.delete('old');
    let checks = 0;
    const saved = new Map(base), opts = { manual: false, deleteMode: 'scheduled' };
    const checkpoint = changes => {
      for (const [p, v] of changes) v ? saved.set(p, structuredClone(v)) : saved.delete(p);
    };
    const remove = cloud.remove;
    cloud.copy = async () => {
      cloud.data.set('new', { bytes: bytes('abc'), etag: '"opaque"' });
      return '"opaque"';
    };
    cloud.remove = () => { throw Error('断网'); };
    await assert.rejects(applyPlan(await planSync(local, cloud, base), local, cloud, base, checkpoint, undefined, opts), /断网/);
    assert.equal(saved.get('old').copiedEtag, '"opaque"');
    cloud.remove = remove;
    cloud.copy = cloud.get = cloud.put = () => assert.fail('不得再次传输或复制');
    cloud.assertVersion = (path, item) => {
      checks++;
      if (cloud.data.get(path).etag !== item.etag) throw Error('版本已变');
    };
    const change = () => cloud.data.set('new', { bytes: bytes('xyz'), etag: '"later"' });
    if (changed === '预览前变更') change();
    if (changed === '本地变更') local.content.set('new', bytes('xyz'));
    const restart = new Map(saved);
    const rows = await planSync(local, cloud, restart, undefined, undefined, { manual: true });
    const run = () => applyPlan(rows, local, cloud, restart, checkpoint, undefined, opts);
    if (changed === '预览前变更' || changed === '本地变更') {
      assert.ok(!rows.some(r => r.action === 'move'));
      await run();
    } else {
      assert.equal(rows.find(r => r.path === 'new').action, 'move');
      if (changed === '预览后变更') { change(); await assert.rejects(run(), /版本已变/); }
      else assert.equal((await run()).move, 1);
      assert.equal(checks, 1);
    }
    assert.equal(cloud.data.has('old'), changed !== '不变');
    assert.equal(cloud.data.get('new').etag, changed.startsWith('预览') ? '"later"' : '"opaque"');
  });
}

for (const scenario of ['同内容候选不唯一', '超过下载上限', '用户确认移除', '目标恢复到本地']) {
  test('连续移动保护 · ' + scenario, async () => {
    const content = 'x'.repeat(scenario === '超过下载上限' ? MIB + 1 : 3);
    const local = device({ a: content }), cloud = service(), base = new Map();
    await sync(local, cloud, base);
    const { etag, bytes: data } = cloud.data.get('a');
    local.content.clear();
    cloud.data.set('b', { etag, bytes: data });
    Object.assign(base.get('a'), { copiedTo: 'b', copiedEtag: etag });
    const opts = { manual: false, downloadLimitMiB: 1, deleteMode: 'scheduled' };
    cloud.copy = async (from, entry, to) => {
      assert.ok(!cloud.data.has(to));
      cloud.data.set(to, cloud.data.get(from));
      return entry.etag;
    };
    cloud.assertVersion = (p, item) => assert.equal(cloud.data.get(p)?.etag, item.etag);
    const plan = () => planSync(local, cloud, base, undefined, undefined, opts);
    const run = (rows, settings = opts) => applyPlan(rows, local, cloud, base, () => {}, undefined, settings);
    if (scenario === '同内容候选不唯一') {
      local.content.set('c', data);
      local.content.set('d', data);
      const rows = await plan();
      assert.equal(rows.find(r => r.path === 'b').action, 'missing');
      assert.ok(!rows.some(r => r.action === 'move'));
    } else if (scenario === '用户确认移除') {
      const rows = await plan();
      rows.find(r => r.path === 'b').choice = 'deleteRemote';
      assert.equal((await run(rows)).missing, 1);
      assert.equal((await run(rows, { manual: true })).pendingDelete, 1);
      assert.equal(cloud.data.size, 2);
      assert.equal((await run(rows, { manual: true, batchApproved: true })).deleteRemote, 1);
      assert.deepEqual([...cloud.data.keys()], ['a']);
    } else {
      local.content.set('c', data);
      const rows = await plan();
      assert.equal(rows.find(r => r.path === 'c').action, 'move');
      cloud.put = cloud.get = assert.fail;
      if (scenario === '目标恢复到本地') {
        local.content.set('b', bytes('新内容'));
        await assert.rejects(run(rows), /本地文件已变更/);
        assert.deepEqual([...cloud.data.keys()], ['a', 'b']);
      } else {
        assert.equal((await run(rows)).move, 1);
        assert.deepEqual([...cloud.data.keys()], ['c']);
      }
    }
  });
}
