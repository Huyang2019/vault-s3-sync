const lowTable = new Uint32Array(256);
const highTable = new Uint32Array(256);

// OSS uses CRC-64/XZ. Split the reflected polynomial into two 32-bit words for the byte loop.
for (let index = 0; index < 256; index++) {
  let low = index, high = 0;
  for (let bit = 0; bit < 8; bit++) {
    const carry = low & 1;
    low = (low >>> 1) | (high << 31);
    high >>>= 1;
    if (carry) {
      low ^= 0xd7870f42;
      high ^= 0xc96c5795;
    }
  }
  lowTable[index] = low;
  highTable[index] = high;
}

export function parseCrc64(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return null;
  const checksum = BigInt(value);
  return checksum <= 0xffffffffffffffffn ? checksum.toString() : null;
}

export class Crc64 {
  constructor() {
    this.low = 0xffffffff;
    this.high = 0xffffffff;
  }
  update(bytes) {
    let { low, high } = this;
    for (let index = 0; index < bytes.length; index++) {
      const tableIndex = (low ^ bytes[index]) & 0xff;
      low = (low >>> 8) ^ (high << 24) ^ lowTable[tableIndex];
      high = (high >>> 8) ^ highTable[tableIndex];
    }
    this.low = low;
    this.high = high;
  }
  digest() {
    const low = BigInt(~this.low >>> 0);
    const high = BigInt(~this.high >>> 0);
    return ((high << 32n) | low).toString();
  }
}
