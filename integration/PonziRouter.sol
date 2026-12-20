// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IBuyCredit {
    function finishSwap(PoolKey calldata key) external;
}

/// @notice Settle one exact-input swap for the caller per PoolManager unlock.
/// @dev The hook reads trader during the swap. It stays set through settlement
/// so a receiver callback cannot replace the payer.
contract PonziRouter {
    using SafeERC20 for IERC20;

    IPoolManager public immutable manager;
    address public immutable hook;
    // Disabled only for the comparison against the stock v5 hook.
    bool private immutable finish;
    address public trader;

    error InvalidRoute();
    error SlippageOrPartialFill();

    constructor(IPoolManager manager_, address hook_, bool finish_) {
        manager = manager_;
        hook = hook_;
        finish = finish_;
    }

    /// @param specified Negative input quantity in the PoolManager convention.
    /// @param minOut Minimum output after tax.
    function trade(
        PoolKey calldata key,
        bool zeroForOne,
        int256 specified,
        uint256 minOut,
        uint256 deadline
    ) external payable returns (uint256 out) {
        if (
            address(key.hooks) != hook ||
            trader != address(0) ||
            block.timestamp > deadline ||
            specified >= 0 ||
            specified < -int256(type(int128).max) ||
            minOut == 0
        ) revert InvalidRoute();
        bool nativeIn = Currency.unwrap(zeroForOne ? key.currency0 : key.currency1) == address(0);
        if (msg.value != (nativeIn ? uint256(-specified) : 0)) revert InvalidRoute();

        trader = msg.sender;
        out = abi.decode(manager.unlock(abi.encode(key, zeroForOne, specified, minOut)), (uint256));
        delete trader;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || trader == address(0)) revert InvalidRoute();
        (PoolKey memory key, bool forward, int256 specified, uint256 minOut) = abi.decode(
            data,
            (PoolKey, bool, int256, uint256)
        );

        BalanceDelta delta = manager.swap(
            key,
            IPoolManager.SwapParams(
                forward,
                specified,
                forward ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            ),
            ""
        );
        int256 input = forward ? delta.amount0() : delta.amount1();
        int256 output = forward ? delta.amount1() : delta.amount0();
        if (input != specified || output <= 0 || uint256(output) < minOut) revert SlippageOrPartialFill();

        Currency pay = forward ? key.currency0 : key.currency1;
        if (Currency.unwrap(pay) == address(0)) {
            manager.settle{value: uint256(-input)}();
        } else {
            manager.sync(pay);
            IERC20(Currency.unwrap(pay)).safeTransferFrom(trader, address(manager), uint256(-input));
            manager.settle();
        }

        manager.take(forward ? key.currency1 : key.currency0, trader, uint256(output));
        if (finish) IBuyCredit(hook).finishSwap(key);
        return abi.encode(uint256(output));
    }
}
