import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import 'fake-indexeddb/auto';
import { check, checkAsync, fc, SEED } from './pbt.js';
import {
  BACKUPS, DEFAULT_DELETE_BATCH_LIMIT, DEFAULT_LIMIT_MIB, MIB, carryBaselines, compileExclusions,
  fold, pathIssue, planSync, applyPlan, validDeleteBatchLimit, validLimitMiB
} from '../src/sync.js';
import {
  executionAction, isDeleteBatch, isRemoval, needsVersionChoice, selectedAction, wantsRemoteDelete
} from '../src/decisions.js';
import { Crc64, parseCrc64 } from '../src/crc64.js';
import { DigestCache, digestBytes } from '../src/digests.js';
import { mergeNotes, mergedText, noteText } from '../src/merge.js';
import { groupCloudMoves, groupLocalMoves, protectRenames } from '../src/moves.js';
import { S3, destination, PLUGIN_PREFIX, sha256 } from '../src/s3.js';
import { readActivity, saveActivity, startActivity } from '../src/activity.js';
import { openIndex } from '../src/state.js';
import { ScanSession } from '../src/scan.js';
import { SyncScheduler } from '../src/scheduler.js';
import { encryptedPath, openRemote, setupEncryption } from '../src/encryption.js';
import { pluginCatalog, planPlugins, saveSelection, readSelection } from '../src/plugins.js';
import { eligibleNote, restoreDeletedNote } from '../src/recycle.js';
import { isCanvas, isHistoryPath } from '../src/history.js';

globalThis.DOMParser = DOMParser;

const bytes = value => new TextEncoder().encode(value).buffer;
const hex64 = fc.stringMatching(/^[a-f0-9]{64}$/);
const hex32 = fc.stringMatching(/^[a-f0-9]{32}$/);

const safeSegment = fc.stringMatching(/^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._-]{0,12}$/)
  .filter(part => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part) && !/[. ]$/.test(part));
const safePath = fc.array(safeSegment, { minLength: 1, maxLength: 3 }).map(parts => parts.join('/'));
const notePath = safePath.map(path => path.endsWith('.md') ? path : path + '.md');

// Shared folders are fine, but each file and distinct folder needs its own folded path.
function collisionFree(paths) {
  const folders = new Set();
  for (const path of paths) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) folders.add(path.slice(0, i));
  }
  const names = [...paths, ...folders];
  return new Set(names.map(fold)).size === names.length;
}

function device(start = {}) {
  const content = new Map(Object.entries(start).map(([k, v]) => [k, bytes(v)]));
  return {
    content, configDir: '.obsidian', normal: p => p, folders: () => [], backups: [],
    files: () => new Map([...content].map(([p, v]) => [p, { size: v.byteLength, mtime: 1, ctime: 1 }])),
    read: async p => { assert.ok(content.has(p)); return content.get(p); },
    async assertMissing(p) { if (content.has(p)) throw Error('本地文件已变更'); },
    backup(p, data, side) { this.backups.push([p, data, side]); },
    async write(p, data, expected) {
      if (expected !== (content.has(p) ? await sha256(content.get(p)) : null)) throw Error('local changed');
      content.set(p, data);
    }
  };
}

function service() {
  const data = new Map();
  return {
    data, verifyWrites: async () => {},
    list: async () => new Map([...data].map(([p, { etag, bytes: body }]) => [p, { etag, size: body.byteLength }])),
    get: async (p, entry) => { assert.equal(data.get(p).etag, entry.etag); return data.get(p).bytes; },
    async remove(p, entry, beforeDelete) {
      await beforeDelete();
      if (data.get(p)?.etag !== entry.etag) throw Error('412');
      data.delete(p);
    },
    put: async (p, body, old) => {
      if (data.get(p)?.etag !== old?.etag) throw Error('412');
      const etag = '"' + createHash('md5').update(new Uint8Array(body)).digest('hex') + '"';
      data.set(p, { etag, bytes: body });
      return etag;
    }
  };
}

test(`property seed ${SEED}: path safety and exclusions reject unsafe or out-of-scope paths`, () => {
  check(fc.property(safePath, path => {
    assert.equal(pathIssue(path, '.obsidian'), '');
    assert.equal(fold(path), fold(path.normalize('NFC')));
    assert.equal(fold(path), fold(path.toUpperCase()));
  }));
  const unsafe = fc.oneof(
    fc.constant('../secret.md'),
    fc.constant('notes/../x.md'),
    fc.constant('.hidden/a.md'),
    fc.constant('a/./b.md'),
    fc.constant('trail.md.'),
    fc.constant('trail.md '),
    fc.constant('CON'),
    fc.constant('nul.txt'),
    fc.constant('a<b.md'),
    fc.constant('a:b.md'),
    fc.constant('.obsidian/plugins/x.md'),
    fc.constant(BACKUPS + '/copy.md'),
    fc.constant('bad/\u0001.md')
  );
  check(fc.property(unsafe, path => {
    assert.notEqual(pathIssue(path, '.obsidian'), '');
  }), 40);

  check(fc.property(safeSegment, safeSegment, (folder, file) => {
    const excludes = compileExclusions({
      excludedFolders: folder + '/\n素材\\Café/',
      excludedExtensions: 'mp4，.tar.gz\n.PDF'
    });
    assert.match(excludes(folder + '/' + file + '.png'), /排除目录/);
    assert.match(excludes(folder.toUpperCase() + '/' + file), /排除目录/);
    assert.equal(excludes(folder + '备份/' + file), '');
    assert.match(excludes(file + '.MP4'), /排除文件类型 \.mp4/);
    assert.match(excludes('归档/' + file + '.TAR.GZ'), /排除文件类型 \.tar.gz/);
    assert.equal(excludes(file + '.md'), '');
  }));
  check(fc.property(fc.constantFrom('../视频', '/视频/', '视频/../x', '视频 /a'), folder => {
    assert.throws(() => compileExclusions({ excludedFolders: folder }));
  }), 20);
});

