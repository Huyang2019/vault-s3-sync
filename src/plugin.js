import { invalidateRestore } from './cloud-index.js';
import { Notice, Platform, Plugin, requestUrl, TFolder } from 'obsidian';
import styles from './styles.css';
import { isHistoryPath, isCanvas } from './history.js';
import { noteText, commitNote } from './merge.js';
import { S3, sha256, destination, PLUGIN_PREFIX } from './s3.js';
import { openRemote, setupEncryption, resetPassword, originalId, savedUnlockKey } from './encryption.js';
import { hasLegacyPlaintext, planSwitch, runSwitch } from './migration.js';
import { CONFIG_PREFIX } from './config-schema.js';
import { configCatalog, readConfigSelection, saveConfigSelection, planConfig, applyConfig } from './config-sync.js';
import { cleanPluginBackups, pluginCatalog, readSelection, saveSelection, planPlugins, applyPlugins, recoverPluginInstall } from './plugins.js';
import { MIB, DEFAULT_LIMIT_MIB, DEFAULT_DELETE_BATCH_LIMIT, validLimitMiB, validDeleteBatchLimit, compileExclusions, pathIssue, carryBaselines, planSync, applyPlan } from './sync.js';
import { Lan, downloads } from './lan.js';
import { LocalVault } from './local.js';
import { openIndex, forgetMatchingBaselines } from './state.js';
import { DigestCache } from './digests.js';
import { ScanSession } from './scan.js';
import { readActivity, saveActivity, startActivity } from './activity.js';
import { eligibleNote, restoreDeletedNote } from './recycle.js';
import { SyncSettings, recyclePage, preview, confirmSwitch, resolveSwitchConflicts, historyPage, ActivityPage, NotePicker, CloudFilesPage, PluginPicker, ConfigPicker } from './ui.js';
import { CloudPlaceholders } from './placeholders.js';
import { SyncScheduler } from './scheduler.js';
import { ProgressPanel, SyncCancelled } from './progress.js';

const NS = 'vault-s3-sync-';
const switchKey = settings => NS + 'switch-' + destination({ ...settings, encryptionId: undefined }).scope;
const keys = { accessKeyId: 'access-key', secretAccessKey: 'secret-key', sessionToken: 'session-token' };

