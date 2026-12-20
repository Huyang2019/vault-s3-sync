import { isHistoryPath, isCanvas, canvasSummary } from './history.js';
import { mergedText } from './merge.js';
import { Notice, Modal, PluginSettingTab, Setting, setIcon } from 'obsidian';
import { MIB, fold, pathIssue, isDeleteBatch, needsVersionChoice, wantsRemoteDelete } from './sync.js';

const labels = { verify: '只核对内容', trashLocal: '移入废纸篓', merge: '合并', move: '云端移动', moveLocal: '本地移动', up: '上传', down: '下载', deleteRemote: '删除云端', conflict: '两端冲突', review: '待核对', missing: '单侧移除', skip: '跳过', excluded: '按规则排除' };
const options = { up: '采用本地', down: '采用云端' };
// Keep an operation and its count together when a narrow pane wraps.
const bindCounts = text => text.replace(/ (\d+)/g, '\u00a0$1');
const category = row => row.action === 'moveLocal' ? 'move' : row.action;

class SyncModal extends Modal {
  constructor(app) {
    super(app);
    this.modalEl.addClass('yj-modal');
  }
}

function icon(parent, name) {
  const el = parent.createEl('span', { cls: 'yj-icon', attr: { 'aria-hidden': 'true' } });
  setIcon(el, name);
  return el;
}

function decorate(setting, cls, glyph) {
  setting.settingEl.addClass(cls);
  if (glyph) setting.settingEl.prepend(icon(setting.settingEl, glyph));
  return setting;
}

