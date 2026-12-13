import { mergedText } from './merge.js';
import { Notice, Modal, PluginSettingTab, Setting } from 'obsidian';
import { fold, isDeleteBatch, needsVersionChoice, wantsRemoteDelete } from './sync.js';

const labels = { verify: '只核对内容', trashLocal: '移入废纸篓', merge: '合并', move: '云端移动', moveLocal: '本地移动', up: '上传', down: '下载', deleteRemote: '删除云端', conflict: '两端冲突', review: '待核对', missing: '单侧移除', skip: '跳过', excluded: '按规则排除' };
const options = { up: '采用本地', down: '采用云端' };
const category = row => row.action === 'moveLocal' ? 'move' : row.action;

class Preview extends Modal {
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
    this.setTitle('同步预览');
    this.summary = this.contentEl.createEl('p');
    this.filterNotice = this.contentEl.createDiv({ attr: { 'aria-live': 'polite' } });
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
    controls.controlEl.style.flexWrap = 'wrap';
    this.contentEl.createEl('p', { text: this.target });
    this.contentEl.createEl('p', { text: '复用本地校验结果 ' + this.stats.hits + ' 个，本次读取 ' + this.stats.reads + ' 个文件。' });
    if (this.stats.verifiedByOssCrc64) this.contentEl.createEl('p', {
      text: `OSS CRC-64 核对一致，${this.stats.verifiedByOssCrc64} 个文件已记入同步记录。`
    });
    const actions = new Map();
    for (const row of this.items) actions.set(category(row), (actions.get(category(row)) || 0) + 1);
    if (this.items.length) this.addFilters(actions);
    if (actions.has('conflict') || actions.has('review')) this.contentEl.createEl('p', { text: '冲突和待核对文件默认保留两端。选择可用版本后，另一份会存入库内的「云笺冲突副本」。' });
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
    const bar = this.contentEl.createDiv();
    Object.assign(bar.style, { display: 'flex', flexWrap: 'wrap', gap: 'var(--size-2-2)' });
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
    this.search.controlEl.style.flexWrap = 'wrap';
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
    const hidden = affected - this.filtered.filter(row => wantsRemoteDelete(row) || ['move', 'trashLocal'].includes(row.choice || row.action)).length;
    this.filterNotice.setText(this.filtered.length === this.items.length ? '' :
      '筛选仅用于查看，同步将按完整清单执行。' + (hidden ? `筛选外另有 ${hidden} 项已选移除或云端移动。` : ''));
    const summary = [...counts].map(([key, n]) => (pending && (key === 'move' || key === 'trashLocal') ? '待确认' : '') + labels[key] + ' ' + n);
    if (pending && selected) summary.push(`待确认删除 ${selected} · 本次删除 0`);
    else if (selected) summary.push(`删除云端 ${selected}`);
    this.summary.setText(summary.join(' · ') || '两端文件内容一致。');
    this.deleteReview.settingEl.style.display = this.deleteBatch && affected ? '' : 'none';
    this.deleteReview.setDesc(`已选 ${affected} 项。${trash ? '本地移入废纸篓 ' + trash + ' 项，' : ''}删除 ${selected} 项，云端移动 ${moves} 项（将移除旧路径）。` +
      (pending ? '开启后才会执行这些操作。' : ''));
    let label = counts.has('verify') || counts.has('merge') || counts.has('up') || counts.has('down') || counts.has('moveLocal') ? '执行同步' : '确认完成';
    if (pending && trash) label = '跳过移除并同步其他项';
    else if (pending) label = moves ? '跳过云端移除并同步其他项' : '仅同步其他文件（不删除）';
    else if (trash) label = selected || moves ? '同步并移除 ' + affected + ' 项' : '同步并移入废纸篓 ' + trash + ' 项';
    else if (moves) label = `同步并移除 ${affected} 个云端旧路径`;
    else if (selected) label = `同步并删除云端 ${selected} 项`;
    this.execute.setButtonText(label);
  }
  showPage() {
    this.list.empty();
    const size = 40;
    if (this.items.length && !this.filtered.length) this.list.createEl('p', { text: '无匹配文件。请调整分类或搜索词。' });
    for (const row of this.filtered.slice(this.page * size, (this.page + 1) * size)) {
      const choosingVersion = needsVersionChoice(row.action);
      const blockedOption = row.action === 'deleteRemote' ? row.blocked?.down : '';
      const origin = row.source && !row.reason?.includes(row.source) ? '原位置 ' + row.source : '';
      const description = [origin, row.reason || labels[row.action], blockedOption].filter(Boolean).join(' · ');
      const setting = new Setting(this.list).setName(row.path).setDesc(description);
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
          .setValue(row.choice || '').onChange(value => { row.choice = value; this.updateDeleteReview(); }));
      }
      const moving = category(row) === 'move';
      const removal = row.action === 'deleteRemote' || row.action === 'trashLocal';
      if (choosingVersion) {
        Object.assign(setting.settingEl.style, { flexWrap: 'wrap', overflowWrap: 'anywhere' });
        setting.controlEl.style.flexWrap = 'wrap';
        if (row.blocked?.up || row.blocked?.down) {
          setting.addButton(b => b.setButtonText('调整传输上限').onClick(() => {
            this.openLimits = true;
            this.close();
          }));
        }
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
        .addButton(b => b.setButtonText('上一页').setDisabled(!this.page).onClick(() => { this.page--; this.showPage(); }))
        .addButton(b => b.setButtonText('下一页').setDisabled(this.page + 1 === pages).onClick(() => { this.page++; this.showPage(); }));
    }
  }
  onClose() {
    this.child?.close();
    this.contentEl.empty();
    this.resolve(this.approved ? { batchApproved: this.batchApproved } : null, this.openLimits);
  }
}

