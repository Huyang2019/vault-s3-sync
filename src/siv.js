import { aessiv, unsafe } from '@noble/ciphers/aes.js';

const BLOCK = 16;
const EMPTY = new Uint8Array(BLOCK);
const encoder = new TextEncoder();

function dbl(block) {
  const out = new Uint8Array(BLOCK);
  let carry = 0;
  for (let i = BLOCK - 1; i >= 0; i--) {
    const next = block[i] & 0x80;
    out[i] = ((block[i] << 1) | carry) & 0xff;
    carry = next ? 1 : 0;
  }
  if (carry) out[BLOCK - 1] ^= 0x87;
  return out;
}

function xorInto(target, source) {
  for (let i = 0; i < BLOCK; i++) target[i] ^= source[i];
  return target;
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// AES-SIV (RFC 5297) with expanded CMAC/CTR keys reused across vault paths.
export class AesSiv {
  constructor(key, aad) {
    if (![32, 48, 64].includes(key.length)) throw Error('aes-siv key');
    this.key = key;
    this.aad = aad;
    this.k1 = key.subarray(0, key.length / 2);
    this.k2 = key.subarray(key.length / 2);
    try {
      this.cmacKey = unsafe.expandKeyLE(this.k1);
      this.ctrKey = unsafe.expandKeyLE(this.k2);
      const L = new Uint8Array(BLOCK);
      unsafe.encryptBlock(this.cmacKey, L);
      this.cmacK1 = dbl(L);
      this.cmacK2 = dbl(this.cmacK1);
      this.zeroCmac = this.cmac(EMPTY);
      this.ready = true;
    } catch {
      this.ready = false;
    }
  }

  cmac(message) {
    const x = new Uint8Array(BLOCK);
    const block = new Uint8Array(BLOCK);
    let offset = 0;
    while (offset + BLOCK < message.length) {
      for (let i = 0; i < BLOCK; i++) block[i] = x[i] ^ message[offset + i];
      unsafe.encryptBlock(this.cmacKey, block);
      x.set(block);
      offset += BLOCK;
    }
    const remain = message.length - offset;
    const last = new Uint8Array(BLOCK);
    if (remain === BLOCK) {
      last.set(message.subarray(offset));
      xorInto(last, this.cmacK1);
    } else {
      if (remain) last.set(message.subarray(offset));
      last[remain] = 0x80;
      xorInto(last, this.cmacK2);
    }
    xorInto(last, x);
    unsafe.encryptBlock(this.cmacKey, last);
    return last;
  }

  s2v(plaintext) {
    let d = new Uint8Array(this.zeroCmac);
    xorInto(dblInPlace(d), this.cmac(this.aad));
    let t;
    if (plaintext.length >= BLOCK) {
      t = new Uint8Array(plaintext);
      for (let i = 0; i < BLOCK; i++) t[t.length - BLOCK + i] ^= d[i];
    } else {
      t = new Uint8Array(BLOCK);
      t.set(plaintext);
      t[plaintext.length] = 0x80;
      xorInto(t, dbl(d));
    }
    return this.cmac(t);
  }

  encrypt(plaintext) {
    if (!this.ready) return aessiv(this.key, this.aad).encrypt(plaintext);
    const v = this.s2v(plaintext);
    const q = new Uint8Array(v);
    q[8] &= 0x7f;
    q[12] &= 0x7f;
    const body = unsafe.ctr32(this.ctrKey, false, q, plaintext);
    const out = new Uint8Array(BLOCK + body.length);
    out.set(v);
    out.set(body, BLOCK);
    return out;
  }

  decrypt(ciphertext) {
    if (!this.ready) return aessiv(this.key, this.aad).decrypt(ciphertext);
    if (ciphertext.length < BLOCK) throw Error('siv');
    const v = ciphertext.subarray(0, BLOCK);
    const q = new Uint8Array(v);
    q[8] &= 0x7f;
    q[12] &= 0x7f;
    const plain = unsafe.ctr32(this.ctrKey, false, q, ciphertext.subarray(BLOCK));
    if (!equal(this.s2v(plain), v)) throw Error('siv');
    return plain;
  }
}

function dblInPlace(block) {
  let carry = 0;
  for (let i = BLOCK - 1; i >= 0; i--) {
    const next = block[i] & 0x80;
    block[i] = ((block[i] << 1) | carry) & 0xff;
    carry = next ? 1 : 0;
  }
  if (carry) block[BLOCK - 1] ^= 0x87;
  return block;
}

const cache = new WeakMap();

export function pathCipher(keyBytes, dir) {
  let byDir = cache.get(keyBytes);
  if (!byDir) {
    byDir = new Map();
    cache.set(keyBytes, byDir);
  }
  let cipher = byDir.get(dir);
  if (!cipher) {
    cipher = new AesSiv(keyBytes, encoder.encode(dir));
    byDir.set(dir, cipher);
  }
  return cipher;
}
