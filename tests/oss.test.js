import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { S3, sha256 } from '../src/s3.js';
import { applyPlan } from '../src/sync.js';
import { Crc64, parseCrc64 } from '../src/crc64.js';

globalThis.DOMParser = DOMParser;
const settings = { endpoint:'https://oss-cn-hangzhou.aliyuncs.com', bucket:'notes-test',
  region:'cn-hangzhou', prefix:'生活', pathStyle:false };
const keys = { accessKeyId:'test', secretAccessKey:'test-secret' };
const path = '笔记/A + B.md';
const data = s => new TextEncoder().encode(s).buffer;
const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;');

test('OSS CRC-64 使用 CRC-64/XZ，分块计算保留完整 64 位精度', () => {
  const crc = new Crc64();
  assert.equal(crc.digest(), '0');
  crc.update(new Uint8Array(data('123')));
  crc.update(new Uint8Array(data('456789')));
  assert.equal(crc.digest(), 0x995dc9bbdf1939fan.toString());
  assert.equal(parseCrc64('18446744073709551615'), '18446744073709551615');
  assert.equal(parseCrc64('18446744073709551616'), null);
  assert.equal(parseCrc64('1e10'), null);
  assert.equal(parseCrc64(123), null);
});

test('OSS CRC-64 只从同一 ETag 和大小的 HEAD 回执读取', async () => {
  const entry = { etag: '"abc-2"', size: 9 };
  const validHeaders = { ETag: entry.etag, 'Content-Length': '9', 'X-Oss-Hash-Crc64ecma': '18446744073709551615' };
  let response = { status: 200, headers: validHeaders };
  const client = new S3(settings, keys, request => {
    const url = new URL(request.url);
    assert.equal(decodeURIComponent(url.pathname), '/' + settings.prefix + '/' + path);
    assert.equal(request.method, 'HEAD');
    assert.equal(request.headers['if-match'], entry.etag);
    assert.equal(request.body, undefined);
    return response;
  });
  assert.equal(await client.getOssCrc64(path, entry), '18446744073709551615');
  for (const invalid of [
    { status: 412, headers: validHeaders },
    { status: 200, headers: { ...validHeaders, ETag: '"updated"' } },
    { status: 200, headers: { ...validHeaders, 'Content-Length': '8' } },
    { status: 200, headers: { ...validHeaders, 'X-Oss-Hash-Crc64ecma': '' } },
    { status: 200, headers: { ...validHeaders, 'X-Oss-Hash-Crc64ecma': '18446744073709551616' } }
  ]) {
    response = invalid;
    assert.equal(await client.getOssCrc64(path, entry), null);
  }
});

