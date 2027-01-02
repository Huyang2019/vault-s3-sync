import { CONFIG_PREFIX } from './config-schema.js';
import { checkLink } from './plugins.js';
import { fold, pathIssue } from './sync.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const prefix = 'css-';
const key = file => prefix + Array.from(encoder.encode(file), b => b.toString(16).padStart(2, '0')).join('');

export function snippetPart(file) {
  if (!file.endsWith('.css') || file.includes('/') || pathIssue(file) ||
      encoder.encode(file).length > 255 || /[\u202a-\u202e\u2066-\u2069]/.test(file)) {
    throw Error('CSS 片段文件名不安全');
  }
  return { id: key(file), snippet: file, file: 'snippets/' + file, name: 'CSS · ' + file };
}

export async function checkOptionalLink(local, path) {
  try { await checkLink(local, path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function snippetParts(local, entries) {
  const { adapter } = local.vault;
  const root = local.configDir + '/snippets';
  await checkLink(local, local.configDir);
  await checkOptionalLink(local, root);
  const names = new Map(), skipped = [];
  function add(file) {
    const part = snippetPart(file);
    const name = fold(file);
    const previous = names.get(name);
    if (!previous) names.set(name, part);
    else if (previous.id !== part.id) {
      previous.error = '片段文件名大小写或字符规范冲突';
    }
  }
  if (await adapter.exists(root)) {
    for (const path of (await adapter.list(root)).files) {
      if (!path.startsWith(root + '/') || !path.endsWith('.css')) continue;
      try { add(path.slice(root.length + 1)); }
      catch (error) { skipped.push({ name: 'CSS 代码片段', error: error.message }); }
    }
  }
  for (const path of entries.keys()) {
    if (!path.startsWith(CONFIG_PREFIX + prefix)) continue;
    try {
      const hex = path.slice(CONFIG_PREFIX.length + prefix.length, -5);
      if (!path.endsWith('.json') || !/^(?:[a-f0-9]{2}){1,255}$/.test(hex)) throw Error();
      add(decoder.decode(Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16))));
    } catch { skipped.push({ name: 'CSS 代码片段', error: '云端片段名称异常' }); }
  }
  return [...names.values(), ...skipped];
}

export const snippetSettings = { file: 'appearance.json', fields: { enabledCssSnippets: 'array' } };

export function snippetStatus(value) {
  return !value ? '暂无' : value.enabled ? '已启用' : '未启用';
}
