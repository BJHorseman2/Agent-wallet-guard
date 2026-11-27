import crypto from 'node:crypto';
import { encode as b58 } from './base58.mjs';
import { canonical, sha256hex } from './util.mjs';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * A signing backend is the only thing that touches key material. Implement:
 *
 *   address(chainName)                       -> wallet address for that chain
 *   signSolanaMessage(chainName, bytes)      -> Uint8Array(64) ed25519 signature
 *   signEvmTransaction(chainName, txRequest) -> "0x..." serialized signed transaction
 *
 * In production this should call a remote, policy-enforcing signer or an HSM,
 * so that the key is not in this process at all.
 */

/**
 * FOR TESTS AND DEMOS ONLY. NEVER FUND A WALLET FROM THIS BACKEND.
 * The Solana key is a real ed25519 key held in memory, generated fresh on every
 * start and never saved. The EVM "signature" is a fake: a hash of the request.
 */
export class DevBackend {
  constructor({ chains, solanaSeed = crypto.randomBytes(32), evmAddress = '0x' + crypto.randomBytes(20).toString('hex') } = {}) {
    this.chains = chains ?? {};
    this.calls = { solana: 0, evm: 0 };
    this.privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(solanaSeed)]), format: 'der', type: 'pkcs8' });
    const spki = crypto.createPublicKey(this.privateKey).export({ format: 'der', type: 'spki' });
    this.solanaAddress = b58(spki.subarray(spki.length - 32));
    this.evmAddress = evmAddress;
  }

  address(chainName) {
    return this.chains[chainName] === 'evm' ? this.evmAddress : this.solanaAddress;
  }

  async signSolanaMessage(_chainName, bytes) {
    this.calls.solana += 1;
    return new Uint8Array(crypto.sign(null, Buffer.from(bytes), this.privateKey));
  }

  async signEvmTransaction(_chainName, txRequest) {
    this.calls.evm += 1;
    return '0x' + sha256hex('dev-backend-not-a-real-signature:' + canonical(txRequest));
  }
}

/** Build a DevBackend whose chain kinds match a validated policy. */
export function devBackendFor(policy, options = {}) {
  const chains = Object.fromEntries(Object.values(policy.chains).map((c) => [c.name, c.kind]));
  return new DevBackend({ chains, ...options });
}
