// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {
    TaxDividendClaimHelper,
    ITaxDividendClaimHook,
    ITaxDividendClaimFactory
} from "src/tax/TaxDividendClaimHelper.sol";
import {TaxDividend} from "src/tax/TaxDividend.sol";

/// @notice Trigger accrued dividends for several holders of one token.
/// @dev The suite binds this helper at deployment. The tracker controls both
/// the amount and the receiver. Holders retain the inherited claim method.
contract PonziClaimHelper is TaxDividendClaimHelper {
    uint256 public constant MAX_PAYMENTS = 16;
    uint256 public constant CALL_GAS = 500_000;

    /// @dev A false result can mean a failed transfer or no remaining balance.
    event Attempt(address indexed token, address indexed holder, bool success);

    constructor(address launchHook) TaxDividendClaimHelper(launchHook) {}

    /// @notice Pay each holder independently, unwrapping native rewards to ETH.
    function pay(address token, address[] calldata holders) external nonReentrant {
        if (holders.length == 0 || holders.length > MAX_PAYMENTS) revert InvalidBatch();

        address launchFactory = factory();
        TaxDividend tracker = TaxDividend(payable(ITaxDividendClaimFactory(launchFactory).dividendOf(token)));
        if (
            address(tracker).code.length == 0 ||
            !ITaxDividendClaimHook(hook).isDividendContract(address(tracker)) ||
            tracker.taxToken() != token ||
            tracker.owner() != launchFactory ||
            tracker.hook() != hook ||
            tracker.claimHelper() != address(this)
        ) revert InvalidDividend(token);

        // Reserve the full per-holder allowance even if earlier receivers burn all their gas.
        if (gasleft() < (CALL_GAS + 20_000) * holders.length + 40_000) revert InvalidBatch();

        for (uint256 i; i < holders.length; ++i) {
            bytes memory data = abi.encodeCall(tracker.withdrawDividendsFor, (holders[i], true));
            bool ok;
            // Copy one return word at most. Large revert payloads stay in the callee.
            assembly ("memory-safe") {
                ok := call(CALL_GAS, tracker, 0, add(data, 32), mload(data), 0, 32)
                ok := and(ok, and(eq(returndatasize(), 32), eq(mload(0), 1)))
            }
            emit Attempt(token, holders[i], ok);
        }
    }
}
