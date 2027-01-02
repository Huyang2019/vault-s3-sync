import test from 'node:test';
import assert from 'node:assert/strict';
import { destination, sha256 } from '../src/s3.js';
import { openRemote, setupEncryption } from '../src/encryption.js';
import { planSync, applyPlan } from '../src/sync.js';
const data = value => new TextEncoder().encode(value).buffer;
const note = '笔记/同一篇.md';
const settings = { bucket: 'notes', region: 'auto', prefix: 'test', pathStyle: true, uploadLimitMiB: 128 };
function device(mobile) {
  const files = new Map();
  const keys = new Map();
  return {
    secretStorage: { setSecret: (k, v) => keys.set(k, v), getSecret: k => keys.get(k) },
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
for (const encrypted of [false, true]) test((encrypted ? '加密' : '普通') + ' · 电脑上传、手机从云端下载、再次同步和并发修改', async () => {
  const pc = device(false), phone = device(true);
  const raw = cloud(), secret = pc.secretStorage;
  const pass = 'test-only-passphrase';
  const id = encrypted ? await setupEncryption(raw, secret, pass, pass) : undefined;
  const options = { ...settings, encryptionId: id };
  raw.scope = destination(options).scope;
  const a = new Map(), b = new Map();
  const writer = await openRemote(raw, secret, id, true);
  if (encrypted) await setupEncryption(raw, phone.secretStorage, pass);
  const reader = await openRemote(raw, phone.secretStorage, id, true);
  const run = async (local, remote, base, actions) => {
    const rows = await planSync(local, remote, base, undefined, undefined, { manual: true });
    assert.deepEqual(rows.map(r => r.action).sort(), actions);
    return applyPlan(rows, local, remote, base, () => {}, undefined, { manual: false });
  };
  const send = actions => run(pc.local, writer, a, actions);
  const receive = actions => run(phone.local, reader, b, actions);
  pc.local.content.set(note, data('尚未公开的正文'));
  pc.local.content.set('照片.png', new Uint8Array([0, 255, 45]).buffer);
  pc.local.content.set('空.md', new ArrayBuffer(0));
  await send(['up', 'up', 'up']);
  const key = encrypted ? writer.key(note) : note;
  const etag = raw.files.get(key).etag;
  assert.equal((await receive(['down', 'down', 'down'])).down, 3);
  assert.equal(raw.reads.filter(k => k === key).length, 1);
  assert.deepEqual(phone.local.content, pc.local.content);
  await receive(['same', 'same', 'same']);
  assert.equal(raw.files.get(key).etag, etag);
  pc.local.content.set(note, data('第二版'));
  await send(['same', 'same', 'up']);
  assert.equal((await receive(['down', 'same', 'same'])).down, 1);
  pc.local.content.set(note, data('第三版'));
  await send(['same', 'same', 'up']);
  pc.local.content.set(note, data('未上传'));
  assert.equal((await receive(['down', 'same', 'same'])).down, 1);
  assert.ok(raw.reads.includes(key));
  assert.equal(new TextDecoder().decode(phone.local.content.get(note)), '第三版');
  phone.local.content.set(note, data('手机独立修改'));
  await send(['same', 'same', 'up']);
  assert.equal((await receive(['conflict', 'same', 'same'])).conflict, 1);
  assert.equal(new TextDecoder().decode(phone.local.content.get(note)), '手机独立修改');
  assert.equal(raw.files.size, encrypted ? 5 : 3);
});

test('云端版本在预览后变化时拒绝写入', async () => {
  const phone = device(true);
  const raw = cloud(), bytes = data('云端原文');
  const etag = raw.put(note, bytes);
  const rows = await planSync(phone.local, raw, new Map());
  const run = () => applyPlan(rows, phone.local, raw, new Map(), () => {});
  raw.files.get(note).etag = '已变化';
  await assert.rejects(run(), /版本变化/);
  assert.equal(phone.local.content.size, 0);
  raw.files.get(note).etag = etag;
  await run();
  assert.deepEqual(phone.local.content.get(note), bytes);
  assert.deepEqual(raw.reads, [note]);
});
