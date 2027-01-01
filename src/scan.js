import { CloudIndex } from './cloud-index.js';
import { FolderTree } from './folders.js';

// Keep the full check deadline across plugin restarts and cancelled previews.
const refreshAfter = 12 * 60 * 60 * 1000;

export class ScanSession {
  constructor() {
    this.reset();
  }

  reset() {
    this.known = new Map();
    this.edits = new Set();
    this.tree = null;
    this.ignoredCloud = new Set();
    this.excluded = [];
    this.digestManifest = null;
    this.decodedNames = null;
    this.cloudTree = null;
    this.complete = false;
    this.started = 0;
    this.revision = (this.revision || 0) + 1;
  }

  cloudIndex(remote) {
    return remote.mixed ? null : new CloudIndex(remote, this);
  }

  changed(path, oldPath, folder) {
    this.known.delete(path);
    if (oldPath) this.known.delete(oldPath);
    if (folder) {
      for (const name of this.known.keys()) {
        if (name.startsWith(path + '/') || (oldPath && name.startsWith(oldPath + '/'))) this.known.delete(name);
      }
    }
    this.complete = false;
    this.revision++;
  }

  begin(scope, settings, configDir) {
    const key = JSON.stringify([scope, configDir, settings.downloadLimitMiB, settings.uploadLimitMiB,
      settings.excludedFolders, settings.excludedExtensions]);
    const now = Date.now();
    const last = settings.lastFullCheck ?? (this.key === key ? this.started : 0);
    this.fullCheck = settings.forceDigests || (last > 0 && (now < last || now - last >= refreshAfter));
    if (this.key !== key || this.fullCheck || !this.started || now < this.started) {
      this.reset();
      this.key = key;
      this.started = now;
    }
    return this.revision;
  }

  // Only reuse a settled pair. Pending removals, conflicts and one-sided
  // changes must always go through the ordinary planner.
  match(path, entry, base) {
    const known = this.known.get(path);
    if (this.edits.has(path) || base?.pendingNote || !known || !entry || entry.etag !== known.row.entry.etag || entry.size !== known.row.entry.size ||
        entry.plain !== known.row.entry.plain || entry.digest !== known.row.entry.digest) return;
    const file = known.file;
    if (file && (file.ref.path !== path || file.ref.stat.size !== file.size ||
        file.ref.stat.mtime !== file.mtime || file.ref.stat.ctime !== file.ctime)) return;
    if (known.row.action === 'skip' || (base?.etag === entry.etag && base.hash === known.row.hash &&
        !base.pendingDelete && !base.pendingTrash && base.renamedTo === undefined)) return known;
  }

  // A content edit keeps the path set intact. Retain the verified snapshot
  // until the edit is resolved, including across cancelled previews.
  modified(ref) {
    if (!this.complete || this.known.get(ref.path)?.file?.ref !== ref) return this.changed(ref.path);
    this.edits.add(ref.path);
    this.revision++;
  }

  unchanged(cloud, baseline, collect) {
    if (!this.complete || cloud.size !== this.known.size + this.ignoredCloud.size || baseline.size > cloud.size) return;
    const skipped = this.excluded.map(row => ({ ...row }));
    for (const [path, entry] of cloud) {
      if (this.ignoredCloud.has(path)) continue;
      const known = this.known.get(path);
      if (!known) return;
      const { file, row } = known;
      if (this.match(path, entry, baseline.get(path))) {
        if (!file) skipped.push({ ...row });
        continue;
      }
      if (!collect?.(path, entry, file, row)) return;
    }
    return skipped;
  }

  async incremental(cloud, baseline, local, cache, limit, active, progress) {
    const revision = this.revision;
    const files = new Map(), edits = new Map();
    const skipped = this.unchanged(cloud, baseline, (path, entry, file, row) => {
      // Unknown versions, even of identical size, must go through planSync.
      const base = baseline.get(path);
      if (!file || !path.includes('/') || file.ref.path !== path || !base?.etag ||
          base.pendingNote || base.pendingDelete || base.pendingTrash ||
          base.renamedTo !== undefined || file.ref.stat.size > limit || row.blocked) return;
      const { size, mtime, ctime } = file.ref.stat;
      files.set(path, { ref: file.ref, size, mtime, ctime });
      cache.entries.set(path, { size: file.size, hash: row.hash, md5: row.md5, stamp: row.stamp });
      if (base.hash === row.hash && base.etag === row.entry.etag &&
          entry.etag === row.entry.etag && entry.size === row.entry.size &&
          entry.digest === row.entry.digest && entry.plain === row.entry.plain) edits.set(path, null);
      return true;
    });
    if (!skipped) return;
    const total = files.size;
    if (edits.size) {
      const tree = this.tree ??= new FolderTree(this.known);
      let done = 0;
      for (const path of edits.keys()) {
        active();
        if (progress) await progress.step({ stage: 'scan', done: done++, total: files.size, path,
          hits: cache.hits, reads: cache.reads });
        edits.set(path, await cache.get(local, path, files.get(path).size, { force: true }));
      }
      const dirty = await tree.differences(edits);
      if (revision !== this.revision) return;
      for (const [path, digest] of edits) {
        if (dirty.has(path) || !digest.stamp) continue;
        const known = this.known.get(path);
        known.file = files.get(path);
        known.row.stamp = digest.stamp;
        this.edits.delete(path);
        files.delete(path);
      }
    }
    return { files, skipped, edits, total };
  }

  reuse(path, file, entry, base) {
    const known = this.match(path, entry, base);
    if (!known) return;
    if (!file && !known.file) return known.row;
    if (file && known.file && file.ref === known.file.ref) return known.row;
  }

  finish(revision, rows, files, cloud, partial = false) {
    // Events arriving during an await have already invalidated the old entry.
    if (revision !== this.revision) return;
    const known = partial ? this.known : new Map(), excluded = [];
    for (const row of rows) {
      const file = files.get(row.path);
      if (row.action === 'same' && row.stamp && file?.ref && Number.isFinite(file.mtime) &&
          file.mtime > 0 && Number.isFinite(file.ctime) && row.localSize === row.entry.size) {
        if (partial) {
          this.edits.delete(row.path);
          if (known.get(row.path).row.hash !== row.hash) this.tree?.update(row.path, row.hash);
        }
        known.set(row.path, { file, row: { ...row, verifiedByOssCrc64: false } });
      } else if (!partial && row.action === 'skip' && !file && row.blocked?.down) {
        known.set(row.path, { row: { ...row } });
      } else if (row.action === 'excluded') {
        excluded.push({ ...row });
      }
    }
    if (partial) return;
    this.tree = null;
    this.edits.clear();
    this.known = known;
    this.complete = known.size + excluded.length === rows.length;
    this.excluded = excluded;
    this.ignoredCloud.clear();
    // Hidden paths have no plan row. Remember their names too so a newly
    // visible path with the same listing count still forces a fresh plan.
    if (this.complete && cloud.size !== known.size) {
      for (const path of cloud.keys()) if (!known.has(path)) this.ignoredCloud.add(path);
    }
  }
}
