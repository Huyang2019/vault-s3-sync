import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { S3, destination } from '../src/s3.js';

globalThis.DOMParser = DOMParser;
const settings = { endpoint: 'https://s3.example.test:9443/api', bucket: 'notes-bucket', prefix: 'obsidian/生活', region: 'auto', pathStyle: true };
const credentials = { accessKeyId: 'TEST', secretAccessKey: 'test-secret', sessionToken: 'test-session' };
const tag = '"fake-multipart-2"';
const bytes = new Uint8Array([0, 255, 21, 4]).buffer;

test('中文、空格、标点、二进制、临时凭据和 SigV4 规范请求', async () => {
  const client = new S3(settings, credentials, async req => {
    const { headers, url, method, body } = req;
    const path = '/api/notes-bucket/obsidian/%E7%94%9F%E6%B4%BB/%E4%B8%AD%20%2B%25%23%21%27%28%29.jpg';
    assert.equal(url, 'https://s3.example.test:9443' + path);
    assert.equal(method, 'PUT');
    assert.deepEqual(body, bytes);
    const digest = data => createHash('sha256').update(data).digest('hex');
    const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
    const payload = digest(new Uint8Array(bytes));
    const names = 'host;if-match;x-amz-content-sha256;x-amz-date;x-amz-security-token';
    const date = headers['x-amz-date'];
    const scope = date.slice(0,8) + '/auto/s3/aws4_request';
    const canonical = ['PUT', path, '', 'host:s3.example.test:9443', 'if-match:' + tag, 'x-amz-content-sha256:' + payload,
      'x-amz-date:' + date, 'x-amz-security-token:test-session', '', names, payload].join('\n');
    let k = 'AWS4' + credentials.secretAccessKey;
    for (const part of scope.split('/')) k = hmac(k, part);
    const signature = hmac(k, ['AWS4-HMAC-SHA256',date,scope,digest(canonical)].join('\n')).toString('hex');
    assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=TEST/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature);
    return {status:200, headers:{ETag:'"new"'}};
  });
  assert.equal(await client.put("中 +%#!'().jpg",bytes,{etag:tag}),'"new"');
});
test('列表分页、编码、XML 实体和 opaque continuation token', async () => {
  const seen = [];
  const client = new S3(settings,credentials, async req => {
    const query = new URL(req.url).searchParams;
    const token = query.get('continuation-token');
    seen.push(token);
    assert.equal(query.get('prefix'),'obsidian/生活/');
    const key = encodeURIComponent(settings.prefix + (token ? '/a+b.md' : '/照片 &.jpg'));
    return {status:200,text:'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><EncodingType>url</EncodingType><Contents><Key>' +
      key + '</Key><Size>4</Size><ETag>&quot;fake-multipart-2&quot;</ETag></Contents><IsTruncated>' +
      (!token) + '</IsTruncated>' + (token ? '' : '<NextContinuationToken>a+/=&amp;1</NextContinuationToken>') + '</ListBucketResult>'};
  });
  assert.deepEqual([...await client.list()], [['照片 &.jpg',{etag:tag,size:4}],['a+b.md',{etag:tag,size:4}]]);
  assert.deepEqual(seen,[null,'a+/=&1']);
});
test('拒绝无效列表和忽略条件写入的服务',async () => {
  const client = new S3(settings,credentials,async () => ({status:200,text:'<html/>'}));
  await assert.rejects(client.list(),/对象列表/);
  await assert.rejects(client.verifyWrites(),/If-None-Match/);
  client.request = async req => ({status:req.headers['if-none-match']?412:200});
  await assert.rejects(client.verifyWrites(),/If-Match/);
});

test('跨设备改名前仅 HEAD 明确返回 404 才接受云端原路径缺失', async () => {
  let status = 404;
  const client = new S3(settings, credentials, async req => {
    assert.equal(req.method, 'HEAD');
    assert.ok(req.url.endsWith('/old.md'));
    return { status };
  });
  await client.assertMissing('old.md');
  for (status of [200, 403, 500]) await assert.rejects(client.assertMissing('old.md'), /已恢复|S3/);
});

