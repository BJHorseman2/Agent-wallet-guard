// A two-minute tour: a pretend agent asks the guard to sign nine things.
// Everything here is fake: throwaway keys, made-up addresses, a scripted
// simulator, no network. It shows the decisions, not real trading.
import crypto from 'node:crypto';
import {
  startGuard, buildSolanaTx, swapIx, evmSwapTx, approveTx, makeIntent, honestEffects, randomKey, randomEvm,
  SYSTEM, TOKEN, EVM_BASE, EVM_ROUTER,
} from '../test/helpers.mjs';

const cleanups = [];
const g = await startGuard({ after: (fn) => cleanups.push(fn) });
const sol = g.doc.chains.solana; const evm = g.doc.chains.robinhood;
const swap = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
const rows = [];
const attempt = async (label, intent, tx, effects) => {
  const r = await g.sign(intent, tx, effects);
  rows.push({ attempt: label, result: r.body.ok ? 'SIGNED' : 'REFUSED', why: r.body.ok ? `${r.body.kind} signed` : `${r.body.code}` });
};

console.log('\nagent-wallet-guard demo. Educational only. Not financial advice. Nothing here touches a real chain.\n');

const first = makeIntent();
await attempt('buy while the kill switch is ON (the default)', first, swap(), honestEffects(first, sol));
await g.killOff();
await attempt('the same buy after the operator turns the kill switch OFF', first, swap(), honestEffects(first, sol));
await attempt('retry of that exact intent', first, swap(), honestEffects(first, sol));

const big = makeIntent({ inputAmount: '900000000' });
await attempt('buy nine times larger than the per-trade limit', big, swap(), honestEffects(big, sol));

const drain = makeIntent();
const transferOut = { programId: SYSTEM, accounts: [g.sol, randomKey()], data: Buffer.from('0200000000e1f50500000000', 'hex') };
await attempt('swap with a hidden "send my SOL to a stranger" instruction', drain, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol), transferOut] }), honestEffects(drain, sol));

const tokenOut = { programId: TOKEN, accounts: [g.sol, randomKey()], data: Buffer.concat([Buffer.from([3]), crypto.randomBytes(8)]) };
await attempt('swap with a hidden token transfer', drain, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol), tokenOut] }), honestEffects(drain, sol));

const redirect = makeIntent();
await attempt('swap whose output would land in someone else\'s wallet', redirect, swap(), { ok: true, deltas: { native: '-5000', tokens: { [sol.baseToken]: '-' + redirect.inputAmount } } });

const e = makeIntent({ chain: 'robinhood', token: randomEvm() });
await attempt('EVM: unlimited approval to the router', e, approveTx(EVM_BASE, EVM_ROUTER, 2n ** 256n - 1n));
await attempt('EVM: same transaction, but for chain id 1', e, evmSwapTx({ chainId: 1 }), honestEffects(e, evm));

console.table(rows);
const s = (await g.call('agent', 'GET', '/v1/status')).body;
console.log(`Key was asked to sign ${g.backend.calls.solana + g.backend.calls.evm} time(s) out of ${rows.length} requests.`);
console.log(`Solana buy budget left for the next 24 hours: ${s.chains.solana.remainingBuyBudget} of ${sol.rollingDayInputLimit}.\n`);
for (const fn of cleanups) await fn();
