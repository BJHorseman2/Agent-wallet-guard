# Policy, backend and simulator reference

> Educational reference only. Not investment advice. See [DISCLAIMER.md](../DISCLAIMER.md).

## Policy file

JSON, read once at start. Unknown fields are errors. All amounts are decimal
**strings** in the smallest unit of the token (for a 6-decimal stablecoin,
`"25000000"` is 25.00).

Check a file in plain words with:

```sh
node bin/agent-wallet-guard.mjs check-policy my-policy.json
```

### Top level

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | Must be `1` |
| `maxIntentAgeSeconds` | no (120) | Intents older or further in the future than this are refused |
| `chains` | yes | One entry per chain; the key is the name intents use |

### Every chain

| Field | Required | Meaning |
|---|---|---|
| `kind` | yes | `"solana"` or `"evm"` |
| `baseToken` | yes | The token buys are paid in and sells pay out to |
| `maxInputPerTrade` | yes | Largest base-token amount one buy may spend |
| `rollingDayInputLimit` | yes | Largest total of buys in any 24 hours |
| `lifetimeInputLimit` | no | Largest total of buys, ever. Strongly recommended |
| `maxNativeSpend` | yes | Most native coin one transaction may cost the wallet, per the simulation |
| `rollingDayNativeLimit` | yes | Most native coin all signed transactions together may cost in any 24 hours. Every signed transaction is charged its maximum fee plus any native coin the simulation shows leaving |
| `allowedTokens` | no | If present, only these tokens can be traded |

### Solana chains

| Field | Required | Meaning |
|---|---|---|
| `allowedPrograms` | yes | Map of program address to `{ label, swap, allowDataPrefixes }` |
| `maxPriorityFeeLamports` | yes | Cap on the priority fee the transaction can pay |
| `maxSigners` | no (1) | Transactions needing more signatures are refused |
| `requireFeePayer` | no (true) | The wallet must be the fee payer |
| `allowLookupTables` | no (true) | Whether v0 address lookup tables are accepted |

For each program: `swap: true` marks a swap program, and a transaction must
contain at least one. `allowDataPrefixes` is a list of lowercase hex prefixes;
when present, an instruction is allowed only if its data starts with one of
them. Without it, **every** instruction of that program is allowed. Compute
Budget instructions are always read strictly, whatever the policy says:
unknown, malformed or repeated ones are refused. Example:
`["09", "11"]` on the SPL Token program allows CloseAccount and SyncNative and
nothing else.

### EVM chains

| Field | Required | Meaning |
|---|---|---|
| `chainId` | yes | Transactions for any other chain id are refused |
| `allowedContracts` | yes | Map of contract address to `{ label, selectors }` (4-byte function selectors) |
| `allowedSpenders` | yes | Addresses that may receive a token approval |
| `maxFeeWei` | yes | Cap on `gas x maxFeePerGas` (or `gasPrice`) |
| `maxNativeValue` | no ("0") | Most native coin a swap call may send |

Two transaction shapes are signed on EVM: `approve(spender, amount)` on the
intent's input token, for at most the intent's `inputAmount`; and a call to an
allowed contract and selector.

## Signing backend

An object with three methods. It is the only code that touches a key.

```js
address(chainName)                        // -> wallet address string
async signSolanaMessage(chainName, bytes) // -> Uint8Array(64), ed25519 over the message bytes
async signEvmTransaction(chainName, tx)   // -> "0x..." serialized signed transaction
```

`tx` contains exactly: `chainId`, `to`, `data`, `value`, `gas`, one of
`gasPrice` / `maxFeePerGas`, and optionally `maxPriorityFeePerGas` and `nonce`.
The guard verifies every Solana signature against the wallet address before
returning it.

## Simulator

```js
async simulate({ chain, kind, wallet, transaction })
// -> { ok: true,  deltas: { native: "-5000", tokens: { "<token address>": "-25000000", ... } } }
// -> { ok: false, error: "reason" }
```

A simulator is always required; there is no setting that turns it off.
`deltas` are changes to **the wallet's** balances, as signed decimal strings in
smallest units. `tokens` must include every token balance of the wallet that the
transaction changes. Typically this wraps an RPC simulation call and compares
balances before and after. The agent must not be able to influence it.

For the `serve` command, put both in one module:

```js
export async function createBackend(policy) { /* ... */ }
export async function createSimulator(policy) { /* ... */ }
```

## HTTP API

| Route | Token | Purpose |
|---|---|---|
| `GET /v1/status` | agent or admin | Limits, remaining budget, kill-switch state, policy hash |
| `POST /v1/sign` | agent | `{ intent, transaction }` |
| `POST /v1/admin/kill-switch` | admin | `{ "on": true }` or `{ "on": false }` |

## Refusal codes

| Code | Meaning |
|---|---|
| `INVALID_REQUEST`, `INVALID_INTENT` | Malformed or carrying unknown fields |
| `STALE_INTENT` | `createdAt` too old or in the future |
| `CHAIN_NOT_ALLOWED`, `TOKEN_NOT_ALLOWED` | Not in the policy |
| `KILL_SWITCH` | Buys are blocked |
| `OVER_TRADE_LIMIT`, `OVER_BUDGET` | Per-trade, 24-hour or lifetime cap |
| `OVER_NATIVE_BUDGET` | 24-hour native-coin allowance is used up |
| `TX_PARSE_ERROR` | The guard could not fully read the transaction |
| `SIGNER_MISMATCH` | Wrong wallet, wrong fee payer, or too many signers |
| `PROGRAM_NOT_ALLOWED`, `INSTRUCTION_NOT_ALLOWED` | Solana program or instruction not in the policy |
| `WRONG_CHAIN`, `CONTRACT_NOT_ALLOWED`, `FUNCTION_NOT_ALLOWED` | EVM target not in the policy |
| `NATIVE_TRANSFER` | Sends native coin |
| `SPENDER_NOT_ALLOWED`, `APPROVAL_TOO_LARGE` | Approval rules |
| `FEE_TOO_HIGH` | Fee cap |
| `DUPLICATE_INTENT` | This intent was already signed |
| `SIMULATION_FAILED`, `EFFECTS_VIOLATION` | Simulation failed, or showed an effect the intent does not allow. Simulator and signer error text is written to the journal, not returned to the agent |
| `BACKEND_ERROR` | Signer failed. The intent is used up; create a new one to retry |
