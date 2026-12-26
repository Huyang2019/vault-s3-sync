#!/usr/bin/env node
// Mechanized checks for implicit invariants that currently hold.
// This suite is intentionally separate from `npm test`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mergeNotes, mergedText, noteText, commitNote } from '../src/merge.js';
import { planSync, applyPlan, pathIssue, compileExclusions, carryBaselines } from '../src/sync.js';
import { ScanSession } from '../src/scan.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { SyncScheduler } from '../src/scheduler.js';
import { Crc64, parseCrc64 } from '../src/crc64.js';
import { executionAction, selectedAction, isDeleteBatch } from '../src/decisions.js';
import { sha256, PLUGIN_PREFIX } from '../src/s3.js';
import { setupEncryption, openRemote } from '../src/encryption.js';
import { planSwitch, runSwitch } from '../src/migration.js';
import { groupLocalMoves } from '../src/moves.js';
import { planPlugins, saveSelection } from '../src/plugins.js';
import { openIndex } from '../src/state.js';
import { bytes, device, service, sync, encryptionEnv, pluginEnv } from './fixtures.mjs';
import 'fake-indexeddb/auto';

const results = [];
async function check(id, fn) {
  try {
    await fn();
    results.push({ id, ok: true });
    console.log('HOLD  ' + id);
  } catch (error) {
    results.push({ id, ok: false, error: error.message });
    console.error('BROKEN ' + id + ' :: ' + error.stack);
  }
}

await check('I-merge-identity-and-one-sided', () => {
  const texts = [''];
  const alphabet = ['x', 'y'];
  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i < alphabet.length ** n; i++) {
      let v = i, lines = [];
      for (let k = 0; k < n; k++) { lines.push(alphabet[v % 2]); v = Math.floor(v / 2); }
      texts.push(lines.join('\n'));
    }
  }
  for (const base of texts) for (const local of texts) for (const cloud of texts) {
    const plan = mergeNotes(base, local, cloud, 'local');
    const out = mergedText(plan);
    if (local === cloud) assert.equal(out, local);
    if (local === base && plan.conflicts === 0) assert.equal(out, cloud);
    if (cloud === base && plan.conflicts === 0) assert.equal(out, local);
  }
});

await check('I-merge-independent-and-insert-conflict', () => {
  assert.equal(mergedText(mergeNotes('a\nb\nc', 'A\nb\nc', 'a\nb\nC', 'local')), 'A\nb\nC');
  assert.equal(mergeNotes('a', 'X\na', 'Y\na', 'local').conflicts, 1);
  assert.equal(mergedText(mergeNotes('a', 'X\na', 'X\na', 'local')), 'X\na');
  assert.equal(mergedText(mergeNotes('a\nb', 'A\nb', 'a\nB', 'local')), 'A\nB');
  const conflict = mergeNotes('a', 'L', 'C', 'cloud');
  assert.equal(mergedText(conflict), 'C');
  conflict.parts.find(part => !Array.isArray(part)).choice = 'local';
  assert.equal(mergedText(conflict), 'L');
});

await check('I-merge-rejects-binary', () => {
  assert.throws(() => noteText(bytes('a\0b')), /二进制/);
  assert.throws(() => noteText(Uint8Array.of(0xff).buffer));
});

await check('I-merge-reconstruct-random', () => {
  for (let i = 0; i < 200; i++) {
    const mk = () => Array.from({ length: 1 + Math.floor(Math.random() * 10) },
      () => String.fromCharCode(97 + Math.floor(Math.random() * 5))).join('\n');
    const base = mk(), local = mk();
    assert.equal(mergedText(mergeNotes(base, local, base, 'cloud')), local);
  }
});

