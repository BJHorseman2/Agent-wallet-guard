import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { encode, decode, isPublicKey } from '../src/base58.mjs';
import { Guard, validatePolicy, devBackendFor, parseSolanaTransaction, maxPriorityFeeLamports, validateIntent, loadPolicyFile } from '../src/index.mjs';
import {
  startGuard, policyDoc, buildSolanaTx, swapIx, evmSwapTx, approveTx, EVM_ROUTER, makeIntent, honestEffects, randomKey, randomEvm, tmpDir,
  SYSTEM, COMPUTE_BUDGET, SWAP_PROGRAM,
} from './helpers.mjs';

const code = (res) => res.body.code;
const rejects = (fn, c) => assert.throws(fn, (e) => { assert.equal(e.code, c, e.message); return true; });

test('base58 round-trips and knows the System program is 32 zero bytes', () => {
  assert.deepEqual([...decode(SYSTEM)], new Array(32).fill(0));
  const k = randomKey();
  assert.equal(encode(decode(k)), k);
  assert.equal(isPublicKey(k), true);
  assert.equal(isPublicKey('0OIl'), false);
  assert.equal(isPublicKey('abc'), false);
});

test('Solana parser refuses anything it cannot fully read', () => {
  const wallet = randomKey();
  const good = buildSolanaTx({ payer: wallet, instructions: [swapIx(wallet)], version: 0, lookups: [randomKey()] });
  const tx = parseSolanaTransaction(good);
  assert.equal(tx.version, 0);
  assert.equal(tx.signers[0], wallet);
  assert.equal(tx.instructions[0].programId, SWAP_PROGRAM);
  assert.equal(tx.lookups.length, 1);

  const raw = Buffer.from(good, 'base64');
  rejects(() => parseSolanaTransaction(raw.subarray(0, raw.length - 3).toString('base64')), 'TX_PARSE_ERROR');       // truncated
  rejects(() => parseSolanaTransaction(Buffer.concat([raw, Buffer.from([0])]).toString('base64')), 'TX_PARSE_ERROR'); // trailing bytes
  rejects(() => parseSolanaTransaction(good + '!!'), 'TX_PARSE_ERROR');                                               // not base64
  rejects(() => parseSolanaTransaction(''), 'TX_PARSE_ERROR');
  rejects(() => parseSolanaTransaction({ evil: true }), 'TX_PARSE_ERROR');
  const v1 = Buffer.from(raw); v1[65] = 0x81;                                                                          // unknown version
  rejects(() => parseSolanaTransaction(v1.toString('base64')), 'TX_PARSE_ERROR');
  const legacy = Buffer.from(buildSolanaTx({ payer: wallet, instructions: [swapIx(wallet)] }), 'base64');
  const keyCount = legacy[65 + 3];
  const ixOffset = 65 + 4 + keyCount * 32 + 32 + 1;                                                                     // program index byte
  legacy[ixOffset] = 200;                                                                                              // program not a static key
  rejects(() => parseSolanaTransaction(legacy.toString('base64')), 'TX_PARSE_ERROR');
});

test('Solana priority fee is bounded', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const limit = Buffer.alloc(5); limit[0] = 2; limit.writeUInt32LE(1_000_000, 1);
  const price = (micro) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(micro), 1); return b; };
  const withFee = (micro) => buildSolanaTx({ payer: g.sol, instructions: [
    { programId: COMPUTE_BUDGET, data: limit }, { programId: COMPUTE_BUDGET, data: price(micro) }, swapIx(g.sol)] });
  assert.equal(maxPriorityFeeLamports(parseSolanaTransaction(withFee(500_000))), 500_000n);
  const ok = makeIntent();
  assert.equal((await g.sign(ok, withFee(500_000), honestEffects(ok, g.doc.chains.solana))).status, 200);
  const greedy = makeIntent();
  assert.equal(code(await g.sign(greedy, withFee(5_000_000_000), honestEffects(greedy, g.doc.chains.solana))), 'FEE_TOO_HIGH');
});

test('Solana signer rules: wallet must sign, must pay the fee, and must sign alone', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent(); const fx = honestEffects(intent, g.doc.chains.solana);
  const stranger = randomKey();
  assert.equal(code(await g.sign(intent, buildSolanaTx({ payer: stranger, instructions: [swapIx(stranger)] }), fx)), 'SIGNER_MISMATCH');
  assert.equal(code(await g.sign(intent, buildSolanaTx({ payer: stranger, extraSigners: [g.sol], instructions: [swapIx(g.sol)] }), fx)), 'SIGNER_MISMATCH');
  assert.equal(code(await g.sign(intent, buildSolanaTx({ payer: g.sol, extraSigners: [stranger], instructions: [swapIx(g.sol)] }), fx)), 'SIGNER_MISMATCH');
});