test(`property seed ${SEED}: transfer limits and delete-batch thresholds accept only positive safe integers`, () => {
  check(fc.property(fc.integer(), value => {
    const ok = Number.isInteger(value) && value > 0 && Number.isSafeInteger(value * MIB);
    assert.equal(validLimitMiB(value), ok);
    assert.equal(validDeleteBatchLimit(value), Number.isSafeInteger(value) && value > 0);
  }));
  check(fc.property(fc.oneof(fc.double(), fc.string(), fc.constant(null), fc.constant(undefined)), value => {
    assert.equal(validLimitMiB(value), false);
    if (!Number.isSafeInteger(value) || value <= 0) assert.equal(validDeleteBatchLimit(value), false);
  }), 40);
});

test(`property seed ${SEED}: CRC-64/XZ is chunk-independent and parseCrc64 stays in uint64`, () => {
  check(fc.property(fc.uint8Array({ maxLength: 256 }), fc.nat({ max: 256 }), (data, split) => {
    const whole = new Crc64();
    whole.update(data);
    const chunked = new Crc64();
    chunked.update(data.subarray(0, split));
    chunked.update(data.subarray(split));
    assert.equal(chunked.digest(), whole.digest());
    assert.equal(parseCrc64(whole.digest()), whole.digest());
    const again = new Crc64();
    again.update(data);
    assert.equal(again.digest(), whole.digest());
  }));
  const empty = new Crc64();
  assert.equal(empty.digest(), '0');
  check(fc.property(fc.bigInt({ min: 0n, max: 0xffffffffffffffffn }), value => {
    assert.equal(parseCrc64(value.toString()), value.toString());
  }), 40);
  check(fc.property(fc.oneof(
    fc.constant('18446744073709551616'),
    fc.constant('1e10'),
    fc.constant('-1'),
    fc.constant(''),
    fc.integer()
  ), value => {
    assert.equal(parseCrc64(value), null);
  }), 20);
});

test(`property seed ${SEED}: digest cache never reuses a stamp after size or content identity changes`, async () => {
  await checkAsync(fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 64 }), async data => {
    const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    await assert.rejects(digestBytes(body, data.byteLength + 1), /大小/);
    const digest = await digestBytes(body, data.byteLength, { crc64: true });
    assert.match(digest.hash, /^[a-f0-9]{64}$/);
    assert.match(digest.md5, /^[a-f0-9]{32}$/);
    assert.equal(parseCrc64(digest.crc64), digest.crc64);

    let stamp = 's1', reads = 0;
    const local = {
      stamp: async () => stamp,
      read: async () => { reads++; return body; }
    };
    const cache = new DigestCache();
    const first = await cache.get(local, 'a.bin', data.byteLength, { crc64: true });
    const hit = await cache.get(local, 'a.bin', data.byteLength, { crc64: true });
    assert.equal(hit.hash, first.hash);
    assert.equal(reads, 1);
    stamp = 's2';
    await cache.get(local, 'a.bin', data.byteLength, { crc64: true });
    assert.equal(reads, 2);
    assert.equal(await cache.get(local, 'missing.bin', 1, { cachedOnly: true }), null);
  }), 25);
});