function service({ diagnostic = false } = {}) {
  const history = [], calls = [];
  let seq = 0;
  let testKey;
  function checkKey(key) {
    if (!diagnostic) { assert.equal(key, settings.prefix + '/' + path); return; }
    assert.ok(key.startsWith(settings.prefix + '/'));
    assert.match(key.slice(settings.prefix.length + 1), /^\.vault-s3-sync\/connection-test-[0-9a-f-]+$/);
    testKey ||= key;
    assert.equal(key, testKey);
  }
  function add(text) {
    const value = Buffer.from(text);
    const record = { id:'v'+(++seq), etag:'"'+createHash('md5').update(value).digest('hex')+'"', size:value.byteLength };
    history.unshift(record);
    return record;
  }
  const api = { history, calls, add, enabled:true, denyUndo:false };
  api.client = new S3(settings,keys, async req => {
    const u = new URL(req.url);
    calls.push({method:req.method, url:u});
    if (u.searchParams.has('list-type')) {
      assert.ok(diagnostic);
      return { status: 200, text: '<ListBucketResult/>' };
    }
    if (req.method==='GET' && u.searchParams.has('versioning')) {
      return {status:200,text:'<VersioningConfiguration><Status>' +
        (api.enabled?'Enabled':'Suspended')+'</Status></VersioningConfiguration>'};
    }
    if (req.method==='GET' && u.searchParams.has('versions')) {
      const key=u.searchParams.get('prefix');
      checkKey(key);
      assert.equal(u.searchParams.get('max-keys'),'2');
      const entries = history.slice(0,2).map((v,i)=>{
        const tag=v.deleted?'DeleteMarker':'Version';
        return '<'+tag+'><Key>'+escape(key)+'</Key><VersionId>'+v.id+'</VersionId><IsLatest>'+(i===0)+
          '</IsLatest>'+(v.deleted?'':'<ETag>'+v.etag+'</ETag><Size>'+v.size+'</Size>')+'</'+tag+'>';
      });
      if(entries.length<2) entries.push('<Version><Key>'+escape(key)+'.bak</Key><VersionId>other</VersionId><IsLatest>true</IsLatest></Version>');
      return {status:200,text:'<ListVersionsResult><Prefix>'+escape(key)+'</Prefix><IsTruncated>'+
        (history.length>2)+'</IsTruncated>'+entries.join('')+'</ListVersionsResult>'};
    }
    checkKey(decodeURIComponent(u.pathname).slice(1));
    if (req.method === 'GET' && diagnostic) {
      assert.equal(req.headers['if-match'], history[0].etag);
      return { status: 200, headers: { etag: history[0].etag }, arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.method==='PUT') {
      assert.equal(req.headers['if-match'],undefined);
      assert.equal(req.headers['if-none-match'],undefined);
      assert.equal(req.headers['content-md5'],createHash('md5').update(Buffer.from(req.body)).digest('base64'));
      api.beforePut?.();
      const own=add(Buffer.from(req.body));
      api.afterPut?.();
      return {status:200,headers:{'X-Oss-Version-Id':own.id,ETag:own.etag,...api.receipt}};
    }
    if (req.method==='DELETE') {
      const id=u.searchParams.get('versionId');
      if (!id) {
        api.beforeDelete?.();
        const marker = { id: 'v' + (++seq), deleted: true };
        history.unshift(marker);
        api.afterDelete?.();
        return { status: 204, headers: { 'x-oss-version-id': marker.id, 'x-oss-delete-marker': 'true' } };
      }
      assert.ok(id && id!=='null');
      if(api.denyUndo)return {status:403};
      const index=history.findIndex(v=>v.id===id);
      assert.ok(index>=0);
      history.splice(index,1);
      return {status:204,headers:{'x-amz-version-id':id}};
    }
    assert.fail('Unexpected request '+req.method);
  });
  return api;
}

test('OSS 版本化新增、更新、空文件及重建删除标记后的对象', async () => {
  const s=service();
  await s.client.verifyWrites();
  assert.ok(s.calls.every(c=>c.method==='GET'));
  const first=await s.client.put(path,data('甲'));
  const second=await s.client.put(path,data('乙'),{etag:first,size:3});
  assert.equal(second,s.history[0].etag);
  assert.equal(first,s.history[1].etag);
  s.history.unshift({id:'deleted-before',deleted:true});
  await s.client.put(path,data(''));
  assert.equal(s.history[0].size,0);
  assert.equal(s.history[1].id,'deleted-before');
});

test('OSS 连接测试独立报告版本控制，并清理自己的测试对象与删除标记', async () => {
  const s = service({ diagnostic: true });
  const result = await s.client.diagnose();
  assert.deepEqual(result.map(r => [r.name, r.status]), [
    ['列出', 'ok'], ['OSS 版本控制', 'ok'], ['上传', 'ok'], ['读取', 'ok'], ['OSS 版本化删除', 'ok'], ['OSS 清理测试版本', 'ok']
  ]);
  const ids = s.calls.filter(c => c.method === 'DELETE').map(c => c.url.searchParams.get('versionId'));
  assert.deepEqual(ids, [null, 'v1', 'v2']);
  assert.equal(s.history.length, 0);

  const suspended = service({ diagnostic: true });
  suspended.enabled = false;
  const partial = await suspended.client.diagnose();
  assert.deepEqual(partial.map(r => r.status), ['ok', 'failed', 'skipped', 'skipped', 'skipped']);
  assert.match(partial[1].detail, /开启版本控制/);
  assert.ok(suspended.calls.every(c => c.method === 'GET'));
});

test('OSS 删除保留历史版本，并在检查到过期预览时保护最新版本', async () => {
  const s = service();
  const original = s.add('原文');
  await assert.rejects(s.client.remove(path, { etag: '"stale"', size: original.size }), /远端文件已变更/);
  assert.deepEqual(s.history, [original]);
  await s.client.remove(path, original);
  assert.equal(s.history[0].deleted, true);
  assert.equal(s.history[1], original);
  const deletions = s.calls.filter(c => c.method === 'DELETE');
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].url.searchParams.has('versionId'), false);
});