class Preview extends SyncModal {
  constructor(app, rows, target, stats, deleteBatchLimit, resolve) {
    super(app);
    this.items = rows.filter(row => labels[row.action]);
    this.oldFiles = this.items.filter(row => row.action === 'deleteRemote');
    for (const row of this.oldFiles) row.choice = '';
    this.target = target;
    this.stats = stats;
    this.deleteBatch = isDeleteBatch(rows, deleteBatchLimit);
    this.resolve = resolve;
    this.category = '';
    this.query = '';
    this.filters = new Map();
    this.batchApproved = false;
  }
  onOpen() {
    this.setTitle(this.stats.pluginsOnly ? '插件同步预览' : '同步预览');
    this.contentEl.createEl('p', { cls: 'yj-target', text: this.target });
    this.summary = this.contentEl.createEl('p', { cls: 'yj-summary', attr: { 'aria-live': 'polite' } });
    this.filterNotice = this.contentEl.createDiv({ cls: 'yj-alert', attr: { 'aria-live': 'polite' } });
    this.deleteReview = new Setting(this.contentEl).setName('确认批量移除').addToggle(toggle => {
      this.batchToggle = toggle.setValue(false).onChange(approved => {
        this.batchApproved = approved;
        this.updateDeleteReview();
      });
    });
    const controls = new Setting(this.contentEl).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => {
        this.execute = b.setCta().onClick(() => { this.approved = true; this.close(); });
      });
    decorate(this.deleteReview, 'yj-review');
    this.actions = decorate(controls, 'yj-actions');
    const unchanged = this.stats.unchanged ? '跳过未变化文件 ' + this.stats.unchanged + ' 个，' : '';
    if (!this.stats.pluginsOnly) this.contentEl.createEl('p', { text: unchanged + '复用本地校验结果 ' + this.stats.hits + ' 个，本次读取 ' + this.stats.reads + ' 个文件。' });
    if (this.stats.digestMatches) this.contentEl.createEl('p', {
      text: `加密摘要核对一致，已免下载 ${this.stats.digestMatches} 个文件。`
    });
    if (this.stats.digestWarning) this.contentEl.createEl('p', { cls: 'yj-alert', text: this.stats.digestWarning });
    if (this.stats.plugins?.length) {
      this.contentEl.createEl('h3', { text: '插件同步' });
      this.contentEl.createEl('p', { text: '插件可执行代码。仅安装来源可信的版本。更新后请重启 Obsidian，新插件需手动启用。' });
      const plugins = this.stats.plugins;
      const refresh = [];
      if (plugins.length > 1) {
        const bulk = new Setting(this.contentEl).setName('批量选择插件操作')
          .setDesc('只调整下方插件，版本冲突请逐项选择。');
        bulk.controlEl.style.flexWrap = 'wrap';
        const choose = (label, action, rows) => {
          if (!rows.length) return;
          bulk.addButton(b => b.setButtonText(label + ' ' + rows.length).onClick(() => {
            for (const row of rows) row.choice = action;
            for (const update of refresh) update();
            this.updateDeleteReview();
          }));
        };
        choose('安装缺少的', 'down', plugins.filter(p => p.down && !p.localHash));
        choose('采用云端改动', 'down', plugins.filter(p => p.down && p.cloudChanged));
        choose('上传本机改动', 'up', plugins.filter(p => p.choice === 'up'));
        choose('全部跳过', 'skip', plugins);
      }
      for (const row of plugins) {
        const item = new Setting(this.contentEl).setName(row.name ? row.name + ' · ' + row.id : row.id).setDesc(row.reason);
        item.settingEl.style.flexWrap = 'wrap';
        if (row.down && !row.localHash) {
          item.addButton(b => {
            const label = () => b.setButtonText(row.choice === 'down' ? '已选安装 · 取消' : '安装到本机');
            refresh.push(label);
            label().onClick(() => {
              row.choice = row.choice === 'down' ? 'skip' : 'down';
              label();
              this.updateDeleteReview();
            });
          });
        } else if (row.up || row.down) item.addDropdown(d => {
          d.addOption('skip', '跳过本次');
          if (row.up) d.addOption('up', row.entry ? '用本机版覆盖云端' : '上传到云端');
          if (row.down) d.addOption('down', '用云端版更新本机');
          refresh.push(() => d.setValue(row.choice));
          d.setValue(row.choice).onChange(value => { row.choice = value; this.updateDeleteReview(); });
        });
      }
    }
    if (this.stats.verifiedByOssCrc64) this.contentEl.createEl('p', {
      text: `OSS CRC-64 核对一致，${this.stats.verifiedByOssCrc64} 个文件已记入同步记录。`
    });
    const actions = new Map();
    for (const row of this.items) actions.set(category(row), (actions.get(category(row)) || 0) + 1);
    if (this.items.length) this.addFilters(actions);
    if (actions.has('conflict') || actions.has('review')) this.contentEl.createEl('p', { text: '冲突和待核对文件默认保留两端。选择可用版本后，另一份会存入库内的「云笺冲突副本」。' });
    if (actions.has('conflict') || actions.has('review')) {
      this.versionBulk = new Setting(this.contentEl).setName('批量选择版本');
      this.versionBulk.controlEl.style.flexWrap = 'wrap';
      for (const [choice, label] of [...Object.entries(options), ['', '保留两端']]) {
        this.versionBulk.addButton(b => b.setButtonText(label).onClick(() => {
          for (const row of this.filteredVersions) row.choice = choice;
          this.showPage();
          this.updateDeleteReview();
        }));
      }
    }
    if (this.oldFiles.length) {
      this.bulk = new Setting(this.contentEl).setName('批量调整');
      this.bulk.controlEl.style.flexWrap = 'wrap';
      for (const [choice, label] of [['', '删除云端'], ['skip', '跳过本次'], ['down', '恢复到本地']]) {
        this.bulk.addButton(b => b.setButtonText(label).onClick(() => {
          for (const row of this.filteredOld) row.choice = choice === 'down' && row.blocked?.down ? 'skip' : choice;
          this.batchApproved = false;
          this.batchToggle.setValue(false);
          this.showPage();
          this.updateDeleteReview();
        }));
      }
    }
    if (actions.has('missing')) this.contentEl.createEl('p', { text: '「单侧移除」默认保留现状。你可以逐项恢复。' });
    this.list = this.contentEl.createDiv({ cls: 'vault-s3-plan' });
    this.filterRows();
  }
  addFilters(actions) {
    const bar = this.contentEl.createDiv({ cls: 'yj-filters', attr: { role: 'group', 'aria-label': '按操作筛选' } });
    for (const key of ['', 'merge', 'conflict', 'review', 'deleteRemote', 'trashLocal', 'missing', 'move', 'up', 'down', 'skip', 'excluded']) {
      const count = key ? actions.get(key) : this.items.length;
      if (!count) continue;
      const name = key === 'move' ? '移动' : labels[key] || '全部';
      const button = bar.createEl('button', { text: name + ' ' + count, attr: { type: 'button' } });
      this.filters.set(key, button);
      button.onclick = () => { this.category = key; this.filterRows(); };
    }
    this.search = new Setting(this.contentEl).setName('搜索路径')
      .addText(t => {
        this.input = t.setPlaceholder('文件名、目录或原路径').onChange(value => {
          this.query = fold(value.trim());
          this.filterRows();
        });
      })
      .addButton(b => b.setButtonText('清空筛选').onClick(() => {
        this.input.setValue('');
        this.category = this.query = '';
        this.filterRows();
      }));
    decorate(this.search, 'yj-search');
  }
  filterRows() {
    this.page = 0;
    for (const [key, button] of this.filters) {
      button.classList.toggle('mod-cta', key === this.category);
      button.setAttribute('aria-pressed', String(key === this.category));
    }
    // Filter the original plan, keeping each selection on its original row.
    this.filtered = this.items.filter(row => (!this.category || category(row) === this.category) &&
      (!this.query || fold(row.path).includes(this.query) || (row.source && fold(row.source).includes(this.query))));
    this.filteredOld = this.filtered.filter(row => row.action === 'deleteRemote');
    this.search?.setDesc(`匹配 ${this.filtered.length} / ${this.items.length} 项`);
    if (this.versionBulk) {
      this.filteredVersions = this.filtered.filter(row => needsVersionChoice(row.action) && !row.blocked?.up && !row.blocked?.down);
      const count = this.filteredVersions.length;
      this.versionBulk.settingEl.style.display = count ? '' : 'none';
      this.versionBulk.setDesc(`将替换当前筛选结果所有页中 ${count} 个待核对或冲突文件的选择。执行同步后生效。`);
    }
    if (this.bulk) {
      this.bulk.settingEl.style.display = this.filteredOld.length ? '' : 'none';
      this.bulk.setDesc(`仅调整当前筛选结果所有页的 ${this.filteredOld.length} 个云端旧文件。`);
    }
    this.showPage();
    this.updateDeleteReview();
  }
  updateDeleteReview() {
    let selected = 0;
    const counts = new Map();
    for (const row of this.items) {
      if (wantsRemoteDelete(row)) { selected++; continue; }
      const action = row.choice || row.action;
      counts.set(action, (counts.get(action) || 0) + 1);
    }
    const moves = counts.get('move') || 0;
    const trash = counts.get('trashLocal') || 0;
    const affected = selected + moves + trash;
    const pending = this.deleteBatch && affected > 0 && !this.batchApproved;
    let hidden = affected;
    if (this.filtered.length === this.items.length) hidden = 0;
    else if (affected) {
      for (const row of this.filtered) {
        if (['deleteRemote', 'move', 'trashLocal'].includes(row.choice || row.action)) hidden--;
      }
    }
    this.filterNotice.setText(this.filtered.length === this.items.length ? '' :
      '筛选仅用于查看，同步将按完整清单执行。' + (hidden ? `筛选外另有 ${hidden} 项已选移除或云端移动。` : ''));
    const summary = [...counts].map(([key, n]) => (pending && (key === 'move' || key === 'trashLocal') ? '待确认' : '') + labels[key] + ' ' + n);
    const plugins = this.stats.plugins || [];
    for (const action of ['up', 'down', 'skip']) {
      const count = plugins.filter(p => p.choice === action).length;
      if (count) summary.push('插件' + labels[action] + ' ' + count);
    }
    if (pending && selected) summary.push(`待确认删除 ${selected} · 本次删除 0`);
    else if (selected) summary.push(`删除云端 ${selected}`);
    this.summary.setText(bindCounts(summary.join(' · ')) || (this.stats.pluginsOnly ? '所选插件已一致。' : '两端文件内容一致。'));
    this.deleteReview.settingEl.style.display = this.deleteBatch && affected ? '' : 'none';
    this.deleteReview.setDesc(`已选 ${affected} 项。${trash ? '本地移入废纸篓 ' + trash + ' 项，' : ''}删除 ${selected} 项，云端移动 ${moves} 项（将移除旧路径）。` +
      (pending ? '开启后才会执行这些操作。' : ''));
    let label = counts.has('verify') || counts.has('merge') || counts.has('up') || counts.has('down') || counts.has('moveLocal') ? '执行同步' : '确认完成';
    if (pending && trash) label = '跳过移除并同步其他项';
    else if (pending) label = moves ? '跳过云端移除并同步其他项' : '仅同步其他文件（不删除）';
    else if (trash) label = selected || moves ? '同步并移除 ' + affected + ' 项' : '同步并移入废纸篓 ' + trash + ' 项';
    else if (moves) label = `同步并移除 ${affected} 个云端旧路径`;
    else if (selected) label = `同步并删除云端 ${selected} 项`;
    if (plugins.some(p => p.choice !== 'skip') && label === '确认完成') label = '执行同步';
    if (plugins.some(p => p.choice === 'down') && (this.stats.pluginsOnly || label === '执行同步')) {
      label = plugins.some(p => p.choice === 'down' && !p.localHash) ? '确认安装并同步' : '确认更新并同步';
    }
    this.actions.setName(hidden && !pending ? '含筛选外的 ' + hidden + ' 项移除或移动' : '');
    this.execute.setButtonText(label);
    this.execute.buttonEl.classList.toggle('yj-destructive', Boolean(affected && !pending));
  }
  showPage() {
    this.list.empty();
    const size = 40;
    if (this.items.length && !this.filtered.length) this.list.createEl('p', { text: '无匹配文件。请调整分类或搜索词。' });
    for (const row of this.filtered.slice(this.page * size, (this.page + 1) * size)) {
      const choosingVersion = needsVersionChoice(row.action);
      const blockedOption = row.action === 'deleteRemote' ? row.blocked?.down : '';
      const origin = row.source && !row.reason?.includes(row.source) ? '原位置 ' + row.source : '';
      const description = [origin, row.reason, blockedOption].filter(Boolean).join(' · ');
      const setting = new Setting(this.list).setName(row.path);
      if (description) setting.setDesc(description);
      const badge = setting.settingEl.createEl('span', { cls: 'yj-badge' });
      setting.settingEl.prepend(badge);
      const updateBadge = () => {
        const action = row.choice || row.action;
        badge.setText(labels[action]);
        badge.setAttribute('data-action', action);
      };
      updateBadge();
      if (row.action === 'merge') {
        setting.controlEl.style.flexWrap = 'wrap';
        setting.addButton(b => b.setButtonText(row.plan.conflicts ? '逐处选择' : '查看合并').onClick(() => {
          this.child = new MergePage(this.app, row, () => {
            row.choice = '';
            if (row.plan.conflicts) row.reason = row.plan.conflicts + ' 处重叠，已按选择合并';
            this.showPage();
            this.updateDeleteReview();
          });
          this.child.open();
        })).addDropdown(d => d.addOption('', '合并').addOption('skip', '跳过本次')
          .setValue(row.choice || '').onChange(value => { row.choice = value; updateBadge(); this.updateDeleteReview(); }));
      }
      const moving = category(row) === 'move';
      const removal = row.action === 'deleteRemote' || row.action === 'trashLocal';
      if (choosingVersion) {
        Object.assign(setting.settingEl.style, { flexWrap: 'wrap', overflowWrap: 'anywhere' });
        setting.controlEl.style.flexWrap = 'wrap';
      }
      if (moving || choosingVersion || row.action === 'missing' || removal) setting.addDropdown(d => {
        if (moving || removal) d.addOption('', labels[row.action]).addOption('skip', '跳过本次');
        else if (choosingVersion) d.addOption('', '保留两端').addOption('skip', '跳过本次');
        else d.addOption('', '跳过');
        if (choosingVersion) {
          if (row.action === 'review' && row.hash && !row.blocked?.down) d.addOption('verify', '只核对内容（下载比对）');
          for (const [k, label] of Object.entries(options)) if (!row.blocked?.[k]) d.addOption(k, label);
        } else if (!moving && !row.folder) {
          if (!row.entry) d.addOption('up', '恢复到云端');
          else if (!row.blocked?.down) d.addOption('down', '恢复到本地');
        }
        d.setValue(row.choice || '').onChange(v => {
          row.choice = v;
          updateBadge();
          if (removal || row.action === 'move') {
            this.batchApproved = false;
            this.batchToggle.setValue(false);
          }
          this.updateDeleteReview();
        });
      });
    }
    if (this.filtered.length > size) {
      const pages = Math.ceil(this.filtered.length / size);
      new Setting(this.list).setName((this.page + 1) + ' / ' + pages)
        .addButton(b => b.setButtonText('上一页').setDisabled(!this.page).onClick(() => { this.page--; this.showPage(); this.list.scrollIntoView({ block: 'start' }); }))
        .addButton(b => b.setButtonText('下一页').setDisabled(this.page + 1 === pages).onClick(() => { this.page++; this.showPage(); this.list.scrollIntoView({ block: 'start' }); }));
    }
  }
  onClose() {
    this.child?.close();
    this.contentEl.empty();
    this.resolve(this.approved ? { batchApproved: this.batchApproved } : null);
  }
}