test('原始列表保留空格、字面加号和百分号，并按原名读取对象', async () => {
  const prefix = '旅行 + 资料';
  const paths = ['New database/A B.md', 'New+database/A+B.md', 'New%2Bdatabase/A%20B.md'];
  const client = new S3({...settings, prefix}, credentials, async req => {
    const url = new URL(req.url);
    if (!url.searchParams.has('list-type')) {
      assert.ok(paths.some(p => decodeURIComponent(url.pathname) === '/api/notes-bucket/' + prefix + '/' + p));
      return {status:200,headers:{etag:tag},arrayBuffer:bytes};
    }
    assert.equal(url.searchParams.get('prefix'),prefix + '/');
    const encoded = url.searchParams.get('encoding-type') === 'url';
    const entries = paths.map(path => {
      const key = prefix + '/' + path;
      const value = encoded ? encodeURIComponent(key).replace(/%20/g, '+') : key;
      return '<Contents><Key>' + value + '</Key><Size>4</Size><ETag>&quot;fake-multipart-2&quot;</ETag></Contents>';
    });
    return {status:200,text:'<ListBucketResult>' + (encoded ? '<EncodingType>url</EncodingType>' : '') + entries.join('') + '</ListBucketResult>'};
  });
  const listed = await client.list();
  assert.deepEqual([...listed.keys()],paths);
  for (const [path, entry] of listed) assert.deepEqual(await client.get(path,entry),bytes);
});

test('无法解析原始 XML 时按原分页标记重读编码列表，区分 +、%20、%2B 和 %252B', async () => {
  const modes = [];
  const client = new S3({...settings,prefix:'/'},credentials, async req => {
    const query = new URL(req.url).searchParams;
    assert.equal(query.get('continuation-token'),'t+/%=');
    assert.equal(query.get('max-keys'),'5');
    modes.push(query.get('encoding-type'));
    if (!query.has('encoding-type')) return {status:200,text:'<parsererror/>'};
    return {status:200,text:'<ListBucketResult><EncodingType>url</EncodingType><Contents><Key>A+B%20C%2BD%252B.md</Key><ETag>&quot;e&quot;</ETag><Size>0</Size></Contents></ListBucketResult>'};
  });
  const page = await client.page('t+/%=','5');
  assert.deepEqual(modes,[null,'url']);
  assert.deepEqual([...page.files.keys()],['A B C+D%2B.md']);
});
test('GET 校验 ETag 和文件长度；过期的 PUT 不重试覆盖',async () => {
  const client = new S3(settings,credentials,async () => ({status:200,headers:{etag:tag},arrayBuffer:bytes}));
  await assert.rejects(client.get('a',{etag:tag,size:0}),/大小已变更/);
  await assert.rejects(client.get('a',{etag:'"old"',size:4}),/版本或大小/);
  assert.deepEqual(await client.get('a',{etag:tag,size:4}),bytes);
  client.request = async () => ({status:412,text:'<Error><Code>PreconditionFailed</Code></Error>'});
  await assert.rejects(client.put('a',bytes),/412/);
});
test('DELETE 先验证服务执行 If-Match，再携带预览 ETag 删除目标', async () => {
  const seen = [];
  let present = true;
  const client = new S3(settings, credentials, async req => {
    const path = decodeURIComponent(new URL(req.url).pathname);
    seen.push(req.method + ' ' + path);
    if (path.endsWith('/probe-v1')) {
      if (req.method === 'PUT') {
        assert.equal(req.headers['if-none-match'], '*');
        return { status: 412 };
      }
      assert.match(req.headers['if-match'], /invalid-etag/);
      return { status: 412 };
    }
    assert.equal(req.method, 'DELETE');
    assert.equal(req.headers['if-match'], tag);
    assert.match(req.headers.authorization, /SignedHeaders=[^,]*if-match/);
    assert.equal(req.body, undefined);
    return { status: path.endsWith('/还在.md') ? 412 : 204 };
  });
  await assert.rejects(client.remove('还在.md', { etag: tag }), /412/);
  await assert.rejects(client.remove('已恢复.md', { etag: tag }, () => {
    if (present) throw Error('本地文件已变更');
  }), /本地文件已变更/);
  present = false;
  await client.remove('已恢复.md', { etag: tag }, () => assert.equal(present, false));
  assert.deepEqual(seen, [
    'PUT /api/notes-bucket/obsidian/生活/.vault-s3-sync/probe-v1',
    'DELETE /api/notes-bucket/obsidian/生活/.vault-s3-sync/probe-v1',
    'DELETE /api/notes-bucket/obsidian/生活/还在.md',
    'DELETE /api/notes-bucket/obsidian/生活/已恢复.md'
  ]);
});
test('存储服务忽略删除条件时，实际文件不会收到 DELETE', async () => {
  let calls = 0;
  const client = new S3(settings, credentials, async req => {
    calls++;
    assert.ok(new URL(req.url).pathname.endsWith('/.vault-s3-sync/probe-v1'));
    return { status: req.method === 'PUT' ? 200 : 204 };
  });
  await assert.rejects(client.remove('note.md', { etag: '*' }), /ETag/);
  assert.equal(calls, 0);
  await assert.rejects(client.remove('note.md', { etag: tag }), /If-Match 条件删除/);
  assert.equal(calls, 2);
});