for (const timing of ['beforeDelete', 'afterDelete']) test('OSS 并发写入时只撤回自己的删除标记 ' + timing, async () => {
  const s = service();
  const original = s.add('原文');
  let edit;
  s[timing] = () => { edit = s.add('其他设备'); };
  await assert.rejects(s.client.remove(path, original), /已撤回本次版本/);
  assert.deepEqual(s.history, [edit, original]);
  const deletions = s.calls.filter(c => c.method === 'DELETE');
  assert.equal(deletions.length, 2);
  const undoneId = deletions[1].url.searchParams.get('versionId');
  assert.ok(undoneId && ![original.id, edit.id].includes(undoneId));
});
test('OSS 停用版本控制、目标抢先创建和过期预览都在 PUT 前停止', async () => {
  const s=service();
  s.enabled=false;
  await assert.rejects(s.client.put(path,data('x')),/开启版本控制/);
  s.enabled=true;
  s.add('对方');
  await assert.rejects(s.client.put(path,data('x')),/远端文件已变更/);
  await assert.rejects(s.client.put(path,data('x'),{etag:'"stale"',size:6}),/远端文件已变更/);
  assert.ok(!s.calls.some(c=>c.method==='PUT'));
});
for (const updating of [true,false]) test('并发'+(updating?'更新':'创建')+'只撤回本次写入的版本',async()=>{
  const s=service();
  const base=updating?s.add('初始'):undefined;
  let other;
  s.beforePut=()=>{other=s.add('其他设备');};
  await assert.rejects(s.client.put(path,data('本地'),base),/已撤回本次版本/);
  assert.equal(s.history[0],other);
  if(updating)assert.equal(s.history[1],base);
  assert.equal(s.calls.filter(c=>c.method==='DELETE').length,1);
});
test('OSS 上传后另一设备又写入，保留最新版本并报告冲突',async()=>{
  const s=service(); let latest;
  s.afterPut=()=>{latest=s.add('later');};
  await assert.rejects(s.client.put(path,data('mine')),/出现了更新的版本/);
  assert.equal(s.history[0],latest);
  assert.ok(!s.calls.some(c=>c.method==='DELETE'));
});
test('OSS 缺少版本回执或没有撤回权限时报告错误并保留版本记录',async()=>{
  const s=service();
  s.receipt={'X-Oss-Version-Id':'null'};
  await assert.rejects(s.client.put(path,data('mine')),/缺少版本号/);
  assert.ok(!s.calls.some(c=>c.method==='DELETE'));
  s.receipt={};
  const base=s.history[0];
  s.beforePut=()=>s.add('other');
  s.denyUndo=true;
  await assert.rejects(s.client.put(path,data('mine2'),base),/撤回结果未确认/);
  assert.equal(s.history.length,3);
});

test('正常同步流程仅在 OSS 确认版本后保存基线，并发失败保留上次基线', async () => {
  const s=service(), baseline=new Map(), saved=new Map();
  let localBytes=data('first');
  const local={read:async()=>localBytes};
  async function upload(entry) {
    const rows=[{path,action:'up',entry,hash:await sha256(localBytes)}];
    return applyPlan(rows,local,s.client,baseline,changes=>{
      for(const [key,value] of changes)saved.set(key,value);
    });
  }
  assert.equal((await upload()).up,1);
  const first=s.history[0];
  localBytes=data('second');
  assert.equal((await upload(first)).up,1);
  const second=s.history[0];
  assert.equal(saved.get(path).etag,second.etag);
  localBytes=data('third');
  s.beforePut=()=>s.add('other');
  await assert.rejects(upload(second),/已撤回/);
  assert.equal(saved.get(path).etag,second.etag);
  assert.equal(baseline.get(path).etag,second.etag);
});