function showLimits(app, plugin) {
  plugin.openLimits = true;
  app.setting.open();
  app.setting.openTabById(plugin.manifest.id);
}

export function preview(app, rows, target, plugin, stats) {
  return new Promise(resolve => {
    plugin.dialog = new Preview(app, rows, target, stats, plugin.settings.deleteBatchLimit,
      value => {
        plugin.dialog = null;
        resolve(value);
      });
    plugin.dialog.open();
  });
}

export function confirmSwitch(plugin, { raw, encrypt, pending, source, skipped = new Set() }) {
  return new Promise(resolve => {
    plugin.dialog = new class extends SyncModal {
      onOpen() {
        this.setTitle((pending ? '继续切换为' : '切换为') + (encrypt ? '端到端加密' : '明文同步'));
        const el = this.contentEl;
        const items = [...source].filter(([path]) => !skipped.has(path));
        const size = items.reduce((sum, [, item]) => sum + item.size, 0);
        el.createEl('p', { text: raw.root + '/' + raw.prefix });
        el.createEl('p', { text: `待处理 ${items.length} 个云端文件，共 ${(size / MIB).toFixed(2)} MiB。包含仅在云端的文件、按本机规则排除的文件和插件包。` });
        if (skipped.size) el.createEl('p', { text: '自动跳过 ' + skipped.size + ' 个超限文件。' +
          (encrypt ? '这些文件的路径和内容仍以明文保存在云端。' : '这些文件仍为密文，再次开启加密时需使用原密码。') });
        if (!encrypt) el.createEl('p', { text: '关闭加密后，存储服务可读取文件路径、正文、附件和插件包。' });
        el.createEl('p', { text: '请先备份并暂停其他设备同步。同名冲突会留到最后集中处理。每个目标文件回读校验一致后，才清理对应的云端原件。本地文件和云端历史版本保持不变。中断后请在本机继续。' });
        const list = el.createDiv();
        Object.assign(list.style, { maxHeight: '32vh', overflow: 'auto', overflowWrap: 'anywhere' });
        pagedList(list, [...source], (parent, [path, item]) => new Setting(parent).setName(path)
          .setDesc(item.size + ' B' + (skipped.has(path) ? ' · 超限，自动跳过' : '')));
        new Setting(el)
          .addButton(b => b.setButtonText('取消').onClick(() => this.close()))
          .addButton(b => b.setCta().setButtonText(encrypt ? '确认加密并清理明文' : '确认转为明文并清理密文')
            .onClick(() => { this.approved = true; this.close(); }));
      }
      onClose() {
        plugin.dialog = null;
        resolve(Boolean(this.approved));
      }
    }(plugin.app);
    plugin.dialog.open();
  });
}

class SwitchMerge extends SyncModal {
  constructor(app, path, versions, draft, apply) {
    super(app);
    Object.assign(this, { path, versions, draft, apply });
  }
  onOpen() {
    this.setTitle('手动合并');
    const el = this.contentEl;
    el.createEl('p', { cls: 'yj-target', text: this.path });
    const panes = el.createDiv();
    Object.assign(panes.style, { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 210px),1fr))', gap: '12px' });
    for (const [key, label] of [['plain', '明文版本'], ['encrypted', '加密版本']]) {
      const pane = panes.createDiv();
      pane.createEl('strong', { text: label });
      const preview = plainText(pane, this.versions[key] || '（空文件）');
      preview.style.maxHeight = '25vh';
      button(pane, '使用' + label + '起稿', () => { editor.value = this.versions[key]; });
    }
    el.createEl('p', { text: '编辑合并结果。确认处理时，原始两份都会备份到「云笺迁移备份」。' });
    const editor = el.createEl('textarea', { attr: { 'aria-label': '合并结果' } });
    editor.value = this.draft;
    Object.assign(editor.style, { width: '100%', minHeight: '22vh', resize: 'vertical' });
    new Setting(el).addButton(b => b.setButtonText('返回').onClick(() => this.close()))
      .addButton(b => b.setCta().setButtonText('使用合并结果').onClick(() => {
        this.apply(editor.value);
        this.close();
      }));
  }
}

const switchChoices = { skip: '暂时跳过', both: '保留两个版本', plain: '采用明文版本', encrypted: '采用加密版本' };
function switchOptions(dropdown) {
  for (const [value, label] of Object.entries(switchChoices)) dropdown.addOption(value, label);
  return dropdown;
}

class SwitchConflictPanel extends SyncModal {
  constructor(plugin, details, resolve) {
    super(plugin.app);
    this.plugin = plugin;
    this.details = details;
    this.resolve = resolve;
  }
  onOpen() {
    const { conflicts, encrypt, readNote } = this.details;
    this.setTitle('迁移冲突 · ' + conflicts.length + ' 项');
    const el = this.contentEl, choices = new Map(), drafts = new Map();
    const target = encrypt ? '加密' : '明文';
    el.createEl('p', { text: '无冲突文件已处理。保留两个版本时，' + target + '版沿用原名，另一份在原目录另存。采用单一版本或手动合并时，原件会按需存入「云笺迁移备份」。插件包副本也放入该目录。所有副本均按' + target + '模式保存。' });
    const summary = new Setting(el);
    let confirm, query = '', matches, batch = 'both';
    const refresh = () => {
      summary.setName('已选 ' + choices.size + ' 项 · 暂时跳过 ' + (conflicts.length - choices.size) + ' 项');
      confirm.setDisabled(!choices.size);
    };
    summary.setDesc('关闭面板会保留断点。全部处理后才完成切换。')
      .addButton(b => b.setButtonText('稍后处理').onClick(() => this.close()))
      .addButton(b => {
        confirm = b.setCta().setButtonText('确认处理所选项').onClick(() => {
          this.result = choices;
          this.close();
        });
      });
    const search = decorate(new Setting(el), 'yj-search').setName('筛选冲突').addText(t => t.setPlaceholder('文件名或路径').onChange(value => {
      query = fold(value.trim());
      show();
    }));
    const choose = (row, choice) => {
      if (choice === 'skip') choices.delete(row.path);
      else if (choice === 'merge') choices.set(row.path, { choice, text: drafts.get(row.path) });
      else choices.set(row.path, { choice });
    };
    const controls = new Setting(el).setName('批量处理')
      .addDropdown(d => switchOptions(d).setValue(batch).onChange(value => { batch = value; }))
      .addButton(b => b.setButtonText('应用到匹配项').onClick(() => {
        for (const row of matches) {
          if (!row.blocked && choices.get(row.path)?.choice !== 'merge') choose(row, batch);
        }
        show();
      }));
    for (const setting of [summary, controls]) setting.controlEl.style.flexWrap = 'wrap';
    const results = el.createDiv();
    const show = () => {
      results.empty();
      matches = conflicts.filter(row => fold(row.path).includes(query));
      search.setDesc('匹配 ' + matches.length + ' / ' + conflicts.length + ' 项。批量操作覆盖全部匹配页，跳过手动合并和超限项。');
      pagedList(results, matches, (list, row) => {
        const { path, plainSize, encryptedSize } = row;
        const item = new Setting(list).setName(path).setDesc('明文 ' + plainSize + ' B · 加密版原文 ' + encryptedSize + ' B' +
          (row.blocked ? ' · 超限，自动跳过' : ''));
        if (row.blocked) return;
        item.controlEl.style.flexWrap = 'wrap';
        let menu;
        item.addDropdown(d => {
          menu = switchOptions(d);
          const selected = choices.get(path)?.choice || 'skip';
          if (drafts.has(path)) d.addOption('merge', '使用合并结果');
          d.setValue(selected).onChange(choice => {
            choose(row, choice);
            refresh();
          });
        });
        if (row.canMerge) item.addButton(b => b.setButtonText('手动合并').onClick(async () => {
          if (this.loading) return;
          this.loading = true;
          b.setDisabled(true);
          try {
            const versions = await readNote(row);
            if (this.closed) return;
            const draft = drafts.get(path) ?? (encrypt ? versions.encrypted : versions.plain);
            this.child = new SwitchMerge(this.plugin.app, path, versions, draft, text => {
              if (!drafts.has(path)) menu.addOption('merge', '使用合并结果');
              drafts.set(path, text);
              choose(row, 'merge');
              menu.setValue('merge');
              refresh();
            });
            this.child.open();
          } catch (error) { new Notice('无法读取两个版本 · ' + error.message); }
          finally { this.loading = false; b.setDisabled(false); }
        }));
      });
      refresh();
    };
    show();
  }
  onClose() {
    this.closed = true;
    this.child?.close();
    this.plugin.dialog = null;
    this.resolve(this.result);
  }
}