export default class VaultS3Sync extends Plugin {
  async onload() {
    // Keep the two-file distribution and remove scoped styles on hot reload.
    const style = document.head.createEl('style', { text: styles });
    this.register(() => style.remove());
    const saved = this.app.loadLocalStorage(NS + 'settings');
    this.settings = { region: 'us-east-1', bucket: '', prefix: 'obsidian/' + this.app.vault.getName(),
      endpoint: '', pathStyle: true, minutes: 0, autoOpen: false, autoFocus: false, idleSeconds: 0,
      excludedFolders: '', excludedExtensions: '', ...saved };
    for (const key of ['uploadLimitMiB', 'downloadLimitMiB']) {
      if (!validLimitMiB(this.settings[key])) this.settings[key] = DEFAULT_LIMIT_MIB;
    }
    if (this.settings.deleteMode !== 'scheduled') this.settings.deleteMode = 'manual';
    if (!validDeleteBatchLimit(this.settings.deleteBatchLimit)) this.settings.deleteBatchLimit = DEFAULT_DELETE_BATCH_LIMIT;
    this.vaultId = this.app.loadLocalStorage(NS + 'device-vault') || crypto.randomUUID();
    this.app.saveLocalStorage(NS + 'device-vault', this.vaultId);
    this.local = new LocalVault(this.app.vault);
    try {
      const recovered = await recoverPluginInstall(this);
      if (recovered) new Notice('云笺已核对并恢复插件文件 · ' + recovered + '，请重启 Obsidian。', 9000);
    } catch (error) { new Notice('云笺 · ' + error.message, 10000); }
    this.scan = new ScanSession();
    if (this.local.mobile) {
      const open = files => {
        this.browserPage = new CloudFilesPage(this, files);
        this.browserPage.open();
      };
      this.placeholders = new CloudPlaceholders(this, open);
      this.addCommand({ id: 'cloud-only-files', name: '查看未同步的大文件', callback: () => open(this.placeholders.files) });
      this.registerEvent(this.app.workspace.on('layout-change', () => this.placeholders.schedule()));
    }
    this.scheduler = new SyncScheduler(() => this.run(false));
    this.lan = new Lan(this, requestUrl, () => ({ http: require('http'), os: require('os') }));
    const changed = (file, oldPath, modified) => {
      if (modified === true && !(file instanceof TFolder)) this.scan.modified(file);
      else this.scan.changed(file.path, oldPath, file instanceof TFolder);
      this.local.invalidate(file);
      if (this.placeholders?.files.length && (file instanceof TFolder || this.placeholders.paths.has(file.path))) {
        this.placeholders.schedule(true);
      }
      if (this.local.writing.has(file.path)) return;
      if (oldPath) this.local.renamed(file, oldPath);
      if (!this.settings.idleSeconds || (!oldPath && file instanceof TFolder)) return;
      const included = path => path && !pathIssue(path, this.local.configDir) && !this.excluded(path);
      if (included(file.path) || included(oldPath)) this.scheduler.changed();
    };
    this.excluded = compileExclusions(this.settings);
    for (const event of ['modify', 'delete']) {
      this.registerEvent(this.app.vault.on(event, file => changed(file, undefined, event === 'modify')));
    }
    this.registerEvent(this.app.vault.on('rename', changed));
    const foreground = () => { if (!document.hidden) { this.scheduler.foreground(); this.lan.poll(); } };
    this.registerDomEvent(window, 'focus', foreground);
    this.registerDomEvent(document, 'visibilitychange', foreground);
    this.summary = this.app.loadLocalStorage(NS + 'summary') || '';
    if (Platform.isDesktopApp) {
      this.status = this.addStatusBarItem();
      this.status.setAttribute('aria-label', '云笺 S3 同步');
      this.status.setText(this.summary || '云笺 · 待同步');
      this.registerDomEvent(this.status, 'click', () => this.run(true));
    }
    this.addRibbonIcon('cloud-upload', '云笺 · 预览同步', () => this.run(true));
    this.addCommand({ id: 'preview-sync', name: '预览并同步', callback: () => this.run(true) });
    this.addCommand({ id: 'full-preview-sync', name: '完整检查并预览同步',
      callback: () => this.run(true, false, undefined, true) });
    this.addCommand({ id: 'sync-history', name: '同步历史记录', callback: () => this.showActivity() });
    this.addCommand({ id: 'sync-plugins', name: '选择并同步插件', callback: () => this.pickPlugins() });
    this.addCommand({ id: 'sync-settings', name: '选择并同步 Obsidian 设置', callback: () => this.pickConfig() });
    this.addCommand({ id: 'cloud-recycle-bin', name: '云端回收站', callback: () => this.recycleBin() });
    this.addCommand({ id: 'restore-note', name: '历史版本恢复', callback: () => this.pickHistory() });
    this.addCommand({ id: 'note-history', name: '历史版本与合并', callback: () => this.history(this.app.workspace.getActiveFile()) });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file?.extension && isHistoryPath(file.path)) menu.addItem(item => item.setTitle(isCanvas(file.path) ? '云笺 · 历史版本恢复' : '云笺 · 历史版本与合并')
        .setIcon('history').onClick(() => this.history(file)));
    }));
    this.addCommand({ id: 'pause-resume-sync', name: '暂停或继续同步', checkCallback: checking => {
      if (!this.progress) return false;
      if (!checking) {
        this.progress.job.toggle();
        this.progress.show();
      }
      return true;
    } });
    this.addSettingTab(new SyncSettings(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      // During vault indexing Obsidian also emits create for pre-existing files.
      this.registerEvent(this.app.vault.on('create', file => changed(file)));
      this.placeholders?.restore();
      this.scheduler.configure(this.settings);
      this.scheduler.opened();
      this.lan.restore();
    });
  }
  onunload() {
    this.stopped = true;
    this.placeholders?.close();
    this.browserPage?.close();
    this.dialog?.close();
    this.lan?.stop();
    this.scheduler?.stop();
    this.progress?.job.cancel();
    this.progress?.hide();
  }
  secrets() {
    return Object.fromEntries(Object.entries(keys).map(([field, id]) =>
      [field, this.app.secretStorage.getSecret(NS + id) || '']));
  }
  client(settings = this.settings, credentials = this.secrets()) {
    if (!settings.bucket || !credentials.accessKeyId || !credentials.secretAccessKey) throw Error('请在「云笺 S3 同步」设置中填写 Bucket 和密钥。');
    return new S3(settings, credentials, requestUrl);
  }
  saveOption(key, value) {
    if (this.stopped) throw Error('插件已停用。');
    if (this.busy) throw Error('云笺正在同步或保存设置，请稍后重试。');
    if (key === 'pathStyle' && this.pendingSwitch()) throw Error('请先完成加密模式切换。');
    const next = { ...this.settings, [key]: value };
    this.app.saveLocalStorage(NS + 'settings', next);
    this.settings = next;
    if (key === 'pathStyle') {
      this.lan.restore();
      this.resetSummary();
      this.placeholders?.restore();
    }
    if (['autoOpen', 'autoFocus', 'idleSeconds', 'minutes'].includes(key)) this.scheduler.configure(next);
  }
  resetSummary() {
    this.summary = '';
    this.status?.setText('云笺 · 待同步');
    this.app.saveLocalStorage(NS + 'summary', '');
  }
  pendingSwitch(settings = this.settings) {
    if (!settings.bucket) return;
    try { return this.app.loadLocalStorage(switchKey(settings)); }
    catch { return; }
  }
  async hasLegacyPlaintext(active) {
    return hasLegacyPlaintext(this.client(), this.local.configDir, () => !this.stopped && active());
  }
  async previousSync(settings) {
    const { scope } = destination(settings);
    const time = this.app.loadLocalStorage(NS + 'ready-' + scope);
    if (!time) return;
    const index = await openIndex(this.vaultId, scope);
    try { return { time, baseline: await index.load() }; }
    finally { index.close(); }
  }
  async switchMode(raw, draft, encryption, pinned, pending) {
    const options = { ...encryption, encrypt: encryption.enabled, pinned, configDir: this.local.configDir,
      mixed: draft.mixed, leavingMixed: Boolean(pinned && this.settings.mixed && !draft.mixed),
      limitMiB: Math.min(draft.uploadLimitMiB, draft.downloadLimitMiB) };
    const plan = await planSwitch(raw, this.app.secretStorage, options, pending);
    if (this.stopped) throw Error('插件已停用。');
    if (plan.secure && options.encrypt && !pinned) {
      const origin = await originalId(plan.secure, plan.id);
      if (origin !== plan.id) draft.encryptionScopeId = origin;
    }
    if (plan.mixed) {
      if (!plan.mixedMarker && !await confirmSwitch(this, plan)) throw Error('已取消混合同步，云端文件未改动。');
      return runSwitch(plan, options, { active: () => { if (this.stopped) throw Error('插件已停用。'); } });
    }
    if (!pending && !plan.source.size && options.encrypt && !plan.plainMarker && !plan.mixedMarker) {
      if (encryption.cleanup) throw Error('未找到需要迁移的旧明文文件。');
      return { id: plan.id || await setupEncryption(raw, this.app.secretStorage, encryption.password, encryption.confirmation) };
    }
    if (!await confirmSwitch(this, plan)) throw Error('已取消切换，云端文件未改动。');
    const token = pending?.token || crypto.randomUUID();
    const journal = await openIndex(this.vaultId, 'switch:' + token);
    const active = () => {
      if (this.stopped || this.progress?.job.cancelled) throw new SyncCancelled();
    };
    try {
      active();
      this.progress = new ProgressPanel(Notice, this.status, true);
      const result = await runSwitch(plan, options, {
        journal, token, progress: this.progress.job, active,
        resolveConflicts: async details => {
          active();
          this.progress.hide();
          this.status?.setText('云笺 · 待处理 ' + details.conflicts.length + ' 个冲突');
          const choices = await resolveSwitchConflicts(this, details);
          active();
          if (choices?.size) this.progress.show();
          return choices;
        },
        remember: task => {
          this.app.saveLocalStorage(switchKey(draft), task);
          if (this.pendingSwitch(draft)?.token !== task.token) throw Error('无法在本机保存切换进度。');
        }
      });
      return { ...result, token };
    } catch (error) {
      if (error instanceof SyncCancelled) throw Error('已停止本轮切换。再次保存可继续，已校验并清理的文件无需重传。');
      throw error;
    } finally {
      journal.close();
      this.progress?.hide();
      this.progress = null;
      if (!this.stopped) this.status?.setText(this.summary || '云笺 · 待同步');
    }
  }
  async withTask(task) {
    this.busy = true;
    this.scheduler.setBusy(true);
    try {
      return await task();
    } finally {
      this.busy = false;
      this.scheduler.setBusy(false);
    }
  }
  hasUnlockKey() {
    return Boolean(savedUnlockKey(this.app.secretStorage, this.settings.encryptionId));
  }
  async resetPassword(password, confirmation) {
    if (this.busy || this.loadingPlugins) throw Error('请先完成或取消当前同步预览。');
    if (this.pendingSwitch()) throw Error('请先完成加密模式切换。');
    const { encryptionId, encryptionScopeId = encryptionId } = this.settings;
    const active = () => { if (this.stopped) throw Error('插件已停用。'); };
    active();
    return this.withTask(async () => {
      const id = await resetPassword(this.client(), this.app.secretStorage, encryptionId, password, confirmation, active, encryptionScopeId);
      const next = { ...this.settings, encryptionId: id, encryptionScopeId };
      try {
        this.app.saveLocalStorage(NS + 'settings', next);
        if (this.app.loadLocalStorage(NS + 'settings')?.encryptionId !== id) throw Error();
      } catch {
        throw Error('云端密码已重设，本机保存失败。请用新密码「重新解锁」。');
      }
      this.settings = next;
    });
  }
  async configure(draft, secrets, encryption) {
    if (this.busy || this.loadingPlugins) throw Error('请先完成或取消当前同步预览。');
    if (!validLimitMiB(draft.uploadLimitMiB)) throw Error('单文件上传上限须填写 MiB 正整数。');
    if (!validLimitMiB(draft.downloadLimitMiB)) throw Error('单文件下载上限须填写 MiB 正整数。');
    if (!validDeleteBatchLimit(draft.deleteBatchLimit)) throw Error('批量删除确认阈值须填写正整数。');
    const excluded = compileExclusions(draft);
    if (!encryption?.enabled || encryption.cleanup || this.pendingSwitch(draft)) delete draft.mixed;
    const raw = this.client(draft, secrets);
    return this.withTask(async () => {
      const previousSettings = this.settings;
      const pinned = this.settings.encryptionId;
      const sameTarget = this.settings.bucket && switchKey(draft) === switchKey(this.settings);
      const pending = this.pendingSwitch(draft);
      if (!sameTarget || !pinned || !this.settings.encryptionScopeId) delete draft.encryptionScopeId;
      else draft.encryptionScopeId = this.settings.encryptionScopeId;
      let switched;
      if (!sameTarget && this.pendingSwitch()) throw Error('请先在原目录完成加密模式切换。');
      if (pending || encryption?.cleanup || (encryption?.enabled && (!pinned || !sameTarget || Boolean(draft.mixed) !== Boolean(this.settings.mixed))) ||
          (pinned && sameTarget && encryption?.enabled === false)) {
        switched = await this.switchMode(raw, draft, encryption, sameTarget ? pinned : undefined, pending);
        if (switched.remaining) {
          const message = '已完成 ' + switched.count + ' 个文件，剩余 ' + switched.remaining + ' 项待处理。请在本机点「继续切换」。';
          new Notice(message, 10000);
          return { pending: message };
        }
        if (encryption.enabled) draft.encryptionId = switched.id;
        else {
          delete draft.encryptionId;
          delete draft.encryptionScopeId;
        }
      } else if (encryption?.enabled && encryption.password) {
        draft.encryptionId = await setupEncryption(raw, this.app.secretStorage, encryption.password, encryption.confirmation, pinned);
        if (pinned && pinned !== draft.encryptionId) draft.encryptionScopeId = this.settings.encryptionScopeId ?? pinned;
      } else if (pinned && encryption?.enabled === false) {
        await raw.assertPlain();
        delete draft.encryptionId;
      } else if (pinned) {
        if (!sameTarget) throw Error('切换加密目标时，请输入目标的加密密码。');
        draft.encryptionId = pinned;
      }
      if (this.settings.excludedFolders !== draft.excludedFolders || this.settings.excludedExtensions !== draft.excludedExtensions) {
        const previous = compileExclusions(this.settings);
        // A path that changes scope has no trustworthy basis for propagating a deletion.
        await forgetMatchingBaselines(this.vaultId, path => Boolean(previous(path)) !== Boolean(excluded(path)));
      }
      if (this.stopped) throw Error('插件已停用。');
      for (const [field, id] of Object.entries(keys)) {
        if (secrets[field] || this.app.secretStorage.getSecret(NS + id)) this.app.secretStorage.setSecret(NS + id, secrets[field] || '');
      }
      if (switched?.mixed) {
        this.scan.reset();
        this.app.saveLocalStorage(NS + 'ready-' + destination(draft).scope, false);
      }
      if (switched?.token) {
        const scope = destination(draft).scope;
        const wasReady = this.app.loadLocalStorage(NS + 'ready-' + scope);
        this.app.saveLocalStorage(NS + 'ready-' + scope, false);
        // Cleaning up legacy plaintext leaves the active encrypted index
        // intact. On a mode change, discard stale destination records and
        // carry only original paths from this vault and this exact target.
        if (!sameTarget || pinned !== draft.encryptionId) {
          const next = new Map();
          const previous = sameTarget && switched.versions && await this.previousSync(this.settings);
          if (previous) carryBaselines(next, previous.baseline, switched.versions);
          const index = await openIndex(this.vaultId, scope);
          try {
            await index.clear();
            if (next.size) await index.save(next);
          } finally { index.close(); }
        }
        // Even an empty initialized index is authoritative. In particular,
        // cleaning up a vault with no synced files must not revive old paths.
        if (draft.encryptionId && (wasReady || !sameTarget || !pinned)) {
          this.app.saveLocalStorage(NS + 'initialized-' + scope, true);
        }
        this.scan.reset();
      }
      this.app.saveLocalStorage(NS + 'settings', draft);
      this.settings = { ...draft };
      if (!sameTarget || pinned !== draft.encryptionId || switched?.mixed) this.resetSummary();
      if (switched?.token) {
        this.app.saveLocalStorage(switchKey(draft), null);
        try {
          const journal = await openIndex(this.vaultId, 'switch:' + switched.token);
          try { await journal.clear(); } finally { journal.close(); }
        } catch { new Notice('切换已完成，未能清空本机临时校验记录。'); }
        new Notice('已切换到' + (draft.encryptionId ? '端到端加密' : '明文同步') + '，共核验 ' + switched.count + ' 个云端文件。');
        if (switched.skipped) new Notice('已自动跳过 ' + switched.skipped + ' 个超限文件。' +
          (draft.encryptionId ? '这些文件仍以明文保存在云端。' : '这些文件仍为密文，请保管原加密密码。'), 12000);
        if (switched.warning) new Notice(switched.warning, 10000);
      }
      if (sameTarget && Boolean(pinned) !== Boolean(draft.encryptionId)) {
        const from = destination(previousSettings).scope, to = destination(draft).scope;
        // Copy choices only. Never enable plaintext settings uploads implicitly.
        for (const [read, save, name] of [[readSelection, saveSelection, '插件'], [readConfigSelection, saveConfigSelection, '设置']]) {
          try {
            const old = read(this.app, from);
            if (old.ids.length && read(this.app, to, old) === old) {
              if (pinned && read === readConfigSelection) old.enabled = false;
              save(this.app, to, old);
            }
          } catch { new Notice('设置已保存，请重新选择需要同步的' + name + '。'); }
        }
      }
      this.excluded = excluded;
      if (!sameTarget || pinned !== draft.encryptionId || switched) this.lan.restore();
      this.placeholders?.restore();
      this.scheduler.configure(this.settings);
    });
  }
  // Older releases could leave the encrypted selection unset. Show prior
  // choices in the picker without authorizing background transfers.
  pickerSelection(read, scope) {
    if (!this.settings.encryptionId) return read(this.app, scope);
    const previous = destination({ ...this.settings, encryptionId: undefined }).scope;
    return read(this.app, scope, { enabled: false, ids: read(this.app, previous).ids });
  }
  configSelection() {
    try { return readConfigSelection(this.app, destination(this.settings).scope); }
    catch { return; }
  }
  async pickConfig(refresh) {
    if (this.pendingSwitch()) return new Notice('请先在云笺设置中继续切换加密模式。');
    if (this.busy || this.loadingPlugins) return new Notice('云笺正在处理其他操作，请稍后重试。');
    this.loadingPlugins = true;
    try {
      const { scope } = this.client();
      const selected = this.pickerSelection(readConfigSelection, scope);
      const catalog = await configCatalog(this.local, selected.ids);
      if (this.stopped) return;
      this.browserPage = new ConfigPicker(this, selected, catalog, value => {
        if (this.busy || this.stopped) throw Error('请等待本轮同步结束。');
        if (this.client().scope !== scope) throw Error('同步目标已变化，请重新选择设置。');
        saveConfigSelection(this.app, scope, value);
        refresh?.();
      });
      this.browserPage.open();
    } catch (error) { if (!this.stopped) new Notice('Obsidian 设置同步 · ' + error.message); }
    finally { this.loadingPlugins = false; }
  }
  pluginSelection() {
    if (!this.settings.bucket) return;
    try { return readSelection(this.app, destination(this.settings).scope); }
    catch { return; } // Keep connection settings editable even if the saved target is invalid.
  }
  async pickPlugins(refresh) {
    if (this.pendingSwitch()) return new Notice('请先在云笺设置中继续切换加密模式。');
    if (this.busy || this.loadingPlugins) return new Notice('云笺正在处理其他操作，请稍后重试。');
    this.loadingPlugins = true;
    const notice = new Notice('云笺 · 正在读取插件列表…', 0);
    try {
      const remote = await openRemote(this.client(), this.app.secretStorage, this.settings.encryptionId);
      const selection = this.pickerSelection(readSelection, remote.scope);
      const catalog = await pluginCatalog(this.local, remote, selection.ids, this.settings.downloadLimitMiB, this.app);
      if (this.stopped) return;
      this.browserPage = new PluginPicker(this, selection, catalog, value => {
        if (this.busy || this.stopped) throw Error('请等待本轮同步结束。');
        if (this.client().scope !== remote.scope) throw Error('同步目标已变化，请重新选择插件。');
        saveSelection(this.app, remote.scope, value);
        refresh?.();
      }, rows => this.cleanupPlugins(remote, rows));
      this.browserPage.open();
    } catch (error) { if (!this.stopped) new Notice('插件同步 · ' + error.message); }
    finally { notice.hide(); this.loadingPlugins = false; }
  }
  async cleanupPlugins(remote, rows) {
    if (this.stopped || !rows.length) return;
    if (this.busy || this.loadingPlugins) return new Notice('请等待当前操作完成后重新预览。');
    return this.withTask(async () => {
      const activity = startActivity('manual');
      const active = () => {
        if (this.stopped || this.progress?.job.cancelled) throw new SyncCancelled();
      };
      try {
        if (this.pendingSwitch() || this.client().scope !== remote.scope ||
            Boolean(this.settings.mixed) !== Boolean(remote.mixed)) throw Error('同步目标已变化，请重新预览。');
        this.progress = new ProgressPanel(Notice, this.status, true);
        await cleanPluginBackups(this, remote, rows, active, activity.record);
        this.logActivity(activity, 'ok');
        new Notice('已清理 ' + activity.run.total + ' 个云端插件备份，副本保存在本机 ' + this.local.configDir + '/yunjian-plugin-backups。', 9000);
      } catch (error) {
        this.logActivity(activity, error instanceof SyncCancelled ? 'cancelled' : 'failed', error.message);
        if (!this.stopped) new Notice('清理已停止，已完成 ' + activity.run.total + ' / ' + rows.length + ' · ' + error.message, 10000);
      } finally {
        this.progress?.hide();
        this.progress = null;
        if (!this.stopped) this.status?.setText(this.summary || '云笺 · 待同步');
      }
    });
  }
  showActivity() {
    const runs = readActivity(this.app);
    if (!runs.length) return new Notice('云笺 · 暂无同步记录');
    this.browserPage = new ActivityPage(this, runs);
    this.browserPage.open();
  }
  pickHistory() {
    this.browserPage = new NotePicker(this);
    this.browserPage.open();
  }
  logActivity(activity, status, reason) {
    try { saveActivity(this.app, activity, status, reason); }
    catch { if (!this.stopped) new Notice('云笺 · 本机无法保存同步历史，请检查可用空间。'); }
  }
  async recycleBin() {
    if (this.stopped) return;
    if (this.pendingSwitch()) return new Notice('请先在云笺设置中继续切换加密模式。');
    if (this.busy) return new Notice('请先完成当前同步。');
    return this.withTask(() => this.restoreFromBin());
  }
  async restoreFromBin() {
    let index, activity, path;
    const active = () => { if (this.stopped) throw Error('插件已停用。'); };
    try {
      const remote = await openRemote(this.client(), this.app.secretStorage, this.settings.encryptionId);
      if (!remote.oss) throw Error('云端回收站需要使用阿里云 OSS。');
      const selection = await recyclePage(this, {
        list: async progress => (await remote.deletedNotes(progress))
          .filter(note => eligibleNote(note.path, this.local, this.excluded)),
        read: async (note, version) => {
          if (version.size > this.settings.downloadLimitMiB * MIB) throw Error('该版本超过下载上限。');
          const bytes = await remote.readVersion(note.path, version);
          return { bytes, text: noteText(bytes) };
        }
      });
      if (!selection) return;
      path = selection.note.path;
      active();
      activity = startActivity('restore');
      index = await openIndex(this.vaultId, remote.scope);
      if (remote.encrypted) await remote.assertMode();
      else await remote.assertPlain();
      await invalidateRestore(remote, active);
      await restoreDeletedNote(selection, this.local, remote, index, this.settings, this.excluded, active);
      if (remote.digestWarning) new Notice(remote.digestWarning);
      activity.record('restore', { path });
      this.logActivity(activity, 'ok');
      new Notice('已恢复到本地和 OSS · ' + path);
    } catch (error) {
      if (activity) this.logActivity(activity, 'failed', path + ' — ' + error.message);
      if (!this.stopped) new Notice('云端回收站 · ' + error.message, 10000);
    } finally {
      index?.close();
    }
  }
  async history(file) {
    if (this.stopped) return;
    if (this.pendingSwitch()) return new Notice('请先在云笺设置中继续切换加密模式。');
    if (this.busy) return new Notice('请先完成当前同步。');
    if (!file?.extension || !isHistoryPath(file.path)) return new Notice('请先打开 Markdown 笔记或 Canvas 白板。');
    if (!eligibleNote(file.path, this.local, this.excluded)) {
      return new Notice('这篇笔记不在同步范围内。');
    }
    return this.withTask(() => this.restoreFromHistory(file));
  }
  async restoreFromHistory(file) {
    const path = file.path;
    let index, restore;
    const active = () => {
      if (this.stopped || file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) throw Error('笔记路径或插件状态已变化。');
    };
    try {
      const remote = await openRemote(this.client(), this.app.secretStorage, this.settings.encryptionId);
      if (!remote.oss) throw Error('历史版本需要阿里云 OSS 版本控制。');
      const size = file.stat.size, limit = this.settings.uploadLimitMiB * MIB;
      const readLimit = this.settings.downloadLimitMiB * MIB;
      if (size > limit) throw Error('当前笔记超过上传上限。');
      const hash = await sha256(await this.local.read(path, size));
      index = await openIndex(this.vaultId, remote.scope);
      const snapshots = [...(await index.history(path)).values()].sort((a, b) => b.time - a.time);
      const ctx = { path, hash, snapshots, versions: [],
        more: async () => {
          const page = await remote.versionPage(path, ctx.next);
          ctx.versions.push(...page.versions);
          ctx.next = page.next;
        },
        read: async version => {
          if (version.size > readLimit) throw Error('该版本超过下载上限。');
          return noteText(await remote.readVersion(path, version));
        }
      };
      await ctx.more();
      const entry = ctx.versions[0];
      const base = (await index.load()).get(path);
      ctx.cloudChanged = !entry || entry.deleted || entry.etag !== base?.etag || hash !== base?.hash;
      active();
      const text = await historyPage(this, ctx);
      if (text === null) return;
      active();
      restore = startActivity('restore');
      if (remote.encrypted) await remote.assertMode();
      else await remote.assertPlain();
      await invalidateRestore(remote, active);
      const value = await commitNote({ path, text, hash, size, entry }, this.local, remote, index.archive, active, limit);
      restore.record('restore', { path });
      const changes = new Map([[path, value]]);
      await index.save(changes);
      await remote.publishDigests?.(changes, active);
      if (remote.digestWarning) new Notice(remote.digestWarning);
      this.logActivity(restore, 'ok');
      new Notice('已更新本地和 OSS，原稿可在历史中查看。');
    } catch (error) {
      if (restore) this.logActivity(restore, 'failed', path + ' — ' + error.message);
      if (!this.stopped) new Notice('云笺历史 · ' + error.message, 10000);
    } finally {
      index?.close();
    }
  }
  async run(manual, only = false, beforePreview, forceDigests = false) {
    if (this.stopped) return;
    if (this.busy) {
      if (manual && this.progress) this.progress.show();
      else if (manual) new Notice('云笺正在保存设置或等待预览确认。');
      return;
    }
    if (this.pendingSwitch()) {
      if (manual) new Notice('加密模式切换未完成，请在云笺设置中点「继续切换」。');
      return;
    }
    return this.withTask(() => this.sync(manual, only, beforePreview, forceDigests));
  }
  async sync(manual, only, beforePreview, forceDigests) {
    const pluginsOnly = only === true, settingsOnly = only === 'settings';
    let index;
    const activity = startActivity(manual ? 'manual' : 'auto');
    const active = () => { if (this.stopped) throw Error('插件已停用。'); };
    try {
      const raw = this.client();
      const readyKey = NS + 'ready-' + raw.scope;
      const lastSync = this.app.loadLocalStorage(readyKey);
      if (!manual && !lastSync) return;
      const startedAt = activity.run.start;
      this.progress = new ProgressPanel(Notice, this.status, manual);
      // The settings button shows progress during this check instead of a second notice.
      if (beforePreview) this.progress.hide();
      this.status?.setText('云笺 · 正在比较');
      const remote = await openRemote(raw, this.app.secretStorage, this.settings.encryptionId, !only);
      const selection = readSelection(this.app, remote.scope);
      const ids = !settingsOnly && selection.enabled ? selection.ids : [];
      const config = readConfigSelection(this.app, remote.scope);
      let configEntries = !pluginsOnly && config.enabled && config.ids.length ? new Map() : null;
      if (settingsOnly && !configEntries) throw Error('请先选择要同步的 Obsidian 设置。');
      if (pluginsOnly && !ids.length) throw Error('请先选择要同步的插件。');
      let pluginEntries = ids.length ? new Map() : null;
      const cache = new DigestCache();
      const local = this.local;
      const progress = this.progress.job;
      let rows = [], baseline, previous;
      if (settingsOnly) {
        configEntries = await remote.list(done => progress.step({ stage: 'list', done }), CONFIG_PREFIX);
      } else if (pluginsOnly) {
        pluginEntries = await remote.list(done => progress.step({ stage: 'list', done }), PLUGIN_PREFIX);
      } else {
        index = await openIndex(this.vaultId, remote.scope);
        baseline = await index.load();
        // Another device (or an older build) may have done the conversion.
        // Reconstruct the first preview in memory, never from the digest
        // cache alone. A cancelled preview must not enable automatic sync.
        if (manual && remote.encrypted && !lastSync && !baseline.size &&
            !this.app.loadLocalStorage(NS + 'initialized-' + remote.scope)) {
          previous = await this.previousSync({ ...this.settings, encryptionId: undefined });
        }
        const since = lastSync || previous?.time;
        const checkKey = NS + 'full-check-' + remote.scope;
        const lastFullCheck = this.app.loadLocalStorage(checkKey);
        try {
          rows = await planSync(local, remote, baseline, active, cache,
            { ...this.settings, manual, progress, scan: this.scan, cloudIndex: true, forceDigests, lastFullCheck, loadDigests: index.loadDigests,
              pluginEntries, configEntries, previousBaseline: previous?.baseline, lastSync: Number.isFinite(since) ? since : 0 });
        } finally { await index.saveDigests(cache.changes); }
        active();
        if (!lastFullCheck || cache.fullCheck) this.app.saveLocalStorage(checkKey, startedAt);
        this.placeholders?.update(rows, remote.scope);
      }
      const plugins = ids.length ? await planPlugins(this, remote, pluginEntries, ids, active, manual) : [];
      active();
      const configs = configEntries ? await planConfig(this, remote, configEntries, active, manual) : [];
      active();
      const checkpoint = changes => index.save(changes);
      const verified = rows.filter(row => row.action === 'same' && row.verifiedByOssCrc64);
      if (verified.length) await applyPlan(verified, local, remote, baseline, checkpoint, active);
      await progress.wait();
      active();
      if (settingsOnly && !configs.length) {
        new Notice('所选设置已一致或尚无自定义值。');
        return;
      }
      if (pluginsOnly && !plugins.length) {
        new Notice('所选插件已一致。');
        return;
      }
      // A settings check is not a confirmed first sync. 'forget' only refers
      // to an old index entry whose file is absent on both sides.
      if (beforePreview && !(remote.mixed && !lastSync) && !plugins.length && !configs.length && rows.every(row => row.action === 'same' || row.action === 'forget')) {
        new Notice('两端文件内容一致。' + (remote.digestWarning || ''));
        return;
      }
      let approval;
      if (manual) {
        this.progress.hide();
        this.progress = null;
        beforePreview?.();
        this.status?.setText('云笺 · 等待确认');
        approval = await preview(this.app, rows, (remote.mixed ? '混合同步 · 新增和修改将加密 · ' : remote.encrypted ? '🔒 端到端加密 · ' : '') + remote.root + '/' + remote.prefix, this,
          { plugins, pluginsOnly, configs, settingsOnly, hits: cache.hits, reads: cache.reads, unchanged: cache.unchanged, verifiedByOssCrc64: verified.length,
            digestMatches: cache.digestMatches, digestWarning: remote.digestWarning });
        if (!approval) {
          this.scheduler.configure(this.settings);
          return;
        }
        active();
        if (remote.encrypted) await remote.assertMode();
        else await remote.assertPlain?.();
        active();
        this.progress = new ProgressPanel(Notice, this.status, true);
      }
      active();
      this.status?.setText('云笺 · 正在同步');
      if (previous && baseline.size) await index.save(baseline);
      // A failed background plugin update must not prevent syncing notes.
      const syncNotes = () => applyPlan(rows, local, remote, baseline, checkpoint, active,
        { ...this.settings, manual, cloudIndex: true, lanDownload: downloads(this.lan, remote), onFile: activity.record, archive: index.archive, batchApproved: approval?.batchApproved, progress: this.progress.job });
      let n;
      if (!manual && !only) n = await syncNotes();
      let packageSummary = '';
      if (plugins.length) {
        active();
        const { up, down, removed = 0 } = await applyPlugins(this, remote, plugins, active, activity.record, manual && approval?.batchApproved);
        activity.run.skipped = plugins.length - up - down - removed;
        packageSummary = '插件 ↑' + up + ' ↓' + down + (removed ? ' · 删除云端 ' + removed : '') + ' · 跳过 ' + activity.run.skipped;
        if (down) new Notice('插件已下载。请重启 Obsidian，新插件需手动启用。', 9000);
      }
      let configSummary = '', pendingConfig = 0;
      if (configs.length) {
        active();
        const { up, down, skipped } = await applyConfig(this, remote, configs, active, activity.record);
        pendingConfig = skipped;
        activity.run.skipped = (activity.run.skipped || 0) + skipped;
        configSummary = '设置 ↑' + up + ' ↓' + down + (skipped ? ' · 设置待确认或跳过 ' + skipped : '');
        if (down) new Notice('Obsidian 设置已下载。若未生效，请重启 Obsidian。', 9000);
        if (skipped && !manual && !this.summary.includes(configSummary)) new Notice('有设置待确认或已跳过，请查看同步预览。');
      }
      if (only) {
        this.logActivity(activity, 'ok');
        new Notice(settingsOnly ? configSummary : packageSummary);
        return;
      }
      active();
      n ??= await syncNotes();
      for (const path of local.renames.keys()) {
        if (!baseline.has(path) || this.app.vault.getAbstractFileByPath(path)) local.renames.delete(path);
      }
      active();
      this.app.saveLocalStorage(readyKey, startedAt);
      this.lan.published(remote.scope, baseline, n);
      const pending = (n.pendingTrash ? ' · 待确认移入废纸篓 ' + n.pendingTrash : '') +
        (n.pendingDelete ? ' · 待确认删除 ' + n.pendingDelete : '') +
        (n.pendingMove ? ' · 待确认云端移动 ' + n.pendingMove : '');
      if (!manual && pending && !this.summary.endsWith(pending)) {
        new Notice('云笺' + pending + '。请打开同步预览。');
      }
      this.summary = '云笺 · ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
        (n.verify ? ' · 已核对 ' + n.verify : '') +
        (n.folders ? ' · 清理空目录 ' + n.folders : '') +
        (n.trashLocal ? ' · 移入废纸篓 ' + n.trashLocal : '') +
        (n.merge ? ' · 合并 ' + n.merge : '') +
        (n.moveLocal ? ' · 本地移动 ' + n.moveLocal : '') +
        ' ↑' + n.up + ' ↓' + n.down + (n.move ? ' · 云端移动 ' + n.move : '') + (n.deleteRemote ? ' · 删除云端 ' + n.deleteRemote : '') + (n.conflict ? ' · 冲突 ' + n.conflict : '') +
        (n.lan ? ' · 局域网直传 ' + n.lan : '') +
        (n.review ? ' · 待核对 ' + n.review : '') + (n.missing ? ' · 单侧移除 ' + n.missing : '') +
        (n.skip ? ' · 跳过 ' + n.skip : '') + (n.excluded ? ' · 按规则排除 ' + n.excluded : '') +
        (verified.length ? ' · OSS 校验一致 ' + verified.length : '') +
        (cache.digestMatches ? ' · 加密摘要一致 ' + cache.digestMatches : '') +
        (packageSummary ? ' · ' + packageSummary : '') + (configSummary ? ' · ' + configSummary : '') + pending +
        (remote.digestWarning ? ' · ' + remote.digestWarning : '');
      this.app.saveLocalStorage(NS + 'summary', this.summary);
      activity.run.skipped = (activity.run.skipped || 0) + n.skip + n.excluded;
      activity.run.pending = pendingConfig + n.conflict + n.review + n.missing + n.pendingDelete + n.pendingTrash + n.pendingMove;
      this.logActivity(activity, 'ok');
      if (manual) new Notice(this.summary);
    } catch (err) {
      const cancelled = err instanceof SyncCancelled || this.stopped;
      const scanPath = this.progress?.job.info?.stage === 'scan' && this.progress.job.info.path;
      this.logActivity(activity, cancelled ? 'cancelled' : 'failed',
        cancelled ? '' : (scanPath ? scanPath + ' — ' : '') + err.message);
      if (!this.stopped) {
        if (cancelled) this.scheduler.configure(this.settings);
        const message = cancelled ? '云笺 · 已结束本轮，已完成的进度已保存。' : '云笺同步暂停 · ' + err.message;
        if (manual || this.summary !== message) new Notice(message, 10000);
        this.summary = message;
      }
    } finally {
      this.progress?.hide();
      this.progress = null;
      index?.close();
      if (!this.stopped) this.status?.setText(this.summary || '云笺 · 待同步');
    }
  }
};

