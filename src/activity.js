// Per-device, vault-scoped history. Never serialize sync plans, note text or credentials.
const key = 'vault-s3-sync-activity-v1';
const maxRuns = 30, maxFiles = 3000, maxChars = 400000;

export function readActivity(app) {
  const rows = app.loadLocalStorage(key);
  return Array.isArray(rows) ? rows : [];
}

export function startActivity(kind) {
  const run = { kind, start: Date.now(), files: [], total: 0 };
  const record = (action, { path, source }) => {
    run.total++;
    run.files.push({ action, path, source, time: Date.now() });
    if (run.files.length > maxFiles) run.files.shift();
  };
  return { run, record };
}

export function saveActivity(app, activity, status, reason = '') {
  const run = activity.run;
  run.end = Date.now();
  run.status = status;
  run.reason = String(reason).replace(/https?:\/\/\S+/gi, '[地址]')
    .replace(/(?:authorization|accesskeyid|secretaccesskey|sessiontoken|signature)\s*[:=].*/gi, '[凭据]').slice(0, 500);
  const previous = readActivity(app);
  // Frequent automatic checks with no changes should not bury real transfers.
  if (run.kind === 'auto' && status === 'ok' && !run.total &&
      previous[0]?.kind === 'auto' && previous[0].status === 'ok' && !previous[0].total) previous.shift();
  const recent = [run, ...previous].slice(0, maxRuns);
  let remaining = maxChars, files = maxFiles;
  for (const item of recent) {
    let count = 0;
    for (let i = item.files.length - 1; i >= 0 && files > 0; i--) {
      remaining -= JSON.stringify(item.files[i]).length;
      if (remaining < 0) break;
      files--;
      count++;
    }
    item.files = item.files.slice(item.files.length - count);
  }
  app.saveLocalStorage(key, recent);
}
