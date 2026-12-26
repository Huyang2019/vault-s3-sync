// Desktop Obsidian and Node expose OpenSSL hashes. Mobile falls back to WebCrypto / SparkMD5.
let cached;

export function nativeCrypto() {
  if (cached !== undefined) return cached;
  try {
    if (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') {
      cached = process.getBuiltinModule('node:crypto') || process.getBuiltinModule('crypto') || null;
      if (cached) return cached;
    }
  } catch { /* Renderer sandboxes may hide process bindings. */ }
  try {
    if (typeof require === 'function') {
      cached = require('crypto');
      if (cached) return cached;
    }
  } catch { /* Mobile Obsidian has no Node crypto. */ }
  cached = null;
  return cached;
}

export function asBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return new Uint8Array(bytes);
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export function hex(bytes) {
  const view = asBytes(bytes);
  let out = '';
  for (let i = 0; i < view.length; i++) out += HEX[view[i]];
  return out;
}

export function nativeHash(algorithm, bytes, encoding = 'hex') {
  const crypto = nativeCrypto();
  if (!crypto) return null;
  return crypto.createHash(algorithm).update(asBytes(bytes)).digest(encoding);
}
