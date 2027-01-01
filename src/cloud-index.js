import { sha256, PLUGIN_PREFIX } from './s3.js';
import { CONFIG_PREFIX } from './config-schema.js';

const prefix = '.vault-s3-sync/folder-index-v1/';
const maxBytes = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const bytes = value => encoder.encode(JSON.stringify(value));
const hash = value => sha256(bytes(value));
const parent = path => path.substring(0, path.lastIndexOf('/'));
const keyFor = remote => prefix + (remote.encrypted ? 'sealed' : 'plain');
const rawFor = remote => remote.encrypted ? remote.raw : remote;
const invalid = () => { throw Error('目录索引需要重新核对'); };

// Stable ordinals avoid storing plaintext names, even in the plain index.
// A different path set cannot verify against a patch for the old tree.
async function build(files, previous, changed) {
  const incremental = previous && changed && files.size === previous.files.size;
  const dirs = incremental ? new Map(previous.dirs) : new Map();
  function add(dir) {
    if (dirs.has(dir)) return dirs.get(dir);
    const node = { dir, paths: [], children: [] };
    dirs.set(dir, node);
    if (dir) add(parent(dir)).children.push(dir);
    return node;
  }
  let nodes;
  if (incremental) {
    nodes = previous.nodes.slice();
    for (const path of changed) {
      if (!previous.files.has(path) || !files.has(path)) invalid();
      let dir = parent(path);
      while (dirs.get(dir) === previous.dirs.get(dir)) {
        const copy = { ...dirs.get(dir) };
        dirs.set(dir, copy);
        nodes[copy.index] = copy;
        dir = parent(dir);
      }
    }
  } else {
    add('');
    for (const path of files.keys()) add(parent(path)).paths.push(path);
    nodes = [...dirs.keys()].sort().map((dir, index) => {
      const node = dirs.get(dir);
      node.index = index;
      node.paths.sort();
      node.children.sort();
      return node;
    });
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (incremental && node === previous.nodes[i]) continue;
    node.direct = await hash(node.paths.map(path => [path, files.get(path).etag, files.get(path).size]));
    node.root = await hash([node.dir, node.direct, node.children.map(child => dirs.get(child).root)]);
  }
  return { files, dirs, nodes, root: nodes[0].root };
}

// The root carries a bounded set of changed leaves. Missing generations,
// additions, moves and removals always fall back to an authoritative listing.
function encodeTree(tree, old) {
  let budget = 64;
  const patches = [];
  if (old) for (const [i, node] of tree.nodes.entries()) {
    if (old.dirs.get(node.dir)?.direct === node.direct) continue;
    for (const [j, path] of node.paths.entries()) {
      const item = tree.files.get(path), prior = old.files.get(path);
      if (prior?.etag === item.etag && prior.size === item.size) continue;
      if (--budget < 0) break;
      patches.push([i, j, item.etag, item.size]);
    }
    if (budget < 0) break;
  }
  return bytes({ v: 1, root: tree.root, nodes: tree.nodes.map(n => [n.root, n.direct]),
    from: old?.root, patches: budget < 0 ? [] : patches });
}

async function patchTree(remote, tree, doc) {
  if (doc.root === tree.root) return tree;
  if (doc.from !== tree.root || doc.nodes.length !== tree.nodes.length ||
      !Array.isArray(doc.patches) || !doc.patches.length || doc.patches.length > 64) invalid();
  const files = new Map(tree.files), changed = new Set();
  for (const [i, j, etag, size] of doc.patches) {
    if (!Number.isSafeInteger(i) || !Number.isSafeInteger(j) || !Number.isSafeInteger(size) || size < 0 ||
        typeof etag !== 'string' || !etag || /[\r\n]/.test(etag)) invalid();
    const path = tree.nodes[i]?.paths[j];
    if (!path || changed.has(path)) invalid();
    changed.add(path);
    files.set(path, { etag, size });
  }
  const next = await build(files, tree, changed);
  if (next.root !== doc.root || next.nodes.some((n, i) =>
      n.root !== doc.nodes[i][0] || n.direct !== doc.nodes[i][1])) invalid();
  // Never trust an index as evidence of a file's existence or version.
  for (const path of changed) await remote.assertVersion(path, files.get(path));
  return next;
}

async function readEntry(remote) {
  const key = keyFor(remote);
  return (await rawFor(remote).page(null, '1', key)).files.get(key);
}

export class CloudIndex {
  constructor(remote, scan) {
    this.remote = remote;
    this.raw = rawFor(remote);
    this.key = keyFor(remote);
    this.scan = scan;
  }

