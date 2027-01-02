import test from 'node:test';
import assert from 'node:assert/strict';
import * as merge from '../src/merge.js';
import * as sync from '../src/sync.js';
import { ui, Notice } from './ui-harness.js';

const { preview, SyncSettings } = ui;
const summaryText = summary => summary.text.replaceAll('\u00a0', ' ');

test('两端一致时取消和确认都能关闭预览', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  for (const confirm of [false, true]) {
    const result = preview({}, [], '', plugin, { hits: 2907, reads: 0 });
    const dialog = plugin.dialog;
    assert.equal(dialog.execute.text, '确认完成');
    if (confirm) dialog.execute.click();
    else findControl(dialog.contentEl, '取消')();
    assert.equal(plugin.dialog, null);
    assert.equal(Boolean(await result), confirm);
  }
});

test('预览展示加密清单免下载数量，核对一致的项目不进入下载列表', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const result = preview({}, [{ action: 'same', path: '已有.md' }], 'test', plugin,
    { hits: 0, reads: 1, digestMatches: 1 });
  assert.ok(plugin.dialog.contentEl.children.some(c => c.text?.includes('免下载 1 个文件')));
  assert.equal(plugin.dialog.list.children.length, 0);
  assert.equal(plugin.dialog.execute.text, '确认完成');
  plugin.dialog.close();
  assert.equal(await result, null);
});

test('加密和明文同步预览共用分类、搜索、批量恢复、删除保护与版本选择', async () => {
  for (const encrypted of [false, true]) {
    const plugin = { settings: { deleteBatchLimit: 2 } };
    const rows = [
      { action: 'deleteRemote', path: '甲/旧.md', entry: {} },
      { action: 'deleteRemote', path: '乙/旧.md', entry: {} },
      { action: 'review', path: '核对.md', hash: 'hash' },
      { action: 'conflict', path: '冲突.md' },
      { action: 'merge', path: '合并.md', plan: { conflicts: 1 } },
      { action: 'moveLocal', source: '原名.md', path: '新名.md' }
    ];
    const result = preview({}, rows, encrypted ? '🔒 端到端加密 · notes' : 'notes', plugin,
      { hits: 0, reads: 1, digestMatches: encrypted ? 1 : 0 });
    const page = plugin.dialog;
    assert.deepEqual([...page.filters.keys()], ['', 'merge', 'conflict', 'review', 'deleteRemote', 'move']);
    assert.deepEqual(page.list.children[2].fields[0].options, ['', 'skip', 'verify', 'up', 'down']);
    assert.deepEqual(page.list.children[3].fields[0].options, ['', 'skip', 'up', 'down']);
    assert.equal(page.list.children[4].fields[0].text, '逐处选择');
    page.filters.get('deleteRemote').onclick();
    page.input.change('甲/');
    page.batchToggle.change(true);
    findControl(page.contentEl, '恢复到本地')();
    assert.equal(rows[0].choice, 'down');
    assert.equal(rows[1].choice, undefined);
    assert.equal(page.batchToggle.value, false);
    page.close();
    assert.equal(await result, null);
  }
});

test('加密与明文预览批量选版跨页，按分类和路径生效，允许逐项修改及恢复保留两端', async () => {
  for (const target of ['🔒 端到端加密 · notes', 'notes']) {
    const plugin = { settings: { deleteBatchLimit: 10 } };
    const rows = Array.from({ length: 42 }, (_, i) => ({ path: '项目/' + i, action: 'review', hash: 'hash' }));
    rows.push({ path: '项目/冲突', action: 'conflict' }, { path: '其他/冲突', action: 'conflict', choice: 'skip' },
      { path: '项目/超限', action: 'skip' }, { path: '项目/删除', action: 'deleteRemote' },
      { path: '项目/受限', action: 'skip', reason: '下载超限', blocked: { down: '下载超限' } });
    const approval = preview({}, rows, target, plugin, { hits: 0, reads: 0 });
    const { filters, input, versionBulk, list, summary } = plugin.dialog;
    const choose = text => versionBulk.fields.find(b => b.text === text).click();
    input.change('项目/');
    assert.match(versionBulk.desc, /43 个/);
    choose('采用本地');
    assert.ok(rows.slice(0, 43).every(row => row.choice === 'up'));
    assert.deepEqual(rows.slice(43).map(row => row.choice), ['skip', undefined, undefined, undefined]);
    assert.match(summaryText(summary), /上传 43/);
    filters.get('review').onclick();
    list.children.at(-1).fields[1].click();
    choose('采用云端');
    assert.equal(list.children[0].fields[0].value, 'down');
    assert.ok(rows.slice(0, 42).every(row => row.choice === 'down'));
    assert.equal(rows[42].choice, 'up');
    list.children[0].fields[0].change('verify');
    assert.equal(rows[40].choice, 'verify');
    filters.get('conflict').onclick();
    choose('保留两端');
    assert.equal(rows[42].choice, '');
    assert.equal(rows[43].choice, 'skip');
    assert.equal(rows[40].choice, 'verify');
    filters.get('deleteRemote').onclick();
    assert.equal(versionBulk.settingEl.style.display, 'none');
    plugin.dialog.close();
    assert.equal(await approval, null);
  }
});

test('批量删除跳过、恢复或重新选择后仍须确认，预览和按钮同步更新数量', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const rows = Array.from({ length: 10 }, (_, i) => ({ path: i + '.md', entry: {}, action: 'deleteRemote' }));
  const approval = preview({}, rows, 'https://storage.example/notes/a/', plugin, { hits: 0, reads: 0 });
  const { list, batchToggle, deleteReview, execute, summary } = plugin.dialog;
  const choices = list.children.map(item => item.fields[0]);
  choices[0].change('skip');
  assert.equal(deleteReview.settingEl.style.display, '');
  assert.match(deleteReview.desc, /已选 9/);
  assert.match(summaryText(summary), /跳过 1 · 待确认删除 9 · 本次删除 0/);
  assert.match(execute.text, /不删除/);
  batchToggle.change(true);
  assert.match(execute.text, /删除云端 9/);
  choices[1].change('down');
  assert.equal(batchToggle.value, false);
  assert.match(summaryText(summary), /下载 1 · 待确认删除 8/);
  for (const choice of choices.slice(2)) choice.change('skip');
  assert.equal(deleteReview.settingEl.style.display, 'none');
  assert.equal(execute.text, '执行同步');
  choices[0].change('');
  assert.equal(deleteReview.settingEl.style.display, '');
  assert.match(summaryText(summary), /待确认删除 1/);
  execute.click();
  assert.equal((await approval).batchApproved, false);
});

test('普通删除默认选中，改名待核对默认跳过，允许手动选择及跨页批量调整', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const rows = Array.from({ length: 58 }, (_, i) => ({
    path: i + '.md', entry: {}, action: 'deleteRemote'
  }));
  Object.assign(rows[1], { choice: 'skip', holdDelete: true });
  rows.push({ path: '大视频', action: 'skip', reason: '超过下载上限', blocked: { down: '超过下载上限' } });
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { list, summary, batchToggle, contentEl } = plugin.dialog;
  const buttons = contentEl.children.find(c => c.name === '批量调整').fields;
  assert.equal(list.children[0].fields[0].value, '');
  assert.equal(list.children[1].fields[0].value, 'skip');
  assert.match(summaryText(summary), /待确认删除 57/);
  list.children[1].fields[0].change('');
  assert.match(summaryText(summary), /待确认删除 58/);
  batchToggle.change(true);
  buttons[1].click();
  assert.equal(batchToggle.value, false);
  assert.equal(summaryText(summary), '跳过 59');
  buttons[2].click();
  assert.equal(summaryText(summary), '下载 58 · 跳过 1');
  assert.equal(rows.at(-1).choice, undefined);
  buttons[0].click();
  assert.match(summaryText(summary), /跳过 1 · 待确认删除 58/);
  plugin.dialog.close();
  assert.equal(await approval, null);
});

