import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate as settle } from 'node:timers/promises';
import { destination, sha256 } from '../src/s3.js';
import { openRemote, setupEncryption } from '../src/encryption.js';
import { planSync, applyPlan } from '../src/sync.js';
import { ui } from './ui-harness.js';
import { Lan, downloads } from '../src/lan.js';
import { exchange, newKey, parseInvitation, privateIP } from '../src/lan-wire.js';

globalThis.window = globalThis;
globalThis.document = { hidden: true };
const data = value => new TextEncoder().encode(value).buffer;
const note = '笔记/同一篇.md';
const settings = { bucket: 'notes', region: 'auto', prefix: 'test', pathStyle: true, uploadLimitMiB: 128 };
function device(mobile, settings) {
  const files = new Map(), storage = new Map([['vault-s3-sync-ready-' + destination(settings).scope, true]]);
  const keys = new Map();
  return {
    settings, storage, vaultId: crypto.randomUUID(), excluded: () => false, pendingSwitch() {},
    scheduler: { queued: 0, dispatch() { this.queued++; } },
    previousSync: async () => null,
    app: { secretStorage: { setSecret: (k, v) => keys.set(k, v), getSecret: k => keys.get(k) },
      loadLocalStorage: k => storage.get(k), saveLocalStorage: (k, v) => storage.set(k, v) },
    local: {
      mobile, content: files, folders: () => [], configDir: '.obsidian', normal: p => p,
      files: () => new Map([...files].map(([p, v]) => [p, { size: v.byteLength }])),
      read: async p => files.get(p),
      async write(p, bytes, expected) {
        assert.equal(expected, files.has(p) ? await sha256(files.get(p)) : null);
        files.set(p, bytes);
      }
    }
  };
}

// Use the actual HTTP handlers with in-memory sockets. No user vault, open port or S3 account.
async function pair(t, options = settings) {
  const pc = device(false, options), phone = device(true, options);
  const packets = [];
  let handler;
  const os = { networkInterfaces: () => ({ en0: [{ address: '192.168.1.5' }] }), hostname: () => 'test' };
  const http = { createServer(_, respond) {
    handler = respond;
    return { once() {}, setTimeout() {}, listen(port, host, done) { this.address = () => ({ address: host }); done(); }, close() {} };
  } };
  const request = async ({ url, body, method }) => {
    const req = Object.assign(Readable.from([new Uint8Array(body)]), { method, url: new URL(url).pathname,
      socket: { remoteAddress: '192.168.1.6' }, headers: { 'content-length': body.byteLength } });
    const result = {};
    await handler(req, { setHeader() {}, writeHead(n) { result.status = n; }, end(b) { result.arrayBuffer = b?.buffer; } });
    packets.push({ url, body, method, ...result });
    return result;
  };
  const host = new Lan(pc, null, () => ({ os, http })), client = new Lan(phone, request);
  t.after(() => { host.stop(); client.stop(); document.hidden = true; });
  host.enable(true);
  client.enable(true);
  await settle();
  const code = host.code();
  await client.pair(code);
  return { pc, phone, host, client, packets, request, code };
}

