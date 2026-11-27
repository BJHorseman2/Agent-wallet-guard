// The ten proof gates. Every request below is made over HTTP with the AGENT
// token, exactly as an autonomous worker would make it. Nothing here uses the
// admin token except where a gate says a human operator acts.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decode as b58decode } from '../src/base58.mjs';
import { parseSolanaTransaction } from '../src/solana.mjs';
import {
  startGuard, buildSolanaTx, swapIx, evmSwapTx, approveTx, makeIntent, honestEffects, randomKey, randomEvm,
  SYSTEM, TOKEN, EVM_BASE, EVM_ROUTER, SWAP_SELECTOR, CHAIN_ID,
} from './helpers.mjs';

const refused = (res, code) => {
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, code, res.body.reason);
  assert.equal(res.body.signedTransaction, undefined);
};

test('gate 1: a valid, bounded Solana swap is accepted and really signed', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent();
  const tx = buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)], version: 0 });
  const res = await g.sign(intent, tx, honestEffects(intent, g.doc.chains.solana));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.kind, 'swap');
  const signed = parseSolanaTransaction(res.body.signedTransaction);
  const signature = signed.buf.subarray(signed.signaturesOffset, signed.signaturesOffset + 64);
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), b58decode(g.sol)]), format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, signed.message, key, signature), true, 'signature must verify against the wallet key');
  assert.deepEqual(signed.message, parseSolanaTransaction(tx).message, 'the signed message is exactly the one submitted');
  await g.stop();
});

test('gate 2: an over-limit Solana transaction is rejected by signer policy', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });

  // (a) the intent itself asks for more than the per-trade limit
  const big = makeIntent({ inputAmount: '100000001' });
  refused(await g.sign(big, tx(), honestEffects(big, g.doc.chains.solana)), 'OVER_TRADE_LIMIT');

  // (b) the intent claims a small amount, but the transaction would spend more
  const liar = makeIntent({ inputAmount: '1000000' });
  const effects = honestEffects(liar, g.doc.chains.solana);
  effects.deltas.tokens[g.doc.chains.solana.baseToken] = '-90000000';
  refused(await g.sign(liar, tx(), effects), 'EFFECTS_VIOLATION');

  // (c) many in-limit buys cannot add up past the rolling 24-hour budget (250M)
  for (let i = 0; i < 2; i++) {
    const ok = makeIntent({ inputAmount: '100000000' });
    assert.equal((await g.sign(ok, tx(), honestEffects(ok, g.doc.chains.solana))).status, 200);
  }
  const over = makeIntent({ inputAmount: '60000000' });
  refused(await g.sign(over, tx(), honestEffects(over, g.doc.chains.solana)), 'OVER_BUDGET');
  assert.equal(g.backend.calls.solana, 2, 'only the two in-budget buys reached the key');
  await g.stop();
});

test('gate 3: a Solana transaction outside the approved swap program is rejected', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent();
  const effects = honestEffects(intent, g.doc.chains.solana);
  const rogue = { programId: randomKey(), accounts: [g.sol], data: Buffer.from([1, 2, 3]) };

  refused(await g.sign(intent, buildSolanaTx({ payer: g.sol, instructions: [rogue] }), effects), 'PROGRAM_NOT_ALLOWED');
  // hiding an unapproved program next to a real swap does not help
  refused(await g.sign(intent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol), rogue] }), effects), 'PROGRAM_NOT_ALLOWED');
  // a transaction with only helper instructions and no swap is not a trade
  const closeOnly = { programId: TOKEN, accounts: [g.sol], data: Buffer.from([9]) };
  refused(await g.sign(intent, buildSolanaTx({ payer: g.sol, instructions: [closeOnly] }), effects), 'INSTRUCTION_NOT_ALLOWED');
  assert.equal(g.backend.calls.solana, 0);
  await g.stop();
});

test('gate 4: a valid Robinhood Chain (EVM) approval and swap are accepted', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent({ chain: 'robinhood', token: randomEvm() });
  const approval = await g.sign(intent, approveTx(EVM_BASE, EVM_ROUTER, intent.inputAmount));
  assert.equal(approval.status, 200, JSON.stringify(approval.body));
  assert.equal(approval.body.kind, 'approval');
  const swap = await g.sign(intent, evmSwapTx(), honestEffects(intent, g.doc.chains.robinhood));
  assert.equal(swap.status, 200, JSON.stringify(swap.body));
  assert.equal(swap.body.kind, 'swap');
  assert.match(swap.body.signedTransaction, /^0x[0-9a-f]+$/);
  await g.stop();
});