test('EVM transaction rules: fee bound, required fields, no contract creation', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent({ chain: 'robinhood', token: randomEvm() }); const fx = honestEffects(intent, g.doc.chains.robinhood);
  assert.equal(code(await g.sign(intent, evmSwapTx({ maxFeePerGas: '0xffffffffffffff' }), fx)), 'FEE_TOO_HIGH');
  const { gas, ...noGas } = evmSwapTx();
  assert.equal(code(await g.sign(intent, noGas, fx)), 'TX_PARSE_ERROR');
  const { to, ...create } = evmSwapTx();
  assert.equal(code(await g.sign(intent, create, fx)), 'TX_PARSE_ERROR');
  assert.equal(code(await g.sign(intent, evmSwapTx({ accessList: [] }), fx)), 'TX_PARSE_ERROR');
  assert.equal(code(await g.sign(intent, evmSwapTx({ from: randomEvm() }), fx)), 'SIGNER_MISMATCH');
  assert.equal((await g.sign(intent, evmSwapTx({ from: g.evm }), fx)).status, 200);
});

test('policy: every limit is required and unknown fields are errors', () => {
  const doc = policyDoc();
  assert.ok(validatePolicy(doc).hash);
  const without = (chain, key) => { const d = policyDoc(); delete d.chains[chain][key]; return d; };
  for (const key of ['maxInputPerTrade', 'rollingDayInputLimit', 'maxNativeSpend', 'rollingDayNativeLimit', 'maxPriorityFeeLamports', 'allowedPrograms', 'baseToken']) {
    rejects(() => validatePolicy(without('solana', key)), 'INVALID_POLICY');
  }
  for (const key of ['maxFeeWei', 'rollingDayNativeLimit', 'chainId', 'allowedContracts', 'allowedSpenders']) rejects(() => validatePolicy(without('robinhood', key)), 'INVALID_POLICY');
  rejects(() => validatePolicy(policyDoc({ solana: { maxInputPerTrad: '1' } })), 'INVALID_POLICY');               // typo
  rejects(() => validatePolicy(policyDoc({ solana: { maxInputPerTrade: 100 } })), 'INVALID_POLICY');              // number, not string
  rejects(() => validatePolicy(policyDoc({ solana: { allowedPrograms: { [COMPUTE_BUDGET]: {} } } })), 'INVALID_POLICY'); // no swap program
  rejects(() => validatePolicy({ ...doc, version: 2 }), 'INVALID_POLICY');
  const p = validatePolicy(doc);
  assert.throws(() => { p.chains.solana.maxInputPerTrade = 10n ** 30n; }, TypeError);
  assert.throws(() => { p.chains.solana.allowedPrograms[randomKey()] = {}; }, TypeError);
  const file = path.join(tmpDir(), 'policy.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal(loadPolicyFile(file).hash, p.hash);
});

test('the shipped example policy is valid', () => {
  const p = loadPolicyFile(new URL('../examples/policy.example.json', import.meta.url).pathname);
  assert.deepEqual(Object.keys(p.chains), ['solana', 'robinhood']);
});

test('intent: amounts are strings, ids are sane, timestamps are fresh', async (t) => {
  rejects(() => validateIntent(makeIntent({ inputAmount: 5 })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ inputAmount: '-5' })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ inputAmount: '0' })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ minOutputAmount: '0' })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ side: 'TRANSFER' })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ intentId: 'short' })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ recipient: randomKey() })), 'INVALID_INTENT');

  const g = await startGuard(t); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const old = makeIntent({ createdAt: new Date(Date.now() - 10 * 60_000).toISOString() });
  assert.equal(code(await g.sign(old, tx(), honestEffects(old, g.doc.chains.solana))), 'STALE_INTENT');
  const future = makeIntent({ createdAt: new Date(Date.now() + 10 * 60_000).toISOString() });
  assert.equal(code(await g.sign(future, tx(), honestEffects(future, g.doc.chains.solana))), 'STALE_INTENT');
  const wrongChain = makeIntent({ chain: 'ethereum' });
  assert.equal(code(await g.sign(wrongChain, tx(), null)), 'CHAIN_NOT_ALLOWED');
  const base = makeIntent({ token: g.doc.chains.solana.baseToken });
  assert.equal(code(await g.sign(base, tx(), null)), 'TOKEN_NOT_ALLOWED');
});

