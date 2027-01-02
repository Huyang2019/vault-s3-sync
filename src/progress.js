export class SyncCancelled extends Error {}

// Pause only between files or listing pages. Never interrupt a conditional write,
// its verification or its checkpoint.
export class SyncProgress {
  constructor(render) {
    this.render = render;
    this.info = { stage: 'list', done: 0 };
    this.lastPaint = -Infinity;
    this.lastYield = performance.now();
  }
  get state() {
    return this.cancelled ? 'stopping' : this.wake ? 'paused' : this.requested ? 'pausing' : 'running';
  }
  toggle() {
    if (this.cancelled) return;
    this.requested = !this.requested;
    if (!this.requested) this.release();
    this.render(this.info, this.state);
  }
  release() {
    this.wake?.();
    this.wake = null;
  }
  cancel() {
    this.cancelled = true;
    this.release();
    this.render(this.info, this.state);
  }
  async wait(flush) {
    if (this.requested && !this.cancelled) {
      if (flush) await flush();
      if (this.requested && !this.cancelled) {
        const paused = new Promise(resolve => { this.wake = resolve; });
        this.render(this.info, this.state);
        await paused;
      }
    }
    if (this.cancelled) throw new SyncCancelled();
  }
  async step(info, flush) {
    const changed = info.stage !== this.info.stage;
    this.info = info;
    const now = performance.now();
    const repaint = now - this.lastPaint >= 100;
    if (changed || repaint || info.stage !== 'scan') {
      if (repaint) this.lastPaint = now;
      this.render(info, this.state);
    }
    // Keep input responsive even between progress paints during a full scan.
    if (info.stage === 'scan' ? now - this.lastYield >= 12 : info.done && repaint) {
      await new Promise(resolve => setTimeout(resolve, 0));
      this.lastYield = performance.now();
    }
    if (this.requested || this.cancelled) await this.wait(flush);
  }
  complete(info) {
    this.info = info;
    this.render(info, 'done');
  }
}

const verbs = { encrypt: '加密', decrypt: '解密', cleanup: '清理云端原件', verify: '核对内容', trashLocal: '移入废纸篓', merge: '合并', up: '上传', down: '下载', move: '云端移动', moveLocal: '本地移动', deleteRemote: '删除云端' };
function size(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
  return (n / 1048576).toFixed(1) + ' MiB';
}

export function progressText(info, state) {
  const { stage, done, total, bytes, totalBytes, path, source, action } = info;
  const label = { pausing: '当前项完成后暂停', paused: '已暂停', stopping: '正在结束', done: '已完成' }[state] ||
    (stage === 'switch' ? (action === 'finish' ? '核对迁移结果' : action === 'resolve' ? '处理迁移冲突' : '切换加密模式') :
      stage === 'list' ? '读取云端清单' : stage === 'scan' ? '比较文件' : stage === 'settings' ? '检查设置' : stage === 'plugins' ? '检查插件' : '同步中');
  const count = stage === 'list' ? done + ' 项' : done + '/' + total;
  const detail = stage === 'scan' ? '复用 ' + info.hits + ' · 读取 ' + info.reads :
    stage === 'sync' && totalBytes ? size(bytes) + ' / ' + size(totalBytes) : '';
  const file = path ? [verbs[action], source ? source + ' → ' + path : path].filter(Boolean).join(' · ') : '';
  return { title: '云笺 · ' + label + ' ' + count, detail, file };
}

// Use one non-blocking Obsidian notice on desktop and mobile.
export class ProgressPanel {
  constructor(Notice, status, manual, Menu) {
    this.Menu = Menu;
    this.Notice = Notice;
    this.status = status;
    this.job = new SyncProgress((info, state) => this.paint(info, state));
    this.timer = window.setTimeout(() => this.show(), manual ? 250 : 1000);
  }
  show() {
    window.clearTimeout(this.timer);
    if (!this.root?.isConnected) {
      const fragment = document.createDocumentFragment();
      const root = this.root = document.createElement('div');
      root.className = "yj-progress";
      Object.assign(root.style, { display: 'grid', gap: '6px', overflowWrap: 'anywhere' });
      root.onclick = event => event.stopPropagation();
      const add = tag => root.appendChild(document.createElement(tag));
      this.title = add('strong');
      this.bar = add('progress');
      this.bar.style.width = '100%';
      this.bar.setAttribute('aria-label', '云笺同步进度');
      if (this.Menu) {
        root.className += ' yj-sync-notice';
        const more = add('button');
        more.textContent = '⋯';
        more.setAttribute('aria-label', '同步操作');
        more.setAttribute('aria-haspopup', 'menu');
        more.onclick = event => this.showMenu(event);
      } else {
        this.detail = add('small');
        this.file = add('div');
        Object.assign(this.file.style, { maxHeight: '4.5em', overflow: 'auto' });
        const buttons = add('div');
        Object.assign(buttons.style, { display: 'flex', gap: '8px', flexWrap: 'wrap' });
        const button = (label, click) => {
          const b = buttons.appendChild(document.createElement('button'));
          b.textContent = label;
          b.onclick = click;
          return b;
        };
        this.toggle = button('暂停', () => this.job.toggle());
        this.stop = button('结束本轮', () => this.job.cancel());
        button('收起', () => this.hide());
      }
      fragment.appendChild(root);
      this.notice = new this.Notice(fragment, 0);
    }
    this.paint(this.job.info, this.job.state);
  }
  showMenu(event) {
    this.menu?.hide();
    const menu = this.menu = new this.Menu();
    const add = (title, click, disabled = false) =>
      menu.addItem(item => item.setTitle(title).setDisabled(disabled).onClick(click));
    add(this.toggleLabel, () => this.job.toggle(), this.stopping);
    add('结束本轮', () => this.job.cancel(), this.stopping);
    add('收起', () => this.hide());
    menu.showAtMouseEvent(event);
  }
  paint(info, state) {
    const text = progressText(info, state);
    this.status?.setText(text.title);
    if (!this.root) return;
    this.title.textContent = text.title;
    if (info.total) {
      this.bar.max = info.total;
      this.bar.value = info.done;
    } else this.bar.removeAttribute('value');
    if (this.Menu && state !== this.menuState) {
      this.menu?.hide();
      this.menuState = state;
    }
    this.toggleLabel = state === 'paused' ? '继续' : state === 'pausing' ? '取消暂停' : '暂停';
    this.stopping = state === 'stopping';
    if (this.Menu) return;
    this.detail.textContent = text.detail;
    this.file.textContent = text.file;
    this.toggle.textContent = this.toggleLabel;
    this.toggle.disabled = this.stop.disabled = this.stopping;
  }
  hide() {
    window.clearTimeout(this.timer);
    this.menu?.hide();
    this.menu = null;
    this.notice?.hide();
    this.root = this.notice = null;
  }
}
