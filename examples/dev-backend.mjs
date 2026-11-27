// Starter backend module for `agent-wallet-guard serve --backend examples/dev-backend.mjs`.
//
// FOR LEARNING ONLY. NEVER FUND THE ADDRESSES THIS PRINTS.
// The key is random, lives in memory and is gone when the process stops. The
// EVM "signature" is fake. Replace both functions with real ones (see
// docs/POLICY.md) before this could do anything real.
import { devBackendFor } from '../src/index.mjs';

export async function createBackend(policy) {
  const backend = devBackendFor(policy);
  console.log('[dev-backend] throwaway wallets (do not fund):', Object.keys(policy.chains).map((c) => `${c}=${backend.address(c)}`).join('  '));
  return backend;
}

// A simulator that refuses everything. Safe by default: until you plug in a
// real one, no swap can be signed. Approvals and refusals can still be explored.
// The guard will not start at all without a simulator.
export async function createSimulator() {
  return {
    async simulate() {
      return { ok: false, error: 'no real simulator is configured (examples/dev-backend.mjs refuses every swap)' };
    },
  };
}
