# Hourly ETH payments

[The keeper](../keeper/hourly.cjs) starts each pass on the UTC hour. A qualifying fee mined before the cutoff enters that pass. A later fee may also be paid if the tracker includes it before withdrawal. Holders can claim immediately between runs. The contract adds no settlement timer.

The worker pages through `DividendShareChanged` from the launch block. It keeps past holders in the index and reads each wallet’s current entitlement before signing. Selling or transferring the entire position leaves earned dividends in the queue.

## What a receipt proves

The [helper](../integration/PonziClaimHelper.sol) calls the tracker for up to 16 holders. Each call gets 500,000 gas and copies at most one return word. If a receiver rejects ETH, that call reverts independently and the tracker still owes the money. The next poll retries the failed address. The worker never substitutes WETH.

A successful batch can include unpaid addresses. For each holder, the worker matches the helper’s `Attempt` to the tracker’s `DividendPaid`, reads the remaining debt and checks the receiver’s balance change across the block. It groups payments that share a receiver. Forwarding contracts or unrelated transfers can change that balance. An unmatched delta needs a transaction trace before it counts as delivery.

## Restart behavior

SQLite stores the due time, queue, nonce, signed bytes and transaction hash before broadcast. The local worker checks chain 31337, the launch block and its last indexed and paid blocks on restart.

| Observed state | Action |
| --- | --- |
| Confirmed receipt | Check the block hash, sender, helper, events and balances. Resume the queue. |
| Transaction still visible or nonce unresolved | Keep the pending record and poll again. |
| No transaction, nonce free | Recheck liabilities and replay only the original signed bytes. A matching fallback RPC may relay them. |
| Another transaction used the nonce | Find its canonical receipt, then reread the original queue before signing. |
| Gas shortfall or RPC outage | Report the failure and keep the due work on disk. |
| A boundary passed while offline | Record the missed interval and process overdue balances immediately. |
| A saved block hash changed | Stop for chain reconciliation. |

The local loop polls at most ten seconds apart between completed ticks. A persistent rejection remains payable. If the service stops, holders can withdraw directly or another caller can invoke the helper.

## Accounting

At a single block, the worker compares hook events, escrow credits and releases, tracker totals, and balances across all indexed holders. All amounts use the asset’s smallest unit.

```text
gross tax      = protocol + zero-share redirects + dividend credits
credits        = escrow releases + pending escrow balance
allocated      = dividend credits + voluntary deposits
allocated      = paid + outstanding claims + rounding remainder
required funds = outstanding claims + rounding remainder
```

The tracker rounds accrued amounts down and new reward debt up. The difference stays in the tracker. The audit compares required funds with held assets plus pending escrow credits and reports any deficit. An administrator can remove backing without cancelling the recorded debt. A deficit requires authorized replenishment.
