import { destination, sha256 } from './s3.js';
import { MIB, pathIssue } from './sync.js';
import { addresses, exchange, invitation, listen, newKey, parseInvitation } from './lan-wire.js';

const setting = 'vault-s3-sync-lan-v1';
const offline = '电脑未连接 · 使用云端';
const invalid = '未能连接，请检查同一局域网、配对码和两端的存储目标。';

// Only the normal download branch can opt into local transport. Preview,
// history, migration, plugin packages and write verification stay on S3.
export function downloads(lan, remote) {
  if (!lan?.mobile || !lan.enabled || !lan.peer || lan.scope !== remote.scope) return;
  let connected, unavailable = false;
  return async (path, entry) => {
    if (unavailable || remote.encrypted && !entry.plain && !entry.digest) return;
    try {
      connected ??= lan.connect();
      const peer = await connected;
      if (!peer || peer !== lan.peer || !lan.enabled) return;
      const bytes = await exchange(lan.request, peer, remote.scope,
        { op: 'file', path, etag: entry.etag, size: entry.size }, 3000 + Math.ceil(entry.size / MIB) * 500);
      if (bytes.byteLength !== entry.size || entry.digest && await sha256(bytes) !== entry.digest) return;
      if (lan.enabled && lan.peer === peer) return bytes;
    } catch (error) {
      // Avoid waiting for the same unreachable device for every row in a batch.
      if (!error?.missing) unavailable = true;
    }
  };
}