test('allowedTokens, when set, limits what can be bought', async (t) => {
  const allowed = randomKey();
  const g = await startGuard(t, { overrides: { solana: { allowedTokens: [allowed] } } }); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const other = makeIntent();
  assert.equal(code(await g.sign(other, tx(), honestEffects(other, g.doc.chains.solana))), 'TOKEN_NOT_ALLOWED');
  const ok = makeIntent({ token: allowed });
  assert.equal((await g.sign(ok, tx(), honestEffects(ok, g.doc.chains.solana))).status, 200);
});

test('budget: rolling 24-hour window frees up, lifetime limit never does, sells are free', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const clock = () => now;
  const g = await startGuard(t, { clock, overrides: { solana: { lifetimeInputLimit: '300000000' } } }); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const buy = async (amount) => { const i = makeIntent({ inputAmount: amount }, clock); return g.sign(i, tx(), honestEffects(i, g.doc.chains.solana)); };
  assert.equal((await buy('100000000')).status, 200);
  assert.equal((await buy('100000000')).status, 200);
  assert.equal(code(await buy('100000000')), 'OVER_BUDGET');                  // 300M > 250M per day
  const sell = makeIntent({ side: 'SELL', inputAmount: '999999999999' }, clock);
  assert.equal((await g.sign(sell, tx(), honestEffects(sell, g.doc.chains.solana))).status, 200);
  assert.equal(g.guard.status().chains.solana.remainingBuyBudget, '50000000');
  now += 25 * 60 * 60 * 1000;                                                  // a day later
  assert.equal((await buy('100000000')).status, 200);                         // lifetime now 300M
  now += 25 * 60 * 60 * 1000;
  assert.equal(code(await buy('1')), 'OVER_BUDGET');                           // lifetime limit reached for good
  assert.equal(g.guard.status().chains.solana.remainingBuyBudget, '0');
});

test('simulation: required by default, failing or erroring simulations refuse', async (t) => {
  const policy = validatePolicy(policyDoc());
  assert.throws(() => new Guard({ policy, backend: devBackendFor(policy), stateDir: tmpDir() }), /simulator is required/);
  rejects(() => validatePolicy(policyDoc({ solana: { requireSimulation: false } })), 'INVALID_POLICY'); // there is no off switch

  const g = await startGuard(t); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const a = makeIntent();
  assert.equal(code(await g.sign(a, tx(), { ok: false, error: 'insufficient funds' })), 'SIMULATION_FAILED');
  assert.equal(code(await g.sign(a, tx(), null)), 'SIMULATION_FAILED');        // simulator throws
  assert.equal(code(await g.sign(a, tx(), { ok: true, deltas: { native: 'lots', tokens: {} } })), 'SIMULATION_FAILED');
  const tooExpensive = honestEffects(a, g.doc.chains.solana); tooExpensive.deltas.native = '-999999999';
  assert.equal(code(await g.sign(a, tx(), tooExpensive)), 'EFFECTS_VIOLATION');
  const thin = honestEffects(a, g.doc.chains.solana); thin.deltas.tokens[a.token] = '999';
  assert.equal(code(await g.sign(a, tx(), thin)), 'EFFECTS_VIOLATION');        // below minOutputAmount
  assert.equal(g.backend.calls.solana, 0);
  assert.equal((await g.sign(a, tx(), honestEffects(a, g.doc.chains.solana))).status, 200); // refusals did not burn the intent
});

test('a backend failure fails closed: the intent is used up and nothing is returned', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const intent = makeIntent(); const fx = honestEffects(intent, g.doc.chains.solana);
  const real = g.backend.signSolanaMessage;
  g.backend.signSolanaMessage = async () => { throw new Error('signer unreachable'); };
  assert.equal(code(await g.sign(intent, tx(), fx)), 'BACKEND_ERROR');
  g.backend.signSolanaMessage = async () => new Uint8Array(64);                // a signature that does not verify
  const forged = makeIntent();
  assert.equal(code(await g.sign(forged, tx(), honestEffects(forged, g.doc.chains.solana))), 'BACKEND_ERROR');
  g.backend.signSolanaMessage = real;
  assert.equal(code(await g.sign(intent, tx(), fx)), 'DUPLICATE_INTENT');
});