export function resolveSwitchConflicts(plugin, details) {
  return new Promise(resolve => {
    plugin.dialog = new SwitchConflictPanel(plugin, details, resolve);
    plugin.dialog.open();
  });
}

export class PluginPicker extends SyncModal {
  constructor(plugin, selection, catalog, save) {
    super(plugin.app);
    this.selection = selection;
    this.catalog = catalog;
    this.save = save;
    this.plugin = plugin;
  }
  onOpen() {
    this.setTitle('插件同步');
    const root = this.contentEl;
    const ids = new Set(this.selection.ids);
    let enabled = this.selection.enabled;
    const master = new Setting(root).setName('启用插件同步').addToggle(t => {
      this.toggle = t.setValue(enabled).onChange(value => { enabled = value; refresh(); });
    });
    root.createEl('p', { text: '只同步程序和样式，保留本机设置和启用状态。预览会保存选择，安装前需确认。自动同步不处理插件。' });
    const actions = new Setting(root).addButton(b => b.setButtonText('保存选择').onClick(() => submit(false)))
      .addButton(b => { this.preview = b.setCta().setButtonText('只预览所选插件').onClick(() => submit(true)); });
    decorate(actions, 'yj-actions');
    const refresh = () => {
      master.setDesc((enabled ? '已开启' : '已关闭') + ' · 本机已选 ' + ids.size + ' 个' +
        ' · 云端 ' + this.catalog.cloudCount + ' 个 · 远端目录 ' + this.catalog.prefix);
      this.preview.setDisabled(!enabled || !ids.size);
    };
    const submit = preview => {
      try {
        this.save({ enabled, ids: [...ids] });
        this.close();
        if (preview) {
          this.plugin.app.setting?.close();
          this.plugin.run(true, true);
        }
      } catch (error) { new Notice(error.message); }
    };
    refresh();
    const { items, warning } = this.catalog;
    if (warning) root.createEl('p', { text: warning });
    if (!items.length) return;
    const search = new Setting(root).setName('查找插件');
    const results = root.createDiv();
    let query = '', filter = 'all', matches = [];
    const selectable = item => !item.blocked && Boolean(item.cloud || item.version);
    const change = (entries, checked) => {
      for (const item of entries) {
        if (checked) {
          if (!selectable(item)) continue;
          ids.add(item.id);
          enabled = true;
        } else ids.delete(item.id);
      }
      this.toggle.setValue(enabled);
      refresh();
    };
    const show = () => {
      results.empty();
      matches = items.filter(item => {
        if (!fold(item.id + ' ' + (item.name || '')).includes(query)) return false;
        if (filter === 'install') return item.cloud && !item.version && !item.blocked;
        if (filter === 'upload') return item.version && !item.cloud && !item.blocked;
        if (filter === 'different') return item.version && item.cloudVersion && item.version !== item.cloudVersion;
        if (filter === 'selected') return ids.has(item.id);
        return true;
      });
      search.setDesc('匹配 ' + matches.length + ' / ' + items.length + ' 个 · 批量勾选作用于全部匹配页');
      if (!matches.length) results.createEl('p', { text: '没有匹配的插件。' });
      pagedList(results, matches, (list, item) => {
        const status = [item.cloud && !item.version && '本机未安装', item.name && item.id, item.version && '本机 ' + item.version,
          item.cloud && (item.cloudVersion ? '云端 ' + item.cloudVersion : '云端已有'),
          item.blocked || (item.desktop && '仅桌面端')].filter(Boolean).join(' · ') || '未找到，可取消选择';
        new Setting(list).setName(item.name || item.id).setDesc(status).addToggle(t => {
          t.setDisabled(!selectable(item) && !ids.has(item.id)).setValue(ids.has(item.id)).onChange(checked => {
            change([item], checked);
            if (filter === 'selected' || !selectable(item)) show();
          });
        });
      });
    };
    const batch = checked => {
      change(matches, checked);
      show();
    };
    decorate(search, 'yj-search');
    search.addText(t => t.setPlaceholder('插件名称或 ID').onChange(value => { query = fold(value.trim()); show(); }))
      .addDropdown(d => d.addOption('all', '全部插件').addOption('install', '可安装')
        .addOption('upload', '仅本机').addOption('different', '版本不同').addOption('selected', '已勾选')
        .setValue(filter).onChange(value => { filter = value; show(); }))
      .addButton(b => b.setButtonText('全选匹配项').onClick(() => batch(true)))
      .addButton(b => b.setButtonText('取消勾选').onClick(() => batch(false)));
    show();
  }
  onClose() {
    if (this.plugin.browserPage === this) this.plugin.browserPage = null;
    this.contentEl.empty();
  }
}