test('预览分类和路径筛选叠加，批量调整只影响筛选内各页，全局统计和确认保留', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const rows = Array.from({ length: 42 }, (_, i) => ({ path: '资料/PDF/' + i, action: 'deleteRemote', entry: {} }));
  rows.push({ path: '其他/标题.md', action: 'deleteRemote', entry: {} }, { path: '资料/PDF/待处理.md', action: 'conflict' });
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { filters, input, list, bulk, filterNotice, batchToggle, deleteReview, execute, search, summary } = plugin.dialog;
  assert.equal(filters.get('').text, '全部 44');
  filters.get('deleteRemote').onclick();
  assert.equal(filters.get('deleteRemote')['aria-pressed'], 'true');
  input.change(' 资料/pdf ');
  assert.match(bulk.desc, /42 个/);
  assert.equal(search.desc, '匹配 42 / 44 项');
  list.children.at(-1).fields[1].click();
  assert.equal(list.children[0].name, '资料/PDF/40');
  assert.equal(list.scrolled, true);
  batchToggle.change(true);
  bulk.fields[1].click();
  assert.equal(batchToggle.value, false);
  assert.ok(rows.slice(0, 42).every(r => r.choice === 'skip'));
  assert.equal(rows[42].choice, undefined);
  assert.equal(deleteReview.settingEl.style.display, '');
  assert.match(filterNotice.text, /完整清单.*筛选外另有 1 项/);
  assert.match(summaryText(summary), /跳过 42.*待确认删除 1/);
  filters.get('conflict').onclick();
  assert.equal(list.children.length, 1);
  assert.equal(bulk.settingEl.style.display, 'none');
  list.children[0].fields[0].change('down');
  input.change('不存在');
  assert.match(list.children[0].text, /无匹配/);
  assert.match(execute.text, /不删除/);
  search.fields[1].click();
  assert.equal(input.value, '');
  assert.equal(list.children[0].fields[0].value, 'skip');
  assert.equal(rows[43].choice, 'down');
  assert.equal(list.children[0].settingEl.children[0].text, '跳过');
  assert.equal(filterNotice.text, '');
  execute.click();
  assert.equal((await approval).batchApproved, false);
});

test('仅云端移动达到阈值时可直接执行，也可跳过', async () => {
  const plugin = { settings: { deleteBatchLimit: 1 } };
  const rows = [{ path: '新.md', source: '旧.md', action: 'move' }];
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { list, execute, deleteReview, summary } = plugin.dialog;
  assert.equal(deleteReview.settingEl.style.display, 'none');
  assert.equal(execute.text, '执行同步');
  assert.match(summaryText(summary), /云端移动 1/);
  list.children[0].fields[0].change('skip');
  assert.equal(execute.text, '确认完成');
  list.children[0].fields[0].change('');
  execute.click();
  assert.equal((await approval).batchApproved, false);
});

test('移动筛选合并两个方向，搜索新旧路径，两个方向均不计入删除确认', async () => {
  const plugin = { settings: { deleteBatchLimit: 1 } };
  const rows = [
    { path: '原位置/旧.md', action: 'moveSource' },
    { path: '新/Café.md', source: '原位置/旧.md', action: 'move' },
    { path: '旧图.jpg', action: 'moveLocalSource' },
    { path: '新图.jpg', source: '旧图.jpg', action: 'moveLocal' },
    { path: '已移除.md', action: 'deleteRemote', entry: {} }
  ];
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { filters, list, input, execute, batchToggle, deleteReview, summary } = plugin.dialog;
  assert.equal(filters.get('').text, '全部 3');
  assert.equal(filters.get('move').text, '移动 2');
  filters.get('move').onclick();
  input.change('旧图');
  assert.equal(list.children[0].name, '新图.jpg');
  assert.match(list.children[0].desc, /旧图.jpg/);
  assert.match(deleteReview.desc, /已选 1 项。云端删除 1 项/);
  assert.doesNotMatch(summaryText(summary), /待确认云端移动/);
  batchToggle.change(true);
  list.children[0].fields[0].change('skip');
  assert.equal(batchToggle.value, true);
  assert.match(execute.text, /删除云端 1 项/);
  input.change('Cafe\u0301');
  assert.equal(list.children[0].name, '新/Café.md');
  input.change('原位置/旧');
  list.children[0].fields[0].change('skip');
  assert.equal(batchToggle.value, true);
  assert.match(summaryText(summary), /删除云端 1/);
  plugin.dialog.close();
  assert.equal(await approval, null);
});

test('自动保存成功后只保留最新提示，失败时回退选项，其他编辑仍需手动保存', async () => {
  Notice.messages = [];
  const plugin = {
    settings: { endpoint: 'old', pathStyle: true, minutes: 0, deleteMode: 'manual' },
    secrets: () => ({}),
    saveOption(key, value) { this.settings[key] = value; },
    async configure(settings) { this.settings = { ...settings }; },
    run() { this.ran = true; }
  };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const controls = tab.containerEl.children[0].children.flatMap(child => child.tag === 'details' ? child.children : [child]);
  const field = name => controls.find(c => c.name === name).fields[0];
  const open = field('打开笔记库时同步'), focus = field('切回前台时同步'), idle = field('停止编辑后同步');
  assert.deepEqual([open.value, focus.value, idle.value], [false, false, '0']);
  field('Endpoint').change('unfinished');
  assert.equal(Notice.messages.length, 0);
  field('路径式访问').change(false);
  field('定时同步').change('15');
  field('云端删除策略').change('scheduled');
  open.change(true);
  focus.change(true);
  idle.change('30');
  idle.change('30');
  assert.deepEqual(Notice.messages.map(n => n.text), Array(6).fill('此项已自动保存。'));
  assert.equal(Notice.messages.filter(n => !n.hidden).length, 1);
  assert.match(tab.page.children[1].text, /未保存/);
  assert.equal(plugin.ran, undefined);
  assert.deepEqual(plugin.settings, {
    endpoint: 'old', pathStyle: false, minutes: 15, deleteMode: 'scheduled', autoOpen: true, autoFocus: true, idleSeconds: 30
  });
  plugin.saveOption = () => { throw Error('busy'); };
  idle.change('60');
  assert.equal(idle.value, '30');
  assert.deepEqual(Notice.messages.filter(n => !n.hidden).map(n => n.text), ['未能自动保存 · busy']);
  await findControl(tab.page, '保存并预览')();
  assert.equal(plugin.ran, true);
  assert.equal(tab.page.children[1].text, '');
  assert.deepEqual([plugin.settings.endpoint, plugin.settings.autoOpen, plugin.settings.autoFocus, plugin.settings.idleSeconds],
    ['unfinished', true, true, 30]);
});

test('加密目标的路径式访问和删除阈值保留为草稿，不提示自动保存', () => {
  Notice.messages = [];
  const tab = new SyncSettings({}, {
    settings: { bucket: 'notes', encryptionId: 'stored', pathStyle: true, deleteBatchLimit: 10 },
    secrets: () => ({})
  });
  tab.display();
  const rows = tab.page.children.filter(c => c.tag === 'details').flatMap(c => c.children);
  rows.find(c => c.name === '路径式访问').fields[0].change(false);
  rows.find(c => c.name === '批量删除确认阈值').fields[0].change('12');
  assert.equal(Notice.messages.length, 0);
  assert.match(tab.page.children[1].text, /未保存.*保存并预览/);
});

test('保存并预览使用当前目标和密钥，保存失败时留在原页且不发起同步', async () => {
  const events = [];
  const plugin = {
    settings: { endpoint: 'https://old.example', bucket: 'notes' }, secrets: () => ({}),
    async configure(settings, secrets) {
      if (!secrets.secretAccessKey) throw Error('缺少密钥');
      await Promise.resolve();
      this.settings = settings;
      events.push(secrets.secretAccessKey);
    },
    run(manual, pluginsOnly, beforePreview) {
      events.push([manual, pluginsOnly, this.settings.endpoint]);
      beforePreview();
    }
  };
  const tab = new SyncSettings({ setting: { close: () => events.push('close') } }, plugin);
  tab.display();
  const controls = tab.containerEl.children[0].children.flatMap(child => child.tag === 'details' ? child.children : [child]);
  const change = (name, value) => controls.find(c => c.name === name).fields[0].change(value);
  assert.equal(controls[0].name, '云笺');
  const button = controls[0].fields[0];
  assert.equal(button.text, '保存并预览');
  change('Endpoint', 'https://new.example');
  await button.click();
  assert.deepEqual(events, []);
  assert.ok(controls.some(c => c.text === '缺少密钥'));
  assert.equal(button.disabled, false);
  change('Secret Access Key', 'example-key');
  await button.click();
  assert.deepEqual(events, ['example-key', [true, false, 'https://new.example'], 'close']);
});

