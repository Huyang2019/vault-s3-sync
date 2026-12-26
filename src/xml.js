// Lightweight XML parser for S3/OSS responses. Avoids building a full DOM.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text) {
  if (text.indexOf('&') < 0) return text;
  return text.replace(/&(#x?[0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]+);/g, (all, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code)) throw Error('xml');
      return String.fromCodePoint(code);
    }
    const value = ENTITIES[body];
    if (value === undefined) throw Error('xml');
    return value;
  });
}

function localName(name) {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

class XmlNode {
  constructor(name) {
    this.name = name;
    this.localName = localName(name);
    this.children = [];
    this.childNodes = this.children;
    this.text = '';
  }
  get textContent() {
    if (!this.children.length) return this.text;
    let out = this.text;
    for (const child of this.children) out += child.textContent;
    return out;
  }
  getElementsByTagName(tag) {
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.localName === tag || child.name === tag) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

function skipSpace(text, i) {
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    i++;
  }
  return i;
}

function parseName(text, i) {
  const start = i;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 47 || c === 62 || c === 61) break;
    i++;
  }
  if (i === start) throw Error('xml');
  return [text.slice(start, i), i];
}

export function parseXml(text) {
  if (typeof text !== 'string' || !text) throw Error('xml');
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  const stack = [];
  let root = null;

  const appendText = value => {
    if (!stack.length) {
      if (value.trim()) throw Error('xml');
      return;
    }
    stack[stack.length - 1].text += decode(value);
  };

  while (i < text.length) {
    if (text.charCodeAt(i) !== 60) {
      const next = text.indexOf('<', i);
      const end = next < 0 ? text.length : next;
      appendText(text.slice(i, end));
      i = end;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) throw Error('xml');
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end < 0 || !stack.length) throw Error('xml');
      stack[stack.length - 1].text += text.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end < 0) throw Error('xml');
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!', i)) {
      const end = text.indexOf('>', i + 2);
      if (end < 0) throw Error('xml');
      i = end + 1;
      continue;
    }
    if (text.startsWith('</', i)) {
      i = skipSpace(text, i + 2);
      const [name, next] = parseName(text, i);
      i = skipSpace(text, next);
      if (text.charCodeAt(i) !== 62) throw Error('xml');
      const node = stack.pop();
      if (!node || node.name !== name) throw Error('xml');
      i++;
      continue;
    }
    i = skipSpace(text, i + 1);
    const [name, afterName] = parseName(text, i);
    i = afterName;
    const node = new XmlNode(name);
    while (i < text.length) {
      i = skipSpace(text, i);
      const c = text.charCodeAt(i);
      if (c === 47 || c === 62) break;
      const [attr, afterAttr] = parseName(text, i);
      i = skipSpace(text, afterAttr);
      if (text.charCodeAt(i) !== 61) throw Error('xml');
      i = skipSpace(text, i + 1);
      const quote = text.charCodeAt(i);
      if (quote !== 34 && quote !== 39) throw Error('xml');
      const end = text.indexOf(quote === 34 ? '"' : "'", i + 1);
      if (end < 0) throw Error('xml');
      decode(text.slice(i + 1, end));
      i = end + 1;
      void attr;
    }
    const selfClosing = text.charCodeAt(i) === 47;
    if (selfClosing) i++;
    if (text.charCodeAt(i) !== 62) throw Error('xml');
    i++;
    if (stack.length) stack[stack.length - 1].children.push(node);
    else if (root) throw Error('xml');
    else root = node;
    if (!selfClosing) stack.push(node);
  }
  if (!root || stack.length) throw Error('xml');
  if (root.localName === 'parsererror' || root.getElementsByTagName('parsererror').length) throw Error('xml');
  return root;
}

function decodeMaybe(text) {
  return text.indexOf('&') < 0 ? text : decode(text);
}

function findOpen(text, tag, from = 0) {
  let i = from;
  while (i < text.length) {
    const start = text.indexOf('<', i);
    if (start < 0) return -1;
    const next = text.charCodeAt(start + 1);
    if (next === 47 || next === 33 || next === 63) { i = start + 1; continue; }
    let nameStart = start + 1;
    const colon = text.indexOf(':', nameStart);
    const close = text.indexOf('>', nameStart);
    if (close < 0) return -1;
    if (colon > nameStart && colon < close) nameStart = colon + 1;
    if (text.startsWith(tag, nameStart)) {
      const after = text.charCodeAt(nameStart + tag.length);
      if (after === 62 || after === 47 || after === 32 || after === 9 || after === 10 || after === 13) return start;
    }
    i = start + 1;
  }
  return -1;
}

function tagBody(text, tag, from = 0) {
  const start = findOpen(text, tag, from);
  if (start < 0) return null;
  const openEnd = text.indexOf('>', start);
  if (openEnd < 0) throw Error('xml');
  if (text.charCodeAt(openEnd - 1) === 47) return { text: '', end: openEnd + 1, start };
  const close = text.indexOf('</', openEnd + 1);
  if (close < 0) throw Error('xml');
  const closeEnd = text.indexOf('>', close);
  if (closeEnd < 0) throw Error('xml');
  return { text: decodeMaybe(text.slice(openEnd + 1, close)), end: closeEnd + 1, start };
}

