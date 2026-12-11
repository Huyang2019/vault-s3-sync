import { Modal, PluginSettingTab, Setting } from 'obsidian';
import { needsVersionChoice } from './sync.js';

const labels = { up: '上传', down: '下载', deleteRemote: '删除云端', conflict: '两端冲突', review: '待核对', missing: '单侧移除', skip: '跳过' };
const options = { up: '采用本地', down: '采用云端' };

class Preview extends Modal {
  constructor(app, rows, target, stats, resolve) {
    super(app);
    this.items = rows.filter(row => labels[row.action]);
    this.target = target;
    this.stats = stats;
    this.resolve = resolve;
    this.page = 0;
  }
  onOpen() {
    this.setTitle('同步预览');
    this.contentEl.createEl('p', { text: this.target });
    this.contentEl.createEl('p', { text: '复用本地校验结果 ' + this.stats.hits + ' 个，本次读取 ' + this.stats.reads + ' 个文件。' });
    const counts = new Map();
    for (const row of this.items) counts.set(row.action, (counts.get(row.action) || 0) + 1);
    this.contentEl.createEl('p', { text: counts.size ? [...counts].map(([key, n]) => labels[key] + ' ' + n).join(' · ') : '两端文件内容一致。' });
    if (counts.has('conflict') || counts.has('review')) this.contentEl.createEl('p', { text: '冲突和待核对文件默认跳过。手动选择版本后，另一份会存入库内的「云笺冲突副本」。' });
    if (counts.has('deleteRemote')) this.contentEl.createEl('p', { text: '执行同步会处理标为「删除云端」的文件。你可以逐项跳过或恢复到本地。' });
    if (counts.has('missing')) this.contentEl.createEl('p', { text: '「单侧移除」默认保留现状。你可以逐项恢复。' });
    this.list = this.contentEl.createDiv({ cls: 'vault-s3-plan' });
    this.showPage();
    new Setting(this.contentEl).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setCta().setButtonText(this.items.length ? '执行同步' : '确认完成').onClick(() => {
        this.approved = true;
        this.close();
      }));
  }
  showPage() {
    this.list.empty();
    const size = 40;
    for (const row of this.items.slice(this.page * size, (this.page + 1) * size)) {
      const choosingVersion = needsVersionChoice(row.action);
      const blockedOption = choosingVersion ? row.blocked?.up : row.action === 'deleteRemote' ? row.blocked?.down : '';
      const description = [row.reason || labels[row.action], blockedOption].filter(Boolean).join(' · ');
      const setting = new Setting(this.list).setName(row.path).setDesc(description);
      if (choosingVersion || row.action === 'missing' || row.action === 'deleteRemote') setting.addDropdown(d => {
        if (row.action === 'deleteRemote') d.addOption('', '删除云端').addOption('skip', '跳过本次');
        else d.addOption('', '跳过');
        if (choosingVersion) {
          for (const [k, label] of Object.entries(options)) if (!row.blocked?.[k]) d.addOption(k, label);
        } else if (row.entry) {
          if (!row.blocked?.down) d.addOption('down', '恢复到本地');
        } else d.addOption('up', '恢复到云端');
        d.setValue(row.choice || '').onChange(v => { row.choice = v; });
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
    this.resolve(!!this.approved);
  }
}

export function preview(app, rows, target, plugin, stats) {
  return new Promise(resolve => {
    plugin.dialog = new Preview(app, rows, target, stats, value => { plugin.dialog = null; resolve(value); });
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
    for (const [key, action] of [['uploadLimitMiB', '上传'], ['downloadLimitMiB', '下载']]) {
      new Setting(el).setName('单文件' + action + '上限（MiB）').setDesc('超出上限的文件会跳过' + action + '。')
        .addText(t => {
          t.inputEl.type = 'number';
          t.inputEl.min = '1';
          t.inputEl.step = '1';
          t.setValue(String(draft[key])).onChange(v => { draft[key] = Number(v); });
        });
    }
    new Setting(el).setName('定时同步').setDesc('库打开期间运行。此目标首次手动同步完成后生效。')
      .addDropdown(d => {
        for (const [v, label] of [['0', '关闭'], ['5', '每 5 分钟'], ['15', '每 15 分钟'], ['30', '每 30 分钟'], ['60', '每小时']]) d.addOption(v, label);
        d.setValue(String(draft.minutes)).onChange(v => { draft.minutes = Number(v); });
      });
    const feedback = el.createEl('p', { attr: { 'aria-live': 'polite' } });
    new Setting(el).addButton(b => b.setButtonText('测试连接').onClick(async () => {
      b.setDisabled(true);
      try {
        await plugin.client(draft, secrets).page(null, '1');
        feedback.setText('✅ 已连接，远端目录可读取。写入权限会在首次上传时验证。');
      } catch (err) { feedback.setText('连接失败 · ' + err.message); }
      finally { b.setDisabled(false); }
    })).addButton(b => b.setCta().setButtonText('保存设置').onClick(() => {
      try { plugin.configure(draft, secrets); feedback.setText('已保存。点击下方按钮预览同步。'); }
      catch (err) { feedback.setText(err.message); }
    }));
    new Setting(el).setName('手动同步').setDesc('使用已保存的设置，先预览每个文件的变更。')
      .addButton(b => b.setButtonText('预览同步').onClick(() => {
        this.app.setting?.close();
        plugin.run(true);
      }));
    if (plugin.summary) el.createEl('p', { text: plugin.summary });
  }
}