  async list(before, baseline, settings, active) {
    const { remote, raw, scan, key } = this;
    const saved = scan.cloudTree;
    const revision = scan.revision;
    const canReuse = saved && scan.complete && scan.edits.size <= 8 &&
      !scan.fullCheck && !settings.forceDigests && !(remote.encrypted && settings.configEntries);
    try {
      this.entry = await readEntry(remote);
      const entry = this.entry;
      if (entry && entry.size <= maxBytes) {
        if (saved?.entry.etag === entry.etag && saved.entry.size === entry.size) {
          this.doc = { v: 1, root: saved.tree.root };
        } else {
          const data = await raw.get(key, entry);
          this.doc = JSON.parse(decoder.decode(remote.encrypted ? await remote.openIndex(key, data) : data));
          if (this.doc?.pending && Math.abs(Date.now() - this.doc.at) < 120000) this.busy = true;
          if (this.doc?.v !== 1 || !/^[0-9a-f]{64}$/.test(this.doc.root) || !Array.isArray(this.doc.nodes) ||
              this.doc.nodes[0]?.[0] !== this.doc.root) invalid();
        }
        if (canReuse && revision === scan.revision) {
          if (!remote.encrypted) await raw.assertPlain();
          const tree = await patchTree(remote, saved.tree, this.doc);
          // A local edit must also detect a writer that bypassed the index.
          for (const path of scan.edits) {
            if (tree.files.get(path)?.etag !== saved.tree.files.get(path)?.etag) invalid();
            active();
            await remote.assertVersion(path, tree.files.get(path));
          }
          const extra = new Map();
          for (const [selected, prefix] of [[settings.pluginEntries, PLUGIN_PREFIX], [settings.configEntries, CONFIG_PREFIX]]) {
            if (selected) for (const [path, entry] of await remote.list(before, prefix)) {
              if (path.startsWith(prefix)) extra.set(path, entry);
            }
          }
          if (revision === scan.revision && scan.unchanged(saved.tree.files, baseline,
              (path, entry, file, row) => scan.edits.has(path) && file?.ref.path === path &&
                baseline.get(path)?.hash === row.hash && baseline.get(path)?.etag === entry.etag)) {
            this.fast = true;
            this.changed = new Set(scan.edits);
            if (remote.encrypted) {
              remote.fullListing = false;
              remote.files.clear();
            }
            // A cancelled preview must be able to replay the same patch.
            this.snapshot = { entry, tree };
            const files = new Map(tree.files);
            for (const [path, entry] of extra) files.set(path, entry);
            return files;
          }
        }
      }
    } catch {
      active();
      this.doc = null;
    }
    active();
    const files = await remote.list(before, '', scan);
    for (const path of files.keys()) {
      if (path.startsWith(prefix) || path === '.vault-s3-sync/probe-v1') files.delete(path);
    }
    return files;
  }

  // A read-only preview can warm the session without publishing anything.
  async remember(files) {
    if (this.fast || !this.doc || this.scan.cloudTree?.tree.root === this.doc.root) return;
    const tree = await build(new Map(files));
    if (tree.root === this.doc.root) this.scan.cloudTree = { tree, entry: this.entry };
  }

  async invalidate(active) {
    // With no published root there is no fast reader to invalidate.
    if (this.disabled || !this.entry) return;
    try {
      await this.raw.verifyWrites();
      active();
      const marker = bytes({ pending: crypto.randomUUID(), at: Date.now() });
      const body = this.remote.encrypted ? await this.remote.sealIndex(this.key, marker) : marker.buffer;
      const etag = await this.raw.put(this.key, body, this.entry);
      this.entry = { etag, size: body.byteLength };
      this.pending = true;
    } catch {
      active();
      this.disabled = true;
      this.scan.cloudTree = null;
      this.remote.digestWarning ||= '目录索引暂不可用，将回退到云端清单。';
    }
  }

  async publish(active) {
    const { remote, raw, scan, key } = this;
    if (this.disabled) {
      // A concurrent publisher won the conditional write. Do not publish
      // our older snapshot over it, invalidate its view after our writes.
      await invalidateRestore(remote, active);
      return;
    }
    if (this.busy || !this.files) return;
    if (this.fast && !this.pending) {
      scan.cloudTree = this.snapshot;
      return;
    }
    // A small flat vault fits in one listing and has no subtrees to skip.
    if (!this.entry && this.files.size <= 1000 &&
        ![...this.files.keys()].some(path => !path.startsWith('.') && path.includes('/'))) return;
    try {
      const old = this.snapshot?.tree ?? scan.cloudTree?.tree;
      const tree = await build(this.files, old, this.changed);
      if (!this.pending && this.doc?.root === tree.root) {
        scan.cloudTree = { tree, entry: this.entry };
        return;
      }
      const data = encodeTree(tree, old?.root === this.doc?.root ? old : null);
      if (data.length + 28 > maxBytes) invalid();
      const body = remote.encrypted ? await remote.sealIndex(key, data) : data.buffer;
      if (!this.pending) await raw.verifyWrites();
      active();
      const etag = await raw.put(key, body, this.entry);
      scan.cloudTree = { tree, entry: { etag, size: body.byteLength } };
    } catch {
      active();
      scan.cloudTree = null;
      remote.digestWarning ||= '目录索引未更新，下次将重新核对云端清单。';
    }
  }
}

export async function invalidateRestore(remote, active) {
  if (remote.mixed) return;
  const index = new CloudIndex(remote, {});
  try {
    index.entry = await readEntry(remote);
    if (index.entry) await index.invalidate(active);
  } catch { active(); }
}