await check('I-commitNote-refuses-stale-local', async () => {
  const before = bytes('draft');
  const hash = await sha256(before);
  let put = false;
  await assert.rejects(commitNote({
    path: 'n.md', text: 'new', hash: '0'.repeat(64), size: before.byteLength, entry: { etag: 'e' }
  }, { read: async () => before, write: async () => {} }, { put: async () => { put = true; } },
  async () => {}, () => {}, 1024), /已变化/);
  assert.equal(put, false);
  await assert.rejects(commitNote({
    path: 'n.md', text: 'new', hash, size: before.byteLength, entry: { etag: 'e' }
  }, { read: async () => before, write: async () => {} }, { put: async () => { put = true; } },
  async () => { throw Error('quota'); }, () => {}, 1024), /quota/);
  assert.equal(put, false);
});

await check('I-path-and-exclusion-safety', () => {
  assert.equal(pathIssue('ok.md', '.obsidian'), '');
  assert.equal(pathIssue('../x.md', '.obsidian'), '路径无法在各设备安全使用');
  assert.equal(pathIssue('CON.md', '.obsidian'), '路径无法在各设备安全使用');
  assert.equal(pathIssue('.hidden.md', '.obsidian'), 'excluded');
  assert.equal(pathIssue('云笺冲突副本/a.md', '.obsidian'), 'excluded');
  const excluded = compileExclusions({ excludedFolders: 'Notes', excludedExtensions: 'md' });
  assert.equal(excluded('notes/a.txt'), '已排除目录 notes/');
  assert.equal(excluded('x.MD'), '已排除文件类型 .md');
  assert.equal(excluded('other.txt'), '');
});

await check('I-case-collision-skips', async () => {
  const local = {
    configDir: '.obsidian', normal: p => p, folders: () => [],
    files: () => new Map([['Note.md', { size: 1 }], ['note.md', { size: 1 }]]),
    read: async () => bytes('a')
  };
  const rows = await planSync(local, { list: async () => new Map() }, new Map());
  assert.deepEqual(rows.map(r => r.action), ['skip', 'skip']);
});

await check('I-plugin-prefix-not-planned-as-notes', async () => {
  const cloud = service();
  await cloud.put(PLUGIN_PREFIX + 'example.json', bytes('pkg'));
  await cloud.put('n.md', bytes('note'));
  const local = device({ 'n.md': 'note' });
  const rows = await planSync(local, cloud, new Map());
  assert.equal(rows.some(r => r.path.startsWith(PLUGIN_PREFIX)), false);
  assert.equal(rows.find(r => r.path === 'n.md').action, 'same');
});

await check('I-plaintext-md5-same-and-empty', async () => {
  const local = device({ 'a.md': 'abc', 'empty.txt': '' });
  const cloud = service();
  await cloud.put('a.md', bytes('abc'));
  await cloud.put('empty.txt', bytes(''));
  cloud.data.get('a.md').etag = cloud.data.get('a.md').etag.toUpperCase();
  const rows = await planSync(local, cloud, new Map());
  assert.deepEqual(rows.map(r => r.action).sort(), ['same', 'same']);
});

await check('I-conflict-does-not-overwrite', async () => {
  const local = device({ 'n.md': 'v1' });
  const cloud = service();
  const base = new Map();
  await sync(local, cloud, base);
  local.content.set('n.md', bytes('local'));
  await cloud.put('n.md', bytes('cloud'), cloud.data.get('n.md'));
  const rows = await planSync(local, cloud, base);
  assert.equal(rows[0].action, 'conflict');
  await applyPlan(rows, local, cloud, base, () => {});
  assert.equal(Buffer.from(local.content.get('n.md')).toString(), 'local');
  assert.equal(Buffer.from(cloud.data.get('n.md').bytes).toString(), 'cloud');
});

await check('I-one-sided-edit-propagates', async () => {
  const a = device({ 'n.md': 'v1' }), b = device();
  const cloud = service(), ba = new Map(), bb = new Map();
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  a.content.set('n.md', bytes('v2'));
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  assert.equal(Buffer.from(b.content.get('n.md')).toString(), 'v2');
});

