import crypto from 'node:crypto';
import { Reject, onlyKeys } from './util.mjs';
import { validateIntent } from './intent.mjs';
import { Journal } from './journal.mjs';
import { decode as b58decode, isPublicKey } from './base58.mjs';
import { parseSolanaTransaction, checkSolanaTransaction, attachSolanaSignature } from './solana.mjs';
import { parseEvmTransaction, checkEvmTransaction, evmSigningRequest } from './evm.mjs';
import { checkEffects } from './effects.mjs';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * The guard sits between an autonomous agent and a signing key.
 *
 * The agent can only call sign({ intent, transaction }). The guard signs when,
 * and only when, the transaction is provably the trade the intent describes and
 * every limit in the policy holds. It has no method that signs raw bytes,
 * exports a key, or changes the policy.
 */
export class Guard {
  #backend; #simulator; #journal; #queue = Promise.resolve();

  constructor({ policy, backend, simulator = null, stateDir, clock = Date.now }) {
    if (!policy?.hash || !Object.isFrozen(policy)) throw new Error('policy must come from validatePolicy() or loadPolicyFile()');
    if (!backend) throw new Error('a signing backend is required');
    if (!stateDir) throw new Error('stateDir is required: the journal must survive restarts');
    if (typeof simulator?.simulate !== 'function') throw new Error('a simulator is required: without one the guard cannot tell a buy from a sell, or see where a swap pays out');
    this.policy = policy;
    this.clock = clock;
    this.#backend = backend;
    this.#simulator = simulator;
    this.wallets = {};
    for (const chain of Object.values(policy.chains)) {
      const address = backend.address(chain.name);
      const valid = chain.kind === 'solana' ? isPublicKey(address) : /^0x[0-9a-fA-F]{40}$/.test(String(address));
      if (!valid) throw new Error(`backend has no valid wallet address for chain "${chain.name}"`);
      this.wallets[chain.name] = address;
    }
    this.#journal = new Journal(stateDir);
  }

  /** Decide on one request. Never throws for a policy refusal: returns { ok: false, code, reason }. */
  sign(request) {
    // One request at a time, so two copies of an intent can never race past the duplicate check.
    const run = this.#queue.then(() => this.#decide(request));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #decide(request) {
    let intentId = null;
    try {
      return await this.#signChecked(request, (id) => { intentId = id; });
    } catch (e) {
      if (!(e instanceof Reject)) throw e;
      this.#journal.note({ type: 'rejected', intentId, code: e.code, reason: String(e.reason).slice(0, 200), ...(e.detail ? { detail: e.detail } : {}), at: this.clock() });
      return { ok: false, code: e.code, reason: e.reason };
    }
  }

  async #signChecked(request, seen) {
    onlyKeys(request, ['intent', 'transaction'], 'request');
    const intent = validateIntent(request.intent);
    seen(intent.intentId);
    const now = this.clock();

    const chain = Object.hasOwn(this.policy.chains, intent.chain) ? this.policy.chains[intent.chain] : null;
    if (!chain) throw new Reject('CHAIN_NOT_ALLOWED', `chain "${intent.chain}" is not in the policy`);
    const wallet = this.wallets[chain.name];

    if (Math.abs(now - Date.parse(intent.createdAt)) > this.policy.maxIntentAgeSeconds * 1000) {
      throw new Reject('STALE_INTENT', `intent is older than ${this.policy.maxIntentAgeSeconds} seconds (or dated in the future)`);
    }
    const norm = chain.kind === 'evm' ? (a) => a.toLowerCase() : (a) => a;
    const tokenValid = chain.kind === 'solana' ? isPublicKey(intent.token) : /^0x[0-9a-fA-F]{40}$/.test(intent.token);
    if (!tokenValid) throw new Reject('INVALID_INTENT', 'intent.token is not a valid address for this chain');
    if (norm(intent.token) === chain.baseToken) throw new Reject('TOKEN_NOT_ALLOWED', 'intent.token is the base token itself');
    if (chain.allowedTokens && !chain.allowedTokens.includes(norm(intent.token))) {
      throw new Reject('TOKEN_NOT_ALLOWED', `token ${intent.token} is not in the policy's allowed tokens`);
    }

    // The kill switch stops new entries. Exits always remain possible.
    if (intent.side === 'BUY' && this.#journal.killSwitch) {
      throw new Reject('KILL_SWITCH', 'kill switch is ON: buys are blocked, sells are still allowed');
    }
    if (intent.side === 'BUY' && intent.input > chain.maxInputPerTrade) {
      throw new Reject('OVER_TRADE_LIMIT', `input ${intent.input} exceeds the per-trade limit ${chain.maxInputPerTrade}`);
    }

    // Static checks: what is this transaction, and is every part of it allowed?
    let parsed, kind, signerIndex, feeBound;
    if (chain.kind === 'solana') {
      parsed = parseSolanaTransaction(request.transaction);
      ({ kind, signerIndex, feeBound } = checkSolanaTransaction(parsed, chain, wallet));
    } else {
      parsed = parseEvmTransaction(request.transaction);
      ({ kind, feeBound } = checkEvmTransaction(parsed, chain, wallet, intent));
    }

    // Idempotency: an intent id signs one swap (and, on EVM, one approval). Ever.
    const known = this.#journal.hashFor(intent.intentId);
    if (known && known !== intent.hash) {
      throw new Reject('DUPLICATE_INTENT', 'this intentId was already used for a different intent');
    }
    if (this.#journal.hasSlot(intent.intentId, kind)) {
      throw new Reject('DUPLICATE_INTENT', `a ${kind} was already signed for this intent; a retry needs a new intent`);
    }

