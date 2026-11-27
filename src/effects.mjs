import { Reject, isPlainObject, onlyKeys, parseInt256 } from './util.mjs';

/**
 * Check what a simulation says the transaction does to the wallet's balances.
 *
 * The simulator is supplied by the operator, never by the agent. It returns:
 *   { ok: true,  deltas: { native: "-5000", tokens: { "<address>": "-1000000", ... } } }
 *   { ok: false, error: "why the transaction would fail" }
 * `deltas` are the wallet's balance changes in smallest units. `tokens` must
 * include every token balance of the wallet that the transaction changes.
 *
 * Rules:
 *   - the input token may fall by at most the intent's inputAmount
 *   - the output token must rise by at least the intent's minOutputAmount
 *   - native coin may fall by at most policy.maxNativeSpend
 *   - no other balance of the wallet may fall
 */
export function checkEffects(intent, chain, sim) {
  const code = 'SIMULATION_FAILED';
  if (!isPlainObject(sim)) throw new Reject(code, 'simulator returned nothing usable');
  if (sim.ok !== true) throw new Reject(code, 'simulation says the transaction would fail', String(sim.error ?? 'no reason given').slice(0, 200));
  onlyKeys(sim, ['ok', 'deltas'], 'simulation result', code);
  onlyKeys(sim.deltas, ['native', 'tokens'], 'simulation deltas', code);
  if (!isPlainObject(sim.deltas.tokens)) throw new Reject(code, 'simulation deltas.tokens must be an object');

  const norm = chain.kind === 'evm' ? (a) => a.toLowerCase() : (a) => a;
  const tokens = new Map();
  for (const [addr, v] of Object.entries(sim.deltas.tokens)) {
    if (tokens.has(norm(addr))) throw new Reject(code, 'simulation reported the same token twice');
    tokens.set(norm(addr), parseInt256(v, 'a token delta', code));
  }
  const native = parseInt256(sim.deltas.native ?? '0', 'native delta', code);

  const tradedToken = norm(intent.token);
  const inputToken = intent.side === 'BUY' ? chain.baseToken : tradedToken;
  const outputToken = intent.side === 'BUY' ? tradedToken : chain.baseToken;
  const violation = (msg) => { throw new Reject('EFFECTS_VIOLATION', msg); };

  const spent = -(tokens.get(inputToken) ?? 0n);
  if (spent > intent.input) violation(`transaction would spend ${spent} of the input token; the intent allows ${intent.input}`);
  const received = tokens.get(outputToken) ?? 0n;
  if (received < intent.minOutput) violation(`transaction would deliver ${received} of the output token to the wallet; the intent requires at least ${intent.minOutput}`);
  if (-native > chain.maxNativeSpend) violation(`transaction would spend ${-native} of native coin; policy allows ${chain.maxNativeSpend}`);
  for (const [addr, delta] of tokens) {
    if (addr !== inputToken && delta < 0n) violation(`transaction would reduce the wallet's balance of ${addr}, which is not the input token`);
  }
  return { spent, received, native };
}
