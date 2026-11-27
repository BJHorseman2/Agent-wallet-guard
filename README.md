# agent-wallet-guard

> **Educational purposes only. Not investment advice. No warranty.**
> This is a teaching reference, not an audited product, and it has not been run
> against a live chain. Read [DISCLAIMER.md](DISCLAIMER.md) before anything else.

A small, dependency-free kit for one problem: **how do you let an autonomous AI
agent trade from a wallet without letting it drain the wallet?**

The usual setup hands the agent a private key. From then on, a bug, a prompt
injection, a poisoned API response or a compromised machine can sign anything,
including "send everything to this address".

This kit puts a guard between the agent and the key:

```
  agent / LLM / strategy            guard (separate process)             key
 ┌──────────────────────┐   HTTP   ┌──────────────────────────┐      ┌─────────┐
 │ decides WHAT to trade │ ───────▶ │ checks the transaction   │ ───▶ │ signs   │
 │ holds a token, no key │ ◀─────── │ against a fixed policy   │ ◀─── │         │
 └──────────────────────┘ signed tx └──────────────────────────┘      └─────────┘
                           or a refusal with a reason
```

The agent sends a **TradeIntent** (plain data: "buy this token with this much")
plus the unsigned transaction a router built for it. The guard signs only if the
transaction is provably that trade and every limit holds. Otherwise it refuses
and says why.

## What the guard enforces

| Rule | What it stops |
|---|---|
| Only named swap programs (Solana) or contract + function pairs (EVM) | Transfers, arbitrary contract calls, hidden extra instructions |
| Wrong chain id is refused | Replaying a transaction on another chain |
| Per-trade cap, rolling 24-hour cap, optional lifetime cap on buys | Many small trades adding up to a drain |
| Balance-effect check from an operator-side simulation | Swaps that pay out to someone else, or spend more than the intent says |
| Approvals only to named spenders, never above the trade size | Unlimited token approvals |
| Fee caps per transaction, plus a 24-hour native-coin allowance | Burning the wallet through fees, large or many |
| One signature per intent, recorded on disk before signing | A retry or a crash turning into a duplicate trade |
| Kill switch blocks buys, never sells; starts ON | Runaway entries, while exits stay possible |
| No route to change policy, add users, export keys or sign raw bytes | The agent widening its own authority |

Everything the policy does not name is refused.

## Try it

Needs Node 22 or newer. There is nothing to install.

```sh
npm run demo     # a pretend agent makes nine requests; watch what gets refused
npm test         # the proof gates plus unit tests
node bin/agent-wallet-guard.mjs check-policy examples/policy.example.json
```

The demo and the tests use throwaway keys, made-up addresses and a scripted
simulator. They never touch a network.

## The ten proof gates

The kit is built around ten gates that must pass before a wallet is funded. Each
is a test in [`test/gates.test.mjs`](test/gates.test.mjs), made over HTTP with
the agent's own token.

| # | Gate | Automated here |
|---|---|---|
| 1 | Valid bounded Solana swap is accepted | Yes |
| 2 | Over-limit Solana transaction is rejected | Yes |
| 3 | Solana transaction outside the approved swap program is rejected | Yes |
| 4 | Valid EVM (Robinhood Chain) swap is accepted | Yes |
| 5 | Wrong-chain / wrong-contract EVM transaction is rejected | Yes |
| 6 | Arbitrary token / native transfer is rejected | Yes |
| 7 | Agent cannot modify policy, users, wallet export or admin settings | Yes |
| 8 | Duplicate TradeIntent is rejected before signing | Yes |
| 9 | Kill switch blocks buys while exits remain possible | Yes |
| 10 | Capped live buy/sell smoke test on each chain | **No** (needs real funds) |

Gates 1 to 9 pass against **synthetic transactions and a test signing backend**.
That proves the guard's logic. It does not prove your policy, your signer or
your simulator are right for real routers. See
[docs/PROOF-GATES.md](docs/PROOF-GATES.md).

## Using it

```js
import { Guard, loadPolicyFile, createGuardServer, listenLocal } from 'agent-wallet-guard';

const policy = loadPolicyFile('./policy.json');
const guard = new Guard({ policy, backend, simulator, stateDir: './guard-state' });
const server = createGuardServer({ guard, agentToken, adminToken });
await listenLocal(server, 8790);   // loopback only
```

The agent then makes one kind of request:

```
POST /v1/sign      Authorization: Bearer <agent token>
{
  "intent": {
    "intentId": "2026-11-27-momentum-0001",
    "chain": "solana",
    "side": "BUY",
    "token": "<mint address>",
    "inputAmount": "25000000",
    "minOutputAmount": "1000",
    "createdAt": "2026-11-27T12:00:00Z"
  },
  "transaction": "<unsigned transaction from the router>"
}
```

It gets back `200 { ok: true, signedTransaction }` or
`403 { ok: false, code, reason }`.

You supply two things. Their contracts are in [docs/POLICY.md](docs/POLICY.md):

- a **signing backend**: the only code that touches the key. Use a remote
  policy-enforcing signer or an HSM so the key is not on the agent's machine.
- a **simulator**: reports what a transaction would do to the wallet's balances.

## What is and is not included

Included: the policy engine, a Solana transaction decoder, EVM transaction
checks, the durable journal, the HTTP server, a command-line tool, a test-only
backend, and the gate tests.

Not included, and needed for real use:

- A production signing backend. `DevBackend` is for tests; its EVM signature is fake.
- A production simulator. The guard will not start without one: the checks that
  catch redirected output and over-spending depend on it.
- A verified policy for any real router. The example policy lists well-known
  Solana program addresses and an EVM **placeholder**. It has not been tested
  against real router transactions and will likely need tuning.
- An audit. One automated adversarial review was run during development; what
  it found was fixed and has regression tests in `test/unit.test.mjs`. That is
  not a substitute for a professional audit.

## Documentation

- [DISCLAIMER.md](DISCLAIMER.md) - read first
- [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) - what this protects against, and what it does not
- [docs/POLICY.md](docs/POLICY.md) - policy fields, backend and simulator contracts, refusal codes
- [docs/PROOF-GATES.md](docs/PROOF-GATES.md) - the gates and how to finish gate 10 yourself

## License

[MIT](LICENSE). Educational use; no warranty; not investment advice.
