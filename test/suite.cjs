const { expect } = require('chai');
const { ethers: e } = require('hardhat');
const { loadFixture } = require('@nomicfoundation/hardhat-network-helpers');
const {
  native,
  stable,
  usdc,
  original,
  timeAt,
  min,
  unit,
  duration,
  logs,
  deploy,
  mined,
} = require('./fixture.cjs');

describe('Local verified v5 source and Uniswap v4 runtime', function () {
  it('stock control redirects the first fee and forbids keeper withdrawal', async () => {
    const { alice, bob, owner, t, d, helper, buy, escrow, hook, quote } = await loadFixture(original);
    const r = await mined(buy(alice));
    expect(logs(r, hook, 'DividendTaxRedirected')[0].amount).to.equal(unit('0.0045'));
    await mined(buy(bob));
    const due = await d.withdrawableDividendOf(alice);
    expect(due).to.be.greaterThan(0n);
    await expect(d.withdrawDividendsFor(alice, true)).to.be.revertedWithCustomError(d, 'Unauthorized');
    await mined(helper.claimDividends([[t.target, true]]));
    await mined(escrow.claimFor(d.target, quote));
    expect(await d.withdrawableDividendOf(alice)).to.equal(due);
    expect(await d.withdrawnDividends(owner)).to.equal(0);
    await expect(helper.connect(alice).claimDividends([[t.target, true]])).to.changeEtherBalance(alice, due);
  });
  it('qualifying buy reaches holder in native ETH from escrow', async () => {
    const { alice, d, buy, pay, hook } = await loadFixture(native);
    const r = await mined(buy(alice));
    expect(logs(r, hook, 'DividendTaxCredited')[0].amount).to.equal(unit('0.0045'));
    const due = await d.withdrawableDividendOf(alice);
    expect(due).to.be.within(unit('0.0045') - 1n, unit('0.0045'));
    await expect(pay([alice.address])).to.changeEtherBalance(alice, due);
    expect(await d.withdrawnDividends(alice)).to.equal(due);
  });
});