export class SyncSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  hide() { this.legacyCheck = this.page = null; }
  display() {
    const { plugin, containerEl } = this;
    containerEl.empty();
    const el = this.page = containerEl.createDiv({ cls: 'yj-settings' });
    const draft = { ...plugin.settings };
    const secrets = plugin.secrets();
    let savedSecrets = { ...secrets };
    let optionNotice;
    const autoSave = (control, key, initial, parse = value => value) => {
      let saved = initial;
      control.setValue(initial).onChange(value => {
        if (value === saved) return;
        const next = parse(value);
        optionNotice?.hide();
        try {
          plugin.saveOption(key, next);
        } catch (error) {
          control.setValue(saved);
          optionNotice = new Notice('未能自动保存 · ' + error.message);
          return;
        }
        draft[key] = next;
        saved = value;
        if (key === 'pathStyle') { clearPasswords(); refreshLock(); edited(true); }
        refresh();
        optionNotice = new Notice('此项已自动保存。', 1800);
      });
    };
    const overview = decorate(new Setting(el).setName('云笺'), 'yj-overview', 'cloud');
    const target = overview.descEl.createEl('span', { cls: 'yj-target' });
    const syncStatus = overview.descEl.createEl('span', { cls: 'yj-status' });
    overview.addButton(b => b.setCta().setButtonText('保存并预览').onClick(() => save(b, true)));
    const previewFeedback = el.createDiv({ cls: 'yj-feedback', attr: { 'aria-live': 'polite' } });
    const history = decorate(new Setting(el), 'yj-shortcuts');
    for (const [label, glyph, action] of [
      ['同步历史记录', 'history', () => plugin.showActivity()],
      ['历史版本恢复', 'file-clock', () => plugin.pickHistory()],
      ['云端回收站', 'trash-2', () => plugin.recycleBin()]
    ]) {
      history.addButton(b => {
        b.setButtonText(label).onClick(action);
        b.buttonEl.prepend(icon(b.buttonEl, glyph));
      });
    }
    let pending = plugin.pendingSwitch?.(), modeToggle, switchButton;
    const encryption = { enabled: pending?.encrypt ?? Boolean(draft.encryptionId), password: '', confirmation: '' };
    const lock = new Setting(el).setName('端到端加密').addToggle(t => {
      modeToggle = t;
      t.setValue(encryption.enabled).onChange(value => {
        encryption.enabled = value;
        if (!value) clearPasswords();
        refreshLock();
        edited();
      });
    });
    decorate(lock, 'yj-lock', 'lock-keyhole');
    let unlocking = false, unlockButton;
    lock.addButton(b => {
      unlockButton = b;
      b.onClick(() => {
        if (unlocking) clearPasswords();
        else unlocking = true;
        refreshLock();
        edited();
      });
    });
    const targetChanged = () => ['bucket', 'endpoint', 'region', 'prefix', 'pathStyle'].some(k => draft[k] !== plugin.settings[k]);
    const keyFields = el.createDiv({ cls: 'yj-keys' });
    const passwords = [];
    const password = (name, key, hint) => new Setting(keyFields).setName(name).setDesc(hint).addText(t => {
      Object.assign(t.inputEl, { type: 'password', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
      passwords.push(t);
      t.onChange(value => { encryption[key] = value; edited(); });
    });
    password('加密密码', 'password', '新密码至少 12 个字符，请另行保管。其他设备输入同一密码。');
    const repeat = password('确认密码', 'confirmation', '仅新建时必填。密码无法找回，本机通过 Obsidian 密钥存储记住解锁密钥。');
    const migration = new Setting(el).addButton(b => {
      switchButton = b;
      b.onClick(() => save(b, false, !pending));
    });
    const migrationFeedback = el.createDiv({ cls: 'yj-feedback', attr: { 'aria-live': 'polite' } });
    decorate(migration, 'yj-review');
    const clearPasswords = () => {
      unlocking = false;
      encryption.password = encryption.confirmation = '';
      for (const field of passwords) field.setValue('');
    };
    let hasLegacy = false;
    const refreshMigration = () => {
      const show = pending || (hasLegacy && encryption.enabled && !targetChanged());
      migration.settingEl.style.display = show ? '' : 'none';
    };
    const checkMigration = async () => {
      const check = this.legacyCheck = {};
      hasLegacy = false;
      refreshMigration();
      if (pending || !plugin.settings.encryptionId || !plugin.hasLegacyPlaintext) return;
      const active = () => this.legacyCheck === check;
      try {
        const found = await plugin.hasLegacyPlaintext(active);
        if (!active()) return;
        hasLegacy = found;
        refreshMigration();
      } catch {
        if (active()) migrationFeedback.setText('未能检查云端遗留明文，重新打开设置可重试。');
      }
    };
    const refreshLock = () => {
      const saved = Boolean(plugin.settings.encryptionId);
      pending = plugin.pendingSwitch?.(draft);
      if (pending) {
        encryption.enabled = pending.encrypt;
        modeToggle.setValue(pending.encrypt);
      }
      modeToggle.setDisabled(Boolean(pending));
      const setupKey = encryption.enabled && !pending && (!saved || targetChanged());
      unlockButton.buttonEl.style.display = !setupKey && ((saved && encryption.enabled) || pending) ? '' : 'none';
      unlockButton.setButtonText(unlocking ? '取消解锁' : '重新解锁');
      keyFields.style.display = setupKey || unlocking ? '' : 'none';
      repeat.settingEl.style.display = setupKey ? '' : 'none';
      refreshMigration();
      migration.setName(pending?.remaining ? '迁移冲突待处理' : pending ? '切换未完成' : '旧明文文件');
      switchButton.setButtonText(pending ? '继续切换' : '迁移遗留明文');
      lock.setDesc(pending ? '常规同步已暂停。请在本机继续切换为' + (pending.encrypt ? '端到端加密' : '明文同步') + '，已完成的文件无需重传。' :
        encryption.enabled ? (!setupKey ?
        (unlocking ? '填写原加密密码后保存。' : '已开启，新增同步文件将加密。') :
        '填写密码并保存，可在当前目录加密文件名、笔记、附件和插件包。已有明文时会先显示迁移清单。') :
        (saved ? '保存并确认后，当前目录将转为明文同步。' : '未开启。开启后请填写密码并保存。'));
    };
    refreshLock();
    checkMigration();
    let quickPreview;
    const dirty = () => encryption.enabled !== Boolean(plugin.settings.encryptionId) ||
      Boolean(encryption.password || encryption.confirmation) ||
      Object.keys(draft).some(k => draft[k] !== plugin.settings[k]) ||
      Object.keys(secrets).some(k => secrets[k] !== savedSecrets[k]);
    const closeForPreview = () => {
      if (this.page === el && !dirty()) this.app.setting?.close();
    };
    const packages = new Setting(el).setName('插件同步')
      .addButton(b => b.setButtonText('选择插件').onClick(() => {
        if (pending || dirty()) return new Notice(pending ? '请先完成加密模式切换。' : '请先点顶部的「保存并预览」。');
        plugin.pickPlugins(refreshPlugins);
      }))
      .addButton(b => {
        quickPreview = b.setButtonText('同步已选插件').onClick(async () => {
          if (pending || dirty()) return new Notice(pending ? '请先完成加密模式切换。' : '请先点顶部的「保存并预览」。');
          b.setDisabled(true).setButtonText('正在检查…');
          try {
            await plugin.run(true, true, closeForPreview);
          } finally {
            b.setButtonText('同步已选插件');
            if (this.page === el) refreshPlugins();
          }
        });
      });
    decorate(packages, 'yj-packages', 'blocks');
    const refreshPlugins = () => {
      const selection = plugin.pluginSelection?.();
      quickPreview.setDisabled(!selection?.enabled || !selection.ids.length);
      packages.setDesc(selection?.enabled ? '手动同步时预览 ' + selection.ids.length + ' 个插件。' :
        '已关闭。选择插件后可手动同步。');
    };
    refreshPlugins();

    const limitsRequested = Boolean(plugin.openLimits);
    plugin.openLimits = false;
    const setup = !draft.bucket || !secrets.accessKeyId || !secrets.secretAccessKey;
    const summaries = [];
    const section = (name, glyph, describe, open = false) => {
      const group = el.createEl('details', { cls: 'yj-group' });
      group.open = open;
      const heading = group.createEl('summary');
      icon(heading, glyph);
      const copy = heading.createDiv();
      copy.createEl('strong', { text: name });
      const status = copy.createEl('span');
      icon(heading, 'chevron-right');
      summaries.push(() => status.setText(describe(plugin.settings)));
      return group;
    };
    const refresh = () => {
      const { bucket, prefix } = plugin.settings;
      const configured = bucket && savedSecrets.accessKeyId && savedSecrets.secretAccessKey;
      const path = prefix === '/' ? bucket + ' /' : [bucket, prefix].filter(Boolean).join(' / ');
      target.setText(configured ? path : '请先填写存储连接与密钥');
      syncStatus.setText(configured ? bindCounts((plugin.summary || '').replace(/^云笺 · /, '')) : '');
      summaries.forEach(update => update());
      refreshPlugins();
    };
    const connection = () => section('存储连接与密钥', 'server', s =>
      s.bucket ? s.bucket + ' · 测试连接与管理凭据' : '填写存储桶、服务地址和密钥', setup && !limitsRequested);
    const first = setup && !limitsRequested ? connection() : null;
    const automatic = section('自动同步', 'refresh-cw', s => [
      s.autoOpen && '打开库', s.autoFocus && '回到前台', s.idleSeconds && '停止编辑 ' + s.idleSeconds + ' 秒后',
      s.minutes && '每 ' + s.minutes + ' 分钟'
    ].filter(Boolean).join(' · ') || '已关闭');
    const limits = section('传输与排除', 'arrow-up-down', s =>
      '上传 ' + s.uploadLimitMiB + ' MiB · 下载 ' + s.downloadLimitMiB + ' MiB · ' +
      (s.excludedFolders || s.excludedExtensions ? '已设置排除规则' : '无排除规则'), limitsRequested);
    const deletion = section('删除保护', 'shield-check', s =>
      (s.deleteMode === 'scheduled' ? '允许自动删除云端文件' : '云端删除仅手动确认') +
      ' · 满 ' + s.deleteBatchLimit + ' 项需确认');
    const storage = first || connection();
    refresh();

    new Setting(automatic).setName('打开笔记库时同步').setDesc('自动同步仅在此目标首次手动同步成功后生效。')
      .addToggle(t => autoSave(t, 'autoOpen', Boolean(draft.autoOpen)));
    new Setting(automatic).setName('切回前台时同步').setDesc('返回 Obsidian 时自动同步。')
      .addToggle(t => autoSave(t, 'autoFocus', Boolean(draft.autoFocus)));
    new Setting(automatic).setName('停止编辑后同步').setDesc('文件变更后开始计时。继续编辑会重新计时。')
      .addDropdown(d => {
        d.addOption('0', '关闭');
        for (const seconds of [10, 30, 60, 120]) d.addOption(String(seconds), seconds + ' 秒后');
        autoSave(d, 'idleSeconds', String(draft.idleSeconds || 0), Number);
      });
    new Setting(automatic).setName('定时同步').setDesc('库打开期间运行。此目标首次手动同步完成后生效。')
      .addDropdown(d => {
        for (const [v, label] of [['0', '关闭'], ['5', '每 5 分钟'], ['15', '每 15 分钟'], ['30', '每 30 分钟'], ['60', '每小时']]) d.addOption(v, label);
        autoSave(d, 'minutes', String(draft.minutes), Number);
      });
    const positiveInteger = (parent, key, name, hint) => {
      new Setting(parent).setName(name).setDesc(hint)
        .addText(t => {
          t.inputEl.type = 'number';
          t.inputEl.min = '1';
          t.inputEl.step = '1';
          t.setValue(String(draft[key])).onChange(v => { draft[key] = Number(v); edited(); });
        });
    };
    for (const [key, action] of [['uploadLimitMiB', '上传'], ['downloadLimitMiB', '下载']]) {
      positiveInteger(limits, key, '单文件' + action + '上限（MiB）', '超出上限的文件会跳过' + action + '。');
    }
    const rules = (key, name, hint, placeholder) => {
      new Setting(limits).setName(name).setDesc(hint).addTextArea(t => {
        t.inputEl.rows = 3;
        t.inputEl.spellcheck = false;
        t.setPlaceholder(placeholder).setValue(draft[key]).onChange(value => { draft[key] = value; edited(); });
      });
    };
    rules('excludedFolders', '排除目录', '每行填写一个相对笔记库根目录的路径，包含其子目录。规则仅在本设备生效。', '视频/\n素材/原片/');
    rules('excludedExtensions', '排除文件类型', '按扩展名排除上传和下载，使用换行或逗号分隔，带点或不带点均可。', '.mp4\n.zip');
    new Setting(deletion).setName('云端删除策略').setDesc('所有自动同步均遵循此策略。手动同步会先显示预览。')
      .addDropdown(d => {
        d.addOption('manual', '仅手动确认').addOption('scheduled', '允许自动删除');
        autoSave(d, 'deleteMode', draft.deleteMode);
      });
    positiveInteger(deletion, 'deleteBatchLimit', '批量删除确认阈值', '本地移入废纸篓、云端删除和云端移动总数达到此值时，须在预览中确认，其他文件仍可同步。');
    const text = (key, name, hint, placeholder, secret = false) => {
      const source = secret ? secrets : draft;
      let input;
      const setting = new Setting(storage).setName(name).setDesc(hint).addText(t => {
        input = t.inputEl;
        if (secret) {
          input.type = 'password';
          input.autocomplete = 'off';
          input.spellcheck = false;
          input.autocapitalize = 'off';
        }
        t.setPlaceholder(placeholder).setValue(source[key] || '').onChange(v => {
          source[key] = v.trim();
          if (!secret) {
            clearPasswords();
            refreshLock();
          }
          edited(true);
        });
      });
      if (secret) setting.addExtraButton(b => {
        const show = visible => {
          input.type = visible ? 'text' : 'password';
          const label = (visible ? '隐藏 ' : '显示 ') + name;
          b.setIcon(visible ? 'eye-off' : 'eye').setTooltip(label);
          b.extraSettingsEl.setAttribute('aria-label', label);
        };
        show(false);
        b.onClick(() => show(input.type === 'password'));
      });
    };
    text('endpoint', 'Endpoint', 'AWS 可留空。兼容服务填写完整地址，建议使用 HTTPS。', 'https://…');
    text('region', 'Region', '填写存储桶所在区域。Cloudflare R2 可填 auto。', 'us-east-1');
    text('bucket', 'Bucket', '填写已创建的存储桶名称。', 'my-notes');
    text('prefix', '远端目录', '同一库的所有设备填写相同目录。使用整个存储桶时填 /。', 'obsidian/生活');
    new Setting(storage).setName('路径式访问').setDesc('开启时使用 endpoint/bucket，关闭时使用 bucket.endpoint。')
      .addToggle(t => draft.encryptionId ? t.setValue(draft.pathStyle).onChange(value => { draft.pathStyle = value; clearPasswords(); refreshLock(); edited(true); }) :
        autoSave(t, 'pathStyle', draft.pathStyle));
    text('accessKeyId', 'Access Key ID', '使用具备此目录列出、读取和写入权限的密钥。', 'Access Key ID', true);
    text('secretAccessKey', 'Secret Access Key', '凭据保存在本机 Obsidian 密钥存储中。', 'Secret Access Key', true);
    text('sessionToken', 'Session Token', '使用临时凭据时填写。', '可选', true);
    let testRevision = 0;
    const diagnosis = storage.createDiv({ cls: 'yj-feedback', attr: { 'aria-live': 'polite' } });
    new Setting(storage).setDesc('连接测试使用当前输入，在远端 .vault-s3-sync/ 下上传和清理测试对象。权限不足或桶开启版本控制时，可能保留测试对象或测试版本。')
      .addButton(b => b.setButtonText('测试连接').onClick(async () => {
        b.setDisabled(true);
        const revision = ++testRevision;
        diagnosis.setText('正在检查远端连接和权限…');
        try {
          const items = await plugin.client({ ...draft }, { ...secrets }).diagnose();
          if (revision !== testRevision) return;
          const icon = { ok: '✅', failed: '❌', skipped: '—' };
          diagnosis.empty();
          const list = diagnosis.createEl('ul');
          for (const { name, status, detail } of items) {
            list.createEl('li', { text: `${icon[status]} ${name} · ${status === 'skipped' ? '未检测 · ' : ''}${detail}` });
          }
        } catch (err) { if (revision === testRevision) diagnosis.setText('连接失败 · ' + err.message); }
        finally { b.setDisabled(false); }
      }));
    const edited = (connectionChanged = false) => {
      if (connectionChanged) {
        testRevision++;
        diagnosis.empty();
      }
      previewFeedback.classList.toggle('is-error', false);
      previewFeedback.setText(dirty() ? '有未保存的修改，请点「保存并预览」。' : '');
    };
    let saving = false;
    const save = async (button, withPreview, cleanup = false) => {
      if (saving) return;
      saving = true;
      el.inert = true;
      const message = withPreview ? previewFeedback : migrationFeedback;
      for (const area of [previewFeedback, migrationFeedback]) area.setText('');
      button.setDisabled(true);
      const saveCheck = this.legacyCheck = {};
      message.classList.toggle('is-error', false);
      message.setText('正在保存设置…');
      try {
        const result = await plugin.configure({ ...draft }, { ...secrets }, { ...encryption, cleanup });
        if (this.page !== el) return;
        if (result?.pending) {
          clearPasswords();
          message.setText(result.pending);
          return;
        }
        if (plugin.settings.encryptionId) draft.encryptionId = plugin.settings.encryptionId;
        else delete draft.encryptionId;
        clearPasswords();
        savedSecrets = { ...secrets };
        edited();
        refresh();
        if (withPreview) {
          button.setButtonText('正在检查…');
          await plugin.run(true, false, closeForPreview);
        } else message.setText('已保存。');
      } catch (err) { message.classList.toggle('is-error', true); message.setText(err.message); }
      finally {
        saving = false;
        el.inert = false;
        refreshLock();
        if (withPreview) button.setButtonText('保存并预览');
        button.setDisabled(false);
        if (this.legacyCheck === saveCheck) checkMigration();
      }
    };
    if (limitsRequested) limits.scrollIntoView?.({ block: 'start' });
  }
}


function plainText(parent, text) {
  const el = parent.createEl('pre', { text });
  Object.assign(el.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '42vh', overflow: 'auto', userSelect: 'text' });
  return el;
}

