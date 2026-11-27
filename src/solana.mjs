import { Reject } from './util.mjs';
import { encode as b58 } from './base58.mjs';

export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const MAX_COMPUTE_UNITS = 1_400_000n;
const DEFAULT_UNITS_PER_INSTRUCTION = 200_000n;

/**
 * Decode a serialized Solana transaction (legacy or v0) without any dependency.
 * Throws Reject('TX_PARSE_ERROR') on anything malformed, truncated or with
 * trailing bytes: a transaction the guard cannot fully read is never signed.
 */
export function parseSolanaTransaction(base64) {
  const bad = (msg) => { throw new Reject('TX_PARSE_ERROR', `Solana transaction: ${msg}`); };
  if (typeof base64 !== 'string' || !base64.length || base64.length > 4096) bad('must be a base64 string of sensible length');
  const buf = Buffer.from(base64, 'base64');
  if (buf.toString('base64') !== base64) bad('is not canonical base64');

  let o = 0;
  const take = (n) => { if (o + n > buf.length) bad('is truncated'); const s = buf.subarray(o, o + n); o += n; return s; };
  const u8 = () => take(1)[0];
  const compact = () => {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = u8();
      value |= (b & 0x7f) << (7 * i);
      if (!(b & 0x80)) {
        // Only the shortest encoding of a 16-bit value is valid.
        if ((i > 0 && b === 0) || value > 0xffff) return bad('has a non-canonical length prefix');
        return value;
      }
    }
    return bad('has an invalid length prefix');
  };

  const signatureCount = compact();
  const signaturesOffset = o;
  take(signatureCount * 64);
  const messageOffset = o;

  let version = 'legacy';
  if (buf[o] & 0x80) {
    version = buf[o] & 0x7f;
    if (version !== 0) bad(`has unsupported message version ${version}`);
    o += 1;
  }
  const numRequiredSignatures = u8();
  const numReadonlySigned = u8();
  const numReadonlyUnsigned = u8();
  if (numRequiredSignatures !== signatureCount) bad('signature count does not match the message header');

  const keyCount = compact();
  const accountKeys = [];
  for (let i = 0; i < keyCount; i++) accountKeys.push(b58(take(32)));
  if (numRequiredSignatures < 1 || numRequiredSignatures > keyCount) bad('has an invalid signer count');
  take(32); // recent blockhash

  const instructionCount = compact();
  const instructions = [];
  for (let i = 0; i < instructionCount; i++) {
    const programIndex = u8();
    // Program ids must be static keys; they can never come from a lookup table.
    if (programIndex >= keyCount) bad('has an instruction whose program is not a static account key');
    const accountIndexes = [...take(compact())];
    const data = Buffer.from(take(compact()));
    instructions.push({ programId: accountKeys[programIndex], accountIndexes, data });
  }

  const lookups = [];
  if (version === 0) {
    const lookupCount = compact();
    for (let i = 0; i < lookupCount; i++) {
      const table = b58(take(32));
      const writable = [...take(compact())];
      const readonly = [...take(compact())];
      lookups.push({ table, writable, readonly });
    }
  }
  if (o !== buf.length) bad('has trailing bytes');

  return {
    version, buf, signaturesOffset, messageOffset,
    message: buf.subarray(messageOffset),
    numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned,
    accountKeys, signers: accountKeys.slice(0, numRequiredSignatures),
    instructions, lookups,
  };
}

// The only Compute Budget instructions the guard accepts: tag -> exact data length.
// 1 RequestHeapFrame, 2 SetComputeUnitLimit, 3 SetComputeUnitPrice, 4 SetLoadedAccountsDataSizeLimit.
const COMPUTE_BUDGET_LENGTHS = { 1: 5, 2: 5, 3: 9, 4: 5 };
export const BASE_FEE_LAMPORTS_PER_SIGNATURE = 5000n;

/**
 * Compute Budget instructions set the fee, so they are read strictly. A
 * validator may tolerate extra trailing bytes; if the guard skipped an
 * instruction it could not read, the real fee could exceed the bound it
 * computed. So: known tag, exact length, no repeats, or the transaction is refused.
 */
