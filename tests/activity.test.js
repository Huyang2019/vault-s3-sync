import assert from 'node:assert/strict';
import test from 'node:test';
import { startActivity, saveActivity, readActivity } from '../src/activity.js';

test('保留最近 30 轮和最多 3000 项，只记录路径与操作，不保存笔记内容', () => {
  let saved;
  const app = { loadLocalStorage: () => structuredClone(saved), saveLocalStorage: (_, data) => { saved = data; } };
  for (let i = 0; i < 31; i++) {
    const run = startActivity('manual');
    run.record('down', { path: '笔记' + i + '.md' });
    saveActivity(app, run, 'ok');
  }
  const job = startActivity('auto');
  for (let i = 0; i < 3010; i++) job.record('up', { path: i + '.md', text: 'secret-body' });
  saveActivity(app, job, 'failed', 'S3 403 Authorization: secret-key');
  const list = readActivity(app);
  assert.equal(list.length, 30);
  assert.equal(list[0].total, 3010);
  assert.equal(list[0].files.length, 3000);
  assert.equal(list[0].files.at(-1).path, '3009.md');
  assert.equal(list[1].total, 1);
  assert.equal(list[1].files.length, 0);
  assert.doesNotMatch(JSON.stringify(list), /secret-/);
});

test('自动、手动和恢复均不写入 0 项记录，包括失败、中止、仅跳过或待处理', () => {
  let writes = 0;
  const app = { loadLocalStorage: () => [], saveLocalStorage: () => { writes++; } };
  for (const kind of ['auto', 'manual', 'restore']) {
    for (const status of ['ok', 'failed', 'cancelled']) {
      const job = startActivity(kind);
      if (kind === 'auto') Object.assign(job.run, { pending: 3, skipped: 2 });
      saveActivity(app, job, status, status === 'failed' ? '连接失败' : '');
    }
  }
  assert.equal(writes, 0);
});

test('旧的 0 项记录不显示，不占用名额，读取时不改写原数据', () => {
  let saved = [{ status: 'ok', total: 0, files: [] }, { status: 'failed', total: 0, files: [] },
    { status: 'failed', total: 1, files: [], reason: '中途失败' }];
  const app = { loadLocalStorage: () => saved, saveLocalStorage: (_, data) => { saved = data; } };
  assert.deepEqual(readActivity(app), [saved[2]]);
  assert.equal(saved.length, 3);
  const job = startActivity('manual');
  job.record('up', { path: '笔记.md' });
  saveActivity(app, job, 'ok');
  assert.deepEqual(saved.map(run => run.status), ['ok', 'failed']);
});