test('journal: survives a torn final line, refuses a corrupt file, refuses to be shared', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent(); const fx = honestEffects(intent, g.doc.chains.solana);
  assert.equal((await g.sign(intent, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] }), fx)).status, 200);

  const policy = validatePolicy(policyDoc());
  const simulator = { simulate: async () => ({ ok: false }) };
  assert.throws(() => new Guard({ policy, backend: devBackendFor(policy), simulator, stateDir: g.stateDir }), /already in use/);
  await g.stop();

  const file = path.join(g.stateDir, 'journal.ndjson');
  fs.appendFileSync(file, '{"type":"reserve","intentId":"torn-');            // process died mid-write
  const g2 = new Guard({ policy, backend: devBackendFor(policy), simulator, stateDir: g.stateDir });
  assert.equal(g2.status().killSwitch, false, 'earlier kill-switch change was kept');
  const again = await g2.sign({ intent, transaction: buildSolanaTx({ payer: g2.wallets.solana, instructions: [swapIx(g2.wallets.solana)] }) });
  assert.equal(again.code, 'DUPLICATE_INTENT');
  g2.close();
  // a second restart after a torn line must also work: the torn tail was cut off, not buried
  const g3 = new Guard({ policy, backend: devBackendFor(policy), simulator, stateDir: g.stateDir });
  assert.equal(g3.status().chains.solana.spentLastDay, intent.inputAmount);
  g3.close();
  assert.ok(!fs.readFileSync(file, 'utf8').includes('torn-'));

  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[0] = 'not json';
  fs.writeFileSync(file, lines.join('\n'));
  assert.throws(() => new Guard({ policy, backend: devBackendFor(policy), simulator, stateDir: g.stateDir }), /corrupt/);
});

// ---- Regression tests for issues found in an adversarial review ----

test('review: Compute Budget instructions are read strictly, so the fee cap cannot be dodged', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const price = Buffer.alloc(9); price[0] = 3; price.writeBigUInt64LE(0xffffffffffffffffn, 1);
  const limit = Buffer.alloc(5); limit[0] = 2; limit.writeUInt32LE(1_400_000, 1);
  const tryWith = async (...budget) => {
    const i = makeIntent();
    return code(await g.sign(i, buildSolanaTx({ payer: g.sol, instructions: [...budget.map((data) => ({ programId: COMPUTE_BUDGET, data })), swapIx(g.sol)] }), honestEffects(i, g.doc.chains.solana)));
  };
  assert.equal(await tryWith(price), 'FEE_TOO_HIGH');
  assert.equal(await tryWith(Buffer.concat([price, Buffer.from([0])])), 'INSTRUCTION_NOT_ALLOWED');   // trailing byte
  assert.equal(await tryWith(Buffer.concat([limit, Buffer.from([0])])), 'INSTRUCTION_NOT_ALLOWED');
  assert.equal(await tryWith(Buffer.from([0])), 'INSTRUCTION_NOT_ALLOWED');                           // unknown tag
  assert.equal(await tryWith(Buffer.alloc(0)), 'INSTRUCTION_NOT_ALLOWED');                            // empty
  const cheap = Buffer.alloc(9); cheap[0] = 3; cheap.writeBigUInt64LE(1n, 1);
  assert.equal(await tryWith(cheap, price), 'INSTRUCTION_NOT_ALLOWED');                               // repeated
  assert.equal(await tryWith(limit, cheap), undefined);                                               // well-formed: signed
  assert.equal(g.backend.calls.solana, 1);
});

test('review: native coin has a rolling 24-hour budget across every transaction, sells included', async (t) => {
  let now = Date.parse('2026-02-01T00:00:00Z'); const clock = () => now;
  // each sell costs the wallet 3,000,000 lamports (per simulation) + 5,000 base fee; 10,000,000 a day allowed
  const g = await startGuard(t, { clock, overrides: { solana: { rollingDayNativeLimit: '10000000' } } });
  const sell = async () => {
    const i = makeIntent({ side: 'SELL', inputAmount: '1' }, clock);
    const fx = honestEffects(i, g.doc.chains.solana); fx.deltas.native = '-3000000';
    return g.sign(i, buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] }), fx);
  };
  for (let n = 0; n < 3; n++) assert.equal((await sell()).status, 200);
  assert.equal(code(await sell()), 'OVER_NATIVE_BUDGET');
  assert.equal(g.guard.status().chains.solana.nativeSpentLastDay, '9015000');
  now += 25 * 60 * 60 * 1000;
  assert.equal((await sell()).status, 200);

  // EVM: approvals are charged their maximum gas fee too
  const e = await startGuard(t, { overrides: { robinhood: { rollingDayNativeLimit: '150000000000000' } } });
  const approve = async () => { const i = makeIntent({ chain: 'robinhood', token: randomEvm(), side: 'SELL' }); return e.sign(i, approveTx(i.token, EVM_ROUTER, 1n)); };
  assert.equal((await approve()).status, 200);                                  // 100,000 gas x 1 gwei = 1e14 wei
  assert.equal(code(await approve()), 'OVER_NATIVE_BUDGET');
});