function diagnosticService({ list = true, upload = true, conditionalDelete = true } = {}) {
  const calls = [];
  let present = false;
  const root = '/api/notes-bucket/obsidian/生活/';
  const client = new S3(settings, credentials, async ({ url, method, headers, body }) => {
    const target = new URL(url);
    const path = decodeURIComponent(target.pathname);
    calls.push({ path, method, headers });
    if (target.searchParams.has('list-type')) {
      assert.equal(target.searchParams.get('prefix'), 'obsidian/生活/');
      if (!list) return { status: 403 };
      const sample = ['../unsafe.md', 'example.md'].map(name =>
        '<Contents><Key>obsidian/生活/' + name + '</Key><ETag>&quot;old&quot;</ETag><Size>4</Size></Contents>');
      return { status: 200, text: '<ListBucketResult>' + sample.join('') + '</ListBucketResult>' };
    }
    if (method === 'HEAD') {
      assert.equal(path, root + 'example.md');
      return { status: 200 };
    }
    assert.ok(path.startsWith(root));
    assert.match(path.slice(root.length), /^\.vault-s3-sync\/connection-test-[0-9a-f-]+$/);
    if (method === 'PUT') {
      if (!upload) return { status: 403 };
      assert.equal(body.byteLength, 0);
      if (headers['if-none-match'] === '*' && present) return { status: 412 };
      if (headers['if-match'] !== undefined && headers['if-match'] !== tag) return { status: 412 };
      present = true;
      return { status: 200, headers: { etag: tag } };
    }
    assert.equal(present, true);
    if (method === 'GET') {
      assert.equal(headers['if-match'], tag);
      return { status: 200, headers: { etag: tag }, arrayBuffer: new ArrayBuffer(0) };
    }
    assert.equal(method, 'DELETE');
    if (conditionalDelete && headers['if-match'] !== tag) return { status: 412 };
    present = false;
    return { status: 204 };
  });
  return { client, calls, present: () => present };
}

test('S3 连接测试验证条件上传、读取和条件删除，只写入本次独立测试对象', async () => {
  const service = diagnosticService();
  const results = await service.client.diagnose();
  assert.deepEqual(results.map(r => [r.name, r.status]), [
    ['列出', 'ok'], ['上传', 'ok'], ['读取', 'ok'], ['条件删除', 'ok']
  ]);
  const writes = service.calls.filter(r => r.method === 'PUT');
  const deletions = service.calls.filter(r => r.method === 'DELETE');
  assert.equal(new Set([...writes, ...deletions].map(r => r.path)).size, 1);
  assert.equal(writes.at(-1).headers['if-match'], tag);
  assert.equal(deletions.length, 2);
  assert.equal(deletions.at(-1).headers['if-match'], tag);
  assert.equal(service.present(), false);
});

test('连接测试分开报告权限和条件支持，无法上传时用元数据检查读取', async () => {
  const readOnly = diagnosticService({ upload: false });
  const list = await readOnly.client.diagnose();
  assert.deepEqual(list.map(r => r.status), ['ok', 'failed', 'ok', 'skipped']);
  assert.match(list[1].detail, /403/);
  assert.ok(readOnly.calls.some(r => r.method === 'HEAD'));
  assert.ok(readOnly.calls.every(r => r.method !== 'DELETE'));

  const unsupported = diagnosticService({ list: false, conditionalDelete: false });
  const partial = await unsupported.client.diagnose();
  assert.deepEqual(partial.map(r => r.status), ['failed', 'ok', 'ok', 'failed']);
  assert.match(partial.at(-1).detail, /If-Match 条件删除/);
  assert.equal(unsupported.calls.filter(r => r.method === 'DELETE').length, 1);
  assert.equal(unsupported.present(), false);
});