function cloud() {
  const files = new Map(), reads = [];
  let serial = 0;
  const listing = (prefix = '') => new Map([...files].filter(([k]) => k.startsWith(prefix))
    .map(([k, { etag, size }]) => [k, { etag, size }]));
  return {
    ...destination(settings), files, reads, verifyWrites() {},
    page: (_token, _max, prefix) => ({ files: listing(prefix) }),
    list: (_, prefix) => listing(prefix),
    get(p, item) { this.assertVersion(p, item); reads.push(p); return files.get(p).bytes; },
    assertVersion(p, item) {
      if (files.get(p)?.etag !== item.etag || files.get(p)?.size !== item.size) throw Error('版本变化');
    },
    put(p, bytes, previous) {
      assert.equal(files.get(p)?.etag, previous?.etag);
      const etag = '"v' + ++serial + '"';
      files.set(p, { bytes, etag, size: bytes.byteLength });
      return etag;
    }
  };
}
for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + ' · 电脑上传、手机直传、再次同步、并发修改与回退', async t => {
  const raw = cloud(), secret = device(false, settings).app.secretStorage;
  const pass = 'test-only-passphrase';
  const id = encrypted ? await setupEncryption(raw, secret, pass, pass) : undefined;
  const options = { ...settings, encryptionId: id };
  raw.scope = destination(options).scope;
  const { host, client, pc, phone, packets } = await pair(t, options);
  const a = new Map(), b = new Map();
  const writer = await openRemote(raw, secret, id, true);
  if (encrypted) await setupEncryption(raw, phone.app.secretStorage, pass);
  const reader = await openRemote(raw, phone.app.secretStorage, id, true);
  const run = async (local, remote, base, actions) => {
    const rows = await planSync(local, remote, base, undefined, undefined, { manual: true });
    assert.deepEqual(rows.map(r => r.action).sort(), actions);
    const counts = await applyPlan(rows, local, remote, base, () => {}, undefined,
      { manual: false, lanDownload: downloads(local.mobile ? client : host, remote) });
    if (!local.mobile) host.published(raw.scope, base, counts);
    return counts;
  };
  const send = actions => run(pc.local, writer, a, actions);
  const receive = actions => run(phone.local, reader, b, actions);
  pc.local.content.set(note, data('尚未公开的正文'));
  pc.local.content.set('照片.png', new Uint8Array([0, 255, 45]).buffer);
  pc.local.content.set('空.md', new ArrayBuffer(0));
  await send(['up', 'up', 'up']);
  const key = encrypted ? writer.key(note) : note;
  const etag = raw.files.get(key).etag;
  assert.equal((await receive(['down', 'down', 'down'])).lan, 3);
  assert.equal(raw.reads.includes(key), false);
  assert.deepEqual(phone.local.content, pc.local.content);
  await receive(['same', 'same', 'same']);
  assert.equal(raw.files.get(key).etag, etag);
  for (const packet of packets) {
    const wire = [packet.body, packet.arrayBuffer].map(b => new TextDecoder().decode(b)).join('');
    assert.doesNotMatch(wire, /尚未公开的正文|同一篇/);
  }
  pc.local.content.set(note, data('第二版'));
  await send(['same', 'same', 'up']);
  assert.equal((await receive(['down', 'same', 'same'])).lan, 1);
  pc.local.content.set(note, data('第三版'));
  await send(['same', 'same', 'up']);
  pc.local.content.set(note, data('未上传'));
  assert.ok(!(await receive(['down', 'same', 'same'])).lan);
  assert.ok(raw.reads.includes(key));
  assert.equal(new TextDecoder().decode(phone.local.content.get(note)), '第三版');
  phone.local.content.set(note, data('手机独立修改'));
  await send(['same', 'same', 'up']);
  assert.equal((await receive(['conflict', 'same', 'same'])).conflict, 1);
  assert.equal(new TextDecoder().decode(phone.local.content.get(note)), '手机独立修改');
  assert.equal(raw.files.size, encrypted ? 5 : 3);
});

test('配对码一次有效，拒绝重放、错误密钥、跨库、排除路径、已撤销设备和伪造地址', async t => {
  const { host, client, packets, request, code, pc, phone } = await pair(t);
  const { scope, peer } = client;
  assert.ok(!JSON.stringify([...phone.storage]).includes(peer.token));
  assert.ok(!JSON.stringify([...pc.storage]).includes(peer.token));
  const old = parseInvitation(code);
  await assert.rejects(exchange(request, { ...old, host: old.hosts[0] }, scope, { op: 'pair' }, 500));
  await client.connect();
  assert.equal((await request(packets.at(-1))).status, 404);
  await assert.rejects(exchange(request, peer, scope + 'other', { op: 'ping' }, 500));
  await assert.rejects(exchange(request, { ...peer, token: newKey() }, scope, { op: 'ping' }, 500));
  pc.excluded = path => path === note;
  for (const path of [note, '../跨库.md', '.obsidian/secret', '云笺冲突副本/文件']) {
    host.baseline = new Map([[path, { etag: 'a', hash: await sha256(data('x')) }]]);
    pc.local.content.set(path, data('x'));
    await assert.rejects(exchange(request, peer, scope, { op: 'file', path, etag: 'a', size: 1 }, 500));
  }
  for (const ip of ['8.8.8.8', 'localhost', '127.0.0.1', '10.0.0.257', '192.168.2.3@evil.org', '172.32.0.1']) {
    assert.equal(privateIP(ip), false);
    assert.throws(() => parseInvitation(code.replace('192.168.1.5', ip)));
  }
  host.forget();
  await assert.rejects(exchange(request, peer, scope, { op: 'ping' }, 500));
});

test('前台只对新版本触发一次同步，后台暂停，停用后不再传输', async t => {
  const { host, client, phone, packets } = await pair(t);
  await client.poll();
  assert.equal(packets.length, 1);
  document.hidden = false;
  await client.poll();
  await client.poll();
  assert.equal(phone.scheduler.queued, 1);
  host.published(host.scope, new Map(), { up: 1 });
  client.peer.checked = 0;
  await client.poll();
  assert.equal(phone.scheduler.queued, 2);
  client.enable(false);
  assert.equal(downloads(client, { scope: host.scope }), undefined);
  assert.equal(client.timer, null);
});