test(`property seed ${SEED}: three-way merge keeps identical sides and independent line edits`, () => {
  const line = fc.stringMatching(/^[A-Za-z0-9\u4e00-\u9fff]{0,8}$/);
  const doc = fc.array(line, { maxLength: 6 }).map(lines => lines.join('\n'));
  check(fc.property(doc, text => {
    const plan = mergeNotes(text, text, text, 'local');
    assert.equal(plan.conflicts, 0);
    assert.equal(mergedText(plan), text);
    const same = mergeNotes('base', text, text, 'cloud');
    assert.equal(same.conflicts, 0);
    assert.equal(mergedText(same), text);
  }));
  check(fc.property(line, line, line, line, (a, b, left, right) => {
    fc.pre(a !== b && left !== a && right !== b && left !== right);
    const base = a + '\n' + b;
    const local = left + '\n' + b;
    const cloud = a + '\n' + right;
    const plan = mergeNotes(base, local, cloud, 'local');
    assert.equal(plan.conflicts, 0);
    assert.equal(mergedText(plan), left + '\n' + right);
    const swapped = mergeNotes(base, cloud, local, 'cloud');
    assert.equal(mergedText(swapped), left + '\n' + right);
  }));
  check(fc.property(fc.uint8Array({ maxLength: 16 }), data => {
    if (![...data].includes(0)) {
      try { noteText(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)); }
      catch { /* invalid UTF-8 is rejected */ }
    } else {
      assert.throws(() => noteText(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
    }
  }), 30);
});

test(`property seed ${SEED}: preview choices never weaken skip, exclusion, or original delete-batch protection`, () => {
  const actions = ['up', 'down', 'deleteRemote', 'move', 'trashLocal', 'conflict', 'review', 'skip', 'excluded', 'missing'];
  check(fc.property(
    fc.array(fc.record({
      action: fc.constantFrom(...actions),
      choice: fc.option(fc.constantFrom(...actions), { nil: undefined }),
      blockedDown: fc.boolean()
    }), { maxLength: 20 }),
    fc.integer({ min: 1, max: 12 }),
    (rows, limit) => {
      const plan = rows.map(row => ({
        action: row.action,
        choice: row.choice,
        blocked: row.blockedDown ? { down: 'over' } : undefined,
        path: 'n.md'
      }));
      const original = plan.filter(row => isRemoval(row.action)).length;
      assert.equal(isDeleteBatch(plan, limit), original >= limit);
      for (const row of plan) {
        if (row.action === 'skip' || row.action === 'excluded') assert.equal(selectedAction(row), row.action);
        if (row.action === 'deleteRemote' && row.blocked?.down) {
          assert.equal(selectedAction(row), 'skip');
          assert.equal(wantsRemoteDelete(row), false);
        }
        if (needsVersionChoice(row.action)) assert.ok(row.action === 'conflict' || row.action === 'review');
      }
      const baseline = new Map();
      for (const row of plan) {
        const executed = executionAction(row, baseline, {
          manual: true, batch: isDeleteBatch(plan, limit), batchApproved: false, deleteMode: 'manual'
        });
        if (selectedAction(row) === 'move') assert.equal(executed, 'move');
        if (isDeleteBatch(plan, limit) && selectedAction(row) === 'deleteRemote') {
          assert.ok(executed === 'pendingDelete' || executed === 'skip');
        }
      }
    }
  ));
  assert.equal(DEFAULT_DELETE_BATCH_LIMIT, 10);
  assert.equal(DEFAULT_LIMIT_MIB, 128);
});

test(`property seed ${SEED}: S3 listings round-trip reserved characters and reject foreign prefixes`, async () => {
  const token = fc.stringMatching(/^[A-Za-z0-9._~-]{0,8}$/);
  const name = fc.stringMatching(/^[A-Za-z0-9._+ %-]{1,16}$/).filter(s => !s.endsWith('/') && !s.includes('//'));
  await checkAsync(fc.asyncProperty(name, token, async (file, continuation) => {
    const settings = {
      endpoint: 'https://s3.example.test', bucket: 'notes-bucket', prefix: 'vault',
      region: 'auto', pathStyle: true
    };
    const key = settings.prefix + '/' + file;
    const encoded = encodeURIComponent(key).replace(/%20/g, '+');
    const client = new S3(settings, { accessKeyId: 'A', secretAccessKey: 'B' }, async req => {
      const query = new URL(req.url).searchParams;
      const useUrl = query.get('encoding-type') === 'url';
      const listed = useUrl ? encoded : key;
      if (!useUrl && /[<>&]/.test(listed)) return { status: 200, text: '<parsererror/>' };
      return {
        status: 200,
        text: '<ListBucketResult>' + (useUrl ? '<EncodingType>url</EncodingType>' : '') +
          '<Contents><Key>' + listed.replaceAll('&', '&amp;').replaceAll('<', '&lt;') +
          '</Key><Size>1</Size><ETag>&quot;abc&quot;</ETag></Contents>' +
          (continuation && !query.get('continuation-token')
            ? '<IsTruncated>true</IsTruncated><NextContinuationToken>' + continuation + '</NextContinuationToken>'
            : '<IsTruncated>false</IsTruncated>') +
          '</ListBucketResult>'
      };
    });
    const listed = await client.list();
    assert.deepEqual([...listed.keys()], [file]);
    assert.equal(listed.get(file).size, 1);
  }), 30);

  const settings = {
    endpoint: 'https://s3.example.test', bucket: 'notes-bucket', prefix: 'vault',
    region: 'auto', pathStyle: true
  };
  const outsider = new S3(settings, { accessKeyId: 'A', secretAccessKey: 'B' }, async () => ({
    status: 200,
    text: '<ListBucketResult><Contents><Key>other/a.md</Key><Size>1</Size><ETag>"x"</ETag></Contents></ListBucketResult>'
  }));
  await assert.rejects(outsider.list(), /远端目录以外/);

  let pages = 0;
  const looping = new S3(settings, { accessKeyId: 'A', secretAccessKey: 'B' }, async () => {
    pages++;
    return {
      status: 200,
      text: '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>'
    };
  });
  await assert.rejects(looping.list(), /重复的分页标记/);
  assert.ok(pages >= 2);
});

test(`property seed ${SEED}: destination scopes isolate buckets, prefixes, and encryption ids`, () => {
  const bucket = fc.stringMatching(/^[a-z0-9][a-z0-9-]{1,10}[a-z0-9]$/).filter(s => !s.includes('..'));
  check(fc.property(bucket, fc.constantFrom('us-east-1', 'cn-hangzhou', 'auto'), (name, region) => {
    const root = destination({ bucket: name, region, prefix: '/', pathStyle: true, endpoint: 'https://s3.example.test' });
    assert.equal(root.prefix, '');
    const nested = destination({
      bucket: name, region, prefix: 'obsidian/notes', pathStyle: true, endpoint: 'https://s3.example.test'
    });
    assert.equal(nested.prefix, 'obsidian/notes/');
    const encrypted = destination({
      bucket: name, region, prefix: 'obsidian/notes', pathStyle: true, endpoint: 'https://s3.example.test',
      encryptionId: 'a'.repeat(64)
    });
    assert.notEqual(encrypted.scope, nested.scope);
  }), 30);
  check(fc.property(fc.constantFrom('A', 'x', '-ab', 'ab.', 'a..b', ''), bucket => {
    assert.throws(() => destination({ bucket, region: 'auto', prefix: 'n', pathStyle: true }));
  }), 10);
});

test('colliding paths are skipped without uploading either copy', async () => {
  assert.ok(collisionFree(['Notes/a.md', 'Notes/b.md']));
  for (const paths of [
    ['j.md', 'J.md'], // PBT_SEED=5205
    ['Notes/A/one.md', 'Notes/a/two.md'],
    ['a.md', 'a.md/child.md']
  ]) {
    assert.equal(collisionFree(paths), false);
    const local = device({ [paths[0]]: 'first', [paths[1]]: 'second' });
    const cloud = service(), baseline = new Map();
    const rows = await planSync(local, cloud, baseline);
    assert.deepEqual(rows.map(row => row.action), ['skip', 'skip']);
    await applyPlan(rows, local, cloud, baseline, () => {});
    assert.equal(cloud.data.size, 0);
    assert.equal(baseline.size, 0);
    assert.deepEqual([...local.content.keys()], paths);
  }
});

test(`property seed ${SEED}: two devices converge, local deletes stay deletions, and oversized absences never delete`, async () => {
  await checkAsync(fc.asyncProperty(
    fc.array(notePath, { minLength: 1, maxLength: 4 }).filter(collisionFree),
    fc.array(fc.string({ maxLength: 12 }), { minLength: 1, maxLength: 4 }),
    async (paths, bodies) => {
      const start = Object.fromEntries(paths.map((path, i) => [path, bodies[i % bodies.length]]));
      const a = device(start), b = device(), cloud = service();
      const ba = new Map(), bb = new Map();
      const sync = async (local, base) => {
        const rows = await planSync(local, cloud, base);
        await applyPlan(rows, local, cloud, base, () => {});
      };
      await sync(a, ba);
      await sync(b, bb);
      await sync(a, ba);
      assert.deepEqual([...a.content.keys()].sort(), [...b.content.keys()].sort());
      for (const path of a.content.keys()) {
        assert.equal(await sha256(a.content.get(path)), await sha256(b.content.get(path)));
      }

      const victim = paths[0];
      a.content.delete(victim);
      const deletion = await planSync(a, cloud, ba);
      assert.equal(deletion.find(row => row.path === victim).action, 'deleteRemote');

      const huge = device();
      const remote = service();
      const payload = new ArrayBuffer(2 * MIB);
      const etag = await remote.put('video.bin', payload);
      const baseline = new Map([['video.bin', { hash: await sha256(payload), etag }]]);
      const rows = await planSync(huge, remote, baseline, () => {}, undefined, {
        uploadLimitMiB: 1, downloadLimitMiB: 1
      });
      assert.equal(rows[0].action, 'skip');
      assert.notEqual(rows[0].action, 'deleteRemote');
    }
  ), 12);
});

test(`property seed ${SEED}: exclusions and unsafe remote names never become uploads, downloads, or deletions`, async () => {
  await checkAsync(fc.asyncProperty(safeSegment, async folder => {
    const local = device({ [folder + '/keep.png']: 'local', 'notes.md': 'notes' });
    const cloud = service();
    await cloud.put(folder + '/remote.png', bytes('remote'));
    const rows = await planSync(local, cloud, new Map(), () => {}, undefined, { excludedFolders: folder + '/' });
    for (const row of rows) {
      if (row.path.startsWith(folder + '/')) assert.equal(row.action, 'excluded');
    }
    await applyPlan(rows, local, cloud, new Map(), () => {}, () => {}, { manual: false, deleteMode: 'scheduled' });
    assert.ok(local.content.has(folder + '/keep.png'));
    assert.ok(cloud.data.has(folder + '/remote.png'));
    assert.ok(cloud.data.has('notes.md'));
  }), 12);
});

test(`property seed ${SEED}: rename protection holds deletes when the new path is unresolved or ambiguous`, () => {
  check(fc.property(notePath, notePath, hex64, (from, to, hash) => {
    fc.pre(from !== to);
    const rows = [
      { path: from, action: 'deleteRemote', entry: { size: 4, etag: '"old"' }, hash: null },
      { path: to, action: 'review', hash, localSize: 4 }
    ];
    const files = new Map([[to, { size: 4, mtime: 10 }]]);
    const baseline = new Map([[from, { hash, etag: '"old"' }]]);
    protectRenames(rows, files, baseline, {}, 0);
    assert.equal(rows[0].holdDelete, true);
    assert.equal(rows[0].choice, 'skip');
  }), 40);

  check(fc.property(notePath, notePath, notePath, hex64, (from, a, b, hash) => {
    fc.pre(new Set([from, a, b]).size === 3);
    const rows = [
      { path: from, action: 'deleteRemote', entry: { size: 4, etag: '"old"' } },
      { path: a, action: 'up', hash, localSize: 4 },
      { path: b, action: 'up', hash, localSize: 4 }
    ];
    const baseline = new Map([[from, { hash, etag: '"old"' }]]);
    groupCloudMoves(rows, baseline, {}, false);
    assert.notEqual(rows[1].action, 'move');
    assert.notEqual(rows[2].action, 'move');
  }), 30);
});

test(`property seed ${SEED}: local moves require a unique checksum match and never move empty files`, () => {
  check(fc.property(notePath, notePath, hex32, hex64, (from, to, digest, hash) => {
    fc.pre(from !== to);
    const source = {
      path: from, action: 'up', localSize: 4, hash, md5: digest, stamp: 's'
    };
    const target = {
      path: to, action: 'down', entry: { size: 4, etag: '"' + digest + '"' }
    };
    const local = { move() {}, mobile: true, renames: new Map() };
    const remote = { assertVersion() {}, assertMissing() {} };
    groupLocalMoves([source, target], new Map(), local, remote);
    assert.equal(target.action, 'moveLocal');
    assert.equal(source.action, 'moveLocalSource');

    const dupA = { path: from, action: 'up', localSize: 4, hash, md5: digest, stamp: 's' };
    const dupB = { path: from + '.bak', action: 'up', localSize: 4, hash, md5: digest, stamp: 's' };
    const dest = { path: to, action: 'down', entry: { size: 4, etag: '"' + digest + '"' } };
    groupLocalMoves([dupA, dupB, dest], new Map(), local, remote);
    assert.equal(dest.action, 'down');

    const empty = { path: from, action: 'up', localSize: 0, hash, md5: digest };
    const emptyDest = { path: to, action: 'down', entry: { size: 0, etag: '"' + digest + '"' } };
    groupLocalMoves([empty, emptyDest], new Map(), local, remote);
    assert.equal(emptyDest.action, 'down');
  }), 30);
});

test(`property seed ${SEED}: carried baselines keep hashes, drop foreign ETags, and require manual delete approval`, () => {
  check(fc.property(notePath, hex64, hex64, fc.boolean(), (path, hash, other, match) => {
    const previous = new Map([[path, { hash, etag: '"plain"' }]]);
    const versions = new Map([[path, { etag: '"cipher"', digest: match ? hash : other, size: 3 }]]);
    const baseline = new Map();
    carryBaselines(baseline, previous, versions);
    const next = baseline.get(path);
    assert.equal(next.hash, hash);
    assert.equal(next.etag, match && hash !== other ? '"cipher"' : (match ? '"cipher"' : null));
    if (match && hash === other) assert.equal(next.etag, '"cipher"');
    if (!match) assert.equal(next.etag, null);
    assert.equal(next.pendingDelete, true);

    const kept = new Map([[path, { hash: other, etag: '"keep"' }]]);
    carryBaselines(kept, previous, versions);
    assert.equal(kept.get(path).etag, '"keep"');

    const plugins = new Map([[PLUGIN_PREFIX + 'x.json', { hash, etag: '"p"' }]]);
    const pluginBase = new Map();
    carryBaselines(pluginBase, plugins, new Map());
    assert.equal(pluginBase.size, 0);
  }), 40);
});

test(`property seed ${SEED}: activity history stores paths only, drops empty runs, and redacts credentials`, () => {
  check(fc.property(
    fc.array(fc.record({
      kind: fc.constantFrom('auto', 'manual', 'restore'),
      files: fc.array(safePath, { maxLength: 5 }),
      secret: fc.boolean()
    }), { maxLength: 8 }),
    runs => {
      let saved = [];
      const app = {
        loadLocalStorage: () => structuredClone(saved),
        saveLocalStorage: (_, data) => { saved = data; }
      };
      for (const item of runs) {
        const job = startActivity(item.kind);
        for (const path of item.files) job.record('up', { path, text: 'NOTE-BODY-SECRET', body: 'NOTE-BODY-SECRET' });
        saveActivity(app, job, 'failed', item.secret ? 'Authorization: top-secret-token' : 'network');
      }
      const listed = readActivity(app);
      assert.ok(listed.every(run => run.total > 0));
      assert.ok(listed.length <= 30);
      const dumped = JSON.stringify(listed);
      assert.doesNotMatch(dumped, /NOTE-BODY-SECRET/);
      assert.doesNotMatch(dumped, /top-secret-token/);
    }
  ));
});

test(`property seed ${SEED}: index writes round-trip and clone failures roll back the whole batch`, async () => {
  await checkAsync(fc.asyncProperty(fc.uniqueArray(notePath, { minLength: 1, maxLength: 5 }), hex64, async (paths, hash) => {
    const index = await openIndex(crypto.randomUUID(), 'plain');
    try {
      const entries = new Map(paths.map(path => [path, { hash, etag: '"1"' }]));
      await index.save(entries);
      assert.deepEqual(await index.load(), entries);
      await assert.rejects(index.save(new Map([
        [paths[0], null],
        ['broken.md', { invalid: () => {} }]
      ])), { name: 'DataCloneError' });
      assert.deepEqual(await index.load(), entries);
    } finally {
      index.close();
    }
  }), 12);
});

test(`property seed ${SEED}: incremental scan reuses settled files only while listing and metadata stay identical`, () => {
  check(fc.property(notePath, hex64, (path, hash) => {
    const scan = new ScanSession();
    const file = { ref: { path, stat: { size: 4, mtime: 2, ctime: 1 } }, size: 4, mtime: 2, ctime: 1 };
    const files = new Map([[path, file]]);
    const cloud = new Map([[path, { etag: '"e"', size: 4 }]]);
    const baseline = new Map([[path, { hash, etag: '"e"' }]]);
    const rows = [{ path, action: 'same', hash, stamp: 's', localSize: 4, entry: cloud.get(path) }];
    const revision = scan.begin('scope', { downloadLimitMiB: 1, uploadLimitMiB: 1 }, '.obsidian');
    scan.finish(revision, rows, files, cloud);
    assert.ok(scan.unchanged(cloud, baseline));
    const changed = new Map([[path, { etag: '"other"', size: 4 }]]);
    assert.equal(scan.unchanged(changed, baseline), undefined);
    scan.changed(path);
    assert.equal(scan.unchanged(cloud, baseline), undefined);
  }), 30);
});

test(`property seed ${SEED}: scheduler never overlaps runs and coalesces edits into one follow-up`, async () => {
  await checkAsync(fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async edits => {
    let now = 0, next = 0, running = 0, maxRunning = 0, runs = 0;
    const jobs = new Map();
    const add = (fn, delay, repeat = 0) => {
      const id = next++;
      jobs.set(id, { fn, at: now + delay, repeat });
      return id;
    };
    const scheduler = new SyncScheduler(async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      runs++;
      running--;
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
    scheduler.configure({ idleSeconds: 10, autoOpen: false, autoFocus: false, minutes: 0 });
    for (let i = 0; i < edits; i++) scheduler.changed();
    tick(10000);
    await Promise.resolve();
    assert.equal(maxRunning, 1);
    assert.equal(runs, 1);
    scheduler.stop();
    scheduler.changed();
    tick(20000);
    assert.equal(runs, 1);
  }), 10);
});

test(`property seed ${SEED}: encryption path limits fail closed and random payloads round-trip`, async () => {
  check(fc.property(safePath, path => {
    const encoded = encryptedPath('folder/', path);
    assert.ok(encoded.bytes.length > 0);
  }), 30);
  assert.throws(() => encryptedPath('folder/', 'a'.repeat(900) + '.md'), /1024/);

  const history = new Map(), stored = { keys: new Map(), getSecret: k => stored.keys.get(k), setSecret: (k, v) => stored.keys.set(k, v) };
  let seq = 0;
  const versions = key => history.get(key) || [];
  const latest = key => versions(key)[0];
  const entries = prefix => new Map([...history].filter(([k, [v]]) => k.startsWith(prefix) && !v.deleted)
    .map(([key, [v]]) => [key, { size: v.size, etag: v.etag }]));
  const raw = {
    ...destination({ bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true }),
    verifyWrites() {},
    page: (_token, _max, prefix) => ({ files: entries(prefix) }),
    list: (_progress, prefix = '') => entries(prefix),
    get(key, item) {
      assert.equal(item?.etag, latest(key)?.etag);
      return latest(key).bytes;
    },
    put(key, body, item) {
      if (item) assert.equal(item.etag, latest(key)?.etag);
      const value = { id: String(++seq), bytes: body, etag: '"v' + seq + '"', size: body.byteLength };
      history.set(key, [value, ...versions(key)]);
      return value.etag;
    },
    assertPlain() {}
  };
  const password = 'property-test-password-12';
  const id = await setupEncryption(raw, stored, password, password);
  raw.scope = destination({ bucket: 'notes', region: 'auto', prefix: 'folder', pathStyle: true, encryptionId: id }).scope;
  const remote = await openRemote(raw, stored, id);
  await checkAsync(fc.asyncProperty(notePath, fc.uint8Array({ maxLength: 48 }), async (path, payload) => {
    const body = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
    const etag = await remote.put(path, body);
    const listed = await remote.list();
    const item = listed.get(path);
    assert.equal(item.size, payload.byteLength);
    const round = await remote.get(path, { etag, size: payload.byteLength });
    assert.deepEqual(new Uint8Array(round), payload);
    const wireKey = [...history.keys()].find(key => key.includes('/objects/n/'));
    assert.ok(wireKey);
    assert.equal(wireKey.includes(path), false);
  }), 8);

  const listed = await remote.list();
  const [path, item] = [...listed][0] || [];
  if (path) {
    const key = [...history.keys()].find(k => k.includes('/objects/n/'));
    const current = latest(key);
    const tampered = current.bytes.slice(0);
    new Uint8Array(tampered)[20] ^= 0xff;
    history.set(key, [{ ...current, bytes: tampered }, ...versions(key).slice(1)]);
    await assert.rejects(remote.get(path, item), /认证失败|密文/);
  }
});

test(`property seed ${SEED}: plugin catalogs hide traversal ids and still list cloud packages after a local read failure`, async () => {
  await checkAsync(fc.asyncProperty(fc.constantFrom('demo', 'alpha_1', 'Plug-in'), async id => {
    const storage = new Map();
    const app = { loadLocalStorage: k => storage.get(k), saveLocalStorage: (k, v) => storage.set(k, structuredClone(v)) };
    saveSelection(app, 'target', { enabled: true, ids: [id, '../xx', 'yunjian-vault-sync', 'a/b'] });
    assert.deepEqual(readSelection(app, 'target').ids, [id]);
    const local = {
      configDir: 'config',
      vault: { adapter: { exists: async () => { throw Error('disk'); }, list: async () => ({ folders: [] }) } }
    };
    const remote = {
      prefix: 'vault',
      list: async () => new Map([[PLUGIN_PREFIX + id + '.json', { size: 12, etag: 'e' }]]),
      pluginTail: async () => { throw Error('range'); }
    };
    const catalog = await pluginCatalog(local, remote, readSelection(app, 'target').ids, 5, app);
    assert.ok(catalog.items.some(item => item.id === id && item.cloud));
    assert.ok(!catalog.items.some(item => item.id === '../xx' || item.id === 'yunjian-vault-sync'));
  }), 8);
});

test(`property seed ${SEED}: plugin upgrades follow numeric versions and refuse incomparable copies`, async () => {
  const versions = fc.tuple(fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 20 }), fc.integer({ min: 0, max: 20 }))
    .map(([a, b, c]) => `${a}.${b}.${c}`);
  await checkAsync(fc.asyncProperty(versions, versions, async (here, there) => {
    fc.pre(here !== there);
    const id = 'example', dir = 'config/plugins/', key = PLUGIN_PREFIX + id + '.json';
    const files = new Map(), dirs = new Set(['config', 'config/plugins', dir + id]);
    const storage = new Map();
    const app = { loadLocalStorage: k => storage.get(k), saveLocalStorage: (k, v) => storage.set(k, structuredClone(v)) };
    const adapter = {
      exists: p => files.has(p) || dirs.has(p),
      read: p => { if (!files.has(p)) throw Error('missing'); return files.get(p); },
      stat: p => files.has(p) ? { type: 'file', size: Buffer.byteLength(files.get(p)) } : null
    };
    const write = version => {
      files.set(dir + id + '/main.js', '// ' + version);
      files.set(dir + id + '/manifest.json', JSON.stringify({ id, name: '示例', version }));
    };
    write(here);
    saveSelection(app, 'target', { enabled: true, ids: [id] });
    const pack = version => new TextEncoder().encode(JSON.stringify({
      'main.js': '// ' + version,
      'manifest.json': JSON.stringify({ id, name: '示例', version })
    })).buffer;
    const objects = new Map([[key, pack(there)]]);
    const entries = new Map([[key, { etag: 'c', size: objects.get(key).byteLength }]]);
    const remote = {
      scope: 'target',
      get: (path, entry) => { assert.equal(entry.etag, entries.get(path).etag); return objects.get(path); }
    };
    const plugin = { app, local: { configDir: 'config', vault: { adapter } }, settings: { uploadLimitMiB: 5, downloadLimitMiB: 5 } };
    const rows = await planPlugins(plugin, remote, entries, [id], () => {});
    const parse = text => text.split('.').map(Number);
    const left = parse(here), right = parse(there);
    let order = 0;
    for (let i = 0; i < 3 && !order; i++) order = left[i] - right[i];
    assert.equal(rows[0].choice, order > 0 ? 'up' : 'down');
  }), 12);
});

