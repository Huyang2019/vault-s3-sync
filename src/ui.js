import { Modal, PluginSettingTab, Setting } from 'obsidian';
import { needsVersionChoice, wantsRemoteDelete } from './sync.js';

const labels = { up: '上传', down: '下载', deleteRemote: '删除云端', conflict: '两端冲突', review: '待核对', missing: '单侧移除', skip: '跳过', excluded: '按规则排除' };
const options = { up: '采用本地', down: '采用云端' };

class Preview extends Modal {
  constructor(app, rows, target, stats, deleteBatchLimit, resolve) {
    super(app);
    this.items = rows.filter(row => labels[row.action]);
    this.target = target;
    this.stats = stats;
    this.deleteBatchLimit = deleteBatchLimit;
    this.resolve = resolve;
    this.page = 0;
    this.batchApproved = false;
  }
  onOpen() {
    this.setTitle('同步预览');
    this.contentEl.createEl('p', { text: this.target });
    this.contentEl.createEl('p', { text: '复用本地校验结果 ' + this.stats.hits + ' 个，本次读取 ' + this.stats.reads + ' 个文件。' });
    if (this.stats.verifiedByOssCrc64) this.contentEl.createEl('p', {
      text: `OSS CRC-64 核对一致，${this.stats.verifiedByOssCrc64} 个文件已记入同步记录。`
    });
    const counts = new Map();
    for (const row of this.items) counts.set(row.action, (counts.get(row.action) || 0) + 1);
    this.contentEl.createEl('p', { text: counts.size ? [...counts].map(([key, n]) => labels[key] + ' ' + n).join(' · ') : '两端文件内容一致。' });
    if (counts.has('conflict') || counts.has('review')) this.contentEl.createEl('p', { text: '冲突和待核对文件默认保留两端。选择可用版本后，另一份会存入库内的「云笺冲突副本」。' });
    if (counts.has('deleteRemote')) this.contentEl.createEl('p', { text: '标为「删除云端」的文件可逐项跳过或恢复到本地。' });
    if (counts.has('missing')) this.contentEl.createEl('p', { text: '「单侧移除」默认保留现状。你可以逐项恢复。' });
    this.list = this.contentEl.createDiv({ cls: 'vault-s3-plan' });
    this.showPage();
    this.deleteReview = new Setting(this.contentEl).setName('确认批量删除').addToggle(toggle => {
      this.batchToggle = toggle.setValue(false).onChange(approved => {
        this.batchApproved = approved;
        this.updateDeleteReview();
      });
    });
    new Setting(this.contentEl).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => {
        this.execute = b.setCta().onClick(() => { this.approved = true; this.close(); });
      });
    this.updateDeleteReview();
  }
  updateDeleteReview() {
    const count = this.items.filter(wantsRemoteDelete).length;
    const batch = count >= this.deleteBatchLimit;
    const hasChanges = this.items.some(row => ['up', 'down', 'deleteRemote'].includes(row.choice || row.action));
    this.deleteReview.settingEl.style.display = batch ? '' : 'none';
    this.deleteReview.setDesc(`已选择删除 ${count} 个云端文件。开启后执行本批删除。`);
    this.execute.setButtonText(batch && !this.batchApproved ? '仅同步其他文件' : hasChanges ? '执行同步' : '确认完成');
  }
  showPage() {
    this.list.empty();
    const size = 40;
    for (const row of this.items.slice(this.page * size, (this.page + 1) * size)) {
      const choosingVersion = needsVersionChoice(row.action);
      const canChooseVersion = choosingVersion && (!row.blocked?.up || !row.blocked?.down);
      const blockedOption = row.action === 'deleteRemote' ? row.blocked?.down : '';
      const description = [row.reason || labels[row.action], blockedOption].filter(Boolean).join(' · ');
      const setting = new Setting(this.list).setName(row.path).setDesc(description);
      if (canChooseVersion || row.action === 'missing' || row.action === 'deleteRemote') setting.addDropdown(d => {
        if (row.action === 'deleteRemote') d.addOption('', '删除云端').addOption('skip', '跳过本次');
        else d.addOption('', '跳过');
        if (choosingVersion) {
          for (const [k, label] of Object.entries(options)) if (!row.blocked?.[k]) d.addOption(k, label);
        } else if (row.entry) {
          if (!row.blocked?.down) d.addOption('down', '恢复到本地');
        } else d.addOption('up', '恢复到云端');
        d.setValue(row.choice || '').onChange(v => {
          row.choice = v;
          if (row.action === 'deleteRemote') {
            this.batchApproved = false;
            this.batchToggle.setValue(false);
          }
          this.updateDeleteReview();
        });
      });
    }
    if (this.items.length > size) {
      const pages = Math.ceil(this.items.length / size);
      new Setting(this.list).setName((this.page + 1) + ' / ' + pages)
        .addButton(b => b.setButtonText('上一页').setDisabled(!this.page).onClick(() => { this.page--; this.showPage(); }))
        .addButton(b => b.setButtonText('下一页').setDisabled(this.page + 1 === pages).onClick(() => { this.page++; this.showPage(); }));
    }
  }
  onClose() {
    this.contentEl.empty();
    this.resolve(this.approved ? { batchApproved: this.batchApproved } : null);
  }
}

export function preview(app, rows, target, plugin, stats) {
  return new Promise(resolve => {
    plugin.dialog = new Preview(app, rows, target, stats, plugin.settings.deleteBatchLimit,
      value => { plugin.dialog = null; resolve(value); });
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
      .addToggle(t => t.setValue(draft.pathStyle).onChange(v => { draft.pathStyle = v; }));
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
    new Setting(el).setName('定时同步').setDesc('库打开期间运行。此目标首次手动同步完成后生效。')
      .addDropdown(d => {
        for (const [v, label] of [['0', '关闭'], ['5', '每 5 分钟'], ['15', '每 15 分钟'], ['30', '每 30 分钟'], ['60', '每小时']]) d.addOption(v, label);
        d.setValue(String(draft.minutes)).onChange(v => { draft.minutes = Number(v); });
      });
    new Setting(el).setName('云端删除策略').setDesc('选择定时同步是否将本地删除同步到云端。手动同步会先显示预览。')
      .addDropdown(d => d.addOption('manual', '仅手动确认').addOption('scheduled', '允许定时删除')
        .setValue(draft.deleteMode).onChange(v => { draft.deleteMode = v; }));
    positiveInteger('deleteBatchLimit', '批量删除确认阈值', '单轮待删文件数达到此值时，须在预览中确认，其他文件仍可同步。');
    const feedback = el.createDiv({ attr: { 'aria-live': 'polite' } });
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
      })).addButton(b => b.setCta().setButtonText('保存设置').onClick(async () => {
        b.setDisabled(true);
        feedback.setText('正在保存设置…');
        try { await plugin.configure({ ...draft }, { ...secrets }); feedback.setText('已保存。点击下方按钮预览同步。'); }
        catch (err) { feedback.setText(err.message); }
        finally { b.setDisabled(false); }
      }));
    new Setting(el).setName('手动同步').setDesc('使用已保存的设置，先预览每个文件的变更。')
      .addButton(b => b.setButtonText('预览同步').onClick(() => {
        this.app.setting?.close();
        plugin.run(true);
      }));
    if (plugin.summary) el.createEl('p', { text: plugin.summary });
  }
}

