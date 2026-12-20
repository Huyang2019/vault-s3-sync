import assert from 'node:assert/strict';
import test from 'node:test';
import { startActivity, saveActivity, readActivity } from '../src/activity.js';

test('保留最近 30 轮和最多 3000 项，只记录路径与操作，不保存笔记内容', () => {
  let saved;
  const app = { loadLocalStorage: () => structuredClone(saved), saveLocalStorage: (_, data) => { saved = data; } };
  for (let i = 0; i < 31; i++) saveActivity(app, startActivity('manual'), 'ok');
  const job = startActivity('auto');
  for (let i = 0; i < 3010; i++) job.record('up', { path: i + '.md', text: 'secret-body' });
  saveActivity(app, job, 'failed', 'S3 403 Authorization: secret-key');
  const list = readActivity(app);
  assert.equal(list.length, 30);
  assert.equal(list[0].total, 3010);
  assert.equal(list[0].files.length, 3000);
  assert.equal(list[0].files.at(-1).path, '3009.md');
  assert.doesNotMatch(JSON.stringify(list), /secret-/);
});

test('无变化的自动检查合并显示，保留待确认记录', () => {
  let saved;
  const app = { loadLocalStorage: () => structuredClone(saved), saveLocalStorage: (_, data) => { saved = data; } };
  const pending = startActivity('auto');
  pending.run.pending = 3;
  saveActivity(app, pending, 'ok');
  for (let i = 0; i < 4; i++) saveActivity(app, startActivity('auto'), 'ok');
  assert.equal(saved.length, 2);
  assert.equal(saved[1].pending, 3);
});