test(`property seed ${SEED}: recycle restore never overwrites an occupied path and history paths stay markdown or canvas`, async () => {
  check(fc.property(notePath, path => {
    assert.equal(isHistoryPath(path), true);
    assert.equal(isCanvas(path), false);
    assert.equal(isHistoryPath(path.replace(/\.md$/, '.png')), false);
    const local = { configDir: '.obsidian', normal: p => p };
    assert.equal(eligibleNote(path, local, () => ''), true);
    assert.equal(eligibleNote('.hidden/' + path, local, () => ''), false);
  }), 30);

  await checkAsync(fc.asyncProperty(notePath, async path => {
    const local = {
      configDir: '.obsidian', normal: p => p,
      async assertMissing() { throw Error('occupied'); },
      async create() { throw Error('should not write'); }
    };
    await assert.rejects(restoreDeletedNote({
      note: { path, marker: { deleted: true, id: 'm1' } },
      bytes: bytes('# hi')
    }, local, { oss: true, put: async () => { throw Error('should not put'); } }, { save: async () => {} },
    { uploadLimitMiB: 1 }, () => '', () => {}), /occupied|无法恢复|本地/);
  }), 8);
});

test(`property seed ${SEED}: services that ignore If-Match never receive a real DELETE`, async () => {
  await checkAsync(fc.asyncProperty(notePath, hex32, async (path, tag) => {
    const etag = '"' + tag + '"';
    const seen = [];
    const client = new S3({
      endpoint: 'https://s3.example.test', bucket: 'notes-bucket', prefix: 'vault',
      region: 'auto', pathStyle: true
    }, { accessKeyId: 'A', secretAccessKey: 'B' }, async req => {
      seen.push(req.method + ' ' + decodeURIComponent(new URL(req.url).pathname));
      if (req.method === 'PUT') return { status: 412 };
      return { status: 204 };
    });
    await assert.rejects(client.remove(path, { etag }), /If-Match|条件删除/);
    assert.ok(seen.every(line => line.includes('.vault-s3-sync/probe-v1')));
    assert.ok(!seen.some(line => line.endsWith('/' + path)));
  }), 10);
});