await check('I-listing-absence-is-not-delete-without-oss', async () => {
  const a = device({ 'n.md': 'one' }), b = device();
  const cloud = service(), ba = new Map(), bb = new Map();
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  a.content.delete('n.md');
  await sync(a, cloud, ba, { manual: true });
  const rows = await planSync(b, cloud, bb);
  assert.equal(rows[0].action, 'missing');
  await applyPlan(rows, b, cloud, bb, () => {}, () => {}, { manual: false, deleteMode: 'scheduled' });
  assert.equal(b.content.has('n.md'), true);
  assert.equal(cloud.data.has('n.md'), false);
});

await check('I-upload-rechecks-local-hash', async () => {
  const local = device({ 'n.md': 'v1' });
  const cloud = service();
  const rows = await planSync(local, cloud, new Map());
  local.content.set('n.md', bytes('changed'));
  await assert.rejects(applyPlan(rows, local, cloud, new Map(), () => {}), /本地文件已变更/);
  assert.equal(cloud.data.size, 0);
});

await check('I-conditional-put-rejects-stale-etag', async () => {
  const cloud = service();
  const etag = await cloud.put('n.md', bytes('v1'));
  await assert.rejects(cloud.put('n.md', bytes('v2'), { etag: '"nope"' }), /412/);
  await cloud.put('n.md', bytes('v2'), { etag });
});

await check('I-delete-batch-uses-original-actions', () => {
  const rows = [
    { action: 'deleteRemote', choice: 'skip' },
    { action: 'deleteRemote', choice: 'down' },
    { action: 'trashLocal', choice: 'skip' }
  ];
  assert.equal(isDeleteBatch(rows, 3), true);
  assert.equal(isDeleteBatch(rows, 4), false);
  assert.equal(selectedAction({ action: 'deleteRemote', choice: '' }), 'deleteRemote');
});

await check('I-auto-delete-requires-scheduled-and-clear-baseline', () => {
  const baseline = new Map([['p', { hash: 'h', etag: 'e' }]]);
  const row = { action: 'deleteRemote', path: 'p' };
  assert.equal(executionAction(row, baseline, { manual: false, batch: false, batchApproved: false, deleteMode: 'manual' }), 'pendingDelete');
  assert.equal(executionAction(row, baseline, { manual: false, batch: false, batchApproved: false, deleteMode: 'scheduled' }), 'deleteRemote');
  baseline.get('p').pendingDelete = true;
  assert.equal(executionAction(row, baseline, { manual: false, batch: false, batchApproved: false, deleteMode: 'scheduled' }), 'pendingDelete');
  baseline.get('p').pendingDelete = false;
  baseline.get('p').etag = null;
  assert.equal(executionAction(row, baseline, { manual: false, batch: false, batchApproved: false, deleteMode: 'scheduled' }), 'pendingDelete');
  assert.equal(executionAction({ ...row, holdDelete: true }, new Map([['p', { hash: 'h', etag: 'e' }]]),
    { manual: false, batch: false, batchApproved: false, deleteMode: 'scheduled' }), 'pendingDelete');
});

await check('I-encrypted-trash-is-manual', () => {
  const baseline = new Map([['p', { hash: 'h', etag: 'e' }]]);
  const row = { action: 'trashLocal', path: 'p', manualTrash: true };
  assert.equal(executionAction(row, baseline, { manual: false, batch: false, batchApproved: false, deleteMode: 'scheduled' }), 'pendingTrash');
  assert.equal(executionAction(row, baseline, { manual: true, batch: false, batchApproved: false, deleteMode: 'manual' }), 'trashLocal');
});

await check('I-carryBaselines-drops-foreign-etag', () => {
  const baseline = new Map();
  const hash = 'a'.repeat(64);
  carryBaselines(baseline, new Map([['n.md', { hash, etag: '"plain"' }]]),
    new Map([['n.md', { etag: '"cipher"', digest: hash, size: 1 }]]));
  assert.equal(baseline.get('n.md').etag, '"cipher"');
  assert.equal(baseline.get('n.md').pendingDelete, true);
  const other = new Map();
  carryBaselines(other, new Map([['n.md', { hash, etag: '"plain"' }]]),
    new Map([['n.md', { etag: '"cipher"', size: 1 }]]));
  assert.equal(other.get('n.md').etag, null);
});

