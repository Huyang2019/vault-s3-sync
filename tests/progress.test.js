import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressPanel } from '../src/progress.js';

test('同步通知只显示进度，菜单跟随暂停和结束状态', async t => {
  const node = tag => ({
    tag, children: [], style: {},
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(k, v) { this[k] = v; },
    removeAttribute(k) { delete this[k]; }
  });
  globalThis.document = { createElement: node, createDocumentFragment: node };
  globalThis.window = globalThis;
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  let menu;
  class Menu {
    items = {};
    addItem(build) {
      const item = {
        setTitle(title) { this.title = title; return this; },
        setDisabled(value) { this.disabled = value; return this; },
        onClick(fn) { this.click = fn; return this; }
      };
      build(item);
      this.items[item.title] = item;
      return this;
    }
    showAtMouseEvent() { menu = this; }
    hide() {}
  }
  const panel = new ProgressPanel(class { hide() {} }, null, true, Menu);
  panel.show();
  const [title, bar, more] = panel.root.children;
  assert.deepEqual(panel.root.children.map(x => x.tag), ['strong', 'progress', 'button']);
  assert.equal(bar.value, undefined);
  await panel.job.step({ stage: 'sync', done: 12, total: 30, path: 'private.md', totalBytes: 300 });
  assert.match(title.textContent, /12\/30/);
  assert.doesNotMatch(title.textContent, /private|KiB/);
  assert.equal(bar.value, 12);
  const open = () => { more.onclick({}); return menu.items; };
  open().暂停.click();
  assert.ok(open().取消暂停);
  const waiting = panel.job.wait();
  open().继续.click();
  await waiting;
  open().结束本轮.click();
  assert.match(title.textContent, /正在结束/);
  assert.ok(open().暂停.disabled);
  open().收起.click();
  assert.equal(panel.root, null);
});
