import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import * as history from '../src/history.js';
import * as merge from '../src/merge.js';
import * as sync from '../src/sync.js';
import * as recycle from '../src/recycle.js';

// Run the actual UI handlers with in-memory Obsidian controls.
class View {
  children = [];
  style = {};
  classes = new Set();
  addClass(name) { this.classes.add(name); }
  classList = { toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
  prepend(child) { this.children = [child, ...this.children.filter(c => c !== child)]; }
  scrollIntoView() { this.scrolled = true; }
  setAttribute(name, value) { this[name] = value; }
  empty() { this.children = []; }
  setText(text) { this.text = text; }
  appendChild(child) {
    this.children = this.children.filter(v => v !== child);
    this.children.push(child);
  }
  createEl(tag, props) {
    const child = new View();
    child.tag = tag;
    if (props?.cls) child.addClass(props.cls);
    Object.assign(child, props?.attr);
    child.setText(props?.text);
    this.children.push(child);
    return child;
  }
  createDiv(props) { return this.createEl('div', props); }
}
class Modal {
  scope = {};
  originalScope = this.scope;
  modalEl = new View();
  contentEl = new View();
  setTitle() {}
  open() { this.onOpen(); }
  close() {
    assert.equal(this.scope, this.originalScope, '预览必须保留 Modal 的快捷键作用域');
    this.onClose?.();
  }
}
class PluginSettingTab {
  containerEl = new View();
  constructor(app) { this.app = app; }
}
class Notice {
  static messages = [];
  constructor(text) { this.text = text; Notice.messages.push(this); }
  hide() { this.hidden = true; }
}
class Setting {
  settingEl = new View();
  descEl = new View();
  controlEl = { style: {} };
  fields = [];
  constructor(parent) { parent.children.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(desc) { this.desc = desc; return this; }
}
for (const kind of ['Text', 'TextArea', 'Dropdown', 'Toggle', 'Button', 'ExtraButton']) {
  Setting.prototype['add' + kind] = function (init) {
    const field = {
      inputEl: {}, buttonEl: new View(), extraSettingsEl: { setAttribute() {} },
      setPlaceholder() { return this; }, setCta() { return this; }, setIcon() { return this; },
      setTooltip() { return this; }, options: [], addOption(value, label) { this.options.push(value); return this; },
      setButtonText(text) { this.text = text; return this; },
      setValue(value) {
        const changed = this.value !== value;
        this.value = value;
        if (kind === 'Toggle' && changed) this.change?.(value);
        return this;
      },
      setDisabled(value) { this.disabled = value; return this; },
      onChange(fn) { this.change = value => { this.value = value; fn(value); }; return this; },
      onClick(fn) { this.click = fn; return this; }
    };
    this.fields.push(field);
    init(field);
    return this;
  };
}
const module = {};
const deps = { './history.js': history, './merge.js': merge, './recycle.js': recycle,
  obsidian: { setIcon() {}, Modal, PluginSettingTab, Setting, Notice }, './sync.js': sync };
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/ui.js', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'node', external: Object.keys(deps)
});
runInNewContext(outputFiles[0].text, { module, structuredClone, require: id => deps[id] });
export { Notice };
export const ui = module.exports;
