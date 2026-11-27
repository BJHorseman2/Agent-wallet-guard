import { Reject, onlyKeys } from './util.mjs';

const APPROVE = '0x095ea7b3';
const TX_KEYS = ['chainId', 'from', 'to', 'data', 'value', 'gas', 'gasLimit', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce'];

function quantity(v, name, required) {
  if (v === undefined || v === null) {
    if (required) throw new Reject('TX_PARSE_ERROR', `EVM transaction: ${name} is required`);
    return null;
  }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && (/^0x[0-9a-fA-F]{1,64}$/.test(v) || /^(0|[1-9]\d{0,77})$/.test(v))) return BigInt(v);
  throw new Reject('TX_PARSE_ERROR', `EVM transaction: ${name} is not a valid quantity`);
}

/** Read an unsigned EVM transaction request into exact, typed fields. */
export function parseEvmTransaction(raw) {
  onlyKeys(raw, TX_KEYS, 'EVM transaction', 'TX_PARSE_ERROR');
  const bad = (msg) => { throw new Reject('TX_PARSE_ERROR', `EVM transaction: ${msg}`); };
  if (typeof raw.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw.to)) bad('"to" must be a 20-byte address (contract creation is never signed)');
  const data = raw.data === undefined ? '0x' : raw.data;
  if (typeof data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(data)) bad('"data" must be hex');
  if (raw.from !== undefined && (typeof raw.from !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw.from))) bad('"from" must be a 20-byte address');
  if (raw.gas !== undefined && raw.gasLimit !== undefined) bad('give "gas" or "gasLimit", not both');
  if (raw.gasPrice !== undefined && raw.maxFeePerGas !== undefined) bad('give "gasPrice" or "maxFeePerGas", not both');
  const chainId = quantity(raw.chainId, 'chainId', true);
  const gas = quantity(raw.gas ?? raw.gasLimit, 'gas', true);
  const gasPrice = quantity(raw.gasPrice, 'gasPrice', false);
  const maxFeePerGas = quantity(raw.maxFeePerGas, 'maxFeePerGas', false);
  const maxPriorityFeePerGas = quantity(raw.maxPriorityFeePerGas, 'maxPriorityFeePerGas', false);
  if (gasPrice === null && maxFeePerGas === null) bad('"gasPrice" or "maxFeePerGas" is required so the fee can be bounded');
  if (maxPriorityFeePerGas !== null && maxFeePerGas === null) bad('"maxPriorityFeePerGas" needs "maxFeePerGas"');
  const nonce = quantity(raw.nonce, 'nonce', false);
  if (nonce !== null && nonce > BigInt(Number.MAX_SAFE_INTEGER)) bad('"nonce" is too large');
  return {
    chainId, from: raw.from ? raw.from.toLowerCase() : null, to: raw.to.toLowerCase(),
    data: data.toLowerCase(), value: quantity(raw.value, 'value', false) ?? 0n,
    gas, gasPrice, maxFeePerGas, maxPriorityFeePerGas, nonce,
    maxFee: gas * (maxFeePerGas ?? gasPrice),
  };
}

/**
 * Static checks on an EVM transaction. Returns { kind: 'approval' | 'swap' }.
 *
 * Only two shapes are ever signed:
 *   approval  approve(spender, amount) on the intent's input token, to a spender
 *             the policy names, for no more than the intent's input amount
 *   swap      a call to a contract and function the policy names
 * Everything else (native sends, token transfers, unknown contracts, unknown
 * functions, contract creation) is refused.
 */
export function checkEvmTransaction(tx, chain, wallet, intent) {
  if (tx.chainId !== BigInt(chain.chainId)) throw new Reject('WRONG_CHAIN', `transaction is for chain id ${tx.chainId}; policy allows ${chain.chainId}`);
  if (tx.from && tx.from !== wallet.toLowerCase()) throw new Reject('SIGNER_MISMATCH', 'transaction "from" is not the agent wallet');
  if (tx.maxFee > chain.maxFeeWei) throw new Reject('FEE_TOO_HIGH', `gas fee can reach ${tx.maxFee} wei; policy allows ${chain.maxFeeWei}`);

  if (tx.data.length < 10) throw new Reject('NATIVE_TRANSFER', 'transaction has no function call; plain native-coin transfers are never signed');
  const selector = tx.data.slice(0, 10);
  const inputToken = intent.side === 'BUY' ? chain.baseToken : intent.token.toLowerCase();

  if (tx.to === inputToken) {
    if (selector !== APPROVE) throw new Reject('FUNCTION_NOT_ALLOWED', 'the only call allowed on the input token is approve(spender, amount)');
    if (tx.value !== 0n) throw new Reject('NATIVE_TRANSFER', 'an approval must not send native coin');
    if (tx.data.length !== 10 + 128) throw new Reject('TX_PARSE_ERROR', 'approve() call data has the wrong length');
    const spenderWord = tx.data.slice(10, 74);
    if (!/^0{24}/.test(spenderWord)) throw new Reject('TX_PARSE_ERROR', 'approve() spender is not a clean address');
    const spender = '0x' + spenderWord.slice(24);
    const amount = BigInt('0x' + tx.data.slice(74));
    if (!chain.allowedSpenders.includes(spender)) throw new Reject('SPENDER_NOT_ALLOWED', `spender ${spender} is not allowed by policy`);
    if (amount > intent.input) throw new Reject('APPROVAL_TOO_LARGE', `approval of ${amount} exceeds the intent's input amount ${intent.input}`);
    return { kind: 'approval', feeBound: tx.maxFee };
  }

  const rule = Object.hasOwn(chain.allowedContracts, tx.to) ? chain.allowedContracts[tx.to] : null;
  if (!rule) throw new Reject('CONTRACT_NOT_ALLOWED', `contract ${tx.to} is not allowed by policy`);
  if (!rule.selectors.includes(selector)) throw new Reject('FUNCTION_NOT_ALLOWED', `function ${selector} on ${rule.label || tx.to} is not allowed by policy`);
  if (tx.value > chain.maxNativeValue) throw new Reject('NATIVE_TRANSFER', `transaction sends ${tx.value} wei of native coin; policy allows ${chain.maxNativeValue}`);
  return { kind: 'swap', feeBound: tx.maxFee + tx.value };
}

/** The exact fields handed to the signing backend. Nothing else reaches it. */
export function evmSigningRequest(tx) {
  const hex = (n) => '0x' + n.toString(16);
  const out = { chainId: Number(tx.chainId), to: tx.to, data: tx.data, value: hex(tx.value), gas: hex(tx.gas) };
  if (tx.gasPrice !== null) out.gasPrice = hex(tx.gasPrice);
  if (tx.maxFeePerGas !== null) out.maxFeePerGas = hex(tx.maxFeePerGas);
  if (tx.maxPriorityFeePerGas !== null) out.maxPriorityFeePerGas = hex(tx.maxPriorityFeePerGas);
  if (tx.nonce !== null) out.nonce = Number(tx.nonce);
  return out;
}
