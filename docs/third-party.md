# Source provenance

The [MIT license](../LICENSE) covers the ponzi code. The two patches target Clanker’s MIT-licensed `TaxLaunchHook.sol` and `TaxLaunchToken.sol`.

The [bootstrap script](../scripts/upstream.cjs) retrieves the source bundles from [Sourcify](https://sourcify.dev/) using the contract addresses in the [Base read](../evidence/base-read.json). It verifies the [source digests](../integration/sources.json) and deployed runtime hashes before compilation.

At Base block 72,640,370, the seven contracts returned the bytecode recorded by Sourcify. The hook, token deployer, fee escrow, dividend implementation and helper had `exact_match` status. The factory and launch validator had `match` status. A [second read](../evidence/base-config.json) at block 72,644,131 recorded the factory’s pool bands and default dividend exclusions.

The tests load public runtime code for Uniswap v4 PoolManager, WETH and the [USDC proxy and implementation](../evidence/asset-read.json). These downloads and npm dependencies retain their own licenses. The ZIP omits the upstream source bundles, runtime bytecode and dependency cache.
