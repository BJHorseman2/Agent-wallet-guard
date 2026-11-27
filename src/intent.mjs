import { Reject, canonical, sha256hex, onlyKeys, parseUint } from './util.mjs';

const FIELDS = ['intentId', 'chain', 'side', 'token', 'inputAmount', 'minOutputAmount', 'createdAt', 'strategyId'];

/**
 * A TradeIntent is the only thing a strategy (or an LLM) is allowed to produce.
 * It is plain data. It never contains a transaction, a recipient, or a contract.
 *
 *   intentId        unique id chosen by the caller; one id can be signed once
 *   chain           name of a chain in the policy, e.g. "solana"
 *   side            "BUY"  = spend the chain's base token to receive `token`
 *                   "SELL" = spend `token` to receive the chain's base token
 *   token           address of the token being bought or sold
 *   inputAmount     exact amount spent, in the input token's smallest unit
 *   minOutputAmount least amount that must arrive in the wallet (at least 1)
 *   createdAt       ISO-8601 time the intent was created
 *   strategyId      optional label, recorded in the journal
 */
export function validateIntent(raw) {
  const code = 'INVALID_INTENT';
  onlyKeys(raw, FIELDS, 'intent', code);
  const { intentId, chain, side, token, createdAt, strategyId } = raw;
  if (typeof intentId !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(intentId)) {
    throw new Reject(code, 'intent.intentId must be 8-128 characters of A-Z a-z 0-9 _ . : -');
  }
  if (typeof chain !== 'string' || !chain || chain.length > 64) throw new Reject(code, 'intent.chain must be a string of 1-64 characters');
  if (side !== 'BUY' && side !== 'SELL') throw new Reject(code, 'intent.side must be "BUY" or "SELL"');
  if (typeof token !== 'string' || !token || token.length > 64) throw new Reject(code, 'intent.token must be a string of 1-64 characters');
  const inputAmount = parseUint(raw.inputAmount, 'intent.inputAmount', code);
  const minOutputAmount = parseUint(raw.minOutputAmount, 'intent.minOutputAmount', code);
  if (inputAmount <= 0n) throw new Reject(code, 'intent.inputAmount must be greater than zero');
  if (minOutputAmount <= 0n) throw new Reject(code, 'intent.minOutputAmount must be at least 1');
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    throw new Reject(code, 'intent.createdAt must be an ISO-8601 timestamp');
  }
  if (strategyId !== undefined && (typeof strategyId !== 'string' || strategyId.length > 128)) {
    throw new Reject(code, 'intent.strategyId must be a string of at most 128 characters');
  }
  const intent = {
    intentId, chain, side, token,
    inputAmount: raw.inputAmount, minOutputAmount: raw.minOutputAmount,
    createdAt, ...(strategyId !== undefined ? { strategyId } : {}),
  };
  return Object.freeze({ ...intent, input: inputAmount, minOutput: minOutputAmount, hash: intentHash(intent) });
}

/** Content hash of an intent. Two intents with the same id must have the same hash. */
export function intentHash(intent) {
  const plain = {};
  for (const k of FIELDS) if (intent[k] !== undefined) plain[k] = intent[k];
  return sha256hex(canonical(plain));
}
