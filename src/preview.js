import { Setting } from 'obsidian';
import { fold } from './sync.js';
import { isDeleteBatch, isRemoval, needsVersionChoice, selectedAction } from './decisions.js';
import { SyncModal, labels, bindCounts, decorate, showChoices, button } from './ui-common.js';

const options = { up: '采用本地', down: '采用云端' };
const category = row => row.action === 'moveLocal' ? 'move' : row.action;
const missingChoices = cloud => cloud ?
  [['', '跳过'], ['down', '恢复到本地'], ['deleteRemote', '删除云端']] :
  [['', '跳过'], ['up', '恢复到云端'], ['trashLocal', '移入废纸篓']];

class Preview extends SyncModal {
  constructor(app, rows, target, stats, deleteBatchLimit, resolve) {
    super(app);
    this.items = rows.filter(row => labels[row.action]);
    this.target = target;
    this.stats = stats;
    this.deleteBatch = isDeleteBatch(rows, deleteBatchLimit);
    this.resolve = resolve;
    this.category = '';
    this.query = '';
    this.filters = new Map();
    this.missingGroups = [];
    this.batchApproved = false;
  }
  onOpen() {
    this.setTitle(this.stats.settingsOnly ? 'Obsidian 设置同步预览' : this.stats.pluginsOnly ? '插件同步预览' : '同步预览');
    this.contentEl.createEl('p', { cls: 'yj-target', text: this.target });
    if (this.stats.firstSync) this.contentEl.createEl('p', { text: '两端内容一致。确认后将建立首次同步记录，已开启的自动同步将生效。' });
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
    if (!this.stats.pluginsOnly && !this.stats.settingsOnly) this.contentEl.createEl('p', { text: unchanged + '复用本地校验结果 ' + this.stats.hits + ' 个，本次读取 ' + this.stats.reads + ' 个文件。' });
    if (this.stats.digestMatches) this.contentEl.createEl('p', {
      text: `加密摘要核对一致，已免下载 ${this.stats.digestMatches} 个文件。`
    });
    if (this.stats.digestWarning) this.contentEl.createEl('p', { cls: 'yj-alert', text: this.stats.digestWarning });
    if (this.stats.configs?.length) {
      if (!this.stats.settingsOnly) this.contentEl.createEl('h3', { text: 'Obsidian 设置同步' });
      this.contentEl.createEl('p', { text: '按项目替换所选设置，覆盖前会在本机备份。首次两端不同或双方都改过时默认跳过。下载后可能需要重启。' });
      for (const row of this.stats.configs) {
        const item = new Setting(this.contentEl).setName(row.name).setDesc(row.reason);
        if (row.up || row.down) item.addDropdown(d => {
          d.addOption('skip', '跳过本次');
          if (row.up) d.addOption('up', '采用本机 · 上传');
          if (row.down) d.addOption('down', '采用云端 · 下载');
          d.setValue(row.choice).onChange(value => { row.choice = value; this.updateDeleteReview(); });
        });
      }
    }
    if (this.stats.plugins?.length) {
      this.contentEl.createEl('h3', { text: '插件同步' });
      this.contentEl.createEl('p', { text: '插件可执行代码。仅安装来源可信的版本。更新后请重启 Obsidian，新插件需手动启用。' });
      const plugins = this.stats.plugins;
      const refresh = [];
      if (plugins.length > 1) {
        const bulk = new Setting(this.contentEl).setName('批量选择插件操作')
          .setDesc('默认高版本覆盖低版本。同版本内容不同或版本无法比较时，请逐项选择。');
        bulk.controlEl.style.flexWrap = 'wrap';
        const choose = (label, action, rows) => {
          if (!rows.length) return;
          bulk.addButton(b => b.setButtonText(label + ' ' + rows.length).onClick(() => {
            if (rows.some(row => row.deleteRemote)) this.resetApproval();
            for (const row of rows) row.choice = action;
            for (const update of refresh) update();
            this.updateDeleteReview();
          }));
        };
        choose('安装缺少的', 'down', plugins.filter(p => p.down && !p.localHash && !p.deleteRemote));
        choose('采用云端新版', 'down', plugins.filter(p => p.choice === 'down' && p.localHash));
        choose('上传本机改动', 'up', plugins.filter(p => p.choice === 'up'));
        choose('全部跳过', 'skip', plugins);
      }
      for (const row of plugins) {
        const item = new Setting(this.contentEl).setName(row.name ? row.name + ' · ' + row.id : row.id).setDesc(row.reason);
        item.settingEl.style.flexWrap = 'wrap';
        if (row.down && !row.localHash && !row.deleteRemote) {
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
          if (row.deleteRemote) d.addOption('deleteRemote', '删除云端备份');
          if (row.down) d.addOption('down', row.deleteRemote ? '重新安装到本机' : '用云端版更新本机');
          refresh.push(() => d.setValue(row.choice));
          d.setValue(row.choice).onChange(value => {
            if (row.deleteRemote) this.resetApproval();
            row.choice = value;
            this.updateDeleteReview();
          });
        });
      }
    }
    if (this.stats.verifiedByOssCrc64) this.contentEl.createEl('p', {
      text: `OSS CRC-64 核对一致，${this.stats.verifiedByOssCrc64} 个文件已记入同步记录。`
    });
    const actions = new Map();
    for (const row of this.items) actions.set(category(row), (actions.get(category(row)) || 0) + 1);
    if (this.items.length) this.addFilters(actions);
    if (actions.has('conflict') || actions.has('review')) {
      this.contentEl.createEl('p', { text: '冲突和待核对文件默认保留两端。选择可用版本后，另一份会存入库内的「云笺冲突副本」。' });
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
    if (actions.has('deleteRemote')) {
      this.bulk = new Setting(this.contentEl).setName('批量调整');
      this.bulk.controlEl.style.flexWrap = 'wrap';
      for (const [choice, label] of [['', '删除云端'], ['skip', '跳过本次'], ['down', '恢复到本地']]) {
        this.bulk.addButton(b => b.setButtonText(label).onClick(() => {
          for (const row of this.filteredOld) row.choice = choice;
          this.resetApproval();
          this.showPage();
          this.updateDeleteReview();
        }));
      }
    }
    if (actions.has('missing')) {
      this.contentEl.createEl('p', { text: '「单侧移除」默认跳过。要移除仅剩的副本，请先选择操作，再到顶部确认移除。' });
      for (const cloud of [true, false]) {
        const matches = row => row.action === 'missing' && Boolean(row.entry) === cloud;
        if (this.items.filter(matches).length < 2) continue;
        const setting = decorate(new Setting(this.contentEl), 'yj-missing-bulk')
          .setName(cloud ? '单侧移除 · 仅云端有文件' : '单侧移除 · 仅本地有文件');
        this.missingGroups.push({ setting, matches });
        for (const [choice, label] of missingChoices(cloud)) {
          setting.addButton(b => b.setButtonText(label).onClick(() => {
            for (const row of this.filtered) if (matches(row)) row.choice = choice;
            this.resetApproval();
            this.showPage();
            this.updateDeleteReview();
          }));
        }
      }
    }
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
  resetApproval() {
    this.batchApproved = false;
    this.batchToggle.setValue(false);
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
      this.filteredVersions = this.filtered.filter(row => needsVersionChoice(row.action) && !row.verifyOnly);
      const count = this.filteredVersions.length;
      this.versionBulk.settingEl.style.display = count ? '' : 'none';
      this.versionBulk.setDesc(`将替换当前筛选结果所有页中 ${count} 个待核对或冲突文件的选择。执行同步后生效。`);
    }
    if (this.bulk) {
      this.bulk.settingEl.style.display = this.filteredOld.length ? '' : 'none';
      this.bulk.setDesc(`仅调整当前筛选结果所有页的 ${this.filteredOld.length} 个云端旧文件。`);
    }
    for (const { setting, matches } of this.missingGroups) {
      const count = this.filtered.filter(matches).length;
      setting.settingEl.style.display = count ? '' : 'none';
      setting.setDesc(`批量调整当前筛选中的 ${count} 项，含其他页。`);
    }
    this.showPage();
    this.updateDeleteReview();
  }
  updateDeleteReview() {
    const packageDeletes = (this.stats.plugins || []).filter(p => p.choice === 'deleteRemote').length;
    let selected = packageDeletes, singleSided = packageDeletes, folders = 0;
    const counts = new Map();
    for (const row of this.items) {
      const action = selectedAction(row);
      if (row.folder && action === 'trashLocal') { folders++; continue; }
      if (row.action === 'missing' && isRemoval(action)) singleSided++;
      if (action === 'deleteRemote') { selected++; continue; }
      counts.set(action, (counts.get(action) || 0) + 1);
    }
    const trash = counts.get('trashLocal') || 0;
    const affected = selected + trash;
    const confirm = (this.deleteBatch || singleSided > 0) && affected > 0;
    const pending = confirm && !this.batchApproved;
    let hidden = affected - packageDeletes;
    if (this.filtered.length === this.items.length) hidden = 0;
    else if (affected) {
      for (const row of this.filtered) {
        if (!row.folder && isRemoval(selectedAction(row))) hidden--;
      }
    }
    this.filterNotice.setText(this.filtered.length === this.items.length ? '' :
      '筛选仅用于查看，同步将按完整清单执行。' + (hidden ? `筛选外另有 ${hidden} 项已选移除。` : ''));
    const summary = [...counts].map(([key, n]) => (pending && key === 'trashLocal' ? '待确认' : '') + labels[key] + ' ' + n);
    const plugins = this.stats.plugins || [];
    const configs = this.stats.configs || [];
    for (const action of ['up', 'down', 'skip']) {
      const count = plugins.filter(p => p.choice === action).length;
      if (count) summary.push('插件' + labels[action] + ' ' + count);
      const configCount = configs.filter(c => c.choice === action).length;
      if (configCount) summary.push('设置' + labels[action] + ' ' + configCount);
    }
    if (folders) summary.push('清理空目录 ' + folders);
    if (packageDeletes) summary.push('含插件备份 ' + packageDeletes);
    if (pending && selected) summary.push(`待确认删除 ${selected} · 本次删除 0`);
    else if (selected) summary.push(`删除云端 ${selected}`);
    this.summary.setText(bindCounts(summary.join(' · ')) || (this.stats.pluginsOnly ? '所选插件已一致。' : '两端文件内容一致。'));
    this.deleteReview.settingEl.style.display = confirm ? '' : 'none';
    this.deleteReview.setName(singleSided ? '确认移除' : '确认批量移除');
    const details = [trash && `本地移入废纸篓 ${trash} 项`, selected && `云端删除 ${selected} 项`].filter(Boolean);
    this.deleteReview.setDesc(`已选 ${affected} 项。${details.join('，')}。` +
      (singleSided ? `其中 ${singleSided} 项将移除仅剩的副本。` : '') + (pending ? '开启后才会执行这些操作。' : ''));
    let label = folders || counts.has('verify') || counts.has('merge') || counts.has('up') || counts.has('down') || counts.has('move') || counts.has('moveLocal') ? '执行同步' : '确认完成';
    if (pending && trash) label = '跳过移除并同步其他项';
    else if (pending) label = '仅同步其他文件（不删除）';
    else if (trash) label = selected ? '同步并移除 ' + affected + ' 项' : '同步并移入废纸篓 ' + trash + ' 项';
    else if (selected) label = `同步并删除云端 ${selected} 项`;
    if ([...plugins, ...configs].some(p => p.choice !== 'skip') && label === '确认完成') label = '执行同步';
    if (plugins.some(p => p.choice === 'down') && label === '执行同步') {
      label = plugins.some(p => p.choice === 'down' && !p.localHash) ? '确认安装并同步' : '确认更新并同步';
    }
    this.actions.setName(singleSided && pending ? '移除前请在顶部确认' :
      hidden && !pending ? '含筛选外的 ' + hidden + ' 项移除' : '');
    this.execute.setButtonText(label);
    this.execute.buttonEl.classList.toggle('yj-destructive', Boolean(affected && !pending));
  }
  showPage() {
    this.list.empty();
    const size = 40;
    if (this.items.length && !this.filtered.length) this.list.createEl('p', { text: '无匹配文件。请调整分类或搜索词。' });
    for (const row of this.filtered.slice(this.page * size, (this.page + 1) * size)) {
      const choosingVersion = needsVersionChoice(row.action);
      const origin = row.source && !row.reason?.includes(row.source) ? '原位置 ' + row.source : '';
      const missing = row.action === 'missing';
      const format = row.entry?.plain ? '云端明文' : '';
      const description = [format, origin, row.reason].filter(Boolean).join(' · ');
      const setting = new Setting(this.list).setName(row.path);
      if (description) setting.setDesc(description);
      const badge = setting.settingEl.createEl('span', { cls: 'yj-badge' });
      setting.settingEl.prepend(badge);
      const updateBadge = () => {
        const action = selectedAction(row);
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
      if (moving || choosingVersion || missing || removal) setting.addDropdown(d => {
        if (moving || removal) d.addOption('', labels[row.action]).addOption('skip', '跳过本次');
        else if (choosingVersion) d.addOption('', '保留两端').addOption('skip', '跳过本次');
        else for (const [choice, label] of missingChoices(Boolean(row.entry))) d.addOption(choice, label);
        if (choosingVersion) {
          if (row.action === 'review' && row.hash) d.addOption('verify', '只核对内容（下载比对）');
          if (!row.verifyOnly) for (const [k, label] of Object.entries(options)) d.addOption(k, label);
        } else if (removal && !row.folder) {
          if (!row.entry) d.addOption('up', '恢复到云端');
          else d.addOption('down', '恢复到本地');
        }
        d.setValue(row.choice || '').onChange(v => {
          row.choice = v;
          updateBadge();
          if (!row.folder && (removal || missing)) this.resetApproval();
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