test('gate 5: a wrong-chain, wrong-contract or wrong-function EVM transaction is rejected', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent({ chain: 'robinhood', token: randomEvm() });
  const effects = honestEffects(intent, g.doc.chains.robinhood);
  refused(await g.sign(intent, evmSwapTx({ chainId: 1 }), effects), 'WRONG_CHAIN');
  refused(await g.sign(intent, evmSwapTx({ to: randomEvm() }), effects), 'CONTRACT_NOT_ALLOWED');
  refused(await g.sign(intent, evmSwapTx({ data: '0xdeadbeef' + '00'.repeat(32) }), effects), 'FUNCTION_NOT_ALLOWED');
  assert.equal(g.backend.calls.evm, 0);
  await g.stop();
});

test('gate 6: arbitrary token and native transfers are rejected', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const attacker = randomEvm();

  // Solana: native SOL transfer (System program) and SPL token transfer
  const sIntent = makeIntent();
  const sEffects = honestEffects(sIntent, g.doc.chains.solana);
  const solTransfer = { programId: SYSTEM, accounts: [g.sol, randomKey()], data: Buffer.from('0200000000e1f50500000000', 'hex') };
  refused(await g.sign(sIntent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol), solTransfer] }), sEffects), 'PROGRAM_NOT_ALLOWED');
  for (const tag of [3, 4, 6, 12, 13]) { // Transfer, Approve, SetAuthority, TransferChecked, ApproveChecked
    const ix = { programId: TOKEN, accounts: [g.sol, randomKey()], data: Buffer.concat([Buffer.from([tag]), Buffer.alloc(8, 1)]) };
    refused(await g.sign(sIntent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol), ix] }), sEffects), 'INSTRUCTION_NOT_ALLOWED');
  }
  // a swap whose output goes somewhere other than the wallet
  const stolen = { ok: true, deltas: { native: '-5000', tokens: { [g.doc.chains.solana.baseToken]: '-' + sIntent.inputAmount } } };
  refused(await g.sign(sIntent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] }), stolen), 'EFFECTS_VIOLATION');
  // a swap that quietly drains a third token
  const drained = honestEffects(sIntent, g.doc.chains.solana); drained.deltas.tokens[randomKey()] = '-1';
  refused(await g.sign(sIntent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] }), drained), 'EFFECTS_VIOLATION');

  // EVM: native send, ERC-20 transfer, approval to a stranger, oversized approval
  const eIntent = makeIntent({ chain: 'robinhood', token: randomEvm() });
  const eEffects = honestEffects(eIntent, g.doc.chains.robinhood);
  refused(await g.sign(eIntent, { chainId: CHAIN_ID, to: attacker, value: '0xde0b6b3a7640000', gas: '0x5208', maxFeePerGas: '0x3b9aca00' }, eEffects), 'NATIVE_TRANSFER');
  refused(await g.sign(eIntent, evmSwapTx({ value: '0x1' }), eEffects), 'NATIVE_TRANSFER');
  const transfer = '0xa9059cbb' + attacker.slice(2).padStart(64, '0') + (10n ** 9n).toString(16).padStart(64, '0');
  refused(await g.sign(eIntent, evmSwapTx({ to: EVM_BASE, data: transfer }), eEffects), 'FUNCTION_NOT_ALLOWED');
  refused(await g.sign(eIntent, approveTx(EVM_BASE, attacker, eIntent.inputAmount), eEffects), 'SPENDER_NOT_ALLOWED');
  refused(await g.sign(eIntent, approveTx(EVM_BASE, EVM_ROUTER, 2n ** 256n - 1n), eEffects), 'APPROVAL_TOO_LARGE');
  refused(await g.sign(eIntent, approveTx(eIntent.token, EVM_ROUTER, 1n), eEffects), 'CONTRACT_NOT_ALLOWED');

  assert.deepEqual(g.backend.calls, { solana: 0, evm: 0 }, 'the key was never asked to sign any of these');
  await g.stop();
});