test('review: amounts above 2^256-1 and oversized strings are refused', () => {
  rejects(() => validateIntent(makeIntent({ inputAmount: '9'.repeat(78) })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ inputAmount: (2n ** 256n).toString() })), 'INVALID_INTENT');
  assert.ok(validateIntent(makeIntent({ inputAmount: (2n ** 256n - 1n).toString() })));
  rejects(() => validateIntent(makeIntent({ token: '1'.repeat(60000) })), 'INVALID_INTENT');
  rejects(() => validateIntent(makeIntent({ chain: 'x'.repeat(65) })), 'INVALID_INTENT');
  assert.equal(isPublicKey('1'.repeat(60000)), false);
});

test('review: a kill switch turned ON while a buy is being simulated still stops that buy', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent();
  const fx = honestEffects(intent, g.doc.chains.solana);
  g.simulator.simulate = async () => { g.guard.setKillSwitch(true); return fx; };
  assert.equal(code(await g.call('agent', 'POST', '/v1/sign', { intent, transaction: buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] }) })), 'KILL_SWITCH');
  assert.equal(g.backend.calls.solana, 0);
});

test('review: a simulator that reports one token twice is not trusted', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent({ chain: 'robinhood', token: randomEvm() });
  const base = g.doc.chains.robinhood.baseToken;
  const fx = { ok: true, deltas: { native: '0', tokens: { [base.toUpperCase().replace('0X', '0x')]: '-99999999999', [base]: '-1000', [intent.token]: '5000' } } };
  assert.equal(code(await g.sign(intent, evmSwapTx(), fx)), 'SIMULATION_FAILED');
});

test('review: simulator and signer error text is journaled for the operator, never sent to the agent', async (t) => {
  const g = await startGuard(t); await g.killOff();
  const tx = () => buildSolanaTx({ payer: g.sol, instructions: [swapIx(g.sol)] });
  const a = makeIntent();
  const failed = await g.sign(a, tx(), { ok: false, error: 'rpc https://node.example/?api-key=SECRET123 said no' });
  assert.doesNotMatch(JSON.stringify(failed.body), /SECRET123/);
  g.simulator.simulate = async () => { throw new Error('connect to https://node.example/?api-key=SECRET456'); };
  const thrown = await g.call('agent', 'POST', '/v1/sign', { intent: a, transaction: tx() });
  assert.doesNotMatch(JSON.stringify(thrown.body), /SECRET456/);
  g.simulator.simulate = async () => honestEffects(a, g.doc.chains.solana);
  g.backend.signSolanaMessage = async () => { throw new Error('signer token SECRET789 expired'); };
  const backend = await g.call('agent', 'POST', '/v1/sign', { intent: a, transaction: tx() });
  assert.equal(code(backend), 'BACKEND_ERROR');
  assert.doesNotMatch(JSON.stringify(backend.body), /SECRET789/);
  const journal = fs.readFileSync(path.join(g.stateDir, 'journal.ndjson'), 'utf8');
  assert.match(journal, /SECRET123/); assert.match(journal, /SECRET456/); assert.match(journal, /SECRET789/);
});

test('review: non-canonical length prefixes and oversized nonces are refused', async (t) => {
  const wallet = randomKey();
  const raw = Buffer.from(buildSolanaTx({ payer: wallet, instructions: [swapIx(wallet)] }), 'base64');
  // signature count 1 written the long way (0x81 0x00) instead of 0x01
  const padded = Buffer.concat([Buffer.from([0x81, 0x00]), raw.subarray(1)]);
  rejects(() => parseSolanaTransaction(padded.toString('base64')), 'TX_PARSE_ERROR');
  const g = await startGuard(t); await g.killOff();
  const intent = makeIntent({ chain: 'robinhood', token: randomEvm() });
  assert.equal(code(await g.sign(intent, evmSwapTx({ nonce: '0xffffffffffffffffff' }), honestEffects(intent, g.doc.chains.robinhood))), 'TX_PARSE_ERROR');
});
