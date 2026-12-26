#!/usr/bin/env node
// Reproducible hot-path benchmarks for vault-s3-sync.
// Usage: node bench/run.mjs [--json bench/results.json] [--label baseline]
import { writeFileSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { S3, sha256, destination, PLUGIN_PREFIX } from '../src/s3.js';
import { digestBytes, DigestCache } from '../src/digests.js';
import { Crc64 } from '../src/crc64.js';
import { mergeNotes, mergedText } from '../src/merge.js';
import { planSync, applyPlan } from '../src/sync.js';
import { ScanSession } from '../src/scan.js';
import { setupEncryption, openRemote } from '../src/encryption.js';
import { aessiv } from '@noble/ciphers/aes.js';
import SparkMD5 from 'spark-md5';

globalThis.DOMParser = DOMParser;

const args = process.argv.slice(2);
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const label = args.includes('--label') ? args[args.indexOf('--label') + 1] : 'run';
const WARMUP = 1;
const REPS = 5;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function measure(name, fn, { reps = REPS, warmup = WARMUP, units = 'ms' } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  const result = {
    name,
    units,
    median: Number(median(samples).toFixed(3)),
    min: Number(Math.min(...samples).toFixed(3)),
    max: Number(Math.max(...samples).toFixed(3)),
    samples: samples.map(v => Number(v.toFixed(3)))
  };
  console.log(`${name.padEnd(52)} ${result.median.toFixed(3).padStart(10)} ${units}  (min ${result.min.toFixed(3)}, max ${result.max.toFixed(3)})`);
  return result;
}

function fill(size, seed = 1) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 255;
  return bytes;
}

function listingXml(count, prefix = 'obsidian/vault/') {
  const parts = ['<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'];
  for (let i = 0; i < count; i++) {
    const key = prefix + 'notes/' + i + '.md';
    parts.push('<Contents><Key>' + key + '</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;' +
      'a'.repeat(32) + '&quot;</ETag><Size>1234</Size><StorageClass>STANDARD</StorageClass></Contents>');
  }
  parts.push('<IsTruncated>false</IsTruncated></ListBucketResult>');
  return parts.join('');
}

function versionsXml(count, key) {
  const parts = ['<ListVersionsResult><Prefix>' + key + '</Prefix><IsTruncated>false</IsTruncated>'];
  for (let i = 0; i < count; i++) {
    parts.push('<Version><Key>' + key + '</Key><VersionId>v' + i + '</VersionId><IsLatest>' + (i === 0) +
      '</IsLatest><ETag>&quot;' + 'b'.repeat(32) + '&quot;</ETag><Size>42</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Version>');
  }
  parts.push('</ListVersionsResult>');
  return parts.join('');
}

function vaultFixture(count, { hashed = false, body } = {}) {
  const files = new Map(), cloud = new Map(), baseline = new Map(), stored = new Map();
  const data = body ?? new TextEncoder().encode('hello vault note').buffer;
  return digestBytes(data, data.byteLength).then(({ hash, md5 }) => {
    const etag = '"' + md5 + '"';
    for (let i = 0; i < count; i++) {
      const path = 'notes/' + String(i).padStart(5, '0') + '.md';
      files.set(path, { path, stat: { size: data.byteLength, mtime: 1, ctime: 1 }, stamp: 's' + i, data });
      cloud.set(path, { size: data.byteLength, etag });
      if (hashed) {
        baseline.set(path, { hash, etag });
        stored.set(path, { size: data.byteLength, hash, md5, stamp: 's' + i });
      }
    }
    const local = {
      folders: () => [],
      normal: p => p,
      files() {
        return new Map([...files].map(([path, ref]) => [path, { ref, ...ref.stat }]));
      },
      stamp(path) { return files.get(path).stamp; },
      read(path) { return files.get(path).data; },
      async write(path, bytes) { files.get(path).data = bytes; },
      async backup() {},
      async create() {},
      async assertMissing() {}
    };
    const remote = {
      scope: 'bench',
      list() { return new Map(cloud); },
      async get(path, entry) { return files.get(path).data; },
      async put() { return '"new"'; },
      async verifyWrites() {},
      async remove() {}
    };
    return { files, cloud, baseline, stored, local, remote, hash, md5, etag, data };
  });
}