function versionPreview(parent, path, text) {
  if (isCanvas(path)) {
    try {
      plainText(parent, canvasSummary(text));
      const details = parent.createEl('details');
      details.createEl('summary', { text: '查看白板原始数据' });
      plainText(details, text);
      return;
    } catch {
      parent.createEl('p', { text: '无法解析白板，以下为原始内容。' });
    }
  }
  plainText(parent, text || '（空文件）');
}

function button(parent, label, click, primary = false) {
  const el = parent.createEl('button', { text: label, cls: primary ? 'mod-cta' : '' });
  el.onclick = click;
  return el;
}

const date = time => Number.isFinite(time) ? new Date(time).toLocaleString() : '未知时间';

function showChoices(parent, plan) {
  const conflicts = plan.parts.filter(part => !Array.isArray(part));
  const result = parent.createDiv();
  result.createEl('h4', { text: '合并结果' });
  const previewText = plainText(result, mergedText(plan));
  let index = 0;
  const controls = parent.createDiv();
  const render = () => {
    controls.empty();
    const part = conflicts[index];
    if (!part) return;
    new Setting(controls).setName('第 ' + (index + 1) + ' / ' + conflicts.length + ' 处 · 原稿第 ' + part.line + ' 行')
      .addButton(b => b.setButtonText('上一处').setDisabled(!index).onClick(() => { index--; render(); }))
      .addButton(b => b.setButtonText('下一处').setDisabled(index === conflicts.length - 1).onClick(() => { index++; render(); }));
    for (const [key, label] of [['local', '本地'], ['cloud', '云端']]) {
      const chosen = part.choice === key;
      button(controls, (chosen ? '✓ 已选' : '选择') + label + (plan.newer === key ? ' · 较新' : ''), () => {
        part.choice = key;
        previewText.setText(mergedText(plan));
        render();
      }, chosen);
      controls.createEl('small', { text: ' ' + date(plan[key + 'Time']) });
      plainText(controls, part[key].length ? part[key].join('\n') || '（空行）' : '（删除此段）');
    }
  };
  render();
  parent.appendChild(result);
}

