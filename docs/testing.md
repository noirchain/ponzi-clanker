# Test results

**51 passing** on Hardhat, 19 December 2026. [Full test output](../evidence/tests.txt)

The suite builds a stock v5 control and a version with the two ponzi patches. The control reproduced both integration issues. The first buy credited the protocol before the buyer received tokens, and an unrelated account could not trigger a holder’s withdrawal.

## First ETH payment

The test mined a 0.1 ETH purchase one second before the hour. The buyer was the only eligible holder. The keeper paid gas from a separate account. One simulated second after the hour, the buyer’s ETH balance rose by exactly the amount the tracker unwrapped.

| First purchase | ETH |
| --- | ---: |
| Tax collected | 0.005 |
| Protocol credit | 0.0005 |
| Dividend credit | 0.0045 |
| Received by the buyer | 0.004499999999999999 |
| Retained after rounding | 0.000000000000000001 |

The [three consecutive payments](../evidence/cycles-native.json) totalled 0.013499999999999997 ETH. Three wei remained in the tracker and the holder had zero claimable balance. The receipt records include the fee transaction, entitlement, escrow release, unwrap and receiver balances.

## Failure and load tests

| Case | Observed result |
| --- | --- |
| [162 recipients](../evidence/batches.json) | 11 batches, 162 distinct balance increases, 216 wei retained, zero claimable debt. Total execution gas was 17,739,249. The largest batch used 1,771,650. |
| [Process killed after mining](../evidence/process-recovery.json) | The new process recovered the payment from disk. One broadcast, one receiver credit. |
| [Overlapping claims](../test/keeper.cjs) | A manual claim and two keeper triggers in the same block produced one payment. |
| [Rejecting contract](../test/keeper.cjs) | Other recipients received ETH. After the contract accepted ETH, a retry cleared its debt within the same hour. |
| [Acquisition history](../test/acquisition-tax.cjs) | The ledger matched a separate lot model across 180 operations. With 512 purchases, the quote used 81,647 gas and full disposal used 65,471. |

The separate [USDC test](../evidence/cycles-usdc.json) uses the observed Base proxy and implementation code with local balances. A [six-decimal test token](../src/test/LocalFixtures.sol) also exercises a transfer that returns false.

## Reproduce

Run the install and test commands in the [README](../README.md). For a focused run, use `npm run test:tax`, `npm run test:integration` or `npm run test:keeper`. To regenerate the saved payment records, use `SAVE_LOCAL_EVIDENCE=1 npm test` in a disposable copy. Fresh runs produce different local transaction hashes.

The [build manifest](../evidence/build.json) identifies both compiler inputs. The standalone ledger uses Solidity 0.8.24 targeting Paris. The v5 builds use Solidity 0.8.26 with IR compilation targeting Cancun. Both use 200 optimizer runs. The recorded run used Node.js 26.5.0 and Hardhat 2.29.1.

The [Base snapshot](../evidence/base-config.json) supplies the pool bands, fee policy and exclusions. PoolManager and WETH use Base runtime code with fresh local state. Run `npm run verify:base` for a read-only comparison with current Base contracts. The command saves a separate snapshot.

All swaps and payments ran on chain 31337 with accelerated time. Production verification still requires the accepted Clanker route, a funded Base swap, a matching native ETH receipt and consecutive hourly runs with recovery under load.