function secrets() {
  const keys = new Map();
  return { getSecret: k => keys.get(k), setSecret: (k, v) => keys.set(k, v) };
}

async function encryptionFixture() {
  const history = new Map(), stored = secrets();
  let seq = 0;
  const versions = key => history.get(key) || [];
  const latest = key => versions(key)[0];
  const entries = prefix => new Map([...history].filter(([k, [v]]) => k.startsWith(prefix) && !v.deleted)
    .map(([key, [v]]) => [key, { size: v.size, etag: v.etag }]));
  const raw = {
    ...destination({ bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true }),
    oss: true,
    verifyWrites() {},
    prepareDelete() {},
    listForMigration: () => entries(''),
    page: (_token, _max, prefix) => ({ files: entries(prefix) }),
    list: (_progress, prefix) => entries(prefix),
    get(key) { return latest(key).bytes; },
    put(key, bytes) {
      const value = { id: String(++seq), bytes, etag: '"v' + seq + '"', size: bytes.byteLength };
      history.set(key, [value, ...versions(key)]);
      return value.etag;
    },
    versionPage(key) {
      return { versions: versions(key).map(({ bytes, ...v }) => ({ ...v })), next: null };
    },
    readVersion(key, item) {
      return versions(key).find(v => v.id === item.id).bytes;
    },
    assertVersion() {},
    assertMissing() {},
    async remove(key) { history.get(key).unshift({ id: String(++seq), deleted: true }); }
  };
  const pass = '一组独立的加密口令 🔐 abcde';
  const id = await setupEncryption(raw, stored, pass, pass);
  raw.scope = destination({ bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true, encryptionId: id }).scope;
  const remote = await openRemote(raw, stored, id);
  return { raw, remote, stored };
}

const results = [];
console.log(`vault-s3-sync benchmark (${label})`);
console.log(`node ${process.version}  reps=${REPS} warmup=${WARMUP}`);
console.log('');

const small = fill(256, 3);
const note = fill(4096, 5);
const medium = fill(256 * 1024, 7);
const large = fill(8 * 1024 * 1024, 9);

results.push(await measure('sha256 3000 x 256B sequential', async () => {
  for (let i = 0; i < 3000; i++) await sha256(small.buffer);
}));
results.push(await measure('sha256 64 x 4KiB', async () => {
  for (let i = 0; i < 64; i++) await sha256(note.buffer);
}));
results.push(await measure('sha256 8 x 256KiB', async () => {
  for (let i = 0; i < 8; i++) await sha256(medium.buffer);
}));
results.push(await measure('sha256 4 x 8MiB', async () => {
  for (let i = 0; i < 4; i++) await sha256(large.buffer);
}));
results.push(await measure('md5/spark 3000 x 256B', async () => {
  for (let i = 0; i < 3000; i++) SparkMD5.ArrayBuffer.hash(small.buffer);
}));
results.push(await measure('md5/spark 4 x 8MiB', async () => {
  for (let i = 0; i < 4; i++) SparkMD5.ArrayBuffer.hash(large.buffer);
}));
results.push(await measure('crc64 4 x 8MiB', async () => {
  for (let i = 0; i < 4; i++) {
    const crc = new Crc64();
    crc.update(large);
    crc.digest();
  }
}));
results.push(await measure('digestBytes sha256+md5 3000 x 256B', async () => {
  for (let i = 0; i < 3000; i++) await digestBytes(small.buffer, small.byteLength);
}));
results.push(await measure('digestBytes sha256+md5+crc64 4 x 8MiB', async () => {
  for (let i = 0; i < 4; i++) await digestBytes(large.buffer, large.byteLength, { crc64: true });
}));