test('保存并预览在原页等待检查，一致时恢复按钮，切换页面后不误关新页', async () => {
  let closed = 0, saved = 0, preview, finish;
  const tab = new SyncSettings({ setting: { close() { closed++; } } }, {
    settings: { bucket: 'notes' }, secrets: () => ({}),
    configure() { saved++; },
    run(manual, pluginsOnly, beforePreview) {
      preview = beforePreview;
      return new Promise(resolve => { finish = resolve; });
    }
  });
  tab.display();
  const root = tab.page, button = root.children[0].fields[0];
  const check = button.click();
  await Promise.resolve();
  assert.equal(button.text, '正在检查…');
  assert.equal(button.disabled, true);
  await button.click();
  assert.equal(saved, 1);
  assert.equal(closed, 0);
  finish();
  await check;
  assert.equal(tab.page, root);
  assert.equal(root.inert, false);
  assert.equal(button.text, '保存并预览');
  assert.equal(button.disabled, false);
  assert.equal(closed, 0);
  const next = button.click();
  await Promise.resolve();
  tab.hide();
  tab.display();
  preview();
  finish();
  await next;
  assert.equal(closed, 0);
});

function findControl(view, text) {
  for (const child of view.children || []) {
    if (child.tag === 'button' && child.text === text) return child.onclick;
    const match = child.fields?.find(field => field.text === text);
    if (match) return match.click;
    const nested = findControl(child, text);
    if (nested) return nested;
  }
}

test('逐处选择可撤销，应用只更改所选段落，返回后仍需确认同步', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const row = { path: 'a.md', action: 'merge', plan: merge.mergeNotes('a\nb', 'A\nB', '甲\n乙', 'local') };
  const result = preview({}, [row], '', plugin, { hits: 0, reads: 0 });
  const dialog = plugin.dialog;
  findControl(dialog.contentEl, '逐处选择')();
  findControl(dialog.child.contentEl, '选择云端')();
  dialog.child.close();
  assert.equal(merge.mergedText(row.plan), 'A\nB');
  findControl(dialog.contentEl, '逐处选择')();
  findControl(dialog.child.contentEl, '下一处')();
  findControl(dialog.child.contentEl, '选择云端')();
  findControl(dialog.child.contentEl, '采用此结果并返回预览')();
  assert.equal(merge.mergedText(row.plan), 'A\n乙');
  assert.equal(dialog.execute.text, '执行同步');
  dialog.execute.click();
  assert.ok(await result);
});

test('历史页恢复需要再次确认，空稿不等同取消，后续修改阻止旧合并覆盖', async () => {
  const plugin = {};
  const ctx = { path: 'a.md', versions: [], hash: 'changed',
    snapshots: [{ text: '', result: 'old', plan: merge.mergeNotes('a', 'A', '甲', 'local') }] };
  const result = ui.historyPage(plugin, ctx);
  const root = plugin.dialog.contentEl;
  findControl(root, '逐处选择')();
  assert.equal(findControl(root, '应用合并结果'), undefined);
  findControl(root, '返回历史')();
  findControl(root, '查看')();
  findControl(root, '恢复此版本')();
  assert.ok(plugin.dialog);
  findControl(root, '确认更新本地和 OSS')();
  assert.equal(await result, '');
  assert.equal(plugin.dialog, null);
});

test('执行同步位于文件列表和筛选前，本地移除可逐项跳过或恢复到云端', async () => {
  const plugin = { settings: { deleteBatchLimit: 1 } };
  const rows = [{ path: 'a.md', action: 'trashLocal' }, { path: 'b.md', action: 'up' }];
  const result = preview({}, rows, '', plugin, { hits: 0, reads: 0 });
  const { contentEl, execute, batchToggle, list, search } = plugin.dialog;
  const children = contentEl.children;
  const idx = children.findIndex(v => v.fields?.includes(execute));
  assert.ok(idx >= 0 && idx < children.indexOf(search) && idx < children.indexOf(list));
  assert.match(execute.text, /跳过移除/);
  batchToggle.change(true);
  assert.match(execute.text, /废纸篓 1 项/);
  const choice = list.children[0].fields[0];
  choice.change('skip');
  assert.equal(batchToggle.value, false);
  assert.equal(execute.text, '执行同步');
  choice.change('up');
  assert.equal(rows[0].choice, 'up');
  plugin.dialog.close();
  assert.equal(await result, null);
});

test('手机待核对始终有选项，超限项自动跳过，空目录不能误上传', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 }, manifest: { id: 'test' } };
  const events = [];
  const app = { setting: { open: () => events.push('open'), openTabById: id => events.push(id) } };
  const rows = [
    { action: 'skip', path: 'large', blocked: { up: '上限', down: '上限' } },
    { action: 'review', path: 'small', hash: 'hash' },
    { action: 'trashLocal', path: 'empty', folder: true }
  ];
  const result = preview(app, rows, '', plugin, { hits: 0, reads: 0 });
  const [large, small, empty] = plugin.dialog.list.children;
  assert.equal(large.fields.length, 0);
  assert.deepEqual(small.fields[0].options, ['', 'skip', 'verify', 'up', 'down']);
  assert.deepEqual(empty.fields[0].options, ['', 'skip']);
  plugin.dialog.close();
  assert.equal(await result, null);
  assert.deepEqual(events, []);
});

test('设置页可搜索笔记查看历史，排除目录不出现在候选中', () => {
  const current = { path: '日记/今日.md', stat: { mtime: 1 } };
  const files = [current, { path: '旧/昨日.md', stat: { mtime: 2 } }, { path: '隐藏/a.md' }];
  const plugin = {
    app: { workspace: { getActiveFile: () => current }, vault: { getFiles: () => files } },
    local: { normal: p => p }, excluded: p => p.startsWith('隐藏/'),
    history(file) { this.selected = file; }
  };
  const picker = new ui.NotePicker(plugin);
  picker.open();
  const root = picker.contentEl;
  assert.equal(root.children[1].children[0].children.length, 2);
  const first = root.children[1].children[0].children[0];
  assert.equal(first.name, '今日.md');
  assert.equal(first.desc, '日记\n当前文件');
  root.children[0].fields[0].change('昨日');
  findControl(root, '查看版本')();
  assert.equal(plugin.selected, files[1]);
});

test('同步历史按失败原因和移动前路径查找，并可跳转笔记版本', () => {
  const note = { path: '新.md', extension: 'md' };
  const plugin = { app: { vault: { getAbstractFileByPath: () => note } }, history(file) { this.selected = file; } };
  const runs = [
    { start: 1, end: 2, kind: 'auto', status: 'failed', reason: '403 拒绝访问', files: [{ path: '已传.md', time: 1, action: 'up' }], total: 1 },
    { start: 3, end: 4, kind: 'manual', status: 'ok', reason: '', files: [{ path: '新.md', source: '旧.md', time: 4, action: 'moveLocal' }], total: 1 }
  ];
  const page = new ui.ActivityPage(plugin, runs);
  page.open();
  const [, search, list] = page.contentEl.children;
  assert.equal(list.children.length, 2);
  search.fields[1].change('failed');
  assert.equal(list.children.length, 1);
  search.fields[0].change('拒绝');
  assert.equal(list.children[0].children[0].children.at(-1).text, '失败');
  search.fields[1].change('all');
  search.fields[0].change('旧.md');
  assert.equal(list.children.length, 1);
  list.children[0].ontoggle();
  findControl(list, '查看版本')();
  assert.equal(plugin.selected, note);
});

