import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encode as b58, decode as b58decode } from '../src/base58.mjs';
import { Guard, validatePolicy, devBackendFor, createGuardServer, listenLocal } from '../src/index.mjs';

export const randomKey = () => b58(crypto.randomBytes(32));
export const randomEvm = () => '0x' + crypto.randomBytes(20).toString('hex');

// Well-known Solana program ids.
export const SYSTEM = '11111111111111111111111111111111';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

// Stand-ins for a swap program / router. Random on every run: nothing here is a real deployment.
export const SWAP_PROGRAM = randomKey();
export const SOL_BASE = randomKey();
export const EVM_BASE = randomEvm();
export const EVM_ROUTER = randomEvm();
export const SWAP_SELECTOR = '0xaabbccdd';
export const CHAIN_ID = 4663;

export function policyDoc(overrides = {}) {
  return {
    version: 1,
    maxIntentAgeSeconds: 120,
    chains: {
      solana: {
        kind: 'solana', baseToken: SOL_BASE,
        maxInputPerTrade: '100000000', rollingDayInputLimit: '250000000',
        maxNativeSpend: '3000000', rollingDayNativeLimit: '1000000000', maxPriorityFeeLamports: '1000000',
        allowedPrograms: {
          [SWAP_PROGRAM]: { label: 'test swap program', swap: true },
          [COMPUTE_BUDGET]: { label: 'compute budget' },
          [TOKEN]: { label: 'spl token: close account, sync native only', allowDataPrefixes: ['09', '11'] },
        },
        ...(overrides.solana ?? {}),
      },
      robinhood: {
        kind: 'evm', chainId: CHAIN_ID, baseToken: EVM_BASE,
        maxInputPerTrade: '100000000', rollingDayInputLimit: '250000000',
        maxNativeSpend: '2000000000000000', rollingDayNativeLimit: '100000000000000000', maxFeeWei: '2000000000000000',
        allowedContracts: { [EVM_ROUTER]: { label: 'test router', selectors: [SWAP_SELECTOR] } },
        allowedSpenders: [EVM_ROUTER],
        ...(overrides.robinhood ?? {}),
      },
    },
  };
}

const compact = (n) => {
  const out = [];
  for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); break; } }
  return Buffer.from(out);
};

/** Serialize an unsigned Solana transaction. instructions: [{ programId, accounts: [address], data: Buffer }] */
export function buildSolanaTx({ payer, extraSigners = [], instructions, version = 'legacy', lookups = [] }) {
  const signers = [payer, ...extraSigners];
  const others = []; const programs = [];
  for (const ix of instructions) {
    for (const a of ix.accounts ?? []) if (!signers.includes(a) && !others.includes(a)) others.push(a);
    if (!programs.includes(ix.programId)) programs.push(ix.programId);
  }
  const keys = [...signers, ...others.filter((a) => !programs.includes(a)), ...programs];
  const parts = [];
  if (version === 0) parts.push(Buffer.from([0x80]));
  parts.push(Buffer.from([signers.length, 0, programs.length]), compact(keys.length), ...keys.map((k) => Buffer.from(b58decode(k))));
  parts.push(crypto.randomBytes(32), compact(instructions.length));
  for (const ix of instructions) {
    const idx = (ix.accounts ?? []).map((a) => keys.indexOf(a));
    parts.push(Buffer.from([keys.indexOf(ix.programId)]), compact(idx.length), Buffer.from(idx), compact(ix.data.length), ix.data);
  }
  if (version === 0) {
    parts.push(compact(lookups.length));
    for (const l of lookups) parts.push(Buffer.from(b58decode(l)), compact(1), Buffer.from([0]), compact(0));
  }
  const message = Buffer.concat(parts);
  return Buffer.concat([compact(signers.length), Buffer.alloc(64 * signers.length), message]).toString('base64');
}

export const swapIx = (wallet) => ({ programId: SWAP_PROGRAM, accounts: [wallet, randomKey()], data: crypto.randomBytes(24) });

export function evmSwapTx(overrides = {}) {
  return { chainId: CHAIN_ID, to: EVM_ROUTER, data: SWAP_SELECTOR + '00'.repeat(64), value: '0x0', gas: '0x7a120', maxFeePerGas: '0x3b9aca00', ...overrides };
}

export function approveTx(token, spender, amount, overrides = {}) {
  const data = '0x095ea7b3' + spender.slice(2).padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');
  return { chainId: CHAIN_ID, to: token, data, value: '0x0', gas: '0x186a0', maxFeePerGas: '0x3b9aca00', ...overrides };
}

let counter = 0;
export function makeIntent(fields = {}, clock = Date.now) {
  counter += 1;
  return {
    intentId: `intent-${process.pid}-${counter}-${crypto.randomBytes(4).toString('hex')}`,
    chain: 'solana', side: 'BUY', token: randomKey(),
    inputAmount: '50000000', minOutputAmount: '1000',
    createdAt: new Date(clock()).toISOString(),
    ...fields,
  };
}

/** What an honest swap does to the wallet: spends the input, delivers the output. */
export function honestEffects(intent, chainPolicyDoc) {
  const base = chainPolicyDoc.baseToken;
  const [inTok, outTok] = intent.side === 'BUY' ? [base, intent.token] : [intent.token, base];
  return { ok: true, deltas: { native: '-5000', tokens: { [inTok]: '-' + intent.inputAmount, [outTok]: intent.minOutputAmount } } };
}

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'awg-test-'));

/** A guard behind a real HTTP server, with a scripted simulator and a dev backend. */
export async function startGuard(t, { overrides, stateDir = tmpDir(), clock = Date.now, backendOptions } = {}) {
  const doc = policyDoc(overrides);
  const policy = validatePolicy(doc);
  const backend = devBackendFor(policy, backendOptions);
  const simulator = { next: null, calls: 0, async simulate() { this.calls += 1; if (!this.next) throw new Error('test did not script a simulation'); return this.next; } };
  const guard = new Guard({ policy, backend, simulator, stateDir, clock });
  const agentToken = crypto.randomBytes(24).toString('hex');
  const adminToken = crypto.randomBytes(24).toString('hex');
  const server = createGuardServer({ guard, agentToken, adminToken });
  const port = await listenLocal(server);
  const call = async (role, method, route, body) => {
    const token = role === 'agent' ? agentToken : role === 'admin' ? adminToken : role;
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const sign = (intent, transaction, effects) => {
    simulator.next = effects ?? null;
    return call('agent', 'POST', '/v1/sign', { intent, transaction });
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    guard.close();
  };
  t.after(stop); // always release the port and the journal lock, even when a test fails
  return {
    doc, policy, backend, simulator, guard, stateDir, call, sign, stop,
    sol: backend.address('solana'), evm: backend.address('robinhood'),
    killOff: () => call('admin', 'POST', '/v1/admin/kill-switch', { on: false }),
  };
}
