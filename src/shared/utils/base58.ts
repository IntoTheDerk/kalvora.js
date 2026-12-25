const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE = 58;
const BASE_BIG = 58n;
const ZERO_CHAR = 0x31; // '1'
const CHUNK_SIZE = 9;
const CHUNK_BASE = BASE ** CHUNK_SIZE; // 7427658739644928 < 2^53
const CHUNK_BASE_BIG = BigInt(CHUNK_BASE);
const IFACTOR = Math.log(256) / Math.log(BASE);
const SMALL_ENCODE_THRESHOLD = 64;
const MAX_POW_CACHE = 128;
const MAX_CACHED_DIGITS = 4096;
const FROM_CHAR_CODE_CHUNK = 4096;

const DECODE_TABLE = new Int8Array(128).fill(-1);
const ALPHABET_CODES = new Uint8Array(BASE);
for (let i = 0; i < BASE; i++) {
  const code = ALPHABET.charCodeAt(i);
  DECODE_TABLE[code] = i;
  ALPHABET_CODES[i] = code;
}

const HEX_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_TABLE[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_TABLE[65 + i] = 10 + i;
  HEX_TABLE[97 + i] = 10 + i;
}

const BYTE_TO_HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

const POW58_CACHE = new Map<number, bigint>();

function pow58(digits: number): bigint {
  if (digits === CHUNK_SIZE) return CHUNK_BASE_BIG;
  const cached = POW58_CACHE.get(digits);
  if (cached !== undefined) return cached;
  let result = 1n;
  let base = BASE_BIG;
  let exp = digits;
  while (exp > 0) {
    if ((exp & 1) === 1) result *= base;
    exp >>>= 1;
    if (exp > 0) base *= base;
  }
  if (digits <= MAX_CACHED_DIGITS && POW58_CACHE.size < MAX_POW_CACHE) {
    POW58_CACHE.set(digits, result);
  }
  return result;
}

function combine(lo: bigint, hi: bigint, rightLen: number): bigint {
  return hi === 0n ? lo : hi * pow58(rightLen) + lo;
}

function decodeRange(source: string, start: number, end: number): bigint | undefined {
  const len = end - start;
  if (len <= CHUNK_SIZE) {
    let acc = 0;
    for (let i = start; i < end; i++) {
      const code = source.charCodeAt(i);
      if (code >= 128) return undefined;
      const digit = DECODE_TABLE[code];
      if (digit === undefined || digit < 0) return undefined;
      acc = acc * BASE + digit;
    }
    return BigInt(acc);
  }
  const numChunks = Math.ceil(len / CHUNK_SIZE);
  const rightChunks = numChunks >>> 1;
  const rightLen = rightChunks * CHUNK_SIZE;
  const mid = end - rightLen;
  const hi = decodeRange(source, start, mid);
  if (hi === undefined) return undefined;
  const lo = decodeRange(source, mid, end);
  if (lo === undefined) return undefined;
  return combine(lo, hi, rightLen);
}

function bigIntToBytes(value: bigint, leadingZeroes: number): Uint8Array {
  const hex = value.toString(16);
  const hexLen = hex.length;
  const byteLen = (hexLen + 1) >>> 1;
  const out = new Uint8Array(leadingZeroes + byteLen);
  let pos = leadingZeroes;
  let i = 0;
  if ((hexLen & 1) === 1) {
    out[pos++] = HEX_TABLE[hex.charCodeAt(0)] ?? 0;
    i = 1;
  }
  while (i < hexLen) {
    const hi = HEX_TABLE[hex.charCodeAt(i)] ?? 0;
    const lo = HEX_TABLE[hex.charCodeAt(i + 1)] ?? 0;
    out[pos++] = (hi << 4) | lo;
    i += 2;
  }
  return out;
}

/**
 * Decode a Base58 string using divide-and-conquer chunk conversion.
 * Returns `undefined` if `source` contains any non-Base58 character.
 */
export function decodeBase58UnsafeFast(source: string): Uint8Array | undefined {
  if (typeof source !== 'string') {
    throw new TypeError('Expected String');
  }
  const len = source.length;
  if (len === 0) return new Uint8Array(0);
  let psz = 0;
  while (psz < len && source.charCodeAt(psz) === ZERO_CHAR) {
    psz++;
  }
  if (psz === len) return new Uint8Array(psz);
  const value = decodeRange(source, psz, len);
  if (value === undefined) return undefined;
  return bigIntToBytes(value, psz);
}

/**
 * Decode a Base58 string using divide-and-conquer chunk conversion.
 * Matches `bs58.decode` byte output and error semantics.
 */