await check('I-local-move-requires-unique-match', () => {
  const hash = 'a'.repeat(64), md5 = 'b'.repeat(32);
  const old = { path: 'old.md', action: 'missing', hash, md5, localSize: 4 };
  const dest = { path: 'new.md', action: 'down', entry: { etag: '"' + md5 + '"', size: 4 } };
  const local = { move() {}, mobile: false };
  const remote = { assertVersion() {}, assertMissing() {} };
  const base = new Map([['old.md', { hash, etag: '"' + md5 + '"' }]]);
  groupLocalMoves([old, dest, { path: 'copy.md', action: 'down', entry: { etag: '"' + md5 + '"', size: 4 } }], base, local, remote);
  assert.equal(dest.action, 'down');
  const old2 = { ...old }, dest2 = { ...dest };
  groupLocalMoves([old2, dest2], base, local, remote);
  assert.equal(dest2.action, 'moveLocal');
});

await check('I-crc64-check-value-and-parse', () => {
  const crc = new Crc64();
  crc.update(new TextEncoder().encode('123456789'));
  assert.equal(crc.digest(), 0x995dc9bbdf1939fan.toString());
  const split = new Crc64();
  split.update(new TextEncoder().encode('123'));
  split.update(new TextEncoder().encode('456789'));
  assert.equal(split.digest(), crc.digest());
  assert.equal(parseCrc64('18446744073709551615'), '18446744073709551615');
  assert.equal(parseCrc64('18446744073709551616'), null);
});

await check('I-digest-cache-stamp', async () => {
  const payload = bytes('ab');
  const real = await digestBytes(payload, 2);
  const cache = new DigestCache(new Map([['a.md', { ...real, stamp: 's', size: 2 }]]));
  const hit = await cache.get({ stamp: async () => 's', read: async () => { throw Error('read'); } }, 'a.md', 2);
  assert.equal(hit.hash, real.hash);
  const miss = await cache.get({ stamp: async () => 't', read: async () => payload }, 'a.md', 2);
  assert.equal(miss.hash, real.hash);
  assert.equal(cache.reads, 1);
});

await check('I-scan-live-mtime-and-refresh', async () => {
  const data = bytes('ab');
  const { hash, md5 } = await digestBytes(data, 2);
  const etag = '"' + md5 + '"';
  const file = { path: 'a.md', stat: { size: 2, mtime: 1, ctime: 1 }, stamp: 's', data };
  const files = new Map([['a.md', file]]);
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
  assert.equal((await run()).length, 0);
  file.stat.mtime = 9;
  const afterMtime = await run();
  assert.equal(afterMtime.find(r => r.path === 'a.md').action, 'same');
  scan.changed('a.md');
  file.data = bytes('zz');
  file.stamp = 'edit';
  assert.equal((await run()).find(r => r.path === 'a.md').action, 'up');
});

await check('I-scan-ten-minute-refresh', async () => {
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
  files.set('new.md', { path: 'new.md', stat: { size: 2, mtime: 2, ctime: 2 }, stamp: 'n', data });
  scan.started -= 600001;
  assert.equal((await run()).find(r => r.path === 'new.md').action, 'up');
});

