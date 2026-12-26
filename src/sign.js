import { AwsV4Signer } from 'aws4fetch';
import { hex, nativeCrypto } from './native.js';

const encoder = new TextEncoder();
const UNSIGNABLE = new Set(['authorization', 'content-type', 'content-length', 'user-agent', 'presigned-expires', 'expect', 'x-amzn-trace-id', 'range', 'connection']);

function rfc3986(value) {
  return value.replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function hmac(key, value) {
  const crypto = nativeCrypto();
  if (crypto) {
    const secret = typeof key === 'string' ? key : Buffer.from(key);
    return crypto.createHmac('sha256', secret).update(value).digest();
  }
  const raw = typeof key === 'string' ? encoder.encode(key) : key;
  const imported = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(value)));
}

async function sha256Hex(value) {
  const crypto = nativeCrypto();
  if (crypto) return crypto.createHash('sha256').update(value).digest('hex');
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

// Match aws4fetch S3 canonicalization so existing signatures and tests stay valid.
export async function signS3({ method, url, headers = {}, body, accessKeyId, secretAccessKey, sessionToken, region, cache }) {
  if (!nativeCrypto()) {
    const signed = await new AwsV4Signer({
      method, url, headers, body, accessKeyId, secretAccessKey, sessionToken, service: 's3', region, cache
    }).sign();
    return { url: signed.url.href, headers: Object.fromEntries(signed.headers) };
  }
  const parsed = new URL(url);
  const datetime = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const signedHeaders = { host: parsed.host };
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key !== 'host') signedHeaders[key] = String(value);
  }
  signedHeaders['x-amz-date'] = datetime;
  if (sessionToken) signedHeaders['x-amz-security-token'] = sessionToken;
  const names = Object.keys(signedHeaders).filter(name => !UNSIGNABLE.has(name)).sort();
  const canonicalHeaders = names.map(name => name + ':' + signedHeaders[name].replace(/\s+/g, ' ').trim()).join('\n');
  let encodedPath;
  try { encodedPath = decodeURIComponent(parsed.pathname.replace(/\+/g, ' ')); }
  catch { encodedPath = parsed.pathname; }
  encodedPath = rfc3986(encodeURIComponent(encodedPath).replace(/%2F/g, '/'));
  const seen = new Set();
  const encodedSearch = [...parsed.searchParams]
    .filter(([key]) => {
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(pair => pair.map(part => rfc3986(encodeURIComponent(part))))
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(pair => pair.join('='))
    .join('&');
  const payload = signedHeaders['x-amz-content-sha256'] || 'UNSIGNED-PAYLOAD';
  const canonical = [method.toUpperCase(), encodedPath, encodedSearch, canonicalHeaders + '\n', names.join(';'), payload].join('\n');
  const date = datetime.slice(0, 8);
  const scope = [date, region, 's3', 'aws4_request'].join('/');
  const cacheKey = [secretAccessKey, date, region, 's3'].join();
  let kCredentials = cache.get(cacheKey);
  if (!kCredentials) {
    const kDate = await hmac('AWS4' + secretAccessKey, date);
    const kRegion = await hmac(kDate, region);
    const kService = await hmac(kRegion, 's3');
    kCredentials = await hmac(kService, 'aws4_request');
    cache.set(cacheKey, kCredentials);
  }
  const signature = hex(await hmac(kCredentials, ['AWS4-HMAC-SHA256', datetime, scope, await sha256Hex(canonical)].join('\n')));
  signedHeaders.authorization = 'AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/' + scope +
    ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
  return { url: parsed.href, headers: signedHeaders };
}
