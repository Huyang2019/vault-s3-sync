import { Modal, Setting, setIcon } from 'obsidian';
import { mergedText } from './merge.js';

export const labels = { verify: '只核对内容', trashLocal: '移入废纸篓', merge: '合并', move: '云端移动', moveLocal: '本地移动', up: '上传', down: '下载', deleteRemote: '删除云端', conflict: '两端冲突', review: '待核对', missing: '单侧移除', skip: '跳过', excluded: '按规则排除' };
export const bindCounts = text => text.replace(/ (\d+)/g, '\u00a0$1');

export class SyncModal extends Modal {
  constructor(app) {
    super(app);
    this.modalEl.addClass('yj-modal');
  }
}

export function icon(parent, name) {
  const el = parent.createEl('span', { cls: 'yj-icon', attr: { 'aria-hidden': 'true' } });
  setIcon(el, name);
  return el;
}

export function decorate(setting, cls, glyph) {
  setting.settingEl.addClass(cls);
  if (glyph) setting.settingEl.prepend(icon(setting.settingEl, glyph));
  return setting;
}

export function plainText(parent, text) {
  const el = parent.createEl('pre', { text });
  Object.assign(el.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '42vh', overflow: 'auto', userSelect: 'text' });
  return el;
}

export function button(parent, label, click, primary = false) {
  const el = parent.createEl('button', { text: label, cls: primary ? 'mod-cta' : '' });
  el.onclick = click;
  return el;
}

export const date = time => Number.isFinite(time) ? new Date(time).toLocaleString() : '未知时间';

export function showChoices(parent, plan) {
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

export function pagedList(root, items, render, size = 30) {
  const list = root.createDiv({ cls: 'yj-list' });
  let page = 0;
  const show = () => {
    list.empty();
    for (const item of items.slice(page * size, (page + 1) * size)) render(list, item);
    if (items.length > size) new Setting(list).setName((page + 1) + ' / ' + Math.ceil(items.length / size))
      .addButton(b => b.setButtonText('上一页').setDisabled(page === 0).onClick(() => { page--; show(); list.scrollIntoView({ block: 'start' }); }))
      .addButton(b => b.setButtonText('下一页').setDisabled((page + 1) * size >= items.length).onClick(() => { page++; show(); list.scrollIntoView({ block: 'start' }); }));
  };
  show();
  return list;
}

export function fileRow(list, path, detail) {
  const split = path.lastIndexOf('/');
  const row = decorate(new Setting(list), 'yj-file').setName(path.slice(split + 1));
  return row.setDesc([split < 0 ? '' : path.slice(0, split), detail].filter(Boolean).join('\n'));
}