function rootName(text) {
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < text.length) {
    i = skipSpace(text, i);
    if (text.startsWith('<?', i) || text.startsWith('<!', i)) {
      const end = text.indexOf('>', i + 2);
      if (end < 0) throw Error('xml');
      i = end + 1;
      continue;
    }
    if (text.charCodeAt(i) !== 60) throw Error('xml');
    const [name] = parseName(text, i + 1);
    return localName(name);
  }
  throw Error('xml');
}

function assertXmlShell(text) {
  if (typeof text !== 'string' || !text) throw Error('xml');
  if (text.includes('<parsererror')) throw Error('xml');
}

function leafRange(text, tag, from, to) {
  const open = '<' + tag + '>';
  const start = text.indexOf(open, from);
  if (start < 0 || start >= to) return tagBody(text.slice(from, to), tag)?.text ?? '';
  const body = start + open.length;
  const end = text.indexOf('</' + tag + '>', body);
  if (end < 0 || end > to) throw Error('xml');
  if (text.charCodeAt(body) !== 38 && text.lastIndexOf('&', end - 1) < body) return text.slice(body, end);
  return decode(text.slice(body, end));
}

function leaf(block, tag) {
  return leafRange(block, tag, 0, block.length);
}

function blocks(text, tag) {
  const found = [];
  const open = '<' + tag;
  const close = '</' + tag + '>';
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf(open, offset);
    if (start < 0) break;
    const after = text.charCodeAt(start + open.length);
    if (after !== 62 && after !== 47 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
      offset = start + open.length;
      continue;
    }
    if (after === 47) {
      const end = text.indexOf('>', start);
      if (end < 0) throw Error('xml');
      found.push(text.slice(start, end + 1));
      offset = end + 1;
      continue;
    }
    const end = text.indexOf(close, start);
    if (end < 0) throw Error('xml');
    found.push(text.slice(start, end + close.length));
    offset = end + close.length;
  }
  return found;
}

export function scanListBucket(text) {
  assertXmlShell(text);
  const root = rootName(text);
  if (root !== 'ListBucketResult') return { root };
  const files = [];
  const open = '<Contents';
  const close = '</Contents>';
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf(open, offset);
    if (start < 0) break;
    const after = text.charCodeAt(start + open.length);
    if (after !== 62 && after !== 47 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
      offset = start + open.length;
      continue;
    }
    const end = text.indexOf(close, start);
    if (end < 0) throw Error('xml');
    const stop = end + close.length;
    files.push({
      key: leafRange(text, 'Key', start, stop),
      etag: leafRange(text, 'ETag', start, stop),
      sizeText: leafRange(text, 'Size', start, stop)
    });
    offset = stop;
  }
  return {
    root,
    encoded: leaf(text, 'EncodingType') === 'url',
    truncated: leaf(text, 'IsTruncated'),
    nextToken: leaf(text, 'NextContinuationToken'),
    files
  };
}

export function scanListVersions(text) {
  assertXmlShell(text);
  if (rootName(text) !== 'ListVersionsResult') return { root: rootName(text) };
  const entries = [];
  let offset = 0;
  while (offset < text.length) {
    const versionAt = text.indexOf('<Version', offset);
    const markerAt = text.indexOf('<DeleteMarker', offset);
    let start = -1, deleted = false, tag = '';
    if (versionAt >= 0 && (markerAt < 0 || versionAt < markerAt)) {
      const after = text.charCodeAt(versionAt + 8);
      if (after !== 62 && after !== 47 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
        offset = versionAt + 8;
        continue;
      }
      start = versionAt; tag = 'Version';
    } else if (markerAt >= 0) {
      start = markerAt; tag = 'DeleteMarker'; deleted = true;
    } else break;
    const openEnd = text.indexOf('>', start);
    if (openEnd < 0) throw Error('xml');
    let close;
    if (text.charCodeAt(openEnd - 1) === 47) close = openEnd + 1;
    else {
      const endTag = text.indexOf('</' + tag + '>', openEnd);
      if (endTag < 0) throw Error('xml');
      close = endTag + tag.length + 3;
    }
    const block = text.slice(start, close);
    entries.push({
      deleted,
      key: leaf(block, 'Key'),
      id: leaf(block, 'VersionId'),
      latest: leaf(block, 'IsLatest'),
      etag: leaf(block, 'ETag'),
      sizeText: leaf(block, 'Size'),
      modified: leaf(block, 'LastModified')
    });
    offset = close;
  }
  return {
    root: 'ListVersionsResult',
    prefix: leaf(text, 'Prefix'),
    truncated: leaf(text, 'IsTruncated'),
    nextKey: leaf(text, 'NextKeyMarker'),
    nextVersion: leaf(text, 'NextVersionIdMarker'),
    entries
  };
}
