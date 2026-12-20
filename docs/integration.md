# Clanker v5 integration

## Pricing a sale

Suppose a wallet holds 100 tokens at the 1% floor and buys another 100. If it immediately sells 100, the rate is 7%. If it sells 150 instead, the first 100 contribute 7% and the next 50 contribute 1%, for a blended rate of 5%. The remaining 50 keep their original purchase time.

[The ledger](../src/PonziAcquisitionTax.sol) stores cumulative quantity and quantity times purchase timestamp. Two binary searches locate the first unit sold and the maturity cutoff. For a mixed sale, the ledger weights the remaining decay time by quantity and rounds the final rate up once. A rate unit is one part in 100 million. Clanker’s `TaxFeeMath.rates` converts that rate to its internal 10²⁴ scale.

The tests use linear decay over seven days, newest lots first. Wallet transfers are untaxed and restart the clock only for the units received. Duration, curve and transfer rules are still open. The holder’s reward share never depends on purchase age.

## Swap order

The stock [hook](https://basescan.org/address/0x5E320eA6278107968C119942E57d876c5F922AcC#code) reads a fixed rate for each side of the pool. It calls `launchConsent` at registration. The [token deployer](https://basescan.org/address/0xc25FfE6374EdcCb5bFCcA3b9684046a426AbCE6A#code) creates a token that already updates dividend shares on transfers. The patches keep those updates and add the following steps.

**Sell.** The direct caller supplies the tokens and receives the proceeds. The bound [router](../integration/PonziRouter.sol) exposes that caller to the hook during one PoolManager unlock. In `afterSwap`, the hook checks the fill and calls `sellerRates(poolId, holder, input)` before debiting the seller. The fee comes out of gross quote proceeds. The router enforces minimum net output. The [token patch](../integration/TaxLaunchToken.patch) consumes the lots on settlement. A failed swap rolls back both the fee and the ledger.

**Buy.** The hook takes 5% of quote input. In the unmodified control, it credits the dividend before delivery. On the first trade there are no eligible shares yet, so that credit goes to the protocol. The [hook patch](../integration/TaxLaunchHook.patch) reserves the fee during the swap and calls `finishSwap` through the router after delivery, within the same unlock. The first buyer now participates if their balance qualifies.

**Split.** At the sampled policy, the protocol takes 10% of the tax, bounded by 0.5% and 1% of the trade. All remaining fees go to dividends. At the 1% sell floor, protocol and holders each get 0.5% before rounding. At the 7% starting rate, holders get 6.3%. The test configuration disables the launch surcharge.

## Paying holders

The [dividend contract](https://basescan.org/address/0x4C9C5D7Eb2D8092903262b15B720DFCc8d07E78f#code) accepts `withdrawDividendsFor` from the holder or its immutable helper. The [stock helper](https://basescan.org/address/0xe896454E417400a9d7766497764e4dEBf91534BD#code) claims for its caller across several tokens. Calling [FeeEscrow](https://basescan.org/address/0x5dd237d1f716C65426CCd2FAe82B95109825FA61#code) directly releases the tracker’s credit. Individual holders are still owed their balances.

The proposed [helper](../integration/PonziClaimHelper.sol) inherits the ordinary claim method and adds `pay(token, holders)`. The caller supplies neither amount nor destination. The tracker resolves both. This requires binding the helper when the suite is created. Deploying a wrapper beside the current helper would leave the permission check unchanged.

## Decisions for the integration

1. **Routing.** Which factory and trading route can support this ordering? The prototype accepts direct, fully filled exact-input swaps. Aggregators, exact output and bundled launch buys need an authenticated payer and beneficiary. The policy cannot enforce fees outside the integrated pool.
2. **Eligibility.** The tests use v5’s 10,000 token minimum and default exclusions. The buy snapshot follows delivery. The sell snapshot precedes debit. If nobody qualifies, v5 sends the dividend share to the protocol. Confirm the threshold, ordering and treatment of that exception.
3. **Authority.** Can Clanker bind the helper or offer an equivalent method? Confirm who can change receivers, exclude a holder or withdraw backing. The existing factory administrator can do all three. The local tests exercise those powers.

[Clanker v5 contracts](https://github.com/clanker-devco/DOCS/blob/main/references/core-contracts/v5.md) · [Holder dividends](https://github.com/clanker-devco/DOCS/blob/main/general/holder-dividends.md) · [Fee policy](https://github.com/clanker-devco/DOCS/blob/main/general/creator-rewards-and-fees.md)
