# Proof gates

> Educational reference only. Not investment advice. See [DISCLAIMER.md](../DISCLAIMER.md).

The gates come from one rule: **no wallet is funded until every
gate is demonstrated with the scoped agent credential, not an admin one.**

Run them with `npm run gates`. Each test starts a real guard behind its HTTP
server and makes requests with the agent token.

| # | Gate | How the test shows it |
|---|---|---|
| 1 | Valid bounded Solana swap accepted | A v0 transaction calling the approved swap program is signed; the ed25519 signature verifies against the wallet key and the message is unchanged |
| 2 | Over-limit Solana transaction rejected | Refused when the intent exceeds the per-trade cap, when the simulation shows more spent than the intent says, and when in-limit buys would pass the 24-hour cap |
| 3 | Non-approved Solana program rejected | Refused when the only program is unlisted, when an unlisted program rides next to a real swap, and when there is no swap at all |
| 4 | Valid EVM swap accepted | Bounded approval to the listed router, then a call to the listed contract and function, on chain id 4663 |
| 5 | Wrong chain / contract rejected | Chain id 1, an unlisted contract, and an unlisted function are each refused |
| 6 | Arbitrary transfers rejected | SOL transfer, five SPL Token instruction types, redirected swap output, third-token drain, native ETH send, ERC-20 transfer, approval to a stranger, unlimited approval. The key is never called |
| 7 | Agent cannot change authority | Admin route returns 403 to the agent; policy, user, export and raw-sign routes do not exist for anyone; smuggled override fields are refused; policy hash and kill switch are unchanged afterwards |
| 8 | Duplicate intent rejected | Exact retry, same id with new content, five simultaneous copies, and a retry after restart: one signature in total |
| 9 | Kill switch blocks buys, not exits | With the switch ON, buys and buy approvals are refused and sells are signed, on both chains; the setting survives a restart |
| 10 | Capped live smoke test | **Not automated. Reported as skipped.** |

## What passing means, and what it does not

Passing gates 1 to 9 here shows the guard's decision logic does what the table
says, on transactions built by the test suite, with a test backend and a
scripted simulator.

It does **not** show that:

- your policy matches what a real router (Jupiter, LI.FI or any other) produces;
- your simulator reports balances correctly;
- your signing backend signs correctly, or that the EVM path produces a valid
  transaction (the test backend's EVM signature is a placeholder);
- the kit works on a live chain. The authors have not run it on one.

## Finishing the job yourself

If you adapt this for real use, at your own risk, repeat gates 1 to 9 with your
real backend, simulator and policy before gate 10:

1. Capture real unsigned transactions from your router for a tiny buy and sell
   on each chain. Run them through the guard with your real policy. Expect to
   adjust the allowed programs or contracts.
2. Modify each captured transaction (larger amount, different recipient, extra
   transfer instruction) and confirm each is refused.
3. Confirm the agent's operating-system user cannot read the admin token, the
   policy file, the state directory or the signer's credentials.
4. Only then, gate 10: one capped buy and one sell per chain, from a dedicated
   wallet holding an amount you are prepared to lose entirely.