function checkComputeBudget(tx) {
  const seen = new Set();
  for (const [i, ix] of tx.instructions.entries()) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM) continue;
    const tag = ix.data[0];
    if (ix.data.length === 0 || COMPUTE_BUDGET_LENGTHS[tag] !== ix.data.length) {
      throw new Reject('INSTRUCTION_NOT_ALLOWED', `instruction ${i} is a Compute Budget instruction the guard cannot read exactly`);
    }
    if (seen.has(tag)) throw new Reject('INSTRUCTION_NOT_ALLOWED', `instruction ${i} repeats a Compute Budget instruction`);
    seen.add(tag);
  }
}

/** Upper bound on the priority fee this transaction can pay, in lamports.
 *  Call checkComputeBudget first; this assumes well-formed instructions. */
export function maxPriorityFeeLamports(tx) {
  checkComputeBudget(tx);
  let units = null;
  let microLamportsPerUnit = 0n;
  let other = 0n;
  for (const ix of tx.instructions) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM) { other += 1n; continue; }
    const tag = ix.data[0];
    if (tag === 2) units = BigInt(ix.data.readUInt32LE(1));
    else if (tag === 3) microLamportsPerUnit = ix.data.readBigUInt64LE(1);
  }
  if (units === null) units = other * DEFAULT_UNITS_PER_INSTRUCTION;
  if (units > MAX_COMPUTE_UNITS) units = MAX_COMPUTE_UNITS;
  return (units * microLamportsPerUnit + 999_999n) / 1_000_000n;
}

/**
 * Static checks on a parsed Solana transaction. Nothing here needs the network.
 * Every instruction must belong to a program the policy names, and if the
 * policy restricts that program's instructions, the data must match a prefix.
 */
export function checkSolanaTransaction(tx, chain, wallet) {
  const signerIndex = tx.signers.indexOf(wallet);
  if (signerIndex < 0) throw new Reject('SIGNER_MISMATCH', 'the agent wallet is not a signer of this transaction');
  if (chain.requireFeePayer && signerIndex !== 0) throw new Reject('SIGNER_MISMATCH', 'the agent wallet must be the fee payer');
  if (tx.numRequiredSignatures > chain.maxSigners) {
    throw new Reject('SIGNER_MISMATCH', `transaction needs ${tx.numRequiredSignatures} signers; policy allows ${chain.maxSigners}`);
  }
  if (tx.lookups.length && !chain.allowLookupTables) throw new Reject('INSTRUCTION_NOT_ALLOWED', 'address lookup tables are not allowed by policy');
  if (!tx.instructions.length) throw new Reject('INSTRUCTION_NOT_ALLOWED', 'transaction has no instructions');

  checkComputeBudget(tx);
  let swaps = 0;
  for (const [i, ix] of tx.instructions.entries()) {
    const rule = Object.hasOwn(chain.allowedPrograms, ix.programId) ? chain.allowedPrograms[ix.programId] : null;
    if (!rule) throw new Reject('PROGRAM_NOT_ALLOWED', `instruction ${i} calls program ${ix.programId}, which the policy does not allow`);
    if (rule.allowDataPrefixes) {
      const hex = ix.data.toString('hex');
      if (!rule.allowDataPrefixes.some((p) => hex.startsWith(p))) {
        throw new Reject('INSTRUCTION_NOT_ALLOWED', `instruction ${i} of program ${rule.label || ix.programId} is not an allowed instruction type`);
      }
    }
    if (rule.swap) swaps += 1;
  }
  if (!swaps) throw new Reject('INSTRUCTION_NOT_ALLOWED', 'transaction contains no instruction from an approved swap program');

  const fee = maxPriorityFeeLamports(tx);
  if (fee > chain.maxPriorityFeeLamports) {
    throw new Reject('FEE_TOO_HIGH', `priority fee can reach ${fee} lamports; policy allows ${chain.maxPriorityFeeLamports}`);
  }
  const feeBound = fee + BASE_FEE_LAMPORTS_PER_SIGNATURE * BigInt(tx.numRequiredSignatures);
  return { kind: 'swap', signerIndex, feeBound };
}

/** Return the transaction with `signature` written into the wallet's signature slot. */
export function attachSolanaSignature(tx, signerIndex, signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error('backend returned a signature that is not 64 bytes');
  const out = Buffer.from(tx.buf);
  Buffer.from(signature).copy(out, tx.signaturesOffset + signerIndex * 64);
  return out.toString('base64');
}
