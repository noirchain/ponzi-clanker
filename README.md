# ponzi

We’re testing two changes to Clanker v5 on Base. The hook prices a sale using the age of the tokens sold. An hourly keeper sends native ETH to holders through the existing dividend tracker.

Buys pay 5%. Sells start at 7% and fall to 1% per acquisition. Holders split the full creator share by eligible balance, starting as soon as they qualify. They can still claim after selling.

## For Clanker engineering

Which router can authenticate the seller and filled amount before the token debit? Could the factory bind a helper that triggers payment to each registered receiver without a holder signature?

| Change | Code |
| --- | --- |
| Track each purchase and consume the right lots on a sale | [Ledger](src/PonziAcquisitionTax.sol) · [Token patch](integration/TaxLaunchToken.patch) |
| Price the swap and include a qualifying buyer in the first dividend | [Hook patch](integration/TaxLaunchHook.patch) · [Router](integration/PonziRouter.sol) |
| Trigger existing claims without giving the caller control of the funds | [Helper](integration/PonziClaimHelper.sol) · [Keeper](keeper/hourly.cjs) |

The [integration notes](docs/integration.md) cover swap ordering, custody and the open choices. This local build uses the published v5 sources and requires a custom deployment.

## Run locally

Use Node.js 22.13 or later and npm. The first run fetches public sources and contract code, then checks their hashes. No wallet or API key is needed.

```sh
npm ci --ignore-scripts
npm test
```

To inspect the saved ETH payments without installing dependencies, run `node scripts/verify-results.cjs`. See [test results](docs/testing.md) and [keeper recovery](docs/keeper.md).
