// A logical key describes one independently selected part of a config file.
// Cloud object names are never interpreted as local paths.
export const CONFIG_PREFIX = '.vault-s3-sync/settings-v1/';
export const configGroups = [
  ['editor', '编辑器', '编辑模式、行号、缩进、拼写检查等'],
  ['links', '文件与链接', '新建笔记和附件的位置、链接格式、删除确认等'],
  ['appearance', '外观与主题', '主题名称、字体、颜色和内联标题。主题需在各端安装。'],
  ['snippets', 'CSS 代码片段', '逐个同步片段文件和启用状态，不同步删除。请仅使用可信来源。'],
  ['hotkeys', '快捷键', '自定义快捷键，保留云笺的快捷键'],
  ['core', '核心插件设置', '日记、模板、页面预览、关系图谱等。保留各端启用状态。']
];

const part = (group, id, name, file, fields) => ({ group, id, name, file: file + '.json', fields });
const fields = (bools, strings = '', numbers = '', arrays = '') =>
  Object.fromEntries([bools, strings, numbers, arrays].flatMap((list, i) =>
    list.split(' ').filter(Boolean).map(key => [key, ['boolean', 'string', 'number', 'array'][i]])));

export const configParts = [
  part('editor', 'editor', '编辑器', 'app', fields(
    'livePreview readableLineLength strictLineBreaks showLineNumber showIndentGuide useTab autoPairBrackets autoPairMarkdown autoConvertHtml foldHeading foldIndent spellcheck smartIndentList focusNewTab vimMode',
    'defaultViewMode propertiesInDocument', 'tabSize')),
  part('links', 'links', '文件与链接', 'app', fields(
    'promptDelete alwaysUpdateLinks useMarkdownLinks showUnsupportedFiles',
    'newFileLocation newFileFolderPath attachmentFolderPath newLinkFormat openBehavior', '', 'userIgnoreFilters')),
  part('appearance', 'titles', '外观 · 标题', 'app', fields('showInlineTitle showViewHeader')),
  part('appearance', 'appearance', '外观与主题', 'appearance', fields(
    'showRibbon', 'theme cssTheme accentColor interfaceFontFamily textFontFamily monospaceFontFamily', 'baseFontSize')),
  part('hotkeys', 'hotkeys', '快捷键', 'hotkeys'),
  part('core', 'daily-notes', '日记', 'daily-notes', fields('autorun', 'folder format template')),
  part('core', 'templates', '模板', 'templates', fields('', 'folder dateFormat timeFormat')),
  part('core', 'zk-prefixer', '时间戳笔记', 'zk-prefixer', fields('', 'folder format template')),
  part('core', 'note-composer', '笔记重组', 'note-composer', fields('', 'folder template fileName headingLevel')),
  part('core', 'graph', '关系图谱', 'graph', fields(
    'showTags showAttachments hideUnresolved showOrphans showArrow', 'search',
    'textFadeMultiplier nodeSizeMultiplier lineSizeMultiplier centerStrength repelStrength linkStrength linkDistance', 'colorGroups')),
  part('core', 'page-preview', '页面预览', 'page-preview', fields(
    'preview editor tab-header file-explorer properties graph search outline bases backlink outgoing-link bookmarks')),
  part('core', 'command-palette', '命令面板', 'command-palette', fields('', '', '', 'pinned')),
  part('core', 'switcher', '快速切换', 'switcher', fields('showExistingOnly showAttachments showAllFileTypes'))
];

const fieldNames = {
  livePreview: '实时预览', readableLineLength: '缩减栏宽', strictLineBreaks: '严格换行', showLineNumber: '显示行号',
  showIndentGuide: '缩进参考线', useTab: '使用 Tab', autoPairBrackets: '括号配对', autoPairMarkdown: 'Markdown 配对',
  autoConvertHtml: '自动转换 HTML', foldHeading: '标题折叠', foldIndent: '缩进折叠', spellcheck: '拼写检查',
  smartIndentList: '列表缩进', focusNewTab: '聚焦新标签页', vimMode: 'Vim 模式', defaultViewMode: '默认视图',
  propertiesInDocument: '文档属性', tabSize: '缩进宽度', promptDelete: '删除确认', alwaysUpdateLinks: '自动更新链接',
  useMarkdownLinks: 'Markdown 链接', showUnsupportedFiles: '显示所有文件', newFileLocation: '新建笔记位置',
  newFileFolderPath: '新建笔记目录', attachmentFolderPath: '附件目录', newLinkFormat: '链接格式', openBehavior: '启动行为',
  userIgnoreFilters: '排除文件', showInlineTitle: '内联标题', showViewHeader: '视图标题', showRibbon: '功能区',
  theme: '基础配色', cssTheme: '主题', accentColor: '强调色', interfaceFontFamily: '界面字体',
  textFontFamily: '正文字体', monospaceFontFamily: '等宽字体', baseFontSize: '字号',
  folder: '目录', format: '格式', template: '模板', autorun: '启动时打开', timeFormat: '时间格式', dateFormat: '日期格式'
};

// Never render free-form values or third-party plugin fields in the preview.
export function describeChanges(part, local, cloud = {}) {
  if (!part.fields) return '';
  const keys = Object.keys(part.fields).filter(k => fieldNames[k] && local[k] !== cloud[k] &&
    JSON.stringify(local[k]) !== JSON.stringify(cloud[k]));
  if (!keys.length) return '';
  const state = value => value === undefined ? '默认' : value ? '开' : '关';
  const labels = keys.slice(0, 3).map(key => {
    if (part.fields[key] !== 'boolean') return fieldNames[key];
    return fieldNames[key] + '（本机' + state(local[key]) + '，云端' + state(cloud[key]) + '）';
  });
  return ' · ' + labels.join('、') + (keys.length > labels.length ? '等' : '');
}

export const isConfigPath = path => path.startsWith(CONFIG_PREFIX) &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/.test(path.slice(CONFIG_PREFIX.length));