describe('Candidate trade execution and accounting', function () {
  for (const get of [native, stable, usdc])
    it('collects the blended sell tax, then the floor, on net settled swaps: ' + get.name, async () => {
      const { t, d, hook, policy, alice, buy, sell, balance, escrow, quote, protocol, manager } =
        await loadFixture(get);
      const first = await mined(buy(alice));
      const initial = await t.balanceOf(alice);
      const origin = (await e.provider.getBlock(first.blockNumber)).timestamp;
      await timeAt(origin + duration);
      const r = await mined(buy(alice));
      const topup = (await t.balanceOf(alice)) - initial;
      expect(await policy.quoteSellRate(alice, topup)).to.equal(7000000);
      expect(await policy.trackedBalance(manager)).to.equal(0);
      const topTime = (await e.provider.getBlock(r.blockNumber)).timestamp;
      const mixed = topup + initial / 3n;
      const scale = 100000000n;
      for (const sold of [mixed, initial - initial / 3n]) {
        const before = await balance(alice.address);
        const receipt = await mined(sell(alice, sold));
        const age = BigInt((await e.provider.getBlock(receipt.blockNumber)).timestamp - topTime);
        const denom = BigInt(duration) * sold;
        const expected =
          sold === mixed
            ? 1000000n + (6000000n * topup * (BigInt(duration) - age) + denom - 1n) / denom
            : 1000000n;
        expect(logs(receipt, policy, 'Debited')[0].sellRate).to.equal(expected);
        const trade = logs(receipt, hook, 'Trade')[0];
        const net = (await balance(alice.address)) - before + (get === native ? receipt.fee : 0n);
        const gross = net + trade.quoteFeeAmount;
        expect(net).to.be.greaterThan(0n);
        expect(trade.quoteFeeAmount).to.equal((gross * expected) / scale);
        const pr = expected > 5000000n ? expected : 5000000n;
        const protocolFee = (trade.quoteFeeAmount * pr) / (expected * 10n);
        expect(logs(receipt, hook, 'ProtocolFeeCredited')[0].amount).to.equal(protocolFee);
        expect(logs(receipt, hook, 'DividendTaxCredited')[0].amount).to.equal(
          trade.quoteFeeAmount - protocolFee,
        );
        expect(await policy.trackedBalance(alice)).to.equal(await t.balanceOf(alice));
        expect(await d.totalDividendFeesAccrued()).to.equal(await escrow.owed(d.target, quote));
        expect(await escrow.owed(protocol.address, quote)).to.be.greaterThan(0);
      }
      expect(await t.balanceOf(alice)).to.equal(0);
      expect(await d.totalShares()).to.equal(0);
      const due = await d.withdrawableDividendOf(alice);
      expect(due).to.be.greaterThan(0);
      await mined(d.connect(alice).withdrawDividends());
      expect(await d.withdrawnDividends(alice)).to.equal(due);
    });
  it('excludes subthreshold holdings, then qualifies on the exact threshold and retains exited debt', async () => {
    const { alice, bob, other, t, d, buy, policy, hook, pay } = await loadFixture(native);
    const tiny = await mined(buy(alice, unit('0.000001')));
    expect(logs(tiny, hook, 'DividendTaxRedirected')).to.have.length(1);
    expect(await d.totalShares()).to.equal(0);
    await mined(buy(alice));
    await mined(t.connect(alice).transfer(bob, min - 1n));
    await mined(buy(alice));
    expect(await d.withdrawableDividendOf(bob)).to.equal(0);
    await mined(t.connect(alice).transfer(bob, 1));
    expect((await d.userInfo(bob)).share).to.equal(min);
    await mined(buy(alice));
    const b = await d.withdrawableDividendOf(bob);
    expect(b).to.be.greaterThan(0);
    await mined(t.connect(bob).transfer(other, min));
    expect(await policy.quoteSellRate(other, min)).to.equal(7000000);
    expect(await d.withdrawableDividendOf(other)).to.equal(0);
    await expect(pay([bob.address])).to.changeEtherBalance(bob, b);
  });
  it('computes 1:3 shares from first eligible fee, keeping the full split in funded backing', async () => {
    const { alice, bob, other, t, d, buy, hook, escrow, quote } = await loadFixture(native);
    await mined(buy(alice));
    await mined(t.connect(alice).transfer(bob, min));
    await mined(t.connect(alice).transfer(other, 3n * min));
    const receipt = await mined(buy(alice));
    const amount = logs(receipt, hook, 'DividendTaxCredited')[0].amount;
    const shares = await d.totalShares();
    for (const [h, qty] of [
      [bob, min],
      [other, min * 3n],
    ]) {
      const entitlement = (amount * qty) / shares;
      expect(await d.withdrawableDividendOf(h)).to.be.within(entitlement - 2n, entitlement);
    }
    expect(await escrow.owed(d.target, quote)).to.equal(await d.totalDividendsAllocated());
    expect(await d.availableRewardBacking()).to.equal(await d.requiredRewardBacking());
  });
  it('blocks unauthorized routes and rejects slippage, expiry and unsupported exact output atomically', async () => {
    const { t, policy, d, buy, alice, router, key, sell, make, hook, manager, trade, poolId } =
      await loadFixture(native);
    await mined(buy(alice));
    const bal = await t.balanceOf(alice),
      due = await d.totalDividendFeesAccrued();
    await expect(sell(alice, bal, e.MaxUint256)).to.be.revertedWithCustomError(
      router,
      'SlippageOrPartialFill',
    );
    await expect(buy(alice, unit('0.2'), e.MaxUint256)).to.be.revertedWithCustomError(
      router,
      'SlippageOrPartialFill',
    );
    await expect(trade(alice, false, bal, 1, 1)).to.be.revertedWithCustomError(router, 'InvalidRoute');
    await expect(router.trade(key, true, 1, 1, 2n ** 64n)).to.be.revertedWithCustomError(
      router,
      'InvalidRoute',
    );
    await expect(router.unlockCallback('0x')).to.be.revertedWithCustomError(router, 'InvalidRoute');
    const foreign = await make('PonziRouter', manager, hook.target, false);
    await expect(trade(alice, true, unit('0.2'), 1, 2n ** 64n, foreign)).to.be.reverted;
    await expect(hook.finishSwap(key)).to.be.revertedWithCustomError(hook, 'UnsupportedRoute');
    await expect(hook.effectiveFeeRates(poolId, false)).to.be.revertedWithCustomError(
      hook,
      'UnsupportedRoute',
    );
    await expect(t.connect(alice).transfer(router.target, min)).to.be.reverted;
    expect(await policy.trackedBalance(alice)).to.equal(bal);
    expect(await t.balanceOf(alice)).to.equal(bal);
    expect(await d.totalDividendFeesAccrued()).to.equal(due);
  });
  it('does not allow payment reentry, forged targets or unbounded batches', async () => {
    const { alice, bob, t, d, buy, pay, helper, f } = await loadFixture(native);
    const r = await deploy('LocalReceiver');
    await mined(
      r.configure(3, helper.target, helper.interface.encodeFunctionData('pay', [t.target, [r.target]])),
    );
    await mined(buy(alice));
    await mined(t.connect(alice).transfer(r.target, min));
    await mined(buy(bob));
    const due = await d.withdrawableDividendOf(r.target);
    await expect(pay([r.target, r.target])).to.changeEtherBalance(r.target, due);
    expect(await r.reentered()).to.equal(false);
    await expect(helper.pay(bob.address, [alice.address])).to.be.revertedWithCustomError(
      f,
      'UnknownLaunchToken',
    );
    for (const length of [0, 17])
      await expect(helper.pay(t.target, Array(length).fill(bob.address))).to.be.revertedWithCustomError(
        helper,
        'InvalidBatch',
      );
  });
  it('honors the existing receiver and never accepts a destination from the executor', async () => {
    const { alice, bob, other, t, d, f, buy, pay } = await loadFixture(native);
    await mined(buy(alice));
    await expect(f.connect(other).setLaunchDividendReceiver(t.target, alice, bob)).to.be.reverted;
    await mined(f.setLaunchDividendReceiver(t.target, alice, bob));
    const due = await d.withdrawableDividendOf(alice);
    await expect(pay([alice.address], other)).to.changeEtherBalance(bob, due);
    expect(await d.withdrawnDividends(alice)).to.equal(due);
  });
  it('exposes v5 admin exclusion and backing removal, then restores the same liability', async () => {
    const { f, d, t, alice, bob, buy, pay, escrow, quote, asset } = await loadFixture(stable);
    await mined(buy(alice));
    const due = await d.withdrawableDividendOf(alice);
    await mined(f.setLaunchDividendExclusions(t.target, [alice.address], true));
    await mined(pay([alice.address]));
    expect(await d.withdrawableDividendOf(alice)).to.equal(due);
    await mined(f.setLaunchDividendExclusions(t.target, [alice.address], false));
    await mined(escrow.claimFor(d.target, quote));
    const backing = await d.availableRewardBacking();
    await mined(f.emergencyWithdrawDividendAssets(t.target, quote, 0, bob.address));
    expect(await d.rewardBackingDeficit()).to.equal(backing);
    await mined(pay([alice.address]));
    expect(await d.withdrawableDividendOf(alice)).to.equal(due);
    await mined(asset.connect(bob).approve(d.target, backing));
    await mined(d.connect(bob).replenishBacking(backing));
    await mined(pay([alice.address]));
    expect(await d.withdrawnDividends(alice)).to.equal(due);
  });
});
