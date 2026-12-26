#!/usr/bin/env node
// Reproducible counterexamples for implicit invariants that do not hold.
// Separate from `npm test`. Exit 0 means each claimed violation still reproduces.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planSync, applyPlan } from '../src/sync.js';
import { ScanSession } from '../src/scan.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { sha256, PLUGIN_PREFIX } from '../src/s3.js';
import { commitNote } from '../src/merge.js';
import { planPlugins, saveSelection } from '../src/plugins.js';
import { bytes, device, service, sync, pluginEnv } from './fixtures.mjs';

const results = [];
async function repro(id, fn) {
  try {
    await fn();
    results.push({ id, reproduced: true });
    console.log('VIOLATION  ' + id);
  } catch (error) {
    results.push({ id, reproduced: false, error: error.message });
    console.error('NOT REPRODUCED  ' + id + ' :: ' + error.stack);
  }
}

async function primedScan() {
  const data = bytes('ab');
  const { hash, md5 } = await digestBytes(data, 2);
  const etag = '"' + md5 + '"';
  const files = new Map([['a.md', { path: 'a.md', stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 's', data }]]);
  const cloud = new Map([['a.md', { size: 2, etag }]]);
  const baseline = new Map([['a.md', { hash, etag }]]);
  const scan = new ScanSession();
  const local = {
    folders: () => [], normal: p => p, configDir: '.obsidian',
    files: () => new Map([...files].map(([path, ref]) => [path, { ref, ...ref.stat }])),
    stamp: path => files.get(path).stamp,
    read: path => files.get(path).data
  };
  const remote = { scope: 'one', list: async () => new Map(cloud) };
  const stored = new Map([['a.md', { size: 2, hash, md5, stamp: 's' }]]);
  const run = () => planSync(local, remote, baseline, () => {}, new DigestCache(), { scan, loadDigests: () => stored });
  await run();
  return { files, scan, run, data };
}

await repro('C-scan-misses-local-create-without-event', async () => {
  const { files, run, data } = await primedScan();
  files.set('new.md', { path: 'new.md', stat: { size: 2, mtime: 2, ctime: 2 }, stamp: 'n', data });
  const rows = await run();
  assert.equal(rows.some(r => r.path === 'new.md'), false,
    'expected fast path to omit a local-only create that produced no vault event');
});

await repro('C-scan-misses-local-delete-without-event', async () => {
  const { files, run } = await primedScan();
  files.delete('a.md');
  const rows = await run();
  assert.deepEqual(rows.map(r => r.action), [],
    'expected fast path to omit a local delete that produced no vault event');
});

await repro('C-scan-misses-same-mtime-edit-without-event', async () => {
  const { files, run } = await primedScan();
  const file = files.get('a.md');
  file.data = bytes('zz');
  file.stamp = 'edit';
  const rows = await run();
  assert.equal(rows.some(r => r.path === 'a.md' && r.action === 'up'), false,
    'expected fast path to miss a same-size same-mtime content edit without an event');
});

await repro('C-plugin-crash-leaves-mixed-package-and-skips', async () => {
  const env = pluginEnv();
  saveSelection(env.app, 'target', { enabled: true, ids: [env.id] });
  env.set(env.pack('main-B', 'style-A', '1.0.0'));
  const objects = new Map(), entries = new Map();
  const remote = {
    scope: 'target',
    list: () => new Map(entries),
    get: path => objects.get(path),
    put(path, body) {
      entries.set(path, { etag: 'e2', size: body.byteLength });
      objects.set(path, body);
      return 'e2';
    }
  };
  remote.put(PLUGIN_PREFIX + env.id + '.json',
    new TextEncoder().encode(JSON.stringify(env.pack('main-B', 'style-B', '1.0.0'))).buffer);
  const rows = await planPlugins(env.plugin, remote, entries, [env.id], () => {});
  assert.equal(rows[0].choice, 'skip');
  assert.match(rows[0].reason, /同版本内容不同/);
  assert.equal(env.files.get(env.dir + env.id + '/main.js'), 'main-B');
  assert.equal(env.files.get(env.dir + env.id + '/styles.css'), 'style-A');
});

await repro('C-encrypted-identical-without-digest-is-conflict', async () => {
  const local = device({ 'n.md': 'v2' });
  const cloud = {
    encrypted: true,
    list: async () => new Map([['n.md', { etag: '"cipher2"', size: 2 }]]),
    get: async () => bytes('v2')
  };
  const baseline = new Map([['n.md', { hash: await sha256(bytes('v1')), etag: '"cipher1"' }]]);
  const rows = await planSync(local, cloud, baseline, () => {}, new DigestCache(), { manual: true });
  assert.equal(rows[0].action, 'conflict');
});

await repro('C-commitNote-cloud-before-local', async () => {
  const localBytes = bytes('local-draft');
  const hash = await sha256(localBytes);
  const content = new Map([['n.md', localBytes]]);
  const cloudMap = new Map();
  const put = (p, body) => {
    const etag = '"' + createHash('md5').update(new Uint8Array(body)).digest('hex') + '"';
    cloudMap.set(p, { etag, bytes: body });
    return etag;
  };
  const oldEtag = put('n.md', localBytes);
  const local = {
    configDir: '.obsidian', normal: p => p, folders: () => [],
    files: () => new Map([...content].map(([p, v]) => [p, { size: v.byteLength }])),
    read: async () => content.get('n.md'),
    write: async () => { throw Error('disk full'); }
  };
  const remote = {
    list: async () => new Map([...cloudMap].map(([p, v]) => [p, { etag: v.etag, size: v.bytes.byteLength }])),
    get: async p => cloudMap.get(p).bytes,
    put: async (p, body) => put(p, body)
  };
  await assert.rejects(commitNote({
    path: 'n.md', text: 'merged', hash, size: localBytes.byteLength, entry: { etag: oldEtag }
  }, local, remote, async () => {}, () => {}, 1024 * 1024), /disk full/);
  assert.equal(new TextDecoder().decode(cloudMap.get('n.md').bytes), 'merged');
  assert.equal(new TextDecoder().decode(content.get('n.md')), 'local-draft');
  local.write = async (p, data) => { content.set(p, data); };
  const rows = await planSync(local, remote, new Map([['n.md', { hash, etag: oldEtag }]]));
  assert.equal(rows[0].action, 'down');
});

await repro('C-edit-after-unproven-remote-delete-stays-local', async () => {
  const a = device({ 'n.md': 'one' }), b = device();
  const cloud = service(), ba = new Map(), bb = new Map();
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  a.content.delete('n.md');
  await sync(a, cloud, ba, { manual: true });
  await applyPlan(await planSync(b, cloud, bb), b, cloud, bb, () => {}, () => {}, { manual: true });
  b.content.set('n.md', bytes('edited-after-remote-delete'));
  const rows = await planSync(b, cloud, bb);
  assert.equal(rows[0].action, 'missing');
  await applyPlan(rows, b, cloud, bb, () => {}, () => {}, { manual: true });
  assert.equal(cloud.data.has('n.md'), false);
  assert.equal(Buffer.from(b.content.get('n.md')).toString(), 'edited-after-remote-delete');
});

const failed = results.filter(r => !r.reproduced);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' counterexamples reproduced');
if (failed.length) process.exit(1);