await check('I-scheduler-single-flight-and-stop', async () => {
  let now = 0, next = 0, starts = 0, concurrent = 0, maxC = 0;
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const jobs = new Map();
  const add = (fn, delay, repeat = 0) => {
    const id = next++;
    jobs.set(id, { fn, at: now + delay, repeat });
    return id;
  };
  const scheduler = new SyncScheduler(() => {
    starts++; concurrent++; maxC = Math.max(maxC, concurrent);
    return waiting.finally(() => { concurrent--; });
  }, {
    setTimeout: add, setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: id => jobs.delete(id), clearInterval: id => jobs.delete(id)
  });
  const tick = ms => {
    const end = now + ms;
    while (jobs.size) {
      const [id, job] = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (job.at > end) break;
      now = job.at;
      if (job.repeat) job.at += job.repeat;
      else jobs.delete(id);
      job.fn();
    }
    now = end;
  };
  scheduler.configure({ minutes: 5, idleSeconds: 10, autoOpen: true, autoFocus: true });
  scheduler.opened();
  scheduler.foreground();
  tick(1000);
  assert.equal(starts, 1);
  scheduler.changed();
  tick(10000);
  scheduler.changed();
  tick(10000);
  assert.equal(maxC, 1);
  assert.equal(starts, 1);
  finish();
  await waiting;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(starts, 2);
  scheduler.stop();
  scheduler.changed();
  tick(60000);
  assert.equal(starts, 2);
});

await check('I-e2ee-size-and-roundtrip', async () => {
  const env = encryptionEnv();
  const pass = '一组独立的加密口令 🔐 abcde';
  const id = await setupEncryption(env.raw, env.stored, pass, pass);
  env.raw.scope = (await import('../src/s3.js')).destination({ ...env.settings, encryptionId: id }).scope;
  const remote = await openRemote(env.raw, env.stored, id);
  for (const [path, payload, overhead] of [
    ['n.md', bytes('hello'), 36],
    ['empty.md', new ArrayBuffer(0), 36],
    [PLUGIN_PREFIX + 'example-plugin.json', bytes('p'.repeat(9000)), 64]
  ]) {
    await remote.put(path, payload);
    const list = path.startsWith(PLUGIN_PREFIX) ? await remote.list(null, PLUGIN_PREFIX) : await remote.list();
    const item = list.get(path);
    assert.equal(item.size, payload.byteLength);
    assert.deepEqual(Buffer.from(await remote.get(path, item)), Buffer.from(payload));
    assert.equal(env.latest(remote.key(path)).size - payload.byteLength, overhead);
  }
  const other = { keys: new Map(), getSecret(k) { return this.keys.get(k); }, setSecret(k, v) { this.keys.set(k, v); } };
  await assert.rejects(setupEncryption(env.raw, other, 'wrong-password-value'), /密码错误/);
});

await check('I-e2ee-manifest-binds-etag-size', async () => {
  const env = encryptionEnv();
  const pass = '一组独立的加密口令 🔐 abcde';
  const id = await setupEncryption(env.raw, env.stored, pass, pass);
  env.raw.scope = (await import('../src/s3.js')).destination({ ...env.settings, encryptionId: id }).scope;
  const remote = await openRemote(env.raw, env.stored, id);
  const payload = bytes('hello');
  const etag = await remote.put('n.md', payload);
  await remote.publishDigests(new Map([['n.md', { hash: await sha256(payload), etag }]]), () => {});
  const listed = await remote.list();
  assert.equal(listed.get('n.md').digest, await sha256(payload));
  await remote.put('n.md', bytes('changed'), listed.get('n.md'));
  const again = await remote.list();
  assert.equal(again.get('n.md').digest, undefined);
});

await check('I-migration-resume-after-unjournaled-dest', async () => {
  const env = encryptionEnv();
  env.raw.put('note.md', bytes('hello'));
  const records = new Map();
  const pass = '一组独立的加密口令 🔐 abcde';
  const opts = { encrypt: true, configDir: '.obsidian', limitMiB: 2, password: pass, confirmation: pass };
  let crash = true;
  const hooks = {
    token: 'tok', active() {}, remember() {},
    progress: {
      async step({ action, path }) { if (crash && action === 'verify' && path === 'note.md') throw Error('crash-before-journal'); },
      complete() {}
    },
    journal: { load: () => new Map(records), save: rows => { for (const [k, v] of rows) records.set(k, v); } }
  };
  const plan = await planSwitch(env.raw, env.stored, opts, null);
  await assert.rejects(runSwitch(plan, opts, hooks), /crash-before-journal/);
  assert.equal(env.latest('note.md').deleted, undefined);
  assert.equal(records.size, 0);
  crash = false;
  const header = [...env.history.keys()].find(k => k.endsWith('0-key'));
  const id = await sha256(env.latest(header).bytes);
  const plan2 = await planSwitch(env.raw, env.stored, { ...opts, pinned: id, password: '', confirmation: '' },
    { token: 'tok', id, encrypt: true, total: 1 });
  const result = await runSwitch(plan2, { ...opts, pinned: id }, hooks);
  assert.equal(result.count, 1);
  assert.equal(env.latest('note.md').deleted, true);
});