test('回收站按路径搜索，预览可切换旧稿，只有点击恢复才提交所选版本', async () => {
  const plugin = { app: { vault: { getAbstractFileByPath: () => null } }, settings: { uploadLimitMiB: 5 } };
  const note = { path: '归档/a.md', deletedAt: 1, versions: [{ id: 'v2', size: 1 }, { id: 'v1', size: 0 }] };
  const read = [];
  const result = ui.recyclePage(plugin, {
    list: async () => [note, { path: 'b.md', versions: [] }],
    read: async (item, version) => { read.push(version.id); return { text: version.id, bytes: new ArrayBuffer(version.size) }; }
  });
  await new Promise(resolve => setImmediate(resolve));
  const root = plugin.dialog.contentEl;
  root.children[0].fields[0].change('归档');
  assert.equal(root.children[1].children[0].children.length, 1);
  assert.deepEqual(read, []);
  findControl(root, '预览')();
  root.children[2].fields[0].change('1');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(read, ['v2', 'v1']);
  findControl(root, '恢复到原位置')();
  const restored = await result;
  assert.equal(restored.note.path, note.path);
  assert.equal(restored.bytes.byteLength, 0);
  assert.equal(plugin.dialog, null);
});

test('历史恢复可按完整文件名搜索白板，预览节点和连线后原样提交 JSON', async () => {
  const file = { path: '晋西是你.canvas', extension: 'canvas', stat: { mtime: 1 } };
  const plugin = {
    app: { workspace: { getActiveFile: () => null }, vault: { getFiles: () => [file, { path: '晋西是你.png' }] } },
    local: { normal: p => p }, excluded: () => false, history(item) { this.selected = item; }
  };
  const picker = new ui.NotePicker(plugin);
  picker.open();
  picker.contentEl.children[0].fields[0].change(file.path);
  findControl(picker.contentEl, '查看版本')();
  assert.equal(plugin.selected, file);
  const text = JSON.stringify({ nodes: [{ id: 'x', text: '甲' }, { id: 'y', file: '乙.md' }],
    edges: [{ fromNode: 'x', toNode: 'y' }], custom: '保留扩展字段' }, null, 2) + '\n';
  const result = ui.historyPage(plugin, {
    path: file.path, snapshots: [{ text, time: 1 }], versions: []
  });
  const root = plugin.dialog.contentEl;
  findControl(root, '查看')();
  assert.match(root.children.find(el => el.tag === 'pre').text, /2 个节点 · 1 条连线[\s\S]*1 → 2/);
  findControl(root, '恢复此版本')();
  findControl(root, '确认更新本地和 OSS')();
  assert.equal(await result, text);
});

test('顶栏分开展示存储位置和同步摘要，根目录只显示一个斜杠', () => {
  const plugin = {
    settings: { bucket: 'notes', prefix: '/' },
    secrets: () => ({ accessKeyId: 'id', secretAccessKey: 'secret' }),
    summary: '云笺 · 10:52 ↑0 ↓0 · 待确认删除 1',
  };
  const tab = new SyncSettings({}, plugin);
  const header = () => {
    tab.display();
    return tab.page.children[0].descEl.children.map(summaryText);
  };
  assert.deepEqual(header(), ['notes /', '10:52 ↑0 ↓0 · 待确认删除 1']);
  plugin.settings.prefix = 'obsidian/生活';
  plugin.summary = '';
  assert.deepEqual(header(), ['notes / obsidian/生活', '']);
  plugin.settings.bucket = '';
  plugin.summary = '旧目标';
  assert.deepEqual(header(), ['请先填写存储连接与密钥', '']);
});

test('已配置时常用操作置顶，四组默认折叠并展示已保存状态，切换后实时更新', () => {
  const plugin = {
    settings: { bucket: 'notes', uploadLimitMiB: 128, downloadLimitMiB: 5, minutes: 0, deleteBatchLimit: 10 },
    secrets: () => ({ accessKeyId: 'id', secretAccessKey: 'secret' }),
    saveOption(key, value) { this.settings[key] = value; }
  };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const children = tab.containerEl.children[0].children;
  const groups = children.filter(c => c.tag === 'details');
  assert.equal(children[0].name, '云笺');
  assert.deepEqual(children[2].fields.map(b => b.text), ['同步历史记录', '历史版本恢复', '云端回收站']);
  assert.deepEqual(groups.map(g => g.children[0].children[1].children[0].text), ['自动同步', '传输与排除', '删除保护', '存储连接与密钥']);
  assert.ok(groups.every(g => !g.open));
  assert.match(groups[1].children[0].children[1].children[1].text, /下载 5 MiB/);
  assert.ok(groups[2].children.some(c => c.name === '批量删除确认阈值'));
  assert.ok(findControl(groups[3], '测试连接'));
  assert.ok(findControl(tab.containerEl, '云端回收站'));
  assert.equal(groups[0].children[0].children[1].children[1].text, '已关闭');
  groups[0].children.find(c => c.name === '定时同步').fields[0].change('15');
  assert.equal(groups[0].children[0].children[1].children[1].text, '每 15 分钟');
  plugin.openLimits = true;
  tab.display();
  assert.deepEqual(tab.containerEl.children[0].children.filter(c => c.open).map(c => c.children[0].children[1].children[0].text), ['传输与排除']);
  assert.equal(plugin.openLimits, false);
  plugin.secrets = () => ({});
  tab.display();
  const first = tab.containerEl.children[0].children.find(c => c.tag === 'details');
  assert.equal(first.children[0].children[1].children[0].text, '存储连接与密钥');
  assert.equal(first.open, true);
});

test('云端占位详情按路径搜索，显示大小与限制，点击调整只打开设置', () => {
  const opened = [];
  const plugin = { settings: { downloadLimitMiB: 5 }, manifest: { id: 'sync' },
    app: { setting: { open: () => opened.push('open'), openTabById: id => opened.push(id) } } };
  const page = new ui.CloudFilesPage(plugin, [
    { path: '素材/视频.mov', size: 10 * sync.MIB }, { path: '另一个.mp4', size: 20 * sync.MIB }
  ]);
  page.open();
  const [info, search, list] = page.contentEl.children;
  assert.match(info.text, /5 MiB/);
  search.fields[0].change('MOV');
  const rows = list.children[0].children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, '视频.mov');
  assert.match(rows[0].desc, /^素材\n/);
  assert.match(rows[0].desc, /10.00 MiB · 未同步/);
  findControl(page.contentEl, '调整传输上限')();
  assert.deepEqual(opened, ['open', 'sync']);
  assert.equal(plugin.openLimits, true);
});

test('手机直接返回后重开，插件总开关和单项勾选立即保存，写入失败恢复原状态', () => {
  let saved = { enabled: false, ids: [] }, fail = false;
  function open(items = [{ id: 'one', version: '1' }]) {
    const picker = new ui.PluginPicker({ app: {} }, saved, { items, prefix: '/', cloudCount: 0 }, value => {
      if (fail) throw Error('本机空间不足');
      saved = value;
    });
    picker.open();
    return picker;
  }
  let picker = open([]);
  picker.toggle.change(true);
  picker.close();
  picker = open();
  assert.equal(picker.toggle.value, true);
  assert.equal(picker.preview.disabled, true);
  const item = () => picker.contentEl.children.at(-1).children[0].children[0].fields[0];
  item().change(true);
  picker.close();
  picker = open();
  assert.equal(item().value, true);
  assert.equal(picker.preview.disabled, false);
  fail = true;
  picker.toggle.change(false);
  assert.equal(picker.toggle.value, true);
  item().change(false);
  assert.equal(item().value, true);
  assert.match(Notice.messages.at(-1).text, /本机空间不足/);
  picker.close();
});

test('插件选择可搜索并跨筛选保留开关，关闭总开关不丢失选择，完成无需重复保存', () => {
  const saved = [];
  const items = [{ id: 'one', name: '一号', version: '1' }, { id: 'two', cloud: true }];
  const plugin = { app: {} };
  const picker = new ui.PluginPicker(plugin, { ids: [], enabled: false }, { items, prefix: '/', cloudCount: 1 }, v => saved.push(v));
  picker.open();
  const [master, , actions, search, results] = picker.contentEl.children;
  assert.equal(actions.fields[1].disabled, true);
  const first = () => results.children[0].children[0].fields[0];
  first().change(true);
  assert.equal(master.fields[0].value, true);
  assert.equal(actions.fields[1].disabled, false);
  search.fields[0].change('TWO');
  first().change(true);
  search.fields[0].change('一号');
  assert.equal(first().value, true);
  first().change(false);
  master.fields[0].change(false);
  assert.equal(actions.fields[1].disabled, true);
  findControl(picker.contentEl, '完成')();
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [
    { enabled: true, ids: ['one'] }, { enabled: true, ids: ['one', 'two'] },
    { enabled: true, ids: ['two'] }, { enabled: false, ids: ['two'] }
  ]);
});