test('AWS 区域、虚拟主机、独立远端目录', () => {
  assert.equal(destination({...settings,endpoint:'',region:'cn-north-1',pathStyle:false}).root,'https://notes-bucket.s3.cn-north-1.amazonaws.com.cn');
  assert.throws(() => destination({...settings,prefix:''}));
  assert.throws(() => destination({...settings,prefix:'../other'}));
});

test('桶根目录与旧配置使用相同的列表范围和对象路径', async () => {
  const urls = [];
  const client = new S3({...settings,prefix:'/'}, credentials, async req => {
    urls.push(new URL(req.url));
    if (req.method === 'GET') return {status:200,text:'<ListBucketResult><Contents><Key>folder/note.md</Key><Size>4</Size><ETag>&quot;a&quot;</ETag></Contents></ListBucketResult>'};
    return {status:200,headers:{etag:'"a"'}};
  });
  assert.equal((await client.list()).has('folder/note.md'),true);
  await client.put('folder/note.md',bytes);
  assert.equal(urls[0].searchParams.has('prefix'),false);
  assert.equal(urls[1].pathname,'/api/notes-bucket/folder/note.md');
  assert.notEqual(client.scope,destination(settings).scope);
});


test('云端复制使用源版本条件与目标创建条件，拒绝 HTTP 200 内嵌错误', async () => {
  const client = new S3(settings, credentials, async req => {
    assert.equal(req.method, 'PUT');
    assert.equal(req.body, undefined);
    assert.equal(req.headers['x-amz-copy-source'], '/notes-bucket/obsidian/%E7%94%9F%E6%B4%BB/a%20%2B.jpg');
    assert.equal(req.headers['if-none-match'], '*');
    assert.equal(req.headers['x-amz-copy-source-if-match'], tag);
    return { status: 200, text: '<CopyObjectResult><ETag>"new"</ETag></CopyObjectResult>' };
  });
  client.copyVerified = true;
  assert.equal(await client.copy('a +.jpg', { etag: tag }, '新.jpg'), '"new"');
  client.request = async () => ({ status: 200, text: '<Error><Code>InternalError</Code></Error>' });
  await assert.rejects(client.copy('a +.jpg', { etag: tag }, '新.jpg'), /复制未获确认/);
});

test('插件列表只查询目标下的插件目录，并拒绝清单中混入其他对象', async () => {
  const prefix = '.vault-s3-sync/plugins-v1/';
  let path = prefix + 'example.json';
  const client = new S3(settings, credentials, async ({ url }) => {
    assert.equal(new URL(url).searchParams.get('prefix'), settings.prefix + '/' + prefix);
    return { status: 200, text: '<ListBucketResult><Contents><Key>' + settings.prefix + '/' + path +
      '</Key><Size>1</Size><ETag>test</ETag></Contents></ListBucketResult>' };
  });
  assert.deepEqual([...(await client.list(null, prefix)).keys()], [path]);
  path = 'note.md';
  await assert.rejects(client.list(null, prefix), /远端目录以外/);
});

test('插件选择只取末尾 8 KiB 并校验版本和范围，完整包请求仍校验全长', async () => {
  const item = { size: 49446, etag: tag };
  const client = new S3({...settings, prefix:'/'}, credentials, async ({headers}) => {
    assert.equal(headers['if-match'], tag);
    assert.equal(headers.range, 'bytes=41254-49445');
    return {status:206, headers:{etag:tag,'Content-Range':'bytes 41254-49445/49446'}, arrayBuffer:new ArrayBuffer(8192)};
  });
  const key = '.vault-s3-sync/plugins-v1/minimal-bills.json';
  assert.equal((await client.pluginTail(key, item)).byteLength, 8192);
  client.request = async () => ({ status:206, headers:{etag:tag,'content-range':'bytes 0-8191/49446'}, arrayBuffer:new ArrayBuffer(8192) });
  await assert.rejects(client.pluginTail(key, item), /变化/);
  await assert.rejects(client.get(key, item), /206/);
});
