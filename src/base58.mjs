const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}

export function decode(str) {
  if (typeof str !== 'string' || !str.length) throw new Error('base58: empty input');
  let n = 0n;
  for (const c of str) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error(`base58: invalid character "${c}"`);
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of str) { if (c === '1') out.unshift(0); else break; }
  return Uint8Array.from(out);
}

/** True when `str` is a base58 string that decodes to exactly 32 bytes. */
export function isPublicKey(str) {
  if (typeof str !== 'string' || str.length < 32 || str.length > 44) return false;
  try { return decode(str).length === 32 && encode(decode(str)) === str; } catch { return false; }
}