test('插件预览安装须手动选择，和笔记的上传、删除选项独立', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const row = { id: 'demo', down: true, choice: 'skip', reason: '云端 1.0' };
  const result = preview({}, [], 'test', plugin, { pluginsOnly: true, plugins: [row] });
  const dialog = plugin.dialog;
  assert.match(summaryText(dialog.summary), /插件跳过 1/);
  findControl(dialog.contentEl, '安装到本机')();
  assert.equal(dialog.execute.text, '确认安装并同步');
  assert.match(summaryText(dialog.summary), /插件下载 1/);
  findControl(dialog.contentEl, '已选安装 · 取消')();
  assert.equal(row.choice, 'skip');
  findControl(dialog.contentEl, '安装到本机')();
  dialog.execute.click();
  assert.ok(await result);
  assert.equal(row.choice, 'down');
});

test('手机插件列表能按中文名和 ID 找到未安装的云端版本，并显示同步目录', () => {
  const catalog = { prefix: '/', cloudCount: 1, items: [
    { id: 'minimal-bills', name: '极简账单', cloud: true, cloudVersion: '1.0.2' }
  ] };
  const picker = new ui.PluginPicker({ app: {} }, { enabled: false, ids: [] }, catalog, () => {});
  picker.open();
  const [master, , , search, results] = picker.contentEl.children;
  assert.match(master.desc, /云端 1 个.*远端目录 \//);
  for (const query of ['极简账单', 'minimal-bills']) {
    search.fields[0].change(query);
    const row = results.children[0].children[0];
    assert.equal(row.name, '极简账单');
    assert.match(row.desc, /本机未安装.*minimal-bills.*云端 1.0.2/);
  }
});

test('插件按分类和关键词跨页勾选，手机跳过受限项，取消仅影响匹配项', () => {
  const items = Array.from({ length: 33 }, (_, i) => ({ id: 'cloud-' + i, cloud: true }));
  items.push({ id: 'desktop', cloud: true, blocked: '仅支持桌面端' },
    { id: 'local', version: '1' }, { id: 'different', version: '1', cloud: true, cloudVersion: '2' });
  let saved;
  const picker = new ui.PluginPicker({ app: {} }, { ids: [], enabled: false },
    { items, prefix: '/', cloudCount: 35 }, value => { saved = value; });
  picker.open();
  const [search, filter, all, clear] = picker.contentEl.children.find(c => c.name === '查找插件').fields;
  filter.change('install');
  all.click();
  search.change('cloud-2');
  clear.click();
  search.change('');
  filter.change('different');
  all.click();
  picker.close();
  assert.equal(saved.enabled, true);
  assert.equal(saved.ids.length, 23);
  assert.ok(saved.ids.includes('cloud-32') && saved.ids.includes('different'));
  assert.ok(!saved.ids.includes('desktop') && !saved.ids.includes('local'));
  assert.ok(!saved.ids.some(v => v.startsWith('cloud-2')));
});

test('插件批量操作相互独立，排除无法安装项和冲突并保留最终确认', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const rows = [{ down: true }, { down: true }, { down: true, up: true, localHash: 'a', choice: 'down' },
    { down: true, up: true, localHash: 'b' }, {}, { up: true, choice: 'up' }]
    .map((row, i) => ({ id: 'id-' + i, choice: 'skip', ...row }));
  const result = preview({}, [], 'test', plugin, { pluginsOnly: true, plugins: rows });
  const { contentEl, summary, execute } = plugin.dialog;
  findControl(contentEl, '全部跳过 6')();
  findControl(contentEl, '安装缺少的 2')();
  findControl(contentEl, '采用云端新版 1')();
  findControl(contentEl, '上传本机改动 1')();
  assert.deepEqual(rows.map(p => p.choice), ['down', 'down', 'down', 'skip', 'skip', 'up']);
  assert.match(summaryText(summary), /插件上传 1.*插件下载 3.*插件跳过 2/);
  assert.equal(execute.text, '确认安装并同步');
  assert.equal(contentEl.children.find(c => c.name === 'id-2').fields[0].value, 'down');
  plugin.dialog.close();
  assert.equal(await result, null);
});

test('加密密码独立于连接设置，关闭或成功保存后清空，预览已选插件直达独立同步', async () => {
  const secret = 'averylongsecret';
  let saved, ran;
  const plugin = { settings: { bucket: 'notes' }, secrets: () => ({}),
    pluginSelection: () => ({ enabled: true, ids: ['abc'] }),
    async configure(draft, credentials, encryption) {
      saved = { draft, credentials, encryption };
      this.settings = { ...draft, encryptionId: 'a'.repeat(64) };
    }, run: (...args) => { ran = args; } };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const root = tab.containerEl.children[0];
  const fields = root.children.flatMap(c => c.tag === 'div' ? c.children : [c]);
  const get = name => fields.find(c => c.name === name).fields[0];
  const group = () => root.children.find(c => c.children?.some(row => row.name === '加密密码'));
  const toggle = get('端到端加密'), pwd = get('加密密码'), repeat = get('确认密码');
  toggle.change(true);
  assert.equal(group().style.display, '');
  assert.equal(group().children[1].settingEl.style.display, '');
  pwd.change(secret);
  toggle.change(false);
  assert.equal(pwd.value, '');
  toggle.change(true);
  pwd.change(secret);
  repeat.change(secret);
  assert.equal(pwd.inputEl.type, 'password');
  await findControl(root, '保存并预览')();
  assert.deepEqual(ran.slice(0, 2), [true, false]);
  assert.equal(saved.encryption.password, secret);
  assert.ok(!JSON.stringify([saved.draft, saved.credentials]).includes(secret));
  assert.equal(pwd.value + repeat.value, '');
  assert.equal(group().style.display, 'none');
  findControl(root, '重新解锁')();
  assert.equal(group().style.display, '');
  assert.equal(group().children[1].settingEl.style.display, 'none');
  pwd.change(secret);
  findControl(root, '取消解锁')();
  assert.equal(pwd.value, '');
  assert.equal(group().style.display, 'none');
  tab.display();
  assert.equal(group().style.display, 'none');
  await findControl(tab.page, '同步已选插件')();
  assert.deepEqual(ran.slice(0, 2), [true, true]);
});

test('同步已选插件比对期间留在设置页，只在需要预览时关闭原页面', async () => {
  let closed = 0, preview, finish;
  const tab = new SyncSettings({ setting: { close() { closed++; } } }, {
    settings: { bucket: 'notes' }, secrets: () => ({}),
    pluginSelection: () => ({ enabled: true, ids: ['demo'] }),
    run: (manual, only, beforePreview) => {
      preview = beforePreview;
      return new Promise(resolve => { finish = resolve; });
    }
  });
  tab.display();
  const root = tab.page;
  const button = root.children.find(c => c.name === '插件同步').fields[1];
  const same = button.click();
  assert.equal(closed, 0);
  assert.equal(button.disabled, true);
  finish();
  await same;
  assert.equal(tab.page, root);
  assert.equal(button.disabled, false);
  assert.equal(button.text, '同步已选插件');
  assert.equal(closed, 0);
  const changed = button.click();
  preview();
  assert.equal(closed, 1);
  finish();
  await changed;
  const left = button.click();
  tab.hide();
  preview();
  finish();
  await left;
  assert.equal(closed, 1);
});

