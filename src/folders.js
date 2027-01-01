import { sha256 } from './s3.js';

const encoder = new TextEncoder();
const parent = path => path.substring(0, path.lastIndexOf('/'));

// Leaves are previously verified local/cloud pairs. Only content edits can
// use this tree. Structural changes require global move and collision checks.
export class FolderTree {
  constructor(known) {
    this.nodes = new Map();
    for (const [path, { file, row }] of known) {
      if (!file) continue;
      let child = path, hash = row.hash;
      while (child) {
        const dir = parent(child);
        let node = this.nodes.get(dir);
        if (!node) this.nodes.set(dir, node = { children: new Map() });
        node.children.set(child, hash);
        if (node.children.size > 1) break;
        child = dir;
        hash = null;
      }
    }
  }

  update(path, hash) {
    this.nodes.get(parent(path)).children.set(path, hash);
    for (let dir = parent(path); ; dir = parent(dir)) {
      this.nodes.get(dir).hash = null;
      if (!dir) break;
    }
  }

  async digest(dir, changes) {
    const node = this.nodes.get(dir);
    if (node.hash && !changes?.has(dir)) return node.hash;
    if (changes?.get(dir)) return changes.get(dir);
    const entries = [];
    for (const path of [...node.children.keys()].sort()) {
      const hash = node.children.get(path);
      entries.push(hash === null ? ['d', path, await this.digest(path, changes)] :
        ['f', path, changes?.get(path) ?? hash]);
    }
    const hash = await sha256(encoder.encode(JSON.stringify(entries)));
    if (changes) changes.set(dir, hash);
    else node.hash = hash;
    return hash;
  }

  async differences(edits) {
    const changes = new Map();
    for (const [path, digest] of edits) {
      changes.set(path, digest.hash);
      for (let dir = parent(path); !changes.has(dir); dir = parent(dir)) changes.set(dir, null);
    }
    const dirty = new Set();
    const visit = async dir => {
      if (await this.digest(dir) === await this.digest(dir, changes)) return;
      for (const [path, hash] of this.nodes.get(dir).children) {
        if (!changes.has(path)) continue;
        if (hash === null) await visit(path);
        else if (changes.get(path) !== hash) dirty.add(path);
      }
    };
    await visit('');
    return dirty;
  }
}
