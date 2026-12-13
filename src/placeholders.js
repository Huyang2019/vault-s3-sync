import { destination } from './s3.js';
import { MIB, pathIssue } from './sync.js';

const key = 'vault-s3-sync-cloud-only-v1';

// A per-vault display cache, never a Vault file or a sync baseline.
export class CloudPlaceholders {
  constructor(plugin, open) {
    this.plugin = plugin;
    this.open = open;
    this.files = [];
    this.paths = new Set();
    this.groups = new Map();
    this.observers = new Map();
    this.blocks = new Map();
  }

  restore() {
    const { app, settings, excluded, local } = this.plugin;
    let files = [];
    try {
      const saved = app.loadLocalStorage(key);
      if (saved?.scope === destination(settings).scope && Array.isArray(saved.files)) {
        files = saved.files.filter(file => typeof file?.path === 'string' && Number.isSafeInteger(file.size) &&
          file.size > settings.downloadLimitMiB * MIB && !pathIssue(file.path, local.configDir) &&
          !excluded(file.path) && local.normal(file.path) === file.path);
      }
    } catch { /* No usable cache or sync target yet. */ }
    this.group(files);
    this.schedule();
  }

  update(rows, scope) {
    const files = rows.filter(row => row.action === 'skip' && row.blocked?.down && row.localSize === undefined)
      .map(row => ({ path: row.path, size: row.entry.size }));
    this.group(files);
    this.schedule();
    try { this.plugin.app.saveLocalStorage(key, { scope, files: this.files }); }
    catch { /* A full display cache must not interrupt sync. */ }
  }

  group(files) {
    const { vault } = this.plugin.app;
    this.groups.clear();
    this.paths.clear();
    this.files = [];
    for (const file of files) {
      if (vault.getAbstractFileByPath(file.path)) continue;
      // A directory containing only remote files may not exist on this device.
      let dir = file.path.substring(0, file.path.lastIndexOf('/'));
      while (dir && !vault.getAbstractFileByPath(dir)) dir = dir.substring(0, dir.lastIndexOf('/'));
      if (!this.groups.has(dir)) this.groups.set(dir, []);
      this.groups.get(dir).push(file);
      this.paths.add(file.path);
      this.files.push(file);
    }
  }

  schedule(regroup = false) {
    if (regroup) this.regroup = true;
    if (this.frame != null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.regroup) {
        this.regroup = false;
        this.group(this.files);
      }
      this.render();
    });
  }

  render() {
    // Leave Obsidian's virtual list and its file objects under Obsidian's control.
    const views = this.files.length ? this.plugin.app.workspace.getLeavesOfType('file-explorer') : [];
    const roots = new Set(views.map(leaf => leaf.view.containerEl));
    for (const [root, observer] of this.observers) {
      if (roots.has(root)) continue;
      observer.disconnect();
      this.observers.delete(root);
    }
    const visible = new Set();
    for (const root of roots) {
      if (!this.observers.has(root)) {
        const observer = new MutationObserver(() => this.schedule());
        observer.observe(root, { subtree: true, childList: true, attributeFilter: ['class', 'data-path'] });
        this.observers.set(root, observer);
      }
      const nav = root.querySelector('.nav-files-container');
      if (!nav) continue;
      const rootFiles = this.groups.get('');
      if (rootFiles) visible.add(this.attach(nav, '', rootFiles));
      for (const title of nav.querySelectorAll('.nav-folder:not(.is-collapsed) > .nav-folder-title[data-path]')) {
        const dir = title.dataset.path;
        const files = this.groups.get(dir);
        if (files) visible.add(this.attach(title, dir, files));
      }
    }
    for (const [anchor, block] of this.blocks) {
      if (visible.has(anchor)) continue;
      block.element.remove();
      this.blocks.delete(anchor);
    }
  }

  attach(anchor, dir, files) {
    const old = this.blocks.get(anchor);
    if (old?.files === files && old.element.parentElement === anchor.parentElement) return anchor;
    old?.element.remove();
    const element = anchor.ownerDocument.createElement('div');
    element.className = 'yunjian-cloud-only';
    element.style.paddingInlineStart = dir ? 'calc(var(--nav-item-children-padding-start, 6px) + 18px)' : '8px';
    const row = (name, label, items) => {
      const button = element.createEl('button', { cls: 'clickable-icon', attr: { type: 'button' } });
      Object.assign(button.style, { width: '100%', minHeight: '34px', justifyContent: 'flex-start',
        gap: '6px', color: 'var(--text-muted)', fontSize: 'var(--nav-item-size)', boxShadow: 'none' });
      button.createEl('span', { text: '☁', attr: { 'aria-hidden': 'true' } });
      const title = button.createEl('span', { text: name });
      Object.assign(title.style, { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' });
      const status = button.createEl('span', { text: label });
      Object.assign(status.style, { marginInlineStart: 'auto', flexShrink: '0', fontSize: 'var(--font-ui-smaller)' });
      button.onclick = event => { event.stopPropagation(); this.open(items); };
    };
    for (const file of files.slice(0, 3)) {
      row(dir ? file.path.slice(dir.length + 1) : file.path, '未同步', [file]);
    }
    if (files.length > 3) row('查看全部 ' + files.length + ' 个云端文件', '', files);
    if (dir) anchor.after(element);
    else anchor.before(element);
    this.blocks.set(anchor, { element, files });
    return anchor;
  }

  close() {
    if (this.frame != null) window.cancelAnimationFrame(this.frame);
    for (const observer of this.observers.values()) observer.disconnect();
    for (const { element } of this.blocks.values()) element.remove();
    this.observers.clear();
    this.blocks.clear();
  }
}
