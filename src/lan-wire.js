// The address is only a hint. Authenticate both directions, including the
// storage scope and the request nonce, even on a trusted home network.
const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const random = n => crypto.getRandomValues(new Uint8Array(n));
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
export const newKey = () => encode(random(32));
const key = token => crypto.subtle.importKey('raw', decode(token), 'AES-GCM', false, ['encrypt', 'decrypt']);
const params = (iv, scope, context) => ({ name: 'AES-GCM', iv,
  additionalData: utf8.encode(JSON.stringify(['yj-lan-v1', scope, context])) });
async function seal(token, scope, context, data) {
  const iv = random(12);
  const encrypted = await crypto.subtle.encrypt(params(iv, scope, context), await key(token), data);
  const packet = new Uint8Array(12 + encrypted.byteLength);
  packet.set(iv);
  packet.set(new Uint8Array(encrypted), 12);
  return packet;
}
async function open(token, scope, context, packet) {
  return crypto.subtle.decrypt(params(packet.subarray(0, 12), scope, context), await key(token), packet.subarray(12));
}

export function privateIP(ip) {
  if (typeof ip !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.join('.') !== ip || parts.some(n => n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}
const localName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,62}\.local$/i.test(name);
export function addresses(os) {
  return [...new Set(Object.values(os.networkInterfaces()).flat().filter(i => !i.internal && privateIP(i.address))
    .map(i => i.address))].slice(0, 4);
}
export function invitation(os, hosts, port, token) {
  const name = os.hostname();
  const targets = localName(name) ? [...hosts, name] : hosts;
  return ['YJ1', targets.join(','), port, token].join('|');
}
export function parseInvitation(input) {
  const parts = input.trim().split('|');
  const [version, host, number, token] = parts;
  const hosts = host?.split(',') || [];
  const port = Number(number);
  if (parts.length !== 4 || version !== 'YJ1' || !hosts.length || hosts.length > 5 ||
      !hosts.every(h => privateIP(h) || localName(h)) || !Number.isInteger(port) || port < 49152 || port > 65535 ||
      !/^[a-zA-Z0-9_-]{43}$/.test(token)) throw Error('配对码格式不正确，请复制完整配对码。');
  return { hosts, port, token };
}
const route = '/yunjian/v1/';
export async function exchange(request, peer, scope, query, timeout) {
  const action = query.op === 'pair' ? 'pair' : 'read';
  const packet = await seal(peer.token, scope, action, utf8.encode(JSON.stringify({ ...query, time: Date.now() })));
  const nonce = encode(packet.subarray(0, 12));
  let timer;
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('连接超时')), timeout); });
    const response = await Promise.race([deadline, request({
      url: 'http://' + peer.host + ':' + peer.port + route + action,
      method: 'POST', contentType: 'application/octet-stream', body: packet.buffer, throw: false
    })]);
    if (response.status !== 200) throw Object.assign(Error('设备不可用'), { missing: response.status === 404 });
    const result = await open(peer.token, scope, 'reply/' + nonce, new Uint8Array(response.arrayBuffer));
    return query.op === 'file' ? result : JSON.parse(decoder.decode(result));
  } finally { clearTimeout(timer); }
}

// Bind only to a private IPv4 interface. No arbitrary file routes or directory listings.
export async function listen(http, host, port, scope, service) {
  const seen = new Map();
  const server = http.createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    try {
      const pair = req.url === route + 'pair';
      const length = Number(req.headers['content-length']);
      if (req.method !== 'POST' || (!pair && req.url !== route + 'read') || !privateIP(req.socket.remoteAddress) ||
          !Number.isInteger(length) || length < 28 || length > 8192) throw Error();
      const token = service.token(pair);
      if (!token) throw Error();
      const packet = new Uint8Array(length);
      let offset = 0;
      for await (const chunk of req) { packet.set(chunk, offset); offset += chunk.length; }
      const body = await open(token, scope, pair ? 'pair' : 'read', packet);
      const query = JSON.parse(decoder.decode(body));
      const now = Date.now(), nonce = encode(packet.subarray(0, 12));
      for (const [id, expiry] of seen) if (expiry < now) seen.delete(id);
      if (seen.size >= 4096 || seen.has(nonce) || !Number.isFinite(query.time) || Math.abs(now - query.time) > 120000 ||
          pair !== (query.op === 'pair') || service.token(pair) !== token) throw Error();
      seen.set(nonce, query.time + 120000);
      const result = await service.respond(query);
      const data = query.op === 'file' ? result : utf8.encode(JSON.stringify(result));
      const reply = await seal(token, scope, 'reply/' + nonce, data);
      if (!pair && service.token(false) !== token) throw Error();
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': reply.length });
      res.end(reply);
    } catch { res.writeHead(404); res.end(); }
  });
  server.maxConnections = 8;
  server.setTimeout(15000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}