export class Lan {
  constructor(plugin, request, desktop) {
    this.plugin = plugin;
    this.request = request;
    this.desktop = desktop;
    this.mobile = !!plugin.local.mobile;
    this.secret = 'yunjian-lan-' + plugin.vaultId;
    this.servers = [];
    this.status = '已关闭';
  }
  show(text) {
    this.status = text;
    this.changed?.();
  }
  target() {
    const { plugin } = this;
    if (plugin.stopped || plugin.pendingSwitch()) return;
    try { return destination(plugin.settings).scope; } catch { return; }
  }
  restore() {
    this.stop();
    const saved = this.plugin.app.loadLocalStorage(setting);
    if (!saved?.enabled || !saved.scope || saved.scope !== this.target() || saved.mobile !== this.mobile ||
        !this.plugin.app.loadLocalStorage('vault-s3-sync-ready-' + saved.scope)) return;
    try { this.start(saved); }
    catch { this.stop(); this.show('无法启动 · 使用云端'); }
  }
  enable(on) {
    if (this.plugin.busy || this.plugin.stopped) throw Error('请等待当前操作结束。');
    const app = this.plugin.app;
    const scope = this.target();
    if (on && (!scope || !app.loadLocalStorage('vault-s3-sync-ready-' + scope))) {
      throw Error('请先保存连接并完成首次手动同步。');
    }
    const old = app.loadLocalStorage(setting);
    const saved = old && old.scope === scope && old.mobile === this.mobile ? { ...old, enabled: on } :
      { enabled: on, scope, mobile: this.mobile, port: 49152 + crypto.getRandomValues(new Uint16Array(1))[0] % 16384 };
    app.saveLocalStorage(setting, saved);
    this.restore();
  }
  start(saved) {
    this.scope = saved.scope;
    this.port = saved.port;
    this.enabled = true;
    this.session = {};
    const token = saved.paired && this.plugin.app.secretStorage.getSecret(this.secret);
    if (token) this.peer = parseInvitation(['YJ1', saved.hosts.join(','), saved.port, token].join('|'));
    if (this.mobile) {
      this.show(this.peer ? '正在连接电脑…' : '等待配对');
      if (this.peer) this.poll();
    } else {
      this.revision = crypto.randomUUID();
      this.show('正在查找局域网…');
      this.bind();
      this.interval = window.setInterval(() => this.bind(), 15000);
      const session = this.session;
      this.plugin.previousSync(this.plugin.settings).then(previous => {
        if (session === this.session && !this.baseline) this.baseline = previous?.baseline;
      }).catch(() => {}); // A completed sync will refresh this snapshot.
    }
  }
  stop() {
    this.enabled = false;
    this.session = this.peer = this.invite = this.baseline = this.checking = this.binding = null;
    this.seen = this.scope = this.lastContact = null;
    if (this.interval != null) window.clearInterval(this.interval);
    if (this.timer != null) window.clearTimeout(this.timer);
    this.interval = this.timer = null;
    for (const server of this.servers) { server.close(); server.closeAllConnections?.(); }
    this.servers = [];
    this.show('已关闭');
  }
  async bind() {
    if (!this.enabled || this.binding) return;
    const session = this.binding = this.session;
    try {
      const { http, os } = this.desktop();
      const hosts = addresses(os);
      for (const server of this.servers) if (!hosts.includes(server.address()?.address)) server.close();
      this.servers = this.servers.filter(s => s.listening);
      for (const host of hosts) {
        if (this.session !== session) return;
        if (this.servers.some(s => s.address()?.address === host)) continue;
        try {
          const server = await listen(http, host, this.port, this.scope, this);
          if (this.session !== session) server.close();
          else this.servers.push(server);
        } catch { /* Retry after a network change or temporary port conflict. */ }
      }
      if (this.session === session) this.desktopStatus();
    } catch { if (this.session === session) this.show('局域网不可用 · 使用云端'); }
    finally { if (this.binding === session) this.binding = null; }
  }
  desktopStatus() {
    this.show(!this.servers.length ? '未连接局域网 · 使用云端' :
      this.token(true) ? '等待手机输入配对码' : !this.peer ? '等待配对' :
      Date.now() - this.lastContact < 20000 ? '手机已连接' : '已配对 · 等待手机连接');
  }
  code() {
    if (!this.enabled || this.peer || !this.servers.length) throw Error('局域网还未就绪，请检查网络后重试。');
    this.invite = { token: newKey(), expires: Date.now() + 120000 };
    this.desktopStatus();
    return invitation(this.desktop().os, this.servers.map(s => s.address().address), this.port, this.invite.token);
  }
  token(pair) {
    if (!this.enabled || this.scope !== this.target()) return;
    return pair ? this.invite?.expires > Date.now() && this.invite.token : this.peer?.token;
  }
  savePeer(peer) {
    const app = this.plugin.app;
    if (!this.enabled || this.scope !== this.target()) throw Error(invalid);
    app.secretStorage.setSecret(this.secret, peer?.token || '');
    app.saveLocalStorage(setting, { enabled: true, scope: this.scope, mobile: this.mobile,
      paired: !!peer, hosts: peer?.hosts, port: peer?.port || this.port });
    this.peer = peer;
    this.invite = null;
  }
  forget() {
    this.savePeer(null);
    this.restore();
  }
  published(scope, baseline, counts) {
    if (this.mobile || !this.enabled || this.scope !== scope) return;
    this.baseline = baseline;
    if (counts.up || counts.merge || counts.move || counts.deleteRemote) this.revision = crypto.randomUUID();
  }
  async respond(query) {
    if (query.op === 'pair') {
      if (!this.token(true)) throw Error();
      this.savePeer({ hosts: this.servers.map(s => s.address().address), port: this.port, token: newKey() });
      this.lastContact = Date.now();
      this.desktopStatus();
      return { token: this.peer.token };
    }
    if (query.op === 'ping') {
      this.lastContact = Date.now();
      this.desktopStatus();
      return { revision: this.revision };
    }
    const { path, size, etag } = query;
    const { local, excluded, settings } = this.plugin;
    const base = this.baseline?.get(path);
    if (query.op !== 'file' || !base?.hash || !etag || base.etag !== etag || base.pendingDelete || base.pendingTrash ||
        pathIssue(path, local.configDir) || excluded(path) || !Number.isSafeInteger(size) ||
        size < 0 || size > settings.uploadLimitMiB * MIB) throw Error();
    const bytes = await local.read(path, size);
    if (bytes.byteLength !== size || await sha256(bytes) !== base.hash) throw Error();
    return bytes;
  }
  async pair(code) {
    if (!this.mobile || this.peer) throw Error('请先解除已有配对。');
    const peer = parseInvitation(code);
    const session = this.session;
    for (const host of peer.hosts) {
      if (!session || this.session !== session) break;
      let answer;
      try { answer = await exchange(this.request, { ...peer, host }, this.scope, { op: 'pair' }, 3000); }
      catch { continue; }
      if (this.session !== session || !/^[a-zA-Z0-9_-]{43}$/.test(answer.token)) break;
      this.savePeer({ ...peer, host, token: answer.token });
      this.restore();
      return;
    }
    throw Error(invalid);
  }
  async connect() {
    const { peer, scope } = this;
    if (!peer || !this.enabled || scope !== this.target()) return;
    if (peer.host && Date.now() - peer.checked < 4000) return peer;
    if (this.checking) return this.checking;
    const probe = async host => {
      const answer = await exchange(this.request, { ...peer, host }, scope, { op: 'ping' }, 1400);
      if (!answer.revision) throw Error();
      return { host, revision: answer.revision, checked: Date.now() };
    };
    // Use the last authenticated address first. Only rediscover after failure.
    const discover = () => Promise.any(peer.hosts.filter(h => h !== peer.host).map(probe));
    this.checking = (peer.host ? probe(peer.host).catch(discover) : discover()).then(result => {
      if (peer !== this.peer) return;
      Object.assign(peer, result);
      this.show('已连接 · ' + peer.host);
      return peer;
    }, () => { if (peer === this.peer) this.show(offline); });
    try { return await this.checking; }
    finally { if (peer === this.peer) this.checking = null; }
  }
  async poll() {
    const session = this.session;
    if (!this.mobile || !session || !this.peer || this.polling === session) return;
    this.polling = session;
    window.clearTimeout(this.timer);
    const peer = !document.hidden && await this.connect();
    if (session !== this.session) return;
    this.polling = null;
    if (peer && !document.hidden && !this.plugin.busy && peer.revision !== this.seen) {
      this.seen = peer.revision;
      const scheduler = this.plugin.scheduler;
      if (scheduler.trigger == null) scheduler.dispatch();
    }
    this.timer = window.setTimeout(() => this.poll(), peer ? 5000 : 30000);
  }
}