await check('I-plugin-version-order-and-same-version-skip', async () => {
  const env = pluginEnv();
  saveSelection(env.app, 'target', { enabled: true, ids: [env.id] });
  env.set(env.pack('local', 's', '1.0.9'));
  const objects = new Map(), entries = new Map();
  const remote = {
    scope: 'target',
    list: () => new Map(entries),
    get: path => objects.get(path),
    put(path, body) {
      entries.set(path, { etag: 'e', size: body.byteLength });
      objects.set(path, body);
      return 'e';
    }
  };
  remote.put(PLUGIN_PREFIX + env.id + '.json', new TextEncoder().encode(JSON.stringify(env.pack('cloud', 's', '1.0.10'))).buffer);
  assert.equal((await planPlugins(env.plugin, remote, entries, [env.id], () => {}))[0].choice, 'down');
  env.set(env.pack('local', 's', '1.0.0'));
  remote.put(PLUGIN_PREFIX + env.id + '.json', new TextEncoder().encode(JSON.stringify(env.pack('cloud', 's', '1.0.0'))).buffer);
  assert.equal((await planPlugins(env.plugin, remote, entries, [env.id], () => {}))[0].choice, 'skip');
});

await check('I-indexeddb-scope-isolation', async () => {
  const vault = crypto.randomUUID();
  const plain = await openIndex(vault, 'plain');
  const encrypted = await openIndex(vault, 'encrypted');
  await plain.save(new Map([['n.md', { hash: 'a'.repeat(64), etag: '"1"' }]]));
  await plain.saveDigests(new Map([['n.md', { hash: 'a'.repeat(64), md5: 'b'.repeat(32), stamp: 's', size: 1 }]]));
  assert.equal((await encrypted.load()).size, 0);
  assert.equal((await encrypted.loadDigests()).get('n.md').size, 1);
  await plain.clear();
  assert.equal((await plain.load()).size, 0);
  assert.equal((await encrypted.loadDigests()).size, 1);
  plain.close();
  encrypted.close();
});

await check('I-two-device-quiescent-convergence', async () => {
  const cloud = service();
  const a = device({ 'n.md': 'one', 'b.md': 'bee' }), b = device();
  const ba = new Map(), bb = new Map();
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  a.content.set('n.md', bytes('A-edit'));
  await sync(a, cloud, ba);
  b.content.set('b.md', bytes('B-edit'));
  await sync(b, cloud, bb);
  await sync(a, cloud, ba); await sync(b, cloud, bb);
  assert.equal(Buffer.from(a.content.get('n.md')).toString(), Buffer.from(b.content.get('n.md')).toString());
  assert.equal(Buffer.from(a.content.get('b.md')).toString(), Buffer.from(b.content.get('b.md')).toString());
});

await check('I-stale-baseline-identical-md5-is-same', async () => {
  const local = device({ 'n.md': 'v2' });
  const cloud = service();
  await cloud.put('n.md', bytes('v2'));
  const oldEtag = '"' + createHash('md5').update(new Uint8Array(bytes('v1'))).digest('hex') + '"';
  const baseline = new Map([['n.md', { hash: await sha256(bytes('v1')), etag: oldEtag }]]);
  assert.equal((await planSync(local, cloud, baseline))[0].action, 'same');
});

const failed = results.filter(r => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' held invariants verified');
if (failed.length) process.exit(1);