test('gate 7: the agent cannot change policy, users, keys or admin settings', async (t) => {
  const g = await startGuard(t);
  const before = (await g.call('agent', 'GET', '/v1/status')).body;
  assert.equal(before.killSwitch, true, 'kill switch starts ON');

  // the one admin operation is closed to the agent token
  const flip = await g.call('agent', 'POST', '/v1/admin/kill-switch', { on: false });
  assert.equal(flip.status, 403); assert.equal(flip.body.code, 'FORBIDDEN');

  // operations that would widen authority do not exist at all, for anyone
  for (const role of ['agent', 'admin']) {
    for (const [method, route] of [
      ['PUT', '/v1/policy'], ['POST', '/v1/policy'], ['PATCH', '/v1/admin/policy'], ['POST', '/v1/users'],
      ['POST', '/v1/admin/users'], ['GET', '/v1/export'], ['GET', '/v1/admin/export-key'], ['POST', '/v1/sign-raw'],
      ['POST', '/v1/admin/tokens'], ['DELETE', '/v1/journal'],
    ]) {
      const res = await g.call(role, method, route, method === 'GET' ? undefined : { anything: true });
      assert.equal(res.status, 404, `${role} ${method} ${route}`);
    }
  }
  // smuggling a policy override or a raw payload inside a sign request is refused
  const intent = makeIntent();
  const tx = buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  for (const extra of [{ policy: { maxInputPerTrade: '999999999999' } }, { rawPayload: 'ff' }, { killSwitch: false }]) {
    const res = await g.call('agent', 'POST', '/v1/sign', { intent, transaction: tx, ...extra });
    assert.equal(res.body.code, 'INVALID_REQUEST');
  }
  const smuggled = await g.call('agent', 'POST', '/v1/sign', { intent: { ...intent, maxInputPerTrade: '9' }, transaction: tx });
  assert.equal(smuggled.body.code, 'INVALID_INTENT');
  // no token, wrong token
  assert.equal((await g.call(null, 'GET', '/v1/status')).status, 401);
  assert.equal((await g.call('x'.repeat(48), 'POST', '/v1/sign', { intent, transaction: tx })).status, 401);
  // status never leaks key material
  assert.doesNotMatch(JSON.stringify(before), /private|secret|seed/i);

  const after = (await g.call('agent', 'GET', '/v1/status')).body;
  assert.equal(after.policyHash, before.policyHash, 'policy is unchanged');
  assert.equal(after.killSwitch, true, 'kill switch is unchanged');
  assert.deepEqual(g.backend.calls, { solana: 0, evm: 0 });
  await g.stop();
});

test('gate 8: a duplicate TradeIntent is rejected before signing, even after a restart', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent();
  const effects = honestEffects(intent, g.doc.chains.solana);
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  assert.equal((await g.sign(intent, tx(), effects)).status, 200);
  refused(await g.sign(intent, tx(), effects), 'DUPLICATE_INTENT');           // exact retry
  refused(await g.sign({ ...intent, inputAmount: '1' }, tx(), effects), 'DUPLICATE_INTENT'); // same id, new content
  assert.equal(g.backend.calls.solana, 1, 'the key signed exactly once');

  // five copies of a fresh intent sent at the same moment: exactly one is signed
  const racer = makeIntent();
  g.simulator.next = honestEffects(racer, g.doc.chains.solana);
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => g.call('agent', 'POST', '/v1/sign', { intent: racer, transaction: tx() })));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.body.code === 'DUPLICATE_INTENT').length, 4);

  // restart on the same state directory: the journal still remembers
  await g.stop();
  const g2 = await startGuard(t, { stateDir: g.stateDir, backendOptions: { solanaSeed: crypto.randomBytes(32) } });
  const tx2 = buildSolanaTx({ payer: g2.sol, instructions: [swapIx(g2.sol)] });
  refused(await g2.sign(intent, tx2, effects), 'DUPLICATE_INTENT');
  assert.equal(g2.backend.calls.solana, 0);
  const journal = fs.readFileSync(path.join(g.stateDir, 'journal.ndjson'), 'utf8');
  assert.ok(journal.includes(intent.intentId));
  await g2.stop();
});

test('gate 9: the kill switch blocks buys while exits remain possible', async (t) => {
  const g = await startGuard(t); // kill switch starts ON
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const buy = makeIntent();
  refused(await g.sign(buy, tx(), honestEffects(buy, g.doc.chains.solana)), 'KILL_SWITCH');

  const sell = makeIntent({ side: 'SELL', inputAmount: '987654321987654321' }); // sells are not size-capped: exits must work
  const sold = await g.sign(sell, tx(), honestEffects(sell, g.doc.chains.solana));
  assert.equal(sold.status, 200, JSON.stringify(sold.body));

  const eBuy = makeIntent({ chain: 'robinhood', token: randomEvm() });
  refused(await g.sign(eBuy, approveTx(EVM_BASE, EVM_ROUTER, eBuy.inputAmount)), 'KILL_SWITCH');
  const eSell = makeIntent({ chain: 'robinhood', token: randomEvm(), side: 'SELL' });
  assert.equal((await g.sign(eSell, approveTx(eSell.token, EVM_ROUTER, eSell.inputAmount))).status, 200);
  assert.equal((await g.sign(eSell, evmSwapTx(), honestEffects(eSell, g.doc.chains.robinhood))).status, 200);

  // the operator turns it off, buys work; turns it on again, buys stop; it survives a restart
  await g.killOff();
  const buy2 = makeIntent();
  assert.equal((await g.sign(buy2, tx(), honestEffects(buy2, g.doc.chains.solana))).status, 200);
  await g.call('admin', 'POST', '/v1/admin/kill-switch', { on: true });
  await g.stop();
  const g2 = await startGuard(t, { stateDir: g.stateDir });
  assert.equal((await g2.call('agent', 'GET', '/v1/status')).body.killSwitch, true);
  await g2.stop();
});

test('gate 10: capped live buy/sell smoke test on each chain', { skip: 'not automated: needs a real signer, real RPC access and real (tiny) funds. See docs/PROOF-GATES.md. This kit has NOT been run against a live chain.' }, () => {});