class MergePage extends SyncModal {
  constructor(app, row, apply) {
    super(app);
    this.row = row;
    this.applyChoices = apply;
  }
  onOpen() {
    this.setTitle('合并预览');
    this.contentEl.createEl('p', { cls: 'yj-target', text: this.row.path });
    const plan = structuredClone(this.row.plan);
    showChoices(this.contentEl, plan);
    button(this.contentEl, '采用此结果并返回预览', () => {
      this.row.plan = plan;
      this.applyChoices();
      this.close();
    }, true);
  }
}

class HistoryPage extends SyncModal {
  constructor(app, context, finish) {
    super(app);
    this.context = context;
    this.finishHistory = finish;
  }
  onOpen() {
    this.setTitle(isCanvas(this.context.path) ? '历史版本恢复' : '历史版本与合并');
    this.showHistory();
  }
  onClose() {
    this.closedHistory = true;
    this.finishHistory(null);
  }
  async load(task) {
    if (this.loadingHistory) return;
    this.loadingHistory = true;
    const message = this.contentEl.createEl('p', { text: '正在读取…' });
    try { await task(); }
    catch (error) { if (!this.closedHistory) new Notice(error.message, 8000); }
    finally { message.remove(); this.loadingHistory = false; }
  }
  showHistory() {
    const root = this.contentEl, ctx = this.context;
    root.empty();
    root.createEl('p', { cls: 'yj-target', text: ctx.path });
    root.createEl('p', { text: '恢复会先在本机保存当前原稿，再写入 OSS 新版本并更新本地笔记。' });
    for (const snapshot of ctx.snapshots) {
      const item = new Setting(root).setName('本机原稿 · ' + date(snapshot.time));
      item.controlEl.style.flexWrap = 'wrap';
      if (snapshot.plan) {
        const stale = snapshot.result !== ctx.hash || ctx.cloudChanged;
        item.addButton(b => b.setButtonText('逐处选择').onClick(() => this.detail(null, structuredClone(snapshot.plan), stale)));
        if (stale) item.setDesc('合并后笔记又有更新，逐处选择仅供查看。');
      }
      item.addButton(b => b.setButtonText('查看').onClick(() => this.detail(snapshot.text)));
    }
    root.createEl('h3', { text: 'OSS 版本' });
    if (!ctx.versions.length) root.createEl('p', { text: '没有可用的云端版本。' });
    for (const version of ctx.versions) {
      const item = new Setting(root).setName(date(version.modified) + (version === ctx.versions[0] ? ' · 最新' : ''));
      if (version.deleted) item.setDesc('删除标记');
      else item.setDesc(version.size + ' 字节').addButton(b => b.setButtonText('查看').onClick(() => this.load(async () => {
        const text = await ctx.read(version);
        if (!this.closedHistory) this.detail(text);
      })));
    }
    if (ctx.next) button(root, '加载更早版本', () => this.load(async () => {
      await ctx.more();
      if (!this.closedHistory) this.showHistory();
    }));
  }
  detail(text, plan, stale) {
    const root = this.contentEl;
    root.empty();
    button(root, '返回历史', () => this.showHistory());
    root.createEl('p', { cls: 'yj-target', text: this.context.path });
    if (plan) showChoices(root, plan);
    else versionPreview(root, this.context.path, text);
    if (stale) { root.createEl('p', { text: '当前笔记已有后续改动，不能直接覆盖。' }); return; }
    const confirm = button(root, plan ? '应用合并结果' : '恢复此版本', () => {
      confirm.disabled = true;
      button(root, '确认更新本地和 OSS', () => {
        this.finishHistory(plan ? mergedText(plan) : text);
        this.close();
      }, true);
    });
  }
}

export function historyPage(plugin, context) {
  return new Promise(resolve => {
    plugin.dialog = new HistoryPage(plugin.app, context, value => {
      plugin.dialog = null;
      resolve(value);
    });
    plugin.dialog.open();
  });
}

function pagedList(root, items, render) {
  const list = root.createDiv({ cls: 'yj-list' });
  let page = 0;
  const size = 30;
  const show = () => {
    list.empty();
    for (const item of items.slice(page * size, (page + 1) * size)) render(list, item);
    if (items.length > size) new Setting(list).setName((page + 1) + ' / ' + Math.ceil(items.length / size))
      .addButton(b => b.setButtonText('上一页').setDisabled(page === 0).onClick(() => { page--; show(); list.scrollIntoView({ block: 'start' }); }))
      .addButton(b => b.setButtonText('下一页').setDisabled((page + 1) * size >= items.length).onClick(() => { page++; show(); list.scrollIntoView({ block: 'start' }); }));
  };
  show();
}

function fileRow(list, path, detail) {
  const split = path.lastIndexOf('/');
  const row = decorate(new Setting(list), 'yj-file').setName(path.slice(split + 1));
  const directory = split < 0 ? '' : path.slice(0, split);
  return row.setDesc([directory, detail].filter(Boolean).join('\n'));
}

class HistoryBrowser extends SyncModal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }
  onClose() {
    if (this.plugin.browserPage === this) this.plugin.browserPage = null;
    this.contentEl.empty();
  }
  viewNote(file) {
    this.close();
    this.plugin.history(file);
  }
}

export class CloudFilesPage extends SyncModal {
  constructor(plugin, files) {
    super(plugin.app);
    this.plugin = plugin;
    this.files = files;
  }
  onOpen() {
    this.setTitle('仅在云端 · 未同步');
    const root = this.contentEl;
    if (!this.files.length) {
      root.createEl('p', { text: '暂无超出下载上限的云端文件。预览同步后会刷新清单。' });
      return;
    }
    const limit = this.plugin.settings.downloadLimitMiB;
    root.createEl('p', { text: '文件超过本机 ' + limit + ' MiB 下载上限。这里只显示上次比对的结果，未下载文件内容。' });
    const search = this.files.length > 1 && decorate(new Setting(root), 'yj-search').setName('搜索路径');
    const results = root.createDiv();
    const show = value => {
      results.empty();
      const query = fold(value.trim());
      const matches = this.files.filter(file => fold(file.path).includes(query));
      if (!matches.length) results.createEl('p', { text: '没有匹配的文件。' });
      pagedList(results, matches, (list, file) => {
        fileRow(list, file.path, (file.size / MIB).toFixed(2) + ' MiB · 未同步');
      });
    };
    if (search) search.addText(t => t.setPlaceholder('文件名或目录').onChange(show));
    show('');
    new Setting(root).setDesc('如需下载，请调高上限后重新预览同步。')
      .addButton(b => b.setButtonText('调整传输上限').onClick(() => {
        this.close();
        showLimits(this.plugin.app, this.plugin);
      }));
  }
  onClose() {
    if (this.plugin.browserPage === this) this.plugin.browserPage = null;
    this.contentEl.empty();
  }
}