test('模式切换列出目标和待处理文件，关闭窗口不会同意迁移，恢复时锁定方向', async () => {
  const plan = { raw: { root: 'https://server/bucket', prefix: 'vault/' },
    source: new Map(Array.from({ length: 31 }, (_, i) => ['笔记' + i + '.md', { size: 42 }])) };
  const plugin = { app: {}, settings: { bucket: 'notes' }, secrets: () => ({}) };
  const confirm = ui.confirmSwitch;
  const first = confirm(plugin, { ...plan, encrypt: true, skipped: new Set(['笔记0.md']) });
  const content = plugin.dialog.contentEl;
  assert.equal(content.children[0].text, 'https://server/bucket/vault/');
  assert.match(content.children[1].text, /30 个云端文件/);
  assert.match(content.children[2].text, /自动跳过 1.*明文/);
  findControl(content, '下一页')();
  assert.equal(content.children.find(c => c.tag === 'div').children[0].children[0].name, '笔记30.md');
  plugin.dialog.close();
  assert.equal(await first, false);
  const second = confirm(plugin, { ...plan, encrypt: false });
  assert.match(plugin.dialog.contentEl.children[2].text, /可读取/);
  findControl(plugin.dialog.contentEl, '确认转为明文并清理密文')();
  assert.equal(await second, true);
  assert.equal(plugin.dialog, null);

  let pending = { encrypt: true }, called;
  plugin.pendingSwitch = () => pending;
  let legacy = true;
  plugin.hasLegacyPlaintext = async () => legacy;
  plugin.configure = (draft, secrets, options) => {
    called = options;
    pending = null;
    plugin.settings = { ...draft, encryptionId: 'a'.repeat(64) };
  };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const toggle = tab.containerEl.children[0].children.find(c => c.name === '端到端加密').fields[0];
  assert.ok(toggle.value && toggle.disabled);
  const migration = tab.containerEl.children[0].children.find(c => c.name === '切换未完成');
  assert.equal(migration.settingEl.style.display, '');
  await findControl(tab.containerEl, '继续切换')();
  assert.ok(called.enabled && !called.cleanup);
  assert.equal(toggle.disabled, false);
  await new Promise(setImmediate);
  assert.equal(migration.settingEl.style.display, '');
  legacy = false;
  await findControl(tab.containerEl, '迁移遗留明文')();
  assert.ok(called.cleanup);
  await new Promise(setImmediate);
  assert.equal(migration.settingEl.style.display, 'none');
});

test('旧明文入口仅在当前已加密目标查到遗留文件时显示', async () => {
  let finish;
  const plugin = { settings: { bucket: 'notes', encryptionId: 'a'.repeat(64) }, secrets: () => ({}),
    hasLegacyPlaintext: () => new Promise(resolve => { finish = resolve; }) };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const migration = tab.containerEl.children[0].children.find(c => c.name === '旧明文文件');
  const toggle = tab.containerEl.children[0].children.find(c => c.name === '端到端加密').fields[0];
  assert.equal(migration.settingEl.style.display, 'none');
  toggle.change(false);
  finish(true);
  await new Promise(setImmediate);
  assert.equal(migration.settingEl.style.display, 'none');
  toggle.change(true);
  assert.equal(migration.settingEl.style.display, '');
  tab.display();
  const current = tab.containerEl.children[0].children.find(c => c.name === '旧明文文件');
  finish(false);
  await new Promise(setImmediate);
  assert.equal(current.settingEl.style.display, 'none');
});

test('迁移冲突跨页批量处理，保留手动合并，默认跳过，按筛选撤销', async () => {
  const plugin = { app: {} };
  const conflicts = Array.from({ length: 32 }, (_, i) => ({
    path: i === 31 ? '附件.jpg' : '项目/笔记' + i + '.md', plainSize: 4, encryptedSize: 5,
    canMerge: i === 0
  }));
  const details = { conflicts, encrypt: true, readNote: () => ({ plain: '明文内容', encrypted: '解密内容' }) };
  const result = ui.resolveSwitchConflicts(plugin, details);
  const panel = plugin.dialog, root = panel.contentEl;
  const field = name => root.children.find(c => c.name === name).fields[0];
  const confirm = root.children[1].fields[1];
  assert.equal(confirm.disabled, true);
  await findControl(root, '手动合并')();
  const merge = panel.child.contentEl;
  const editor = merge.children.find(c => c.tag === 'textarea');
  assert.equal(editor.value, '解密内容');
  findControl(merge, '使用明文版本起稿')();
  assert.equal(editor.value, '明文内容');
  editor.value = '两份内容合并';
  findControl(merge, '使用合并结果')();
  assert.equal(confirm.disabled, false);
  field('筛选冲突').change('项目/');
  field('批量处理').change('plain');
  findControl(root, '应用到匹配项')();
  assert.match(root.children[1].name, /已选 31 项/);
  field('筛选冲突').change('笔记2.md');
  field('批量处理').change('skip');
  findControl(root, '应用到匹配项')();
  field('筛选冲突').change('');
  findControl(root, '下一页')();
  const list = root.children.at(-1).children[0];
  const attachment = list.children.find(c => c.name === '附件.jpg').fields[0];
  assert.equal(attachment.value, 'skip');
  attachment.change('both');
  confirm.click();
  const decisions = await result;
  assert.equal(decisions.size, 31);
  assert.equal(decisions.get('附件.jpg').choice, 'both');
  assert.equal(decisions.get('项目/笔记0.md').text, '两份内容合并');
  assert.equal(decisions.get('项目/笔记0.md').choice, 'merge');
  assert.equal(decisions.get('项目/笔记30.md').choice, 'plain');
  assert.ok(!decisions.has('项目/笔记2.md'));
  const second = ui.resolveSwitchConflicts(plugin, details);
  findControl(plugin.dialog.contentEl, '应用到匹配项')();
  findControl(plugin.dialog.contentEl, '稍后处理')();
  assert.equal(await second, undefined);
  assert.equal(plugin.dialog, null);
});

test('冲突尚未处理完时保存并预览保持设置页和原模式，不启动常规同步', async () => {
  let pending, closed = false;
  const plugin = { settings: { bucket: 'notes' }, secrets: () => ({}), pendingSwitch: () => pending,
    run: () => assert.fail('不应同步'), configure() {
      pending = { encrypt: true, remaining: 2 };
      return { pending: '剩余 2 项待处理' };
    } };
  const tab = new SyncSettings({ setting: { close: () => { closed = true; } } }, plugin);
  tab.display();
  const root = tab.containerEl.children[0];
  root.children.find(c => c.name === '端到端加密').fields[0].change(true);
  await findControl(root, '保存并预览')();
  assert.equal(root.children[1].text, '剩余 2 项待处理');
  assert.equal(closed, false);
  assert.ok(findControl(root, '继续切换'));
  assert.equal(plugin.settings.encryptionId, undefined);
});

test('修改目标后丢弃临时密码和旧诊断，重试不会沿用之前的输入', async () => {
  let finish;
  const plugin = {
    settings: { bucket: 'notes', encryptionId: 'stored' }, secrets: () => ({}),
    client: () => ({ diagnose: () => new Promise(resolve => { finish = resolve; }) })
  };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const root = tab.containerEl.children[0];
  const storage = root.children.find(c => c.children?.some(row => row.name === 'Bucket'));
  const bucket = storage.children.find(c => c.name === 'Bucket').fields[0];
  const key = root.children.find(c => c.children?.some(row => row.name === '加密密码'));
  const pwd = key.children[0].fields[0];
  const check = findControl(storage, '测试连接')();
  bucket.change('other');
  pwd.change('password-for-other');
  bucket.change('notes');
  assert.equal(pwd.value, '');
  assert.equal(key.style.display, 'none');
  finish([{ name: '旧连接', status: 'ok' }]);
  await check;
  const diagnosis = storage.children.find(c => c.classes?.has('yj-feedback'));
  assert.equal(diagnosis.children.length, 0);
});

test('保存期间阻止重复提交，离开设置后不关闭新页面或弹出预览', async () => {
  let finish, calls = 0, closed = false, ran = false;
  const plugin = { settings: { bucket: 'notes' }, secrets: () => ({}),
    configure() { calls++; return new Promise(resolve => { finish = resolve; }); },
    run() { ran = true; } };
  const tab = new SyncSettings({ setting: { close() { closed = true; } } }, plugin);
  tab.display();
  const root = tab.containerEl.children[0];
  assert.equal(findControl(root, '保存设置'), undefined);
  const feedback = root.children[1];
  const storage = root.children.find(c => c.children?.some(row => row.name === 'Bucket'));
  const bucket = storage.children.find(c => c.name === 'Bucket').fields[0];
  bucket.change('new');
  assert.match(feedback.text, /未保存.*保存并预览/);
  bucket.change('notes');
  assert.equal(feedback.text, '');
  const save = findControl(root, '保存并预览')();
  assert.equal(root.inert, true);
  await findControl(root, '保存并预览')();
  assert.equal(calls, 1);
  tab.hide();
  finish();
  await save;
  assert.deepEqual([root.inert, ran, closed], [false, false, false]);
});

