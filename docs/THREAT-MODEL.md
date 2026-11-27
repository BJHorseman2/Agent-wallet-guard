# Threat model

> Educational reference only. Not investment advice. Not audited. See [DISCLAIMER.md](../DISCLAIMER.md).

## Who is trusted

| Party | Trusted? | Why |
|---|---|---|
| The agent, its LLM, its strategy code, the APIs it reads | **No** | Assume it can be buggy, prompt-injected or fully taken over |
| The transaction a router returns to the agent | **No** | It arrives through the agent; the guard re-checks all of it |
| The guard process, its policy file and state directory | Yes | Must run where the agent cannot write |
| The signing backend | Yes | It holds the key |
| The simulator and the RPC node it talks to | Yes | The guard believes its balance report |
| The human operator and the admin token | Yes | Can lift the kill switch; changes policy by editing a file and restarting |

## What the guard is designed to stop

An attacker who controls the agent completely, including its token, should not be able to:

1. Sign a transfer, an arbitrary contract call, or any instruction the policy does not name.
2. Spend more base token per trade, per 24 hours, or in total than the policy allows.
3. Receive the output of a swap somewhere other than the wallet (needs the simulator).
4. Grant a token approval to an unlisted spender, or one larger than the trade.
5. Burn the wallet's native coin through oversized fees, or through many small ones: every signed transaction draws on a 24-hour native-coin allowance.
6. Get one intent signed twice, including by racing requests or after a restart.
7. Turn off the kill switch, change the policy, or read or export a key.

**What "cannot drain" means here:** the worst case is bounded, not zero. A
hostile agent can still make bad trades inside the limits. The most it can
convert from base token into other tokens is the 24-hour cap per day, up to the
lifetime cap if you set one. Set those to an amount you accept losing.

## What it does not protect against

- **A wrong policy.** If you allow a program or contract that can move funds
  freely, the guard will sign that. Allowing a whole program allows every
  instruction it has.
- **A lying or broken simulator.** Output-destination and real-spend checks are
  only as good as the simulation. State can also change between simulation and
  execution.
- **Bad trades within limits.** Buying worthless or unsellable tokens, or
  trading at poor prices, is allowed up to the caps. `minOutputAmount` comes from
  the agent, so a hostile agent can set it to 1.
- **Sells are not size-capped,** so exits always work. A hostile agent can sell
  any token position into the base token at a bad price. The proceeds stay in
  the wallet, and what it can then re-spend is still capped.
- **Sell approvals are not size-capped either,** and work with the kill switch
  ON, for any token unless you set `allowedTokens`. The agent can approve a
  listed spender for an unlimited amount of a token it says it is selling. The
  same function signature also approves an NFT. List only spenders you would
  trust with every token in the wallet.
- **Exits can be blocked for a day.** The native-coin allowance covers sells too.
  A hostile agent can use it up on pointless transactions, after which nothing
  is signed until the 24-hour window moves on or the operator raises the limit.
- **Running in the same trust zone as the agent.** If the agent can read the
  admin token, edit the policy file, edit the journal, or reach the backend
  directly, the guard protects nothing. Run it as a different operating-system
  user at minimum; a separate machine or a remote signer is better.
- **Compromise of the guard host or the signer.**
- **Signed-but-unsent transactions.** The guard returns a signed transaction to
  the agent. A hostile agent can withhold it and send it later, while its
  blockhash or nonce is still valid.
- **Small leaks.** For example, Solana's CloseAccount returns an empty account's
  rent deposit to an address the transaction chooses.
- **Existing approvals and state** created before the guard was introduced.
- **Denial of service.** An agent can spend the daily budgets on bad trades or
  fill the journal with refused requests. The journal is not rotated, is read
  whole at start, and will fail to load beyond a few hundred megabytes. Do not
  delete it to recover: that resets every budget and forgets every used intent.
- **Token-2022, permit signatures, and off-chain message signing.** None are
  supported, so all are refused.

## Design choices worth knowing

- **Fail closed.** Unreadable transaction, missing limit, failed simulation,
  unknown field, backend error: all refuse.
- **Journal before signing.** The record is flushed to disk first. If signing
  then fails, the intent stays used and the budget stays spent. This costs a
  retry in the rare failure case and prevents a duplicate trade.
- **Simulation is mandatory.** Whether a swap is really a buy or a sell, and
  where it pays out, can only be seen in its effects. There is no off switch.
- **No policy API.** The policy is read once at start and frozen. There is no
  network route that changes it, for any token.
- **Amounts are decimal strings in smallest units.** There is no price feed and
  no floating point inside the guard.
