import crypto from 'node:crypto';

/** A policy rejection. `code` is machine-readable, `reason` is for humans. */
export class Reject extends Error {
  constructor(code, reason, detail = null) {
    super(reason);
    this.code = code;
    this.reason = reason;
    this.detail = detail; // written to the journal for the operator, never sent to the agent
  }
}

/** Deterministic JSON: object keys sorted, no whitespace. Used for hashing. */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export const MAX_UINT256 = 2n ** 256n - 1n;

export function sha256hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Parse a non-negative integer given as a decimal string. Numbers are refused
 *  on purpose: token amounts do not fit in a JavaScript number. */
export function parseUint(value, name, code = 'INVALID_REQUEST') {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new Reject(code, `${name} must be a non-negative integer written as a decimal string`);
  }
  const n = BigInt(value);
  if (n > MAX_UINT256) throw new Reject(code, `${name} is larger than any on-chain amount can be`);
  return n;
}

/** Parse a signed integer given as a decimal string (balance changes). */
export function parseInt256(value, name, code = 'INVALID_REQUEST') {
  if (typeof value !== 'string' || !/^-?(0|[1-9]\d{0,77})$/.test(value)) {
    throw new Reject(code, `${name} must be an integer written as a decimal string`);
  }
  return BigInt(value);
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Refuse unknown keys, so a typo or a smuggled field can never be silently ignored. */
export function onlyKeys(obj, allowed, where, code = 'INVALID_REQUEST') {
  if (!isPlainObject(obj)) throw new Reject(code, `${where} must be an object`);
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Reject(code, `${where} has an unknown field "${k}"`);
  }
}