const xml5000 = listingXml(5000);
const xmlSettings = { endpoint: 'https://s3.example.test', bucket: 'notes-bucket', prefix: 'obsidian/vault', region: 'auto', pathStyle: true };
const xmlCreds = { accessKeyId: 'TEST', secretAccessKey: 'test-secret' };
const listClient = new S3(xmlSettings, xmlCreds, async () => ({ status: 200, text: xml5000 }));
results.push(await measure('s3 xml parse ListBucket 5000 objects', async () => {
  const page = await listClient.page(null);
  if (page.files.size !== 5000) throw Error('listing size');
}));
results.push(await measure('s3 xml parse ListBucket 5000 x3 pages', async () => {
  for (let i = 0; i < 3; i++) await listClient.page(null);
}));

const versionXml = versionsXml(50, '生活/笔记/A + B.md');
const versionClient = new S3({
  endpoint: 'https://oss-cn-hangzhou.aliyuncs.com', bucket: 'notes-test',
  region: 'cn-hangzhou', prefix: '生活', pathStyle: false
}, xmlCreds, async () => ({ status: 200, text: versionXml }));
results.push(await measure('s3 xml parse ListVersions 50 entries x200', async () => {
  for (let i = 0; i < 200; i++) await versionClient.versionPage('笔记/A + B.md', null, 50);
}));

const names = fill(64, 11);
const encoder = new TextEncoder();
results.push(await measure('aes-siv path encrypt 5000', async () => {
  for (let i = 0; i < 5000; i++) {
    aessiv(names, encoder.encode('dir')).encrypt(encoder.encode('notes/' + i + '.md'));
  }
}));
const sivCiphertexts = Array.from({ length: 5000 }, (_, i) =>
  aessiv(names, encoder.encode('dir')).encrypt(encoder.encode('notes/' + i + '.md')));
results.push(await measure('aes-siv path decrypt 5000', async () => {
  for (const ct of sivCiphertexts) aessiv(names, encoder.encode('dir')).decrypt(ct);
}));

const lines = n => Array.from({ length: n }, (_, i) => 'line ' + i + ' content').join('\n');
const base2k = lines(2000);
const local2k = base2k.replace('line 100 content', 'LOCAL EDIT');
const cloud2k = base2k.replace('line 1800 content', 'CLOUD EDIT');
results.push(await measure('mergeNotes 2000 lines independent edits x50', async () => {
  for (let i = 0; i < 50; i++) mergedText(mergeNotes(base2k, local2k, cloud2k, 'local'));
}));
const base8k = lines(8000);
results.push(await measure('mergeNotes 8000 lines independent edits x10', async () => {
  for (let i = 0; i < 10; i++) mergeNotes(base8k, base8k.replace('line 10 content', 'L'), base8k.replace('line 7990 content', 'C'), 'local');
}));
const conflictLocal = base2k.replace('line 400 content', 'LOCAL CONFLICT');
const conflictCloud = base2k.replace('line 400 content', 'CLOUD CONFLICT');
results.push(await measure('mergeNotes 2000 lines overlapping conflict x50', async () => {
  for (let i = 0; i < 50; i++) mergeNotes(base2k, conflictLocal, conflictCloud, 'cloud');
}));

const cold3k = await vaultFixture(3000, { hashed: false });
results.push(await measure('planSync cold hash 3000 notes', async () => {
  await planSync(cold3k.local, cold3k.remote, new Map(), undefined, new DigestCache());
}, { reps: 3 }));

const warm3k = await vaultFixture(3000, { hashed: true });
results.push(await measure('planSync warm cache 3000 notes', async () => {
  const scan = new ScanSession();
  await planSync(warm3k.local, warm3k.remote, warm3k.baseline, undefined, new DigestCache(), {
    scan, loadDigests() { return new Map(warm3k.stored); }
  });
}));
{
  const scan = new ScanSession();
  const cache = new DigestCache();
  const settings = { scan, loadDigests() { return new Map(warm3k.stored); } };
  await planSync(warm3k.local, warm3k.remote, warm3k.baseline, undefined, cache, settings);
  results.push(await measure('planSync incremental unchanged 3000 notes', async () => {
    await planSync(warm3k.local, warm3k.remote, warm3k.baseline, undefined, cache, settings);
  }));
}