test('已失效插件可取消，但不能再次误选', () => {
  const picker = new ui.PluginPicker({ app: {} }, { ids: ['old'], enabled: true },
    { items: [{ id: 'old' }], prefix: '/', cloudCount: 0 }, () => {});
  picker.open();
  const field = () => picker.contentEl.children.at(-1).children[0].children[0].fields[0];
  assert.equal(field().disabled, false);
  field().change(false);
  assert.equal(field().disabled, true);
  assert.equal(picker.preview.disabled, true);
});

test('筛选外移除保留醒目提示，单项操作标记随选择更新', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const result = preview({}, [{ action: 'deleteRemote', path: '外部.md', entry: {} },
    { action: 'conflict', path: '笔记.md' }], 'notes', plugin, { hits: 1, reads: 1 });
  const page = plugin.dialog;
  page.filters.get('conflict').onclick();
  assert.match(page.actions.name, /筛选外的 1 项/);
  assert.match(page.summary.text, /删除云端\u00a01/);
  const row = page.list.children[0];
  const badge = row.settingEl.children[0];
  assert.equal(badge.text, '两端冲突');
  row.fields[0].change('down');
  assert.equal(badge.text, '下载');
  page.filters.get('').onclick();
  assert.equal(page.actions.name, '');
  page.list.children[0].fields[0].change('skip');
  assert.equal(page.execute.buttonEl.classes.has('yj-destructive'), false);
  page.close();
  assert.equal(await result, null);
});

test('设置选择即时保存、返回保留、保存失败回退，空列表和不可用项均可退出', () => {
  const state = { enabled: false, ids: [] };
  const plugin = { settings: {}, app: {}, run: (...args) => { plugin.ran = args; } };
  const open = (items = []) => {
    const dialog = new ui.ConfigPicker(plugin, { ...state }, { items }, next => {
      if (plugin.busy) throw Error('正在同步');
      Object.assign(state, next);
    });
    plugin.browserPage = dialog;
    dialog.open();
    return dialog;
  };
  const field = (dialog, name) => dialog.contentEl.children.find(c => c.name === name).fields[0];
  const first = open();
  assert.equal(first.preview.disabled, true);
  assert.ok(first.contentEl.children.some(c => c.text?.includes('暂无可选插件')));
  const names = first.contentEl.children.map(c => c.name);
  assert.equal(names[names.indexOf('外观与主题') + 1], 'CSS 代码片段');
  field(first, 'CSS 代码片段').change(true);
  assert.deepEqual([...state.ids], ['snippets']);
  assert.equal(field(first, '外观与主题').value, false);
  field(first, 'CSS 代码片段').change(false);
  field(first, '编辑器').change(true);
  assert.equal(first.toggle.value, true);
  assert.equal(first.preview.disabled, false);
  first.close();
  assert.equal(plugin.browserPage, null);
  assert.deepEqual([...state.ids], ['editor']);
  const second = open([{ id: 'plugin:demo', name: '示例' }, { id: 'plugin:old', name: '旧版', blocked: '已停用' }]);
  assert.equal(field(second, '编辑器').value, true);
  assert.equal(field(second, '旧版').disabled, true);
  plugin.busy = true;
  field(second, '文件与链接').change(true);
  assert.equal(field(second, '文件与链接').value, false);
  assert.match(Notice.messages.at(-1).text, /正在同步/);
  plugin.busy = false;
  field(second, '示例').change(true);
  second.toggle.change(false);
  assert.equal(second.preview.disabled, true);
  assert.deepEqual([...state.ids], ['editor', 'plugin:demo']);
  second.toggle.change(true);
  second.preview.click();
  assert.deepEqual(plugin.ran, [true, 'settings']);
});

test('设置单独预览与混合预览都能选版，已跳过的异常设置无覆盖入口，取消不确认', async () => {
  for (const settingsOnly of [true, false]) {
    const configs = [
      { name: '编辑器', reason: '首次同步', choice: 'skip', up: true, down: true },
      { name: '日记', reason: '已跳过', choice: 'skip' }
    ];
    const plugin = { settings: {} };
    const result = preview({}, [], 'test', plugin, { settingsOnly, configs, hits: 0, reads: 0 });
    const page = plugin.dialog;
    const row = name => page.contentEl.children.find(c => c.name === name);
    assert.equal(row('日记').fields.length, 0);
    assert.equal(page.execute.text, '确认完成');
    assert.match(summaryText(page.summary), /设置跳过 2/);
    const choice = row('编辑器').fields[0];
    assert.deepEqual(choice.options, ['skip', 'up', 'down']);
    choice.change('down');
    assert.equal(page.execute.text, '执行同步');
    assert.equal(configs[0].choice, 'down');
    assert.match(summaryText(page.summary), /设置下载 1/);
    choice.change('up');
    assert.match(summaryText(page.summary), /设置上传 1/);
    page.close();
    assert.equal(await result, null);
  }
});

test('单侧移除按剩余副本分组，跨页只改筛选内的同侧文件，改单项后重新确认', async () => {
  const rows = Array.from({ length: 42 }, (_, i) => ({ action: 'missing', path: '甲/' + i, entry: {} }));
  rows.push({ action: 'missing', path: '乙/云', entry: {} },
    { action: 'missing', path: '甲/本地1' }, { action: 'missing', path: '甲/本地2' },
    { action: 'deleteRemote', path: '甲/常规删除', entry: {}, choice: 'skip' });
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { list, filters, input, batchToggle, deleteReview, summary, contentEl, execute, filterNotice } = plugin.dialog;
  assert.deepEqual(list.children[0].fields[0].options, ['', 'down', 'deleteRemote']);
  assert.equal(deleteReview.settingEl.style.display, 'none');
  const cloud = contentEl.children.find(c => c.name?.includes('仅云端'));
  const local = contentEl.children.find(c => c.name?.includes('仅本地'));
  const choose = (group, label) => group.fields.find(f => f.text === label).click();
  filters.get('missing').onclick();
  input.change('甲/');
  assert.match(cloud.desc, /42 项/);
  choose(cloud, '删除云端');
  assert.ok(rows.slice(0, 42).every(r => r.choice === 'deleteRemote'));
  assert.deepEqual(rows.slice(42).map(r => r.choice), [undefined, undefined, undefined, 'skip']);
  assert.match(summaryText(summary), /待确认删除 42/);
  batchToggle.change(true);
  list.children.at(-1).fields[1].click();
  assert.deepEqual(list.children[2].fields[0].options, ['', 'up', 'trashLocal']);
  list.children[0].fields[0].change('down');
  assert.equal(batchToggle.value, false);
  batchToggle.change(true);
  choose(local, '移入废纸篓');
  assert.equal(batchToggle.value, false);
  assert.equal(rows[43].choice, 'trashLocal');
  assert.match(deleteReview.desc, /43 项/);
  input.change('本地');
  assert.equal(cloud.settingEl.style.display, 'none');
  assert.match(filterNotice.text, /筛选外另有 41 项/);
  choose(local, '恢复到云端');
  assert.equal(rows[44].choice, 'up');
  choose(local, '跳过');
  assert.equal(rows[44].choice, '');
  input.change('甲/');
  choose(cloud, '恢复到本地');
  assert.equal(rows[41].choice, 'down');
  assert.equal(deleteReview.settingEl.style.display, 'none');
  list.children[0].fields[0].change('deleteRemote');
  assert.equal(deleteReview.settingEl.style.display, '');
  assert.match(execute.text, /不删除/);
  batchToggle.change(true);
  assert.match(execute.text, /删除云端 1 项/);
  execute.click();
  assert.equal((await approval).batchApproved, true);
});

