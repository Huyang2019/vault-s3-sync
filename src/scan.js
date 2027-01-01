import { isHistoryPath } from './history.js';

// Session-only. A missed vault event must not suppress checks indefinitely.
const refreshAfter = 10 * 60 * 1000;

export class ScanSession {
  constructor() {
    this.reset();
  }

  reset() {
    this.known = new Map();
    this.ignoredCloud = new Set();
    this.excluded = [];
    this.digestManifest = null;
    this.complete = false;
    this.started = 0;
    this.revision = (this.revision || 0) + 1;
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
    this.refreshNotes = this.key === key && this.started > 0 && now - this.started >= refreshAfter;
    if (this.key !== key || settings.forceDigests) this.noteOffset = 0;
    if (this.key !== key || settings.forceDigests || !this.started || now < this.started || this.refreshNotes) {
      this.reset();
      this.key = key;
      this.started = now;
    }
    return this.revision;
  }

  // Mobile storage can preserve all three stat fields after a silent edit.
  // Rotate through small notes only when the ordinary session cache expires.
  mobileRechecks(paths, files, limit, excluded) {
    if (!this.refreshNotes) return;
    let budget = 2 * 1024 * 1024;
    const notes = paths.filter(path => isHistoryPath(path) && files.get(path)?.size <= Math.min(limit, budget) && !excluded(path));
    const checks = new Set();
    if (this.noteOffset >= notes.length) this.noteOffset = 0;
    while (this.noteOffset < notes.length && checks.size < 64) {
      const path = notes[this.noteOffset];
      const size = files.get(path).size;
      if (size > budget) break;
      budget -= size;
      checks.add(path);
      this.noteOffset++;
    }
    return checks;
  }

  // Only reuse a settled pair. Pending removals, conflicts and one-sided
  // changes must always go through the ordinary planner.
  match(path, entry, base) {
    const known = this.known.get(path);
    if (!known || !entry || entry.etag !== known.row.entry.etag || entry.size !== known.row.entry.size ||
        entry.plain !== known.row.entry.plain || entry.digest !== known.row.entry.digest) return;
    const file = known.file;
    if (file && (file.ref.path !== path || file.ref.stat.size !== file.size ||
        file.ref.stat.mtime !== file.mtime || file.ref.stat.ctime !== file.ctime)) return;
    if (known.row.action === 'skip' || (base?.etag === entry.etag && base.hash === known.row.hash &&
        !base.pendingDelete && !base.pendingTrash && base.renamedTo === undefined)) return known;
  }

  // No local events and exactly the same remote listing. No vault enumeration,
  // path sorting, digest queries or per-file progress callbacks are needed.
  unchanged(cloud, baseline) {
    if (!this.complete || cloud.size !== this.known.size + this.ignoredCloud.size || baseline.size > cloud.size) return;
    const skipped = this.excluded.map(row => ({ ...row }));
    for (const [path, entry] of cloud) {
      if (this.ignoredCloud.has(path)) continue;
      const known = this.match(path, entry, baseline.get(path));
      if (!known) return;
      if (known.row.action === 'skip') skipped.push({ ...known.row });
    }
    return skipped;
  }

  reuse(path, file, entry, base) {
    const known = this.match(path, entry, base);
    if (!known) return;
    if (!file && !known.file) return known.row;
    if (file && known.file && file.ref === known.file.ref) return known.row;
  }

  finish(revision, rows, files, cloud) {
    // Events arriving during an await have already invalidated the old entry.
    if (revision !== this.revision) return;
    const known = new Map(), excluded = [];
    for (const row of rows) {
      const file = files.get(row.path);
      if (row.action === 'same' && row.stamp && file?.ref && Number.isFinite(file.mtime) &&
          file.mtime > 0 && Number.isFinite(file.ctime) && row.localSize === row.entry.size) {
        known.set(row.path, { file, row: { ...row, verifiedByOssCrc64: false } });
      } else if (row.action === 'skip' && !file && row.blocked?.down) {
        known.set(row.path, { row: { ...row } });
      } else if (row.action === 'excluded') {
        excluded.push({ ...row });
      }
    }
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