const warm10k = await vaultFixture(10000, { hashed: true });
results.push(await measure('planSync warm cache 10000 notes', async () => {
  const scan = new ScanSession();
  await planSync(warm10k.local, warm10k.remote, warm10k.baseline, undefined, new DigestCache(), {
    scan, loadDigests() { return new Map(warm10k.stored); }
  });
}, { reps: 3 }));
{
  const scan = new ScanSession();
  const cache = new DigestCache();
  const settings = { scan, loadDigests() { return new Map(warm10k.stored); } };
  await planSync(warm10k.local, warm10k.remote, warm10k.baseline, undefined, cache, settings);
  results.push(await measure('planSync incremental unchanged 10000 notes', async () => {
    await planSync(warm10k.local, warm10k.remote, warm10k.baseline, undefined, cache, settings);
  }, { reps: 3 }));
}

const cold10k = await vaultFixture(10000, { hashed: false });
results.push(await measure('planSync cold hash 10000 notes', async () => {
  await planSync(cold10k.local, cold10k.remote, new Map(), undefined, new DigestCache());
}, { reps: 3 }));

results.push(await measure('large-vault sync simulation 3000 first sync', async () => {
  const env = await vaultFixture(3000, { hashed: false });
  env.remote.list = () => new Map();
  const rows = await planSync(env.local, env.remote, new Map(), undefined, new DigestCache());
  await applyPlan(rows, env.local, env.remote, new Map(), () => {});
}, { reps: 3 }));

{
  const env = await vaultFixture(3000, { hashed: true });
  const scan = new ScanSession();
  const cache = new DigestCache();
  const settings = { scan, loadDigests() { return new Map(env.stored); } };
  const first = await planSync(env.local, env.remote, env.baseline, undefined, cache, settings);
  await applyPlan(first, env.local, env.remote, env.baseline, () => {});
  results.push(await measure('large-vault sync simulation 3000 no-op rescan', async () => {
    const second = await planSync(env.local, env.remote, env.baseline, undefined, cache, settings);
    await applyPlan(second, env.local, env.remote, env.baseline, () => {});
  }));
}

const enc = await encryptionFixture();
const payload = new TextEncoder().encode('encrypted note body').buffer;
results.push(await measure('e2ee put 400 notes', async () => {
  for (let i = 0; i < 400; i++) await enc.remote.put('put/' + i + '.md', payload, undefined, 1);
}, { reps: 3 }));
for (let i = 0; i < 400; i++) await enc.remote.put('notes/' + i + '.md', payload, undefined, 1);
results.push(await measure('e2ee list+decode 400 notes', async () => {
  const listed = await enc.remote.list();
  if (listed.size < 400) throw Error('encrypted list size ' + listed.size);
}));
results.push(await measure('e2ee get+decrypt 400 notes', async () => {
  const listed = await enc.remote.list();
  for (const [path, entry] of listed) await enc.remote.get(path, entry);
}, { reps: 3 }));
results.push(await measure('e2ee path key() 4000', async () => {
  for (let i = 0; i < 4000; i++) enc.remote.key('notes/' + i + '.md');
}));

const aesKey = await crypto.subtle.importKey('raw', fill(32, 13), 'AES-GCM', false, ['encrypt', 'decrypt']);
results.push(await measure('aes-gcm encrypt 3000 x 256B', async () => {
  for (let i = 0; i < 3000; i++) {
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: fill(12, i & 255), additionalData: small }, aesKey, small);
  }
}));
results.push(await measure('aes-gcm encrypt 4 x 1MiB', async () => {
  const block = fill(1024 * 1024, 17);
  for (let i = 0; i < 4; i++) {
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: fill(12, i + 1) }, aesKey, block);
  }
}));

const report = {
  label,
  generatedAt: new Date().toISOString(),
  node: process.version,
  reps: REPS,
  warmup: WARMUP,
  results
};
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2) + '\n');
console.log('\nWrote', jsonOut || '(no json path)');
void PLUGIN_PREFIX;
