// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Local CREATE2 deployer for hooks with Uniswap v4 permission bits.
contract LocalCreate {
    function install(bytes32 salt, bytes memory init) external returns (address a) {
        require(block.chainid == 31337);
        assembly {
            a := create2(0, add(init, 32), mload(init), salt)
        }
        require(a != address(0));
    }
}

contract LocalSixDecimal {
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blocked;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function blockPayment(address holder, bool flag) external {
        blocked[holder] = flag;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        return _move(from, to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _move(msg.sender, to, amount);
    }

    function _move(address from, address to, uint256 amount) private returns (bool) {
        if (blocked[to]) return false;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

contract LocalReceiver {
    // 0 accepts ETH, 1 reverts, 2 consumes gas, 3 reenters, 4 returns a large revert payload.
    uint256 public mode = 1;
    address public target;
    bytes public payload;
    bool public reentered;

    function configure(uint256 mode_, address to, bytes calldata data) external {
        mode = mode_;
        target = to;
        payload = data;
    }

    receive() external payable {
        if (mode == 1) revert();
        if (mode == 2) {
            assembly {
                invalid()
            }
        }
        if (mode == 3) (reentered, ) = target.call(payload);
        if (mode == 4) {
            assembly {
                revert(0, 0x40000)
            }
        }
    }
}

contract LocalRuntime {
    constructor(bytes memory code) {
        require(block.chainid == 31337);
        assembly {
            return(add(code, 32), mload(code))
        }
    }
}