export class NotePicker extends HistoryBrowser {
  onOpen() {
    this.setTitle('历史版本恢复');
    const { app, local, excluded } = this.plugin;
    const current = app.workspace.getActiveFile();
    const files = app.vault.getFiles().filter(file => isHistoryPath(file.path) &&
      !pathIssue(file.path, local.configDir) && !excluded(file.path) && local.normal(file.path) === file.path);
    files.sort((a, b) => Number(b === current) - Number(a === current) || b.stat.mtime - a.stat.mtime);
    const search = decorate(new Setting(this.contentEl), 'yj-search').setName('查找笔记或白板');
    const results = this.contentEl.createDiv();
    const show = value => {
      results.empty();
      const query = fold(value.trim());
      const matches = files.filter(file => fold(file.path).includes(query));
      if (!matches.length) results.createEl('p', { text: '没有匹配的笔记或白板。' });
      pagedList(results, matches, (list, file) => {
        const item = fileRow(list, file.path, file === current ? '当前文件' : '');
        item.addButton(b => b.setButtonText('查看版本').onClick(() => this.viewNote(file)));
      });
    };
    search.addText(t => t.setPlaceholder('文件名或路径').onChange(show));
    show('');
  }
}

const modes = { auto: '自动同步', manual: '手动同步', restore: '版本恢复' };
const states = { ok: '已完成', failed: '失败', cancelled: '已中止' };
const actionNames = { ...labels, restore: '恢复版本', folder: '空目录移入废纸篓', verify: '核对内容' };

export class ActivityPage extends HistoryBrowser {
  constructor(plugin, runs) {
    super(plugin);
    this.runs = runs;
  }
  onOpen() {
    this.setTitle('同步历史记录');
    const root = this.contentEl;
    root.createEl('p', { text: '仅保存在本机，最多保留最近 30 次记录。' });
    const search = decorate(new Setting(root), 'yj-search').setName('搜索记录');
    const results = root.createDiv();
    let query = '', failures = false;
    const show = () => {
      results.empty();
      for (const run of this.runs) {
        if (failures && run.status !== 'failed') continue;
        const files = run.files.filter(f => !query || fold(f.path).includes(query) || (f.source && fold(f.source).includes(query)));
        if (!files.length && query && !fold(run.reason).includes(query)) continue;
        const item = results.createEl('details', { cls: 'yj-run', attr: { 'data-status': run.status } });
        item.open = !!query || run.status === 'failed' || run === this.runs[0];
        const summary = item.createEl('summary');
        icon(summary, 'chevron-right');
        const title = summary.createDiv({ text: modes[run.kind] + ' · ' + run.total + ' 项' });
        title.createEl('small', { text: date(run.end) });
        summary.createEl('span', { cls: 'yj-badge', text: states[run.status] });
        const info = ['开始于 ' + date(run.start)];
        if (run.skipped) info.push('跳过或排除 ' + run.skipped);
        if (run.pending) info.push('待处理 ' + run.pending);
        item.createEl('p', { text: info.join(' · ') });
        if (run.reason) item.createEl('p', { text: run.reason }).style.color = 'var(--text-error)';
        if (run.files.length < run.total) item.createEl('p', { text: '较早的文件明细已超出本机保留上限。' });
        item.ontoggle = () => {
          if (!item.open) return;
          item.ontoggle = null;
          pagedList(item, files.reverse(), (list, f) => {
            const row = fileRow(list, f.path, actionNames[f.action] + ' · ' + date(f.time) +
              (f.source ? ' · 原位置 ' + f.source : ''));
            if (isHistoryPath(f.path)) {
              const file = this.plugin.app.vault.getAbstractFileByPath(f.path);
              if (file?.extension) row.addButton(b => b.setButtonText('查看版本').onClick(() => this.viewNote(file)));
            }
          });
        };
      }
      if (!results.children.length) results.createEl('p', { text: '没有匹配的记录。' });
    };
    search.addText(t => t.setPlaceholder('路径或失败原因').onChange(value => { query = fold(value.trim()); show(); }))
      .addDropdown(d => d.addOption('all', '全部').addOption('failed', '仅失败')
        .onChange(value => { failures = value === 'failed'; show(); }));
    show();
  }
}

class RecyclePage extends SyncModal {
  constructor(plugin, context, finish) {
    super(plugin.app);
    this.plugin = plugin;
    this.context = context;
    this.finishBin = finish;
    this.query = '';
  }
  onOpen() {
    this.setTitle('云端回收站');
    this.loadList();
  }
  onClose() {
    this.binClosed = true;
    this.contentEl.empty();
    this.finishBin(this.selection);
  }
  async loadList() {
    const root = this.contentEl;
    root.empty();
    const status = root.createEl('p');
    try {
      this.notes = await this.context.list(page => {
        if (this.binClosed) throw Error('已关闭');
        status.setText('正在读取 OSS 版本清单 · 第 ' + page + ' 页');
      });
      if (!this.binClosed) this.showList();
    } catch (error) {
      if (this.binClosed) return;
      status.setText(error.message);
      button(root, '重试', () => this.loadList());
    }
  }
  showList() {
    const root = this.contentEl;
    root.empty();
    const bar = decorate(new Setting(root), 'yj-search').setName('已删除笔记和白板 · ' + this.notes.length);
    const results = root.createDiv();
    const show = () => {
      results.empty();
      const query = fold(this.query.trim());
      const notes = this.notes.filter(note => fold(note.path).includes(query));
      if (!notes.length) results.createEl('p', { text: query ? '没有匹配的笔记或白板。' : '当前同步目录没有已删除的笔记或白板。' });
      pagedList(results, notes, (list, note) => {
        const versions = note.versions.length ? note.versions.length + ' 个版本' : '没有可恢复的历史版本';
        const item = fileRow(list, note.path, '删除于 ' + date(note.deletedAt) + ' · ' + versions);
        if (note.versions.length) item.addButton(b => b.setButtonText('预览').onClick(() => this.previewNote(note)));
      });
    };
    bar.addText(t => t.setPlaceholder('搜索文件名或原路径').setValue(this.query)
      .onChange(value => { this.query = value; show(); }))
      .addButton(b => b.setButtonText('刷新').onClick(() => this.loadList()));
    show();
  }
  previewNote(note) {
    const root = this.contentEl;
    root.empty();
    button(root, '返回回收站', () => this.showList());
    root.createEl('h3', { text: note.path }).style.overflowWrap = 'anywhere';
    const versions = new Setting(root).setName('选择恢复版本');
    const panel = root.createDiv();
    let request = 0;
    const load = async index => {
      const current = ++request;
      panel.empty();
      const status = panel.createEl('p', { text: '正在读取笔记…' });
      try {
        const { bytes, text } = await this.context.read(note, note.versions[index]);
        if (this.binClosed || current !== request) return;
        status.setText('恢复会在 OSS 创建新版本，同时在本地原路径新建笔记。');
        versionPreview(panel, note.path, text);
        if (this.plugin.app.vault.getAbstractFileByPath(note.path)) {
          panel.createEl('p', { text: '本地原路径已被占用，已阻止覆盖。' });
        } else if (bytes.byteLength > this.plugin.settings.uploadLimitMiB * MIB) {
          panel.createEl('p', { text: '该版本超过上传上限，仅可预览。' });
        } else {
          button(panel, '恢复到原位置', () => {
            if (this.binClosed || current !== request) return;
            this.selection = { note, bytes };
            this.close();
          }, true);
        }
      } catch (error) {
        if (this.binClosed || current !== request) return;
        status.setText(error.message);
        button(panel, '重试', () => load(index));
      }
    };
    versions.addDropdown(d => {
      note.versions.forEach((v, i) => d.addOption(String(i), date(v.modified) + ' · ' + v.size + ' 字节'));
      d.setValue('0').onChange(value => load(Number(value)));
    });
    load(0);
  }
}

export function recyclePage(plugin, context) {
  return new Promise(resolve => {
    plugin.dialog = new RecyclePage(plugin, context, selection => {
      plugin.dialog = null;
      resolve(selection);
    });
    plugin.dialog.open();
  });
}
