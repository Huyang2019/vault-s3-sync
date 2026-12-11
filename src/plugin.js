import { Notice, Platform, Plugin, requestUrl } from 'obsidian';
import { S3 } from './s3.js';
import { DEFAULT_LIMIT_MIB, validLimitMiB, planSync, applyPlan } from './sync.js';
import { LocalVault } from './local.js';
import { openIndex } from './state.js';
import { DigestCache } from './digests.js';
import { SyncSettings, preview } from './ui.js';

const NS = 'vault-s3-sync-';
const keys = { accessKeyId: 'access-key', secretAccessKey: 'secret-key', sessionToken: 'session-token' };

export default class VaultS3Sync extends Plugin {
  async onload() {
    const saved = this.app.loadLocalStorage(NS + 'settings');
    this.settings = { region: 'us-east-1', bucket: '', prefix: 'obsidian/' + this.app.vault.getName(),
      endpoint: '', pathStyle: true, minutes: 0, ...saved };
    for (const key of ['uploadLimitMiB', 'downloadLimitMiB']) {
      if (!validLimitMiB(this.settings[key])) this.settings[key] = DEFAULT_LIMIT_MIB;
    }
    this.vaultId = this.app.loadLocalStorage(NS + 'device-vault') || crypto.randomUUID();
    this.app.saveLocalStorage(NS + 'device-vault', this.vaultId);
    this.local = new LocalVault(this.app.vault);
    this.registerEvent(this.app.vault.on('modify', file => this.local.invalidate(file)));
    this.registerEvent(this.app.vault.on('rename', file => this.local.invalidate(file)));
    this.summary = this.app.loadLocalStorage(NS + 'summary') || '';
    if (Platform.isDesktopApp) {
      this.status = this.addStatusBarItem();
      this.status.setAttribute('aria-label', '云笺 S3 同步');
      this.status.setText(this.summary || '云笺 · 待同步');
      this.registerDomEvent(this.status, 'click', () => this.run(true));
    }
    this.addRibbonIcon('cloud-upload', '云笺 · 预览同步', () => this.run(true));
    this.addCommand({ id: 'preview-sync', name: '预览并同步', callback: () => this.run(true) });
    this.addSettingTab(new SyncSettings(this.app, this));
    this.app.workspace.onLayoutReady(() => { if (!this.stopped) this.schedule(); });
  }
  onunload() {
    this.stopped = true;
    this.dialog?.close();
    window.clearInterval(this.timer);
  }
  secrets() {
    return Object.fromEntries(Object.entries(keys).map(([field, id]) =>
      [field, this.app.secretStorage.getSecret(NS + id) || '']));
  }
  client(settings = this.settings, credentials = this.secrets()) {
    if (!settings.bucket || !credentials.accessKeyId || !credentials.secretAccessKey) throw Error('请在「云笺 S3 同步」设置中填写 Bucket 和密钥。');
    return new S3(settings, credentials, requestUrl);
  }
  configure(draft, secrets) {
    if (this.busy) throw Error('请先完成或取消当前同步预览。');
    if (!validLimitMiB(draft.uploadLimitMiB)) throw Error('单文件上传上限须填写 MiB 正整数。');
    if (!validLimitMiB(draft.downloadLimitMiB)) throw Error('单文件下载上限须填写 MiB 正整数。');
    this.client(draft, secrets);
    for (const [field, id] of Object.entries(keys)) {
      if (secrets[field] || this.app.secretStorage.getSecret(NS + id)) this.app.secretStorage.setSecret(NS + id, secrets[field] || '');
    }
    this.app.saveLocalStorage(NS + 'settings', draft);
    this.settings = { ...draft };
    this.schedule();
  }
  schedule() {
    window.clearInterval(this.timer);
    if ([5, 15, 30, 60].includes(this.settings.minutes)) this.timer = window.setInterval(() => this.run(false), this.settings.minutes * 60000);
  }
  async run(manual) {
    if (this.stopped) return;
    if (this.busy) { if (manual) new Notice('云笺正在同步或等待预览确认。'); return; }
    this.busy = true;
    let index;
    const active = () => { if (this.stopped) throw Error('插件已停用。'); };
    try {
      const remote = this.client();
      const readyKey = NS + 'ready-' + remote.scope;
      if (!manual && !this.app.loadLocalStorage(readyKey)) return;
      this.status?.setText('云笺 · 正在比较');
      index = await openIndex(this.vaultId, remote.scope);
      const [baseline, storedDigests] = await Promise.all([index.load(), index.loadDigests()]);
      const cache = new DigestCache(storedDigests);
      const local = this.local;
      let lastUpdate = performance.now();
      const rows = await planSync(local, remote, baseline, () => {
        active();
        if (this.status && performance.now() - lastUpdate > 500) {
          this.status.setText('云笺 · 已复用 ' + cache.hits + ' · 已读取 ' + cache.reads);
          lastUpdate = performance.now();
        }
      }, cache, this.settings);
      await index.saveDigests(cache.changes);
      active();
      if (manual && !await preview(this.app, rows, this.settings.bucket + '/' + remote.prefix, this,
        { hits: cache.hits, reads: cache.reads })) return;
      active();
      this.status?.setText('云笺 · 正在同步');
      const n = await applyPlan(rows, local, remote, baseline, changes => index.save(changes), active);
      active();
      this.app.saveLocalStorage(readyKey, true);
      this.summary = '云笺 · ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
        ' ↑' + n.up + ' ↓' + n.down + (n.deleteRemote ? ' · 删除云端 ' + n.deleteRemote : '') + (n.conflict ? ' · 冲突 ' + n.conflict : '') +
        (n.review ? ' · 待核对 ' + n.review : '') + (n.missing ? ' · 单侧移除 ' + n.missing : '') +
        (n.skip ? ' · 跳过 ' + n.skip : '');
      this.app.saveLocalStorage(NS + 'summary', this.summary);
      if (manual) new Notice(this.summary);
    } catch (err) {
      if (!this.stopped) {
        const message = '云笺同步暂停 · ' + err.message;
        if (manual || this.summary !== message) new Notice(message, 10000);
        this.summary = message;
      }
    } finally {
      index?.close();
      this.busy = false;
      if (!this.stopped) this.status?.setText(this.summary || '云笺 · 待同步');
    }
  }
};