    // Effects: what would this transaction actually do to the wallet?
    let effects = null;
    if (kind === 'swap') {
      let sim;
      try {
        sim = await this.#simulator.simulate({ chain: chain.name, kind: chain.kind, wallet, transaction: request.transaction });
      } catch (e) {
        throw new Reject('SIMULATION_FAILED', 'the simulator could not be reached or failed', String(e?.message).slice(0, 200));
      }
      effects = checkEffects(intent, chain, sim);
      // The operator may have flipped the kill switch while the simulation ran.
      if (intent.side === 'BUY' && this.#journal.killSwitch) {
        throw new Reject('KILL_SWITCH', 'kill switch is ON: buys are blocked, sells are still allowed');
      }
    }

    // Native coin: every signed transaction of any kind draws down a rolling
    // 24-hour allowance, so fees and small leaks cannot add up without limit.
    const nativeCharge = feeBound + (effects && effects.native < 0n ? -effects.native : 0n);
    const nativeDay = this.#journal.nativeLastDay(chain.name, now);
    if (nativeDay + nativeCharge > chain.rollingDayNativeLimit) {
      throw new Reject('OVER_NATIVE_BUDGET', `this transaction could bring 24-hour native-coin spending to ${nativeDay + nativeCharge}; the limit is ${chain.rollingDayNativeLimit}`);
    }

    // Budget: buys draw down a rolling 24-hour allowance and an optional lifetime one.
    const budget = kind === 'swap' && intent.side === 'BUY';
    if (budget) {
      const day = this.#journal.spentLastDay(chain.name, now);
      if (day + intent.input > chain.rollingDayInputLimit) {
        throw new Reject('OVER_BUDGET', `this buy would bring 24-hour spending to ${day + intent.input}; the limit is ${chain.rollingDayInputLimit}`);
      }
      const life = this.#journal.spentLifetime(chain.name);
      if (chain.lifetimeInputLimit !== null && life + intent.input > chain.lifetimeInputLimit) {
        throw new Reject('OVER_BUDGET', `this buy would bring lifetime spending to ${life + intent.input}; the limit is ${chain.lifetimeInputLimit}`);
      }
    }

    // Written and flushed before signing. If signing then fails or the process
    // dies, the slot and the budget stay used: failing closed costs a retry,
    // failing open could cost a duplicate trade.
    this.#journal.reserve({
      intentId: intent.intentId, hash: intent.hash, slot: kind, chain: chain.name, side: intent.side,
      token: intent.token, input: intent.inputAmount, budget, native: String(nativeCharge), at: now,
      ...(intent.strategyId ? { strategyId: intent.strategyId } : {}),
    });

    let signedTransaction;
    try {
      if (chain.kind === 'solana') {
        const signature = await this.#backend.signSolanaMessage(chain.name, new Uint8Array(parsed.message));
        const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, b58decode(wallet)]), format: 'der', type: 'spki' });
        if (!(signature instanceof Uint8Array) || signature.length !== 64 || !crypto.verify(null, parsed.message, key, signature)) {
          throw new Error('backend returned a signature that does not verify against the wallet');
        }
        signedTransaction = attachSolanaSignature(parsed, signerIndex, signature);
      } else {
        signedTransaction = await this.#backend.signEvmTransaction(chain.name, evmSigningRequest(parsed));
        if (typeof signedTransaction !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(signedTransaction)) {
          throw new Error('backend did not return a hex-encoded signed transaction');
        }
      }
    } catch (e) {
      this.#journal.note({ type: 'failed', intentId: intent.intentId, slot: kind, error: String(e.message).slice(0, 200), at: this.clock() });
      throw new Reject('BACKEND_ERROR', 'signing backend failed; this intent is now used and a retry needs a new intent');
    }
    this.#journal.note({ type: 'signed', intentId: intent.intentId, slot: kind, at: this.clock() });
    return {
      ok: true, intentId: intent.intentId, kind, signedTransaction,
      ...(effects ? { simulated: { spent: String(effects.spent), received: String(effects.received), native: String(effects.native) } } : {}),
    };
  }

  /** Read-only view. Contains no secrets. */
  status() {
    const now = this.clock();
    const chains = {};
    for (const c of Object.values(this.policy.chains)) {
      const day = this.#journal.spentLastDay(c.name, now);
      const life = this.#journal.spentLifetime(c.name);
      const left = [c.rollingDayInputLimit - day];
      if (c.lifetimeInputLimit !== null) left.push(c.lifetimeInputLimit - life);
      const remaining = left.reduce((a, b) => (a < b ? a : b));
      chains[c.name] = {
        kind: c.kind, wallet: this.wallets[c.name], baseToken: c.baseToken,
        maxInputPerTrade: String(c.maxInputPerTrade),
        spentLastDay: String(day), spentLifetime: String(life),
        remainingBuyBudget: String(remaining > 0n ? remaining : 0n),
        nativeSpentLastDay: String(this.#journal.nativeLastDay(c.name, now)),
        rollingDayNativeLimit: String(c.rollingDayNativeLimit),
      };
    }
    return { policyHash: this.policy.hash, killSwitch: this.#journal.killSwitch, chains };
  }

  /** Operator-only. The HTTP server exposes this to the admin token alone. */
  setKillSwitch(on) {
    if (typeof on !== 'boolean') throw new Reject('INVALID_REQUEST', '"on" must be true or false');
    this.#journal.setKillSwitch(on, this.clock());
    return this.#journal.killSwitch;
  }

  close() { this.#journal.close(); }
}