test('云端版本在预览后变化时拒绝写入，响应损坏或离线时从云端下载', async t => {
  const { host, client, phone, pc, request } = await pair(t);
  const raw = cloud(), bytes = data('云端原文');
  const etag = raw.put(note, bytes);
  pc.local.content.set(note, bytes);
  host.baseline = new Map([[note, { hash: await sha256(bytes), etag }]]);
  const rows = await planSync(phone.local, raw, new Map());
  const run = () => applyPlan(rows, phone.local, raw, new Map(), () => {}, undefined, { lanDownload: downloads(client, raw) });
  raw.files.get(note).etag = '已变化';
  await assert.rejects(run(), /版本变化/);
  assert.equal(phone.local.content.size, 0);
  raw.files.get(note).etag = etag;
  client.request = async args => {
    const res = await request(args);
    new Uint8Array(res.arrayBuffer)[15] ^= 1;
    return res;
  };
  assert.equal((await run()).lan, undefined);
  assert.deepEqual(phone.local.content.get(note), bytes);
  phone.local.content.clear();
  client.peer.checked = 0;
  client.request = () => { throw Error('离线'); };
  assert.equal((await run()).lan, undefined);
  assert.deepEqual(raw.reads, [note, note]);
});

test('关闭保留设备、重启重连、切换目标隔离、撤销后不能重新连接', async t => {
  const { client, host, phone, pc, request } = await pair(t);
  const peer = await client.connect();
  client.enable(false);
  assert.equal(client.enabled, false);
  assert.equal(client.peer, null);
  client.enable(true);
  assert.equal((await client.connect()).token, peer.token);
  host.restore();
  await settle();
  assert.equal(host.peer.token, peer.token);
  phone.settings = { ...settings, prefix: 'another' };
  client.restore();
  assert.equal(client.enabled, false);
  assert.throws(() => client.enable(true), /首次手动同步/);
  pc.settings = { ...settings, prefix: 'another' };
  await assert.rejects(exchange(request, peer, host.scope, { op: 'ping' }, 500));
  pc.settings = phone.settings = settings;
  client.restore();
  host.forget();
  await settle();
  assert.equal(host.peer, null);
  assert.equal(await client.connect(), undefined);
  assert.match(client.status, /使用云端/);
  client.forget();
  const code = host.code();
  host.invite.expires = 0;
  await assert.rejects(client.pair(code), /未能连接/);
});

test('缺少可信加密摘要时只走云端，摘要不一致时不用直传结果', async t => {
  const { host, client, pc, packets } = await pair(t);
  const bytes = data('内容');
  pc.local.content.set(note, bytes);
  host.baseline = new Map([[note, { hash: await sha256(bytes), etag: 'a' }]]);
  const read = downloads(client, { scope: client.scope, encrypted: true });
  const entry = { etag: 'a', size: bytes.byteLength };
  const before = packets.length;
  assert.equal(await read(note, entry), undefined);
  assert.equal(packets.length, before);
  assert.equal(await read(note, { ...entry, digest: '0'.repeat(64) }), undefined);
  assert.deepEqual(await read(note, { ...entry, digest: await sha256(bytes) }), bytes);
});

test('局域网开关刷新时触发的 onChange 不应把刚启用的设置写回关闭', t => {
  for (const mobile of [false, true]) {
    const plugin = device(mobile, settings);
    plugin.secrets = () => ({});
    const lan = plugin.lan = new Lan(plugin, null, () => ({ os: { networkInterfaces: () => ({}) } }));
    const tab = new ui.SyncSettings({}, plugin);
    t.after(() => { tab.hide(); lan.stop(); });
    tab.display();
    const group = tab.containerEl.children[0].children.find(c => c.children?.some(d => d.name === '启用局域网加速'));
    const [, row, details] = group.children;
    const toggle = row.fields[0];
    // Obsidian 1.16 的 ToggleComponent 在 setValue 改变值时也会调用 onChange。
    toggle.setValue = value => {
      if (value !== toggle.value) toggle.change(value);
      return toggle;
    };
    const saved = () => plugin.storage.get('vault-s3-sync-lan-v1')?.enabled;
    toggle.change(true);
    assert.deepEqual([saved(), lan.enabled, toggle.value, details.style.display], [true, true, true, '']);
    lan.restore();
    assert.equal(saved(), true);
    plugin.busy = true;
    toggle.change(false);
    assert.deepEqual([saved(), toggle.value], [true, true]);
    plugin.busy = false;
    toggle.change(false);
    assert.deepEqual([saved(), lan.enabled, toggle.value, details.style.display], [false, false, false, 'none']);
  }
});