test(`property seed ${SEED}: verify records a baseline only when both copies hash-match`, async () => {
  await checkAsync(fc.asyncProperty(notePath, fc.string({ maxLength: 10 }), fc.string({ maxLength: 10 }), async (path, left, right) => {
    const local = device({ [path]: left });
    const cloud = service();
    const etag = await cloud.put(path, bytes(right));
    const hash = await sha256(bytes(left));
    const row = {
      path, action: 'review', choice: 'verify', hash, localSize: bytes(left).byteLength,
      entry: { etag, size: bytes(right).byteLength }
    };
    const baseline = new Map();
    const counts = await applyPlan([row], local, cloud, baseline, () => {});
    assert.equal(local.content.get(path).byteLength, bytes(left).byteLength);
    assert.deepEqual(new Uint8Array(local.content.get(path)), new Uint8Array(bytes(left)));
    assert.deepEqual(new Uint8Array(cloud.data.get(path).bytes), new Uint8Array(bytes(right)));
    if (left === right) {
      assert.equal(counts.verify, 1);
      assert.equal(baseline.get(path).hash, hash);
    } else {
      assert.equal(counts.conflict, 1);
      assert.equal(baseline.has(path), false);
    }
  }), 12);
});

test(`property seed ${SEED}: a missing listing is not deletion unless the OSS marker and prior bytes verify`, async () => {
  await checkAsync(fc.asyncProperty(notePath, fc.string({ minLength: 1, maxLength: 12 }), fc.boolean(), fc.boolean(),
    async (path, body, deleted, samePrevious) => {
      const local = device({ [path]: body });
      local.stamp = async () => 'stamp';
      local.trash = async () => { throw Error('plan must not trash'); };
      const hash = await sha256(bytes(body));
      const previousBytes = samePrevious ? bytes(body) : bytes(body + '!');
      const remote = {
        oss: true,
        encrypted: true,
        list: async () => new Map(),
        ossVersions: async () => deleted
          ? [{ deleted: true, id: 'marker-1' }, { id: 'prev-1', etag: '"p"', size: previousBytes.byteLength, deleted: false }]
          : [{ deleted: false, id: 'live-1', etag: '"p"', size: bytes(body).byteLength }],
        readVersion: async () => previousBytes
      };
      const baseline = new Map([[path, { hash, etag: null, pendingDelete: true }]]);
      const rows = await planSync(local, remote, baseline, () => {}, undefined, { manual: true });
      const row = rows.find(item => item.path === path);
      if (deleted && samePrevious) {
        assert.equal(row.action, 'trashLocal');
        assert.equal(row.deletedVersion.id, 'prev-1');
      } else {
        assert.notEqual(row.action, 'trashLocal');
        assert.ok(local.content.has(path));
      }
    }), 12);
});

test(`property seed ${SEED}: concurrent edits stay conflicts and one-sided first copies stay directional`, async () => {
  await checkAsync(fc.asyncProperty(notePath, fc.string({ maxLength: 8 }), fc.string({ maxLength: 8 }), async (path, left, right) => {
    fc.pre(left !== right);
    const local = device({ [path]: left });
    const cloud = service();
    await cloud.put(path, bytes(right));
    const first = await planSync(local, cloud, new Map());
    assert.ok(['conflict', 'review'].includes(first[0].action));

    const onlyLocal = device({ [path]: left });
    const emptyCloud = service();
    assert.equal((await planSync(onlyLocal, emptyCloud, new Map()))[0].action, 'up');

    const emptyLocal = device();
    const onlyCloud = service();
    await onlyCloud.put(path, bytes(right));
    assert.equal((await planSync(emptyLocal, onlyCloud, new Map()))[0].action, 'down');
  }), 12);
});
