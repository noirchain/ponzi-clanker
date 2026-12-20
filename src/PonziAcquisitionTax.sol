// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <=0.8.26;

/// @notice Tracks acquisition lots and quotes the sell tax for a given quantity.
/// @dev The token records each balance change once. The hook reads the quote
/// before settlement and charges the fee in the pool's quote currency.
contract PonziAcquisitionTax {
    uint256 public constant RATE_SCALE = 100_000_000;
    uint256 public constant BUY_RATE = 5_000_000;
    uint256 public constant MAX_SELL_RATE = 7_000_000;
    uint256 public constant MIN_SELL_RATE = 1_000_000;
    uint256 public constant MAX_BALANCE = type(uint128).max;
    uint256 public constant MAX_DECAY_SECONDS = 365 days;

    address public immutable token;
    uint256 public immutable decaySeconds;

    // Prefix sums over the remaining acquisitions, ordered by purchase time.
    // Selling removes the newest units first. Truncation changes count, without
    // deleting every removed storage slot, so a large exit has no holder/lot loop.
    struct Entry {
        uint128 cumulativeAmount;
        uint64 acquiredAt;
        uint256 cumulativeTimeAmount;
    }

    struct Account {
        uint256 count;
        mapping(uint256 => Entry) entries;
    }

    mapping(address => Account) private accounts;

    error OnlyToken();
    error InvalidConfiguration();
    error InvalidAccount();
    error InvalidAmount();
    error BalanceLimit();

    event Acquired(address indexed holder, uint256 amount, uint256 timestamp);
    event Debited(address indexed holder, uint256 amount, uint256 sellRate);
    event Transferred(address indexed from, address indexed to, uint256 amount);

    constructor(address token_, uint256 decaySeconds_) {
        if (token_ == address(0) || decaySeconds_ == 0 || decaySeconds_ > MAX_DECAY_SECONDS) {
            revert InvalidConfiguration();
        }
        token = token_;
        decaySeconds = decaySeconds_;
    }

    modifier onlyToken() {
        if (msg.sender != token) revert OnlyToken();
        _;
    }

    /// @notice Record the quantity delivered to the buyer.
    function recordAcquisition(address holder, uint256 amount) external onlyToken {
        _credit(holder, amount);
    }

    /// @notice Consume the newest lots first.
    /// @return rate The tax rate immediately before the debit.
    function recordDisposal(address holder, uint256 amount) external onlyToken returns (uint256 rate) {
        rate = quoteSellRate(holder, amount);
        _debit(holder, amount);
        emit Debited(holder, amount, rate);
    }

    /// @notice Start a new clock for the units received in a wallet transfer.
    /// @dev Self-transfers and zero transfers preserve age. Pool settlement uses
    /// recordAcquisition and recordDisposal instead.
    function recordTransfer(address from, address to, uint256 amount) external onlyToken {
        if (from == address(0) || to == address(0)) revert InvalidAccount();
        if (amount > trackedBalance(from)) revert InvalidAmount();
        if (amount == 0 || from == to) return;
        _debit(from, amount);
        _credit(to, amount);
        emit Transferred(from, to, amount);
    }

    function trackedBalance(address holder) public view returns (uint256) {
        Account storage a = accounts[holder];
        return a.count == 0 ? 0 : a.entries[a.count - 1].cumulativeAmount;
    }

    function acquisitionCount(address holder) external view returns (uint256) {
        return accounts[holder].count;
    }

    /// @notice Return the rate in v5 configuration units (1e8 equals 100%).
    /// @dev Decay is linear over the duration supplied at construction.
    function sellRateAtAge(uint256 age) external view returns (uint256) {
        if (age >= decaySeconds) return MIN_SELL_RATE;
        return MIN_SELL_RATE + _ceilDiv((MAX_SELL_RATE - MIN_SELL_RATE) * (decaySeconds - age), decaySeconds);
    }

    /// @notice Quote the newest `amount` units, rounding up once after weighting.
    /// @dev Binary search finds the maturity cutoff and the first lot included
    /// in the sale. Cumulative quantity and time products price the whole range.
    function quoteSellRate(address holder, uint256 amount) public view returns (uint256) {
        Account storage a = accounts[holder];
        uint256 balance = trackedBalance(holder);
        if (amount == 0 || amount > balance) revert InvalidAmount();
        uint256 start = balance - amount;
        uint256 recentStart = start;
        // The final entry already contains the sum of quantity times acquisition time.
        uint256 totalTime = a.entries[a.count - 1].cumulativeTimeAmount;
        uint256 weightedRemaining;

        if (block.timestamp >= decaySeconds) {
            uint256 cutoff = block.timestamp - decaySeconds;
            // Lots acquired at or before the cutoff pay only the 1% floor.
            uint256 low;
            uint256 high = a.count;
            while (low < high) {
                uint256 mid = low + (high - low) / 2;
                if (a.entries[mid].acquiredAt <= cutoff) low = mid + 1;
                else high = mid;
            }
            uint256 matureAmount = low == 0 ? 0 : a.entries[low - 1].cumulativeAmount;
            if (matureAmount > recentStart) recentStart = matureAmount;
            uint256 recentAmount = balance - recentStart;
            weightedRemaining = totalTime - _prefixTimeAmount(a, recentStart) - recentAmount * cutoff;
        } else {
            weightedRemaining =
                totalTime -
                _prefixTimeAmount(a, recentStart) +
                amount * (decaySeconds - block.timestamp);
        }

        return
            MIN_SELL_RATE +
            _ceilDiv((MAX_SELL_RATE - MIN_SELL_RATE) * weightedRemaining, amount * decaySeconds);
    }

    function _credit(address holder, uint256 amount) private {
        if (holder == address(0)) revert InvalidAccount();
        if (amount == 0) return;
        if (block.timestamp > type(uint64).max) revert InvalidConfiguration();
        Account storage a = accounts[holder];
        uint256 count = a.count;
        uint256 priorAmount = count == 0 ? 0 : a.entries[count - 1].cumulativeAmount;
        if (amount > MAX_BALANCE - priorAmount) revert BalanceLimit();
        uint256 priorWeighted = count == 0 ? 0 : a.entries[count - 1].cumulativeTimeAmount;
        uint256 index = count;
        if (count > 0 && a.entries[count - 1].acquiredAt == block.timestamp) {
            index = count - 1;
        } else {
            a.count = count + 1;
        }
        a.entries[index] = Entry(
            uint128(priorAmount + amount),
            uint64(block.timestamp),
            priorWeighted + amount * block.timestamp
        );
        emit Acquired(holder, amount, block.timestamp);
    }

    function _debit(address holder, uint256 amount) private {
        Account storage a = accounts[holder];
        uint256 balance = trackedBalance(holder);
        if (amount > balance) revert InvalidAmount();
        if (amount == 0) return;
        uint256 remaining = balance - amount;
        if (remaining == 0) {
            a.count = 0;
            return;
        }
        uint256 index = _entryContaining(a, remaining);
        uint256 weighted = _timeInEntry(a, index, remaining);
        a.entries[index].cumulativeAmount = uint128(remaining);
        a.entries[index].cumulativeTimeAmount = weighted;
        a.count = index + 1;
    }

    function _entryContaining(Account storage a, uint256 amount) private view returns (uint256) {
        uint256 low;
        uint256 high = a.count - 1;
        while (low < high) {
            uint256 mid = low + (high - low) / 2;
            if (a.entries[mid].cumulativeAmount < amount) low = mid + 1;
            else high = mid;
        }
        return low;
    }

    function _prefixTimeAmount(Account storage a, uint256 amount) private view returns (uint256) {
        if (amount == 0) return 0;
        return _timeInEntry(a, _entryContaining(a, amount), amount);
    }

    function _timeInEntry(Account storage a, uint256 index, uint256 amount) private view returns (uint256) {
        Entry storage entry = a.entries[index];
        uint256 priorAmount = index == 0 ? 0 : a.entries[index - 1].cumulativeAmount;
        uint256 priorWeighted = index == 0 ? 0 : a.entries[index - 1].cumulativeTimeAmount;
        return priorWeighted + (amount - priorAmount) * entry.acquiredAt;
    }

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }
}