test('OSS 历史按精确路径翻页，校验版本号、大小、ETag 和原始编辑时间', async () => {
  const key = settings.prefix + '/' + path;
  let wrong = false;
  const client = new S3(settings, keys, req => {
    const query = new URL(req.url).searchParams;
    if (query.has('versions')) {
      const second = query.has('key-marker');
      if (second) {
        assert.equal(query.get('key-marker'), key);
        assert.equal(query.get('version-id-marker'), 'v+2');
      }
      const node = second ?
        '<Version><Key>'+key+'</Key><VersionId>v+1</VersionId><ETag>"abc"</ETag><Size>3</Size><IsLatest>false</IsLatest><LastModified>2025-01-01T00:00:00Z</LastModified></Version><Version><Key>'+key+'.bak</Key></Version>' :
        '<DeleteMarker><Key>'+key+'</Key><VersionId>v+2</VersionId><IsLatest>true</IsLatest></DeleteMarker><NextKeyMarker>'+key+'</NextKeyMarker><NextVersionIdMarker>v+2</NextVersionIdMarker>';
      return { status: 200, text: '<ListVersionsResult><Prefix>'+key+'</Prefix><IsTruncated>'+!second+'</IsTruncated>'+node+'</ListVersionsResult>' };
    }
    assert.equal(query.get('versionId'), 'v+1');
    return { status: 200, arrayBuffer: data('abc'), headers: { etag: '"abc"', 'x-oss-version-id': wrong ? 'v2' : 'v+1', 'x-oss-meta-yunjian-mtime': '123' } };
  });
  const first = await client.versionPage(path);
  assert.equal(first.versions[0].deleted, true);
  const second = await client.versionPage(path, first.next);
  assert.equal(second.versions.length, 1);
  const [item] = second.versions;
  assert.equal(item.modified, Date.parse('2025-01-01T00:00:00Z'));
  assert.deepEqual(await client.readVersion(path, item), data('abc'));
  assert.equal(item.modified, 123);
  wrong = true;
  await assert.rejects(client.readVersion(path, item), /不匹配/);
});

test('历史恢复遇到同内容新版本也停止', async () => {
  const api = service();
  const previous = api.add('same');
  api.add('same');
  await assert.rejects(api.client.put(path, data('restore'), previous), /已变更/);
  assert.equal(api.history.length, 2);
});

test('回收站跨页读取最新删除标记、空笔记与多个旧版本，过滤已恢复笔记和附件', async () => {
  const key = settings.prefix + '/' + path;
  const marker = (name, latest) => '<DeleteMarker><Key>' + name + '</Key><VersionId>d+1</VersionId><IsLatest>' +
    latest + '</IsLatest><LastModified>2026-12-12T00:00:00Z</LastModified></DeleteMarker>';
  const version = (name, id) => '<Version><Key>' + name + '</Key><VersionId>' + id +
    '</VersionId><IsLatest>false</IsLatest><Size>0</Size><ETag>"x"</ETag></Version>';
  let page = 0;
  const client = new S3(settings, keys, req => {
    const query = new URL(req.url).searchParams;
    assert.equal(req.method, 'GET');
    assert.equal(query.get('prefix'), settings.prefix + '/');
    assert.ok(query.has('versions'));
    if (page++) {
      assert.equal(query.get('key-marker'), key);
      assert.equal(query.get('version-id-marker'), 'd+1');
    }
    const body = page === 1 ? marker(key, true) + '<NextKeyMarker>' + key + '</NextKeyMarker><NextVersionIdMarker>d+1</NextVersionIdMarker>' :
      version(key, 'v2') + version(key, 'v1') + marker(key + '.jpg', true) + marker(key + '-restored.md', false) + marker(key + '-expired.md', true);
    return { status: 200, text: '<ListVersionsResult><Prefix>生活/</Prefix><IsTruncated>' + (page === 1) +
      '</IsTruncated>' + body + '</ListVersionsResult>' };
  });
  const notes = await client.deletedNotes();
  assert.equal(notes.length, 2);
  assert.equal(notes[0].path, path);
  assert.equal(notes[0].marker.id, 'd+1');
  assert.deepEqual(notes[0].versions.map(v => v.id), ['v2', 'v1']);
  assert.equal(notes[1].versions.length, 0);
});

test('回收站拒绝重复分页、越界目录和无权限请求', async () => {
  const page = '<ListVersionsResult><Prefix>生活/</Prefix><IsTruncated>true</IsTruncated><NextKeyMarker>生活/a</NextKeyMarker></ListVersionsResult>';
  const client = new S3(settings, keys, () => ({ status: 200, text: page }));
  await assert.rejects(client.deletedNotes(), /分页标记/);
  client.request = () => ({ status: 200, text: page.replace('生活/', '其他/') });
  await assert.rejects(client.deletedNotes(), /目录不符/);
  client.request = () => ({ status: 403 });
  await assert.rejects(client.deletedNotes(), /ListObjectVersions/);
});