test('混合同步默认关闭，开启后隐藏全量迁移入口，退出前明确提示，确认框覆盖空库和已有明文', async () => {
  const plugin = { app: {}, settings: { bucket: 'notes' }, secrets: () => ({}),
    configure(draft) { this.settings = { ...draft, encryptionId: 'a'.repeat(64) }; }, run() {} };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const root = tab.containerEl.children[0];
  const byName = name => root.children.find(c => c.name === name);
  const mixed = byName('端到端加密').settingEl.children.find(c => c.name === '混合同步');
  assert.ok(mixed);
  assert.equal(mixed.settingEl.style.display, 'none');
  byName('端到端加密').fields[0].change(true);
  assert.equal(mixed.settingEl.style.display, '');
  assert.equal(mixed.fields[0].value, false);
  mixed.fields[0].change(true);
  await findControl(root, '保存并预览')();
  assert.equal(plugin.settings.mixed, true);
  assert.equal(byName('旧明文文件').settingEl.style.display, 'none');
  mixed.fields[0].change(false);
  assert.match(mixed.desc, /转为全量加密/);
  assert.match(root.children[1].text, /未保存/);
  for (const size of [0, 1]) {
    const source = new Map(size ? [['旧.pdf', { size: 1030 * 1024 * 1024 }]] : []);
    const pending = ui.confirmSwitch(plugin, { raw: { root: 'test', prefix: '' }, encrypt: true, mixed: true, source });
    const el = plugin.dialog.contentEl;
    assert.match(el.children[1].text, new RegExp('保留 ' + size + ' 个.*不重新上传'));
    assert.match(el.children[2].text, /历史版本可能保留明文/);
    findControl(el, size ? '确认开启混合同步' : '取消')();
    assert.equal(await pending, !!size);
  }
});

test('忘记密码入口可取消、清空输入并独立提交重设，不触发同步', async () => {
  const calls = [];
  const plugin = { settings: { bucket: 'notes', prefix: 'test', encryptionId: 'a'.repeat(64) },
    secrets: () => ({}), pluginSelection: () => ({}), hasUnlockKey: () => true, resetPassword: (...args) => calls.push(args) };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const root = tab.page;
  const open = findControl(root, '忘记密码？');
  assert.equal(typeof open, 'function');
  open();
  const fields = () => plugin.dialog.contentEl.children.filter(c => c.name?.includes('密码')).map(c => c.fields[0]);
  const [first] = fields();
  assert.equal(first.inputEl.type, 'password');
  first.change('unsaved');
  findControl(plugin.dialog.contentEl, '取消')();
  assert.equal(first.value, '');
  assert.equal(calls.length, 0);
  open();
  const next = 'a new test password';
  for (const field of fields()) field.change(next);
  await findControl(plugin.dialog.contentEl, '确认重设密码')();
  assert.deepEqual(calls, [[next, next]]);
  assert.equal(plugin.dialog, null);
});

test('没有本机密钥或改了远端目录时只显示找回指引，不提供改密操作', () => {
  const plugin = { settings: { bucket: 'notes', prefix: 'one', encryptionId: 'a'.repeat(64) },
    secrets: () => ({}), hasUnlockKey: () => false, resetPassword: assert.fail };
  const tab = new SyncSettings({}, plugin);
  tab.display();
  const root = tab.page;
  const help = () => {
    findControl(root, '忘记密码？')();
    const el = plugin.dialog.contentEl;
    assert.ok(el.children.some(c => c.text?.includes('新的空远端目录')));
    assert.equal(findControl(el, '确认重设密码'), undefined);
    findControl(el, '知道了')();
    assert.equal(plugin.dialog, null);
  };
  help();
  plugin.hasUnlockKey = () => true;
  root.children.flatMap(c => c.children || []).find(c => c.name === '远端目录').fields[0].change('two');
  help();
});

test('重开选择页只回显原有勾选，不触发保存或开启已关闭的同步', () => {
  for (const Picker of [ui.ConfigPicker, ui.PluginPicker]) {
    let saves = 0;
    const picker = new Picker({ app: {}, settings: {} }, { enabled: false, ids: ['editor'] },
      { items: [], cloudCount: 0 }, () => saves++);
    picker.open();
    assert.equal(saves, 0);
    assert.equal(picker.toggle.value, false);
    picker.toggle.change(true);
    assert.equal(saves, 1);
    picker.close();
  }
});

test('卸载插件需确认删除，改选重新安装后撤销删除授权', async () => {
  const plugin = { settings: { deleteBatchLimit: 10 } };
  const row = { id: 'demo', down: true, deleteRemote: true, choice: 'deleteRemote' };
  const result = preview({}, [], 'test', plugin, { pluginsOnly: true, plugins: [row] });
  const dialog = plugin.dialog;
  assert.match(dialog.execute.text, /不删除/);
  dialog.batchToggle.change(true);
  assert.match(dialog.execute.text, /删除云端 1/);
  const field = dialog.contentEl.children.find(c => c.name === 'demo').fields[0];
  field.change('down');
  assert.equal(dialog.batchApproved, false);
  assert.match(dialog.execute.text, /安装/);
  field.change('deleteRemote');
  assert.match(dialog.execute.text, /不删除/);
  dialog.close();
  assert.equal(await result, null);
});

for (const Picker of [ui.PluginPicker, ui.ConfigPicker]) {
  test(Picker.name + ' 在 Obsidian 打开弹窗保存光标选区后仍回显总开关和已选项', () => {
    const saved = { enabled: true, ids: ['editor'] };
    const cursor = { win: {}, range: {}, focusEl: {}, focusVisible: true };
    const picker = new Picker({ app: {}, settings: {} }, saved,
      { items: Picker === ui.PluginPicker ? [{ id: 'editor', version: '1' }] : [], prefix: '/', cloudCount: 0 },
      next => Object.assign(saved, next));
    // Modal.open assigns selection before calling onOpen.
    picker.selection = cursor;
    picker.open();
    assert.equal(picker.toggle.value, true);
    const rows = picker.contentEl.children;
    const item = Picker === ui.PluginPicker ? rows.at(-1).children[0].children[0] : rows.find(c => c.name === '编辑器');
    assert.equal(item.fields[0].value, true);
    picker.toggle.change(false);
    assert.deepEqual([...saved.ids], ['editor']);
    assert.equal(picker.selection, cursor);
    picker.close();
  });
}

test('清理独立于同步开关，跨页全选、搜索、返回修改及二次确认', () => {
  const items = Array.from({ length: 35 }, (_, i) => ({ id: 'demo-' + i, cloud: true }));
  items.push({ id: 'demo-blocked', blocked: '超过下载上限' }, { id: 'other' });
  const calls = [];
  const picker = new ui.PluginPicker({ app: {} }, { enabled: false, ids: ['other'] },
    { items, cleanup: items, prefix: '/', cloudCount: items.length }, () => assert.fail(), rows => calls.push(rows));
  picker.open();
  const root = picker.contentEl;
  const click = name => findControl(root, name)();
  click('选择清理');
  const search = root.children.find(c => c.name === '查找插件').fields[0];
  search.change('not-found');
  assert.ok(root.children.at(-1).children.some(c => c.text === '没有匹配的插件。'));
  search.change('demo');
  click('全选匹配项');
  click('核对所选（35）');
  click('下一页');
  click('返回修改');
  click('清空选择');
  root.children.at(-1).children[0].children[1].fields[0].change(true);
  click('核对所选（1）');
  assert.equal(calls.length, 0);
  const confirm = findControl(root, '确认清理 1 个');
  confirm();
  confirm();
  assert.deepEqual(calls.map(rows => Array.from(rows, r => r.id)), [['demo-1']]);
});

test('空目录独立清理，批量选版不覆盖仅可核对的项目', async () => {
  const plugin = { settings: { deleteBatchLimit: 2 } };
  const rows = [
    { path: '空目录', folder: true, action: 'trashLocal' },
    { path: '旧.md', action: 'deleteRemote', entry: {} },
    { path: '大附件', action: 'review', hash: 'abc', verifyOnly: true, blocked: { up: '超限' } },
    { path: '冲突.md', action: 'conflict' }
  ];
  const approval = preview({}, rows, 'notes', plugin, { hits: 0, reads: 0 });
  const { list, summary, deleteReview, versionBulk } = plugin.dialog;
  assert.equal(deleteReview.settingEl.style.display, 'none');
  assert.match(summaryText(summary), /清理空目录 1/);
  const check = list.children[2].fields[0];
  assert.deepEqual(check.options, ['', 'skip', 'verify']);
  check.change('verify');
  versionBulk.fields.find(b => b.text === '采用本地').click();
  assert.deepEqual(rows.slice(2).map(r => r.choice), ['verify', 'up']);
  plugin.dialog.close();
  assert.equal(await approval, null);
});