export function preview(app, rows, target, plugin, stats) {
  return new Promise(resolve => {
    plugin.dialog = new Preview(app, rows, target, stats, plugin.settings.deleteBatchLimit,
      (value, openLimits) => {
        plugin.dialog = null;
        resolve(value);
        if (openLimits) {
          app.setting.open();
          app.setting.openTabById(plugin.manifest.id);
        }
      });
    plugin.dialog.open();
  });
}

export class SyncSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { plugin, containerEl: el } = this;
    el.empty();
    const draft = { ...plugin.settings };
    const secrets = plugin.secrets();
    const autoSave = (control, key, initial, parse = value => value) => {
      let saved = initial;
      control.setValue(initial).onChange(value => {
        const next = parse(value);
        try {
          plugin.saveOption(key, next);
          draft[key] = next;
          saved = value;
        } catch (error) {
          control.setValue(saved);
          new Notice('未能自动保存 · ' + error.message);
        }
      });
    };
    new Setting(el).setName('手动同步').setDesc('保存当前设置，预览同步目标和文件变更。')
      .addButton(b => b.setCta().setButtonText('保存并预览').onClick(() => save(b, true)));
    const previewFeedback = el.createDiv({ attr: { 'aria-live': 'polite' } });
    const text = (key, name, hint, placeholder, secret = false) => {
      const source = secret ? secrets : draft;
      let input;
      const setting = new Setting(el).setName(name).setDesc(hint).addText(t => {
        input = t.inputEl;
        if (secret) {
          input.type = 'password';
          input.autocomplete = 'off';
          input.spellcheck = false;
          input.autocapitalize = 'off';
        }
        t.setPlaceholder(placeholder).setValue(source[key] || '').onChange(v => { source[key] = v.trim(); });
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
    new Setting(el).setName('路径式访问').setDesc('开启时使用 endpoint/bucket，关闭时使用 bucket.endpoint。')
      .addToggle(t => autoSave(t, 'pathStyle', draft.pathStyle));
    text('accessKeyId', 'Access Key ID', '使用具备此目录列出、读取和写入权限的密钥。', 'Access Key ID', true);
    text('secretAccessKey', 'Secret Access Key', '凭据保存在本机 Obsidian 密钥存储中。', 'Secret Access Key', true);
    text('sessionToken', 'Session Token', '使用临时凭据时填写。', '可选', true);
    const positiveInteger = (key, name, hint) => {
      new Setting(el).setName(name).setDesc(hint)
        .addText(t => {
          t.inputEl.type = 'number';
          t.inputEl.min = '1';
          t.inputEl.step = '1';
          t.setValue(String(draft[key])).onChange(v => { draft[key] = Number(v); });
        });
    };
    for (const [key, action] of [['uploadLimitMiB', '上传'], ['downloadLimitMiB', '下载']]) {
      positiveInteger(key, '单文件' + action + '上限（MiB）', '超出上限的文件会跳过' + action + '。');
    }
    const rules = (key, name, hint, placeholder) => {
      new Setting(el).setName(name).setDesc(hint).addTextArea(t => {
        t.inputEl.rows = 3;
        t.inputEl.spellcheck = false;
        t.setPlaceholder(placeholder).setValue(draft[key]).onChange(value => { draft[key] = value; });
      });
    };
    rules('excludedFolders', '排除目录', '每行填写一个相对笔记库根目录的路径，包含其子目录。规则仅在本设备生效。', '视频/\n素材/原片/');
    rules('excludedExtensions', '排除文件类型', '按扩展名排除上传和下载，使用换行或逗号分隔，带点或不带点均可。', '.mp4\n.zip');
    new Setting(el).setName('打开笔记库时同步').setDesc('自动同步仅在此目标首次手动同步成功后生效。')
      .addToggle(t => autoSave(t, 'autoOpen', Boolean(draft.autoOpen)));
    new Setting(el).setName('切回前台时同步').setDesc('返回 Obsidian 时自动同步。')
      .addToggle(t => autoSave(t, 'autoFocus', Boolean(draft.autoFocus)));
    new Setting(el).setName('停止编辑后同步').setDesc('文件变更后开始计时。继续编辑会重新计时。')
      .addDropdown(d => {
        d.addOption('0', '关闭');
        for (const seconds of [10, 30, 60, 120]) d.addOption(String(seconds), seconds + ' 秒后');
        autoSave(d, 'idleSeconds', String(draft.idleSeconds || 0), Number);
      });
    new Setting(el).setName('定时同步').setDesc('库打开期间运行。此目标首次手动同步完成后生效。')
      .addDropdown(d => {
        for (const [v, label] of [['0', '关闭'], ['5', '每 5 分钟'], ['15', '每 15 分钟'], ['30', '每 30 分钟'], ['60', '每小时']]) d.addOption(v, label);
        autoSave(d, 'minutes', String(draft.minutes), Number);
      });
    new Setting(el).setName('云端删除策略').setDesc('所有自动同步均遵循此策略。手动同步会先显示预览。')
      .addDropdown(d => {
        d.addOption('manual', '仅手动确认').addOption('scheduled', '允许自动删除');
        autoSave(d, 'deleteMode', draft.deleteMode);
      });
    positiveInteger('deleteBatchLimit', '批量删除确认阈值', '本地移入废纸篓、云端删除和云端移动总数达到此值时，须在预览中确认，其他文件仍可同步。');
    const feedback = el.createDiv({ attr: { 'aria-live': 'polite' } });
    const save = async (button, withPreview) => {
      const message = withPreview ? previewFeedback : feedback;
      button.setDisabled(true);
      message.setText('正在保存设置…');
      try {
        await plugin.configure({ ...draft }, { ...secrets });
        if (withPreview) {
          this.app.setting?.close();
          plugin.run(true);
        } else message.setText('已保存。');
      } catch (err) { message.setText(err.message); }
      finally { button.setDisabled(false); }
    };
    new Setting(el).setDesc('连接测试使用当前输入，在远端 .vault-s3-sync/ 下上传和清理测试对象。权限不足或桶开启版本控制时，可能保留测试对象或测试版本。')
      .addButton(b => b.setButtonText('测试连接').onClick(async () => {
        b.setDisabled(true);
        feedback.setText('正在检查远端连接和权限…');
        try {
          const items = await plugin.client(draft, secrets).diagnose();
          const icon = { ok: '✅', failed: '❌', skipped: '—' };
          feedback.empty();
          const list = feedback.createEl('ul');
          for (const { name, status, detail } of items) {
            list.createEl('li', { text: `${icon[status]} ${name} · ${status === 'skipped' ? '未检测 · ' : ''}${detail}` });
          }
        } catch (err) { feedback.setText('连接失败 · ' + err.message); }
        finally { b.setDisabled(false); }
      })).addButton(b => b.setButtonText('保存设置').onClick(() => save(b, false)));
    if (plugin.summary) el.createEl('p', { text: plugin.summary });
  }
}


function plainText(parent, text) {
  const el = parent.createEl('pre', { text });
  Object.assign(el.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '42vh', overflow: 'auto', userSelect: 'text' });
  return el;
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

class MergePage extends Modal {
  constructor(app, row, apply) {
    super(app);
    this.row = row;
    this.applyChoices = apply;
  }
  onOpen() {
    this.setTitle('合并预览 · ' + this.row.path);
    const plan = structuredClone(this.row.plan);
    showChoices(this.contentEl, plan);
    button(this.contentEl, '采用此结果并返回预览', () => {
      this.row.plan = plan;
      this.applyChoices();
      this.close();
    }, true);
  }
}

class HistoryPage extends Modal {
  constructor(app, context, finish) {
    super(app);
    this.context = context;
    this.finishHistory = finish;
  }
  onOpen() {
    this.setTitle('历史版本与合并 · ' + this.context.path);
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
    if (plan) showChoices(root, plan);
    else plainText(root, text);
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
