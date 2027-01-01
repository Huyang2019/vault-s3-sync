import { configGroups } from './config-schema.js';
import { isHistoryPath, isCanvas, canvasSummary } from './history.js';
import { mergedText } from './merge.js';
import { Notice, PluginSettingTab, Setting } from 'obsidian';
import { MIB, fold } from './sync.js';
import { eligibleNote } from './recycle.js';
import { SyncModal, icon, labels, bindCounts, decorate, plainText, button, date, showChoices } from './ui-common.js';

export { preview } from './preview.js';

function showLimits(app, plugin) {
  plugin.openLimits = true;
  app.setting.open();
  app.setting.openTabById(plugin.manifest.id);
}

export function confirmSwitch(plugin, { raw, encrypt, mixed, pending, source, skipped = new Set() }) {
  return new Promise(resolve => {
    plugin.dialog = new class extends SyncModal {
      onOpen() {
        this.setTitle(mixed ? '开启混合同步' : (pending ? '继续切换为' : '切换为') + (encrypt ? '端到端加密' : '明文同步'));
        const el = this.contentEl;
        const items = [...source].filter(([path]) => !skipped.has(path));
        const size = items.reduce((sum, [, item]) => sum + item.size, 0);
        el.createEl('p', { text: raw.root + '/' + raw.prefix });
        if (mixed) {
          el.createEl('p', { text: `保留 ${items.length} 个云端明文文件，共 ${(size / MIB).toFixed(2)} MiB。只登记清单，不重新上传文件。` });
          el.createEl('p', { text: '原文件名和内容仍对存储服务可见。新增和修改的文件会加密上传，核验后清理对应的旧明文。历史版本可能保留明文。请先暂停其他设备同步，更新云笺后在各端开启混合同步。' });
        } else {
          el.createEl('p', { text: `待处理 ${items.length} 个云端文件，共 ${(size / MIB).toFixed(2)} MiB。包含仅在云端的文件、按本机规则排除的文件、插件包和已同步的设置。` });
          if (skipped.size) el.createEl('p', { text: '自动跳过 ' + skipped.size + ' 个超限文件。' +
            (encrypt ? '这些文件的路径和内容仍以明文保存在云端。' : '这些文件仍为密文，再次开启加密时需使用原密码。') });
          if (!encrypt) el.createEl('p', { text: '关闭加密后，存储服务可读取文件路径、正文、附件、插件包和已同步的设置。' });
          el.createEl('p', { text: '请先备份并暂停其他设备同步。同名冲突会留到最后集中处理。每个目标文件回读校验一致后，才清理对应的云端原件。本地文件和云端历史版本保持不变。中断后请在本机继续。' });
        }
        const list = el.createDiv();
        Object.assign(list.style, { maxHeight: '32vh', overflow: 'auto', overflowWrap: 'anywhere' });
        pagedList(list, [...source], (parent, [path, item]) => new Setting(parent).setName(path)
          .setDesc(item.size + ' B' + (skipped.has(path) ? ' · 超限，自动跳过' : '')));
        new Setting(el)
          .addButton(b => b.setButtonText('取消').onClick(() => this.close()))
          .addButton(b => b.setCta().setButtonText(mixed ? '确认开启混合同步' : encrypt ? '确认加密并清理明文' : '确认转为明文并清理密文')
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
    el.createEl('p', { text: '无冲突文件已处理。保留两个版本时，' + target + '版沿用原名，另一份在原目录另存。采用单一版本或手动合并时，原件会按需存入「云笺迁移备份」。插件包副本也放入该目录，设置副本仅保存在云端设置目录。所有副本均按' + target + '模式保存。' });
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
          if (choices.get(row.path)?.choice !== 'merge') choose(row, batch);
        }
        show();
      }));
    for (const setting of [summary, controls]) setting.controlEl.style.flexWrap = 'wrap';
    const results = el.createDiv();
    const show = () => {
      results.empty();
      matches = conflicts.filter(row => fold(row.path).includes(query));
      search.setDesc('匹配 ' + matches.length + ' / ' + conflicts.length + ' 项。批量操作覆盖全部匹配页，保留手动合并结果。');
      pagedList(results, matches, (list, row) => {
        const { path, plainSize, encryptedSize } = row;
        const item = new Setting(list).setName(path).setDesc('明文 ' + plainSize + ' B · 加密版原文 ' + encryptedSize + ' B');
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

export class ConfigPicker extends SyncModal {
  constructor(plugin, selection, catalog, save) {
    super(plugin.app);
    Object.assign(this, { plugin, syncSelection: selection, catalog, save });
  }
  onOpen() {
    this.setTitle('Obsidian 设置同步');
    const root = this.contentEl;
    const toggles = new Map();
    const refresh = () => {
      const { enabled, ids } = this.syncSelection;
      master.setDesc((enabled ? '已开启' : '已关闭') + ' · 已选 ' + ids.length + ' 项，选择自动保存');
      this.toggle.setValue(enabled);
      this.preview.setDisabled(!enabled || !ids.length);
      for (const [id, t] of toggles) t.setValue(ids.includes(id));
    };
    const change = (enabled, ids) => {
      try {
        this.save({ enabled, ids });
        this.syncSelection = { enabled, ids };
      } catch (error) { new Notice('未能自动保存 · ' + error.message); }
      refresh();
    };
    const master = new Setting(root).setName('启用设置同步').addToggle(t => {
      this.toggle = t.onChange(value => {
        if (value !== this.syncSelection.enabled) change(value, this.syncSelection.ids);
      });
    });
    root.createEl('p', { text: '请在电脑和手机上勾选相同项目。所选设置随笔记同步，窗口布局、云笺配置和密钥留在本机。' });
    const actions = new Setting(root).addButton(b => b.setButtonText('完成').onClick(() => this.close()))
      .addButton(b => { this.preview = b.setCta().setButtonText('只预览所选设置').onClick(() => {
        this.close();
        this.plugin.app.setting?.close();
        this.plugin.run(true, 'settings');
      }); });
    decorate(actions, 'yj-actions');
    const add = (id, name, desc, blocked) => {
      new Setting(root).setName(name).setDesc(blocked || desc).addToggle(t => {
        toggles.set(id, t);
        const disable = () => t.setDisabled(Boolean(blocked && !this.syncSelection.ids.includes(id)));
        disable();
        t.onChange(checked => {
          if (checked === this.syncSelection.ids.includes(id)) return;
          const ids = new Set(this.syncSelection.ids);
          if (checked && !blocked) ids.add(id);
          else ids.delete(id);
          change(checked || this.syncSelection.enabled, [...ids]);
          disable();
        });
      });
    };
    const selectedFirst = (a, b) => Number(this.syncSelection.ids.includes(b)) - Number(this.syncSelection.ids.includes(a));
    for (const group of [...configGroups].sort(([a], [b]) => selectedFirst(a, b))) add(...group);
    root.createEl('h3', { text: '第三方插件设置' });
    const { items, warning } = this.catalog;
    if (warning || !items.length) root.createEl('p', { text: warning || '本机暂无可选插件。' });
    if (items.length) {
      root.createEl('p', { cls: 'yj-alert', text: '仅勾选可信插件。整个 data.json 可能包含私人数据或凭据，检测无法覆盖所有格式。' +
        (this.plugin.settings.encryptionId ? '' : '当前为明文同步。') });
      for (const item of [...items].sort((a, b) => selectedFirst(a.id, b.id))) add(item.id, item.name, item.desc, item.blocked);
    }
    refresh();
  }
  onClose() {
    if (this.plugin.browserPage === this) this.plugin.browserPage = null;
    this.contentEl.empty();
  }
}

export class PluginPicker extends SyncModal {
  constructor(plugin, selection, catalog, save, cleanup) {
    super(plugin.app);
    this.syncSelection = selection;
    this.catalog = catalog;
    this.save = save;
    this.onCleanupConfirmed = cleanup;
    this.plugin = plugin;
  }
  onOpen() {
    this.setTitle('插件同步');
    const root = this.contentEl;
    let ids = new Set(this.syncSelection.ids);
    let enabled = this.syncSelection.enabled;
    const master = new Setting(root).setName('启用插件同步').addToggle(t => {
      this.toggle = t.setValue(enabled).onChange(value => { if (value !== enabled) save(value, ids); });
    });
    root.createEl('p', { text: '开关和勾选自动保存。所选插件随笔记同步，高版本覆盖低版本。同版本有差异或需安装时，请手动预览。只勾选可信插件，本机设置和启用状态不变。' });
    const actions = new Setting(root).addButton(b => b.setButtonText('完成').onClick(() => this.close()))
      .addButton(b => { this.preview = b.setCta().setButtonText('只预览所选插件').onClick(() => {
        this.close();
        this.plugin.app.setting?.close();
        this.plugin.run(true, true);
      }); });
    decorate(actions, 'yj-actions');
    const refresh = () => {
      master.setDesc((enabled ? '已开启' : '已关闭') + ' · 本机已选 ' + ids.size + ' 个' +
        ' · 云端 ' + this.catalog.cloudCount + ' 个 · 远端目录 ' + this.catalog.prefix);
      this.preview.setDisabled(!enabled || !ids.size);
    };
    const save = (nextEnabled, nextIds) => {
      try {
        this.save({ enabled: nextEnabled, ids: [...nextIds] });
        enabled = nextEnabled;
        ids = nextIds;
        this.syncSelection = { enabled, ids: [...ids] };
      } catch (error) { new Notice('未能自动保存 · ' + error.message); }
      this.toggle.setValue(enabled);
      refresh();
    };
    refresh();
    const { items, warning } = this.catalog;
    if (warning) root.createEl('p', { text: warning });
    if (this.onCleanupConfirmed && this.catalog.cleanup) {
      const count = this.catalog.cleanup.length;
      new Setting(root).setName('清理云端残留插件')
        .setDesc(count ? '云端有 ' + count + ' 个插件未在本机安装。' : '没有待清理的云端插件。')
        .addButton(b => b.setButtonText('选择清理').setDisabled(!count).onClick(() => this.showCleanup()));
    }
    if (!items.length) return;
    const ordered = [...items].sort((a, b) => Number(ids.has(b.id)) - Number(ids.has(a.id)));
    const search = new Setting(root).setName('查找插件');
    const results = root.createDiv();
    let query = '', filter = 'all', matches = [];
    const selectable = item => !item.blocked && Boolean(item.cloud || item.version);
    const change = (entries, checked) => {
      const next = new Set(ids);
      let nextEnabled = enabled;
      for (const item of entries) {
        if (checked) {
          if (!selectable(item)) continue;
          next.add(item.id);
          nextEnabled = true;
        } else next.delete(item.id);
      }
      save(nextEnabled, next);
    };
    const show = () => {
      results.empty();
      matches = ordered.filter(item => {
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
            if (checked === ids.has(item.id)) return;
            change([item], checked);
            t.setValue(ids.has(item.id));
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
  showCleanup(chosen = new Set(), review = false) {
    const root = this.contentEl;
    root.empty();
    root.scrollTop = 0;
    const items = this.catalog.cleanup;
    const selected = items.filter(item => chosen.has(item.id) && !item.blocked);
    const describe = item => [item.name && item.id, item.cloudVersion && '云端 ' + item.cloudVersion,
      item.desktop && '仅桌面端', item.blocked].filter(Boolean).join(' · ');
    this.setTitle(review ? '确认清理云端备份' : '清理云端残留插件');
    if (review) {
      root.createEl('p', { cls: 'yj-alert', text: '将从云端目录「' + this.catalog.prefix + '」删除以下 ' + selected.length +
        ' 个插件包。每个插件会先备份到本机。其他设备已安装的插件和设置会保留。' });
      const actions = new Setting(root)
        .addButton(b => b.setButtonText('返回修改').onClick(() => this.showCleanup(chosen)))
        .addButton(b => {
          let submitted = false;
          b.buttonEl.addClass('yj-destructive');
          b.setCta().setButtonText('确认清理 ' + selected.length + ' 个').setDisabled(!selected.length).onClick(() => {
            if (!selected.length || submitted) return;
            submitted = true;
            b.setDisabled(true);
            this.close();
            return this.onCleanupConfirmed(selected);
          });
        });
      decorate(actions, 'yj-actions');
      pagedList(root, selected, (list, item) => new Setting(list).setName(item.name || item.id).setDesc(describe(item)));
      return;
    }
    root.createEl('p', { text: '仅列出本机未安装的云端插件，可能包含其他设备正在使用的插件。这里的勾选不影响同步设置。' });
    let next, matches, query = '';
    const actions = new Setting(root)
      .addButton(b => b.setButtonText('返回').onClick(() => { root.empty(); this.onOpen(); }))
      .addButton(b => { next = b.setCta().onClick(() => this.showCleanup(chosen, true)); });
    decorate(actions, 'yj-actions');
    const update = () => next.setButtonText('核对所选（' + chosen.size + '）').setDisabled(!chosen.size);
    const search = decorate(new Setting(root).setName('查找插件'), 'yj-search');
    const results = root.createDiv();
    const show = () => {
      results.empty();
      matches = items.filter(item => fold(item.id + ' ' + (item.name || '')).includes(query));
      search.setDesc('匹配 ' + matches.length + ' / ' + items.length + ' 个，批量选择包含所有匹配页。');
      if (!matches.length) results.createEl('p', { text: '没有匹配的插件。' });
      pagedList(results, matches, (list, item) => {
        new Setting(list).setName(item.name || item.id).setDesc(describe(item)).addToggle(t => {
          t.setDisabled(Boolean(item.blocked)).setValue(chosen.has(item.id)).onChange(value => {
            if (value && !item.blocked) chosen.add(item.id);
            else chosen.delete(item.id);
            update();
          });
        });
      });
      update();
    };
    search.addText(t => t.setPlaceholder('插件名称或 ID').onChange(value => { query = fold(value.trim()); show(); }))
      .addButton(b => b.setButtonText('全选匹配项').onClick(() => {
        for (const item of matches) if (!item.blocked) chosen.add(item.id);
        show();
      }))
      .addButton(b => b.setButtonText('清空选择').onClick(() => { chosen.clear(); show(); }));
    show();
  }
  onClose() {
    if (this.plugin.browserPage === this) this.plugin.browserPage = null;
    this.contentEl.empty();
  }
}

function lanSettings(group, lan, refresh) {
  let toggle, code, input, field, pair, copy, forget;
  new Setting(group).setName('启用局域网加速').setDesc(lan.mobile ?
    '在前台连接已配对的电脑，发现更新时自动执行双向同步。直传不可用时从云端下载。' :
    '仅在可信网络开启。电脑上传后通知手机，提供已同步的笔记和附件。可在「自动同步」设置停止编辑后上传。')
    .addToggle(t => {
      toggle = t;
      t.onChange(on => {
        // Obsidian also fires onChange when a status refresh calls setValue.
        if (on === !!lan.enabled) return;
        try { lan.enable(on); }
        catch (error) { t.setValue(!!lan.enabled); new Notice(error.message); }
      });
    });
  const details = group.createDiv();
  if (lan.mobile) {
    field = new Setting(details).setName('电脑配对码').setDesc('请在电脑的同一笔记库复制配对码。')
      .addText(t => {
        input = t;
        t.inputEl.type = 'password';
        t.inputEl.autocomplete = 'off';
        t.setPlaceholder('粘贴一次性配对码').onChange(value => { code = value; });
      });
    pair = new Setting(details).setName('连接电脑').addButton(b => b.setButtonText('配对').setCta().onClick(async () => {
      b.setDisabled(true);
      try {
        await lan.pair(code || '');
        new Notice('配对成功。');
      } catch (error) { new Notice(error.message); }
      finally { code = ''; input.setValue(''); b.setDisabled(false); }
    }));
  } else {
    copy = new Setting(details).setName('配对手机').setDesc('配对码两分钟内有效，仅可使用一次。请勿分享给他人。')
      .addButton(b => b.setButtonText('复制配对码').onClick(async () => {
        try {
          const invitation = lan.code();
          try { await navigator.clipboard.writeText(invitation); }
          catch { throw Error('无法复制，请允许剪贴板访问后重试。'); }
          new Notice('已复制，请在手机云笺的「局域网加速」中粘贴。');
        } catch (error) { new Notice(error.message); }
      }));
  }
  forget = new Setting(details).setName('已配对设备').addButton(b => b.setButtonText('解除配对').onClick(() => {
    try { lan.forget(); } catch (error) { new Notice(error.message); }
  }));
  lan.changed = () => {
    toggle.setValue(!!lan.enabled);
    details.style.display = lan.enabled ? '' : 'none';
    const paired = !!lan.peer;
    if (input) {
      if (!lan.enabled || paired) { input.setValue(''); code = ''; }
      field.settingEl.style.display = pair.settingEl.style.display = paired ? 'none' : '';
    }
    if (copy) copy.settingEl.style.display = paired ? 'none' : '';
    forget.settingEl.style.display = paired ? '' : 'none';
    forget.setDesc(lan.status);
    refresh();
  };
  lan.changed();
}

function forgotPassword(plugin, canReset, saved) {
  plugin.dialog = new class extends SyncModal {
    onOpen() {
      const el = this.contentEl;
      this.setTitle(canReset ? '重设加密密码' : '忘记加密密码');
      if (!canReset) {
        el.createEl('p', { text: '请在仍能同步此目录的设备上打开「云笺 → 端到端加密 → 忘记密码？」，重设密码后，再回到本机使用新密码解锁。' });
        el.createEl('p', { text: '若所有设备都无法解锁，忘记密码后就无法恢复云端密文。请先备份各设备上的本地文件，再用资料完整的设备选择新的空远端目录，设置新密码。保留原目录。' });
        button(el, '知道了', () => this.close());
        return;
      }
      const { bucket, prefix } = plugin.settings;
      el.createEl('strong', { cls: 'yj-target', text: bucket + ' / ' + prefix });
      el.createEl('p', { text: '使用本机解锁密钥重设密码，无需原密码。已有文件不会重传。请先暂停其他设备同步，改密后在各设备用新密码「重新解锁」。' });
      el.createEl('p', { text: '若本机无法解锁，请换到仍能同步的设备。如果所有设备都无法解锁，只能备份本地文件后另建空目录，原密文无法恢复。' });
      const values = ['', ''];
      this.clear = [];
      for (const [i, name] of ['新密码', '确认新密码'].entries()) {
        new Setting(el).setName(name).setDesc(i ? '' : '至少 12 个字符，请另行保管。').addText(t => {
          Object.assign(t.inputEl, { type: 'password', autocomplete: 'new-password', spellcheck: false, autocapitalize: 'off' });
          t.onChange(value => { values[i] = value; });
          this.clear.push(() => { values[i] = ''; t.setValue(''); });
        });
      }
      const feedback = el.createDiv({ cls: 'yj-feedback', attr: { 'aria-live': 'polite' } });
      new Setting(el).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
        .addButton(b => b.setCta().setButtonText('确认重设密码').onClick(async () => {
          if (this.saving) return;
          this.saving = true;
          el.inert = true;
          feedback.setText('正在核验并重设密码…');
          try {
            await plugin.resetPassword(...values);
            saved();
            if (!this.closed) this.close();
            new Notice('加密密码已重设。请在其他设备用新密码「重新解锁」。', 10000);
          } catch (error) {
            if (this.closed) new Notice(error.message, 10000);
            else {
              feedback.classList.toggle('is-error', true);
              feedback.setText(error.message);
            }
          } finally {
            this.saving = false;
            el.inert = false;
          }
        }));
    }
    onClose() {
      this.closed = true;
      for (const clear of this.clear || []) clear();
      if (plugin.dialog === this) plugin.dialog = null;
    }
  }(plugin.app);
  plugin.dialog.open();
}

export class SyncSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  hide() {
    if (this.plugin.lan) this.plugin.lan.changed = null;
    this.legacyCheck = this.page = null;
  }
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
        if (encryption.enabled === value) return;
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
    const forgot = button(el, '忘记密码？', () => {
      if (plugin.busy || plugin.loadingPlugins || plugin.dialog) return new Notice('请先完成或取消当前操作。');
      const current = plugin.settings.encryptionId && !targetChanged() && !pending;
      if (current && (Boolean(draft.mixed) !== Boolean(plugin.settings.mixed) ||
          Object.keys(secrets).some(k => secrets[k] !== savedSecrets[k]))) {
        return new Notice('请先保存或撤销对混合同步或存储凭据的修改。');
      }
      if (current) {
        clearPasswords();
        refreshLock();
        edited();
      }
      forgotPassword(plugin, current && plugin.hasUnlockKey(), () => {
        draft.encryptionId = plugin.settings.encryptionId;
        draft.encryptionScopeId = plugin.settings.encryptionScopeId;
        if (this.page === el) edited();
      });
    });
    forgot.addClass('yj-forgot');
    let mixedToggle;
    const mixed = new Setting(lock.settingEl).setName('混合同步').addToggle(t => {
      mixedToggle = t;
      t.setValue(Boolean(draft.mixed)).onChange(value => {
        if (value === Boolean(draft.mixed)) return;
        if (value) draft.mixed = true;
        else delete draft.mixed;
        refreshLock();
        edited();
      });
    });
    decorate(mixed, 'yj-mixed');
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
      const show = pending || (hasLegacy && encryption.enabled && !draft.mixed && !plugin.settings.mixed && !targetChanged());
      migration.settingEl.style.display = show ? '' : 'none';
    };
    const checkMigration = async () => {
      const check = this.legacyCheck = {};
      hasLegacy = false;
      refreshMigration();
      if (pending || plugin.settings.mixed || !plugin.settings.encryptionId || !plugin.hasLegacyPlaintext) return;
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
      mixed.settingEl.style.display = encryption.enabled && !pending ? '' : 'none';
      mixedToggle.setValue(Boolean(draft.mixed));
      mixed.setDesc(plugin.settings.mixed && !draft.mixed && !targetChanged() ?
        '保存后将预览剩余明文，确认后转为全量加密。' :
        '保留云端已有明文，不重复上传。新增和修改的文件加密。旧文件名和内容仍可见。');
      const setupKey = encryption.enabled && !pending && (!saved || targetChanged());
      unlockButton.buttonEl.style.display = !setupKey && ((saved && encryption.enabled) || pending) ? '' : 'none';
      unlockButton.setButtonText(unlocking ? '取消解锁' : '重新解锁');
      forgot.style.display = encryption.enabled && !pending ? '' : 'none';
      keyFields.style.display = setupKey || unlocking ? '' : 'none';
      repeat.settingEl.style.display = setupKey ? '' : 'none';
      refreshMigration();
      migration.setName(pending?.remaining ? '迁移冲突待处理' : pending ? '切换未完成' : '旧明文文件');
      switchButton.setButtonText(pending ? '继续切换' : '迁移遗留明文');
      lock.setDesc(pending ? '常规同步已暂停。请在本机继续切换为' + (pending.encrypt ? '端到端加密' : '明文同步') + '，已完成的文件无需重传。' :
        encryption.enabled ? (!setupKey ?
        (unlocking ? '填写当前加密密码后点「保存并预览」。' : plugin.settings.mixed ? '已开启混合同步。' : '已开启，常规同步只读取密文。') :
        draft.mixed ? '填写密码并保存。首次开启混合同步时，先核对要保留的明文清单。' :
        '填写密码并保存，可加密文件名、笔记、附件、插件包和所选设置。已有明文时会先显示迁移清单。') :
        (saved ? '保存并确认后，当前目录将转为明文同步。' : '未开启。开启后请填写密码并保存。'));
    };
    refreshLock();
    checkMigration();
    const dirty = () => encryption.enabled !== Boolean(plugin.settings.encryptionId) ||
      Boolean(draft.mixed) !== Boolean(plugin.settings.mixed) || Boolean(encryption.password || encryption.confirmation) ||
      Object.keys(draft).some(k => draft[k] !== plugin.settings[k]) ||
      Object.keys(secrets).some(k => secrets[k] !== savedSecrets[k]);
    const closeForPreview = () => {
      if (this.page === el && !dirty()) this.app.setting?.close();
    };
    const syncPicker = (title, type, glyph, mode, selection, pick, describe) => {
      const checkSaved = () => {
        if (!pending && !dirty()) return true;
        new Notice(pending ? '请先完成加密模式切换。' : '请先点顶部的「保存并预览」。');
        return false;
      };
      let quickPreview;
      const label = '同步已选' + type;
      const row = new Setting(el).setName(title)
        .addButton(b => b.setButtonText('选择' + type).onClick(() => { if (checkSaved()) pick(update); }))
        .addButton(b => {
          quickPreview = b.setButtonText(label).onClick(async () => {
            if (!checkSaved()) return;
            b.setDisabled(true).setButtonText('正在检查…');
            try { await plugin.run(true, mode, closeForPreview); }
            finally {
              b.setButtonText(label);
              if (this.page === el) update();
            }
          });
        });
      decorate(row, 'yj-packages', glyph);
      const update = () => {
        const selected = selection();
        quickPreview.setDisabled(!selected?.enabled || !selected.ids.length);
        row.setDesc(describe(selected));
      };
      update();
      return update;
    };
    const refreshPlugins = syncPicker('插件同步', '插件', 'blocks', true,
      () => plugin.pluginSelection?.(), update => plugin.pickPlugins(update),
      selection => !selection?.enabled ? '已关闭。选择插件后可随笔记同步。' :
        selection.ids.length ? '已选 ' + selection.ids.length + ' 个，随笔记同步，高版本优先。' : '已开启，请选择要同步的插件。');
    const refreshConfig = syncPicker('Obsidian 设置同步', '设置', 'sliders-horizontal', 'settings',
      () => plugin.configSelection?.(), update => plugin.pickConfig(update),
      selection => !selection?.enabled ? '已关闭。可按需同步编辑器、外观和插件设置等。' :
        selection.ids.length ? '已选 ' + selection.ids.length + ' 项，随笔记同步。' : '已开启，请选择要同步的设置。');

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
      refreshConfig();
    };
    const connection = () => section('存储连接与密钥', 'server', s =>
      s.bucket ? s.bucket + ' · 测试连接与管理凭据' : '填写存储桶、服务地址和密钥', setup && !limitsRequested);
    const first = setup && !limitsRequested ? connection() : null;
    const automatic = section('自动同步', 'refresh-cw', s => [
      s.autoOpen && '打开库', s.autoFocus && '回到前台', s.idleSeconds && '停止编辑 ' + s.idleSeconds + ' 秒后',
      s.minutes && '每 ' + s.minutes + ' 分钟'
    ].filter(Boolean).join(' · ') || '已关闭');
    if (plugin.lan) lanSettings(section('局域网加速', 'wifi', () => plugin.lan.status), plugin.lan, refresh);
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
        if (plugin.settings.encryptionScopeId) draft.encryptionScopeId = plugin.settings.encryptionScopeId;
        else delete draft.encryptionScopeId;
        if (!plugin.settings.mixed) delete draft.mixed;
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
    const files = app.vault.getFiles().filter(file => eligibleNote(file.path, local, excluded));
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