export function decodeBase58Fast(source: string): Uint8Array {
  const decoded = decodeBase58UnsafeFast(source);
  if (decoded !== undefined) return decoded;
  throw new Error('Non-base58 character');
}

function encodeSmallInto(n: number, out: Uint8Array, end: number, width: number): void {
  let pos = end - 1;
  const limit = end - width;
  while (pos >= limit && n > 0) {
    const rem = n % BASE;
    out[pos--] = ALPHABET_CODES[rem] ?? ZERO_CHAR;
    n = (n - rem) / BASE;
  }
  while (pos >= limit) {
    out[pos--] = ZERO_CHAR;
  }
}

function encodeBalancedInto(value: bigint, chunks: number, out: Uint8Array, end: number): void {
  const width = chunks * CHUNK_SIZE;
  if (value === 0n) {
    out.fill(ZERO_CHAR, end - width, end);
    return;
  }
  if (chunks === 1) {
    encodeSmallInto(Number(value), out, end, width);
    return;
  }
  const rightChunks = chunks >>> 1;
  const leftChunks = chunks - rightChunks;
  const divisor = pow58(rightChunks * CHUNK_SIZE);
  const q = value / divisor;
  const r = value - q * divisor;
  const mid = end - rightChunks * CHUNK_SIZE;
  encodeBalancedInto(q, leftChunks, out, mid);
  encodeBalancedInto(r, rightChunks, out, end);
}

function encodeSmallBytes(source: Uint8Array, pbegin: number, pend: number): string {
  let length = 0;
  const size = (((pend - pbegin) * IFACTOR) + 1) >>> 0;
  const b58 = new Uint8Array(size);
  for (let p = pbegin; p < pend; p++) {
    let carry = source[p] ?? 0;
    let i = 0;
    for (let it = size - 1; (carry !== 0 || i < length) && it !== -1; it--, i++) {
      carry += (256 * (b58[it] ?? 0)) >>> 0;
      b58[it] = (carry % BASE) >>> 0;
      carry = (carry / BASE) >>> 0;
    }
    length = i;
  }
  let it2 = size - length;
  while (it2 < size && b58[it2] === 0) {
    it2++;
  }
  let str = '1'.repeat(pbegin);
  for (; it2 < size; it2++) {
    str += ALPHABET.charAt(b58[it2] ?? 0);
  }
  return str;
}

function asciiBytesToString(bytes: Uint8Array, start: number): string {
  const end = bytes.length;
  if (end - start <= FROM_CHAR_CODE_CHUNK) {
    return String.fromCharCode(...bytes.subarray(start, end));
  }
  let result = '';
  for (let i = start; i < end; i += FROM_CHAR_CODE_CHUNK) {
    const sliceEnd = Math.min(i + FROM_CHAR_CODE_CHUNK, end);
    result += String.fromCharCode(...bytes.subarray(i, sliceEnd));
  }
  return result;
}

/**
 * Encode bytes as Base58 using divide-and-conquer chunk conversion for large inputs.
 * Matches `bs58.encode` output and error semantics.
 */
export function encodeBase58Fast(source: Uint8Array | number[] | ArrayBufferView): string {
  let bytes: Uint8Array;
  if (source instanceof Uint8Array) {
    bytes = source;
  } else if (ArrayBuffer.isView(source)) {
    bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  } else if (Array.isArray(source)) {
    bytes = Uint8Array.from(source);
  } else {
    throw new TypeError('Expected Uint8Array');
  }
  const len = bytes.length;
  if (len === 0) return '';
  let pbegin = 0;
  while (pbegin < len && bytes[pbegin] === 0) {
    pbegin++;
  }
  if (pbegin === len) return '1'.repeat(pbegin);
  const remLen = len - pbegin;
  if (remLen <= SMALL_ENCODE_THRESHOLD) {
    return encodeSmallBytes(bytes, pbegin, len);
  }
  let hex = '0x';
  for (let i = pbegin; i < len; i++) {
    hex += BYTE_TO_HEX[bytes[i] ?? 0] ?? '00';
  }
  const value = BigInt(hex);
  const maxDigits = Math.ceil(remLen * IFACTOR) + 1;
  const chunks = Math.ceil(maxDigits / CHUNK_SIZE);
  const totalWidth = chunks * CHUNK_SIZE;
  const out = new Uint8Array(pbegin + totalWidth);
  if (pbegin > 0) out.fill(ZERO_CHAR, 0, pbegin);
  encodeBalancedInto(value, chunks, out, out.length);
  let start = pbegin;
  while (start < out.length && out[start] === ZERO_CHAR) {
    start++;
  }
  return asciiBytesToString(out, start - pbegin);
}
