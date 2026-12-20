// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PonziAcquisitionTax} from "../PonziAcquisitionTax.sol";

/// @dev Exposes the bound token's callbacks to the ledger tests.
contract TaxTokenHarness {
    PonziAcquisitionTax public immutable policy;

    constructor(uint256 duration) {
        policy = new PonziAcquisitionTax(address(this), duration);
    }

    function acquire(address holder, uint256 amount) external {
        policy.recordAcquisition(holder, amount);
    }

    function acquireTwice(address holder, uint256 first, uint256 second) external {
        policy.recordAcquisition(holder, first);
        policy.recordAcquisition(holder, second);
    }

    function dispose(address holder, uint256 amount) external returns (uint256) {
        return policy.recordDisposal(holder, amount);
    }

    function move(address from, address to, uint256 amount) external {
        policy.recordTransfer(from, to, amount);
    }
}
