import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncScheduler } from '../src/scheduler.js';

function clock(settings, work) {
  let now = 0, next = 0;
  const jobs = new Map(), runs = [];
  function add(fn, delay, repeat = 0) {
    const id = next++;
    jobs.set(id, { fn, at: now + delay, repeat });
    return id;
  }
  const scheduler = new SyncScheduler(() => {
    runs.push(now);
    return work?.();
  }, {
    setTimeout: add, setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: id => jobs.delete(id), clearInterval: id => jobs.delete(id)
  });
  scheduler.configure(settings);
  function tick(ms) {
    const end = now + ms;
    while (jobs.size) {
      const [id, job] = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (job.at > end) break;
      now = job.at;
      if (job.repeat) job.at += job.repeat;
      else jobs.delete(id);
      job.fn();
    }
    now = end;
  }
  return { scheduler, tick, runs, jobs };
}

test('智能触发默认关闭，独立定时同步不受影响，重设会清理旧定时器', () => {
  const { scheduler, tick, runs } = clock({ minutes: 5 });
  scheduler.opened();
  scheduler.foreground();
  scheduler.changed();
  tick(300000);
  assert.deepEqual(runs, [300000]);
  scheduler.configure({ autoOpen: true });
  scheduler.opened();
  tick(1000);
  scheduler.foreground();
  tick(300000);
  assert.deepEqual(runs, [300000, 301000]);
});

test('开库与回到前台合并，重复聚焦限频且不会提前触发编辑同步', () => {
  const { scheduler, tick, runs } = clock({ autoOpen: true, autoFocus: true, idleSeconds: 10 });
  scheduler.opened();
  tick(500);
  scheduler.foreground();
  tick(500);
  scheduler.foreground();
  tick(30000);
  assert.deepEqual(runs, [1000]);
  scheduler.foreground();
  tick(1000);
  assert.deepEqual(runs, [1000, 32000]);
  tick(30000);
  scheduler.changed();
  tick(9000);
  scheduler.changed();
  scheduler.foreground();
  tick(9999);
  assert.equal(runs.length, 2);
  tick(1);
  assert.deepEqual(runs, [1000, 32000, 81000]);
});

test('手动预览期间合并编辑，若仍在编辑则等最后一次修改后再触发', () => {
  const { scheduler, tick, runs } = clock({ idleSeconds: 30 });
  scheduler.setBusy(true);
  scheduler.changed();
  tick(30000);
  scheduler.changed();
  tick(1000);
  scheduler.setBusy(false);
  assert.deepEqual(runs, []);
  tick(29000);
  assert.deepEqual(runs, [60000]);
  scheduler.setBusy(true);
  scheduler.changed();
  tick(30000);
  scheduler.setBusy(false);
  assert.deepEqual(runs, [60000, 90000]);
});

test('长时间同步不并发或堆积定时任务，期间多次修改完成后只补一次', async () => {
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const { scheduler, tick, runs } = clock({ minutes: 5, idleSeconds: 10 }, () => waiting);
  tick(900000);
  scheduler.changed();
  tick(12000);
  scheduler.changed();
  tick(10000);
  assert.deepEqual(runs, [300000]);
  finish();
  await waiting;
  assert.deepEqual(runs, [300000, 922000]);
});

test('暂停取消已排队的触发，恢复重启定时，卸载后不再运行', () => {
  const settings = { minutes: 5, autoOpen: true, autoFocus: true, idleSeconds: 60 };
  const { scheduler, tick, runs, jobs } = clock(settings);
  scheduler.setBusy(true);
  scheduler.opened();
  tick(1000);
  scheduler.setPaused(true);
  scheduler.setBusy(false);
  scheduler.changed();
  scheduler.foreground();
  scheduler.configure(settings);
  tick(300000);
  assert.deepEqual(runs, []);
  scheduler.setPaused(false);
  tick(300000);
  assert.deepEqual(runs, [601000]);
  scheduler.changed();
  scheduler.stop();
  scheduler.configure(settings);
  scheduler.opened();
  assert.equal(jobs.size, 0);
});
