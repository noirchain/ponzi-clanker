const { expect } = require('chai');
const { ethers, network } = require('hardhat');

const DAY = 86400;
const DURATION = 7 * DAY; // Test duration only.
const LOW = 1000000n;
const HIGH = 7000000n;
const ZERO = ethers.ZeroAddress;
const units = (n) => ethers.parseEther(String(n));
const ceil = (n, d) => (n === 0n ? 0n : (n - 1n) / d + 1n);

async function timestamp() {
  return (await ethers.provider.getBlock('latest')).timestamp;
}

async function mineAt(t) {
  await network.provider.send('evm_setNextBlockTimestamp', [t]);
  await network.provider.send('evm_mine');
}

async function mined(tx) {
  const receipt = await (await tx).wait();
  return (await ethers.provider.getBlock(receipt.blockNumber)).timestamp;
}

async function setup(duration = DURATION) {
  const [owner, alice, bob, outsider] = await ethers.getSigners();
  const harness = await (await ethers.getContractFactory('TaxTokenHarness')).deploy(duration);
  await harness.waitForDeployment();
  const policy = await ethers.getContractAt('PonziAcquisitionTax', await harness.policy());
  return { harness, policy, owner, alice, bob, outsider };
}

// Independent, explicit array model. It intentionally loops through each lot.

function modelRate(lots, amount, now, duration = DURATION) {
  let left = amount,
    remainingAge = 0n;
  for (let i = lots.length - 1; i >= 0 && left > 0n; i--) {
    const take = left < lots[i].amount ? left : lots[i].amount;
    remainingAge += take * BigInt(Math.max(0, duration - (now - lots[i].time)));
    left -= take;
  }
  if (left) throw Error('model balance');
  return LOW + ceil((HIGH - LOW) * remainingAge, amount * BigInt(duration));
}

function remove(lots, amount) {
  let left = amount;
  while (left) {
    const lot = lots[lots.length - 1];
    const take = left < lot.amount ? left : lot.amount;
    lot.amount -= take;
    left -= take;
    if (!lot.amount) lots.pop();
  }
}

describe('ponzi per-acquisition sell tax', function () {
  it('uses the v5 rate scale and immutable 5% buy, 7% maximum and 1% minimum', async function () {
    const { policy, harness } = await setup();
    expect(await policy.RATE_SCALE()).to.equal(100000000n);
    expect(await policy.BUY_RATE()).to.equal(5000000n);
    expect(await policy.MAX_SELL_RATE()).to.equal(HIGH);
    expect(await policy.MIN_SELL_RATE()).to.equal(LOW);
    expect(await policy.token()).to.equal(await harness.getAddress());
    expect(await policy.decaySeconds()).to.equal(DURATION);
  });

  it('rejects zero token, zero duration and excessive duration', async function () {
    const [owner] = await ethers.getSigners();
    const Factory = await ethers.getContractFactory('PonziAcquisitionTax');
    await expect(Factory.deploy(ZERO, DURATION)).to.be.revertedWithCustomError(
      Factory,
      'InvalidConfiguration',
    );
    await expect(Factory.deploy(owner.address, 0)).to.be.revertedWithCustomError(
      Factory,
      'InvalidConfiguration',
    );
    await expect(Factory.deploy(owner.address, 366 * DAY)).to.be.revertedWithCustomError(
      Factory,
      'InvalidConfiguration',
    );
  });

  it('charges 7% at acquisition, 4% halfway, and 1% at and after maturity', async function () {
    const { policy, harness, alice } = await setup();
    const born = await mined(harness.acquire(alice.address, units(100)));
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(HIGH);
    await mineAt(born + DURATION / 2);
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(4000000n);
    await mineAt(born + DURATION - 1);
    expect(await policy.quoteSellRate(alice.address, units(100))).to.be.greaterThan(LOW);
    await mineAt(born + DURATION);
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(LOW);
    await mineAt(born + DURATION + 365 * DAY);
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(LOW);
  });

  it('does not give a late buyer the launch-date discount', async function () {
    const { policy, harness, alice, bob } = await setup();
    await mined(harness.acquire(alice.address, units(100)));
    await mineAt((await timestamp()) + 30 * DAY);
    await mined(harness.acquire(bob.address, units(100)));
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(LOW);
    expect(await policy.quoteSellRate(bob.address, units(100))).to.equal(HIGH);
  });

  it('keeps top-ups separate and computes the rate for the quantity actually sold', async function () {
    const { policy, harness, alice } = await setup();
    const first = await mined(harness.acquire(alice.address, units(100)));
    await mineAt(first + DURATION);
    await mined(harness.acquire(alice.address, units(100)));
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(HIGH);
    expect(await policy.quoteSellRate(alice.address, units(200))).to.equal(4000000n);
    expect(await policy.quoteSellRate(alice.address, units(150))).to.equal(5000000n);
  });

  it('consumes newest acquisitions first and preserves the unsold part exactly', async function () {
    const { policy, harness, alice } = await setup();
    const first = await mined(harness.acquire(alice.address, units(100)));
    await mineAt(first + DURATION);
    const second = await mined(harness.acquire(alice.address, units(100)));
    let now = await mined(harness.dispose(alice.address, units(40)));
    expect(await policy.trackedBalance(alice.address)).to.equal(units(160));
    expect(await policy.quoteSellRate(alice.address, units(160))).to.equal(
      modelRate(
        [
          { time: first, amount: units(100) },
          { time: second, amount: units(60) },
        ],
        units(160),
        now,
      ),
    );
    await mined(harness.dispose(alice.address, units(60)));
    expect(await policy.quoteSellRate(alice.address, units(100))).to.equal(LOW);
    expect(await policy.acquisitionCount(alice.address)).to.equal(1);
  });

  it('handles full exit, re-entry and reuse of truncated storage without old-age leakage', async function () {
    const { policy, harness, alice } = await setup();
    await mined(harness.acquire(alice.address, 10));
    await mined(harness.acquire(alice.address, 20));
    await mined(harness.dispose(alice.address, 30));
    expect(await policy.trackedBalance(alice.address)).to.equal(0);
    expect(await policy.acquisitionCount(alice.address)).to.equal(0);
    await mineAt((await timestamp()) + DURATION);
    await mined(harness.acquire(alice.address, 7));
    expect(await policy.trackedBalance(alice.address)).to.equal(7);
    expect(await policy.quoteSellRate(alice.address, 7)).to.equal(HIGH);
  });

  it('resets transferred tokens at the recipient while preserving existing holdings', async function () {
    const { policy, harness, alice, bob } = await setup();
    const first = await mined(harness.acquire(alice.address, units(100)));
    await mined(harness.acquire(bob.address, units(100)));
    await mineAt(first + DURATION + 10);
    await mined(harness.move(alice.address, bob.address, units(50)));
    expect(await policy.quoteSellRate(bob.address, units(50))).to.equal(HIGH);
    expect(await policy.quoteSellRate(bob.address, units(150))).to.equal(3000000n);
    expect(await policy.quoteSellRate(alice.address, units(50))).to.equal(LOW);
  });

  it('does not charge, duplicate balances or restart age for self and zero transfers', async function () {
    const { policy, harness, alice, bob } = await setup();
    const born = await mined(harness.acquire(alice.address, 100));
    await mineAt(born + DURATION);
    await mined(harness.move(alice.address, alice.address, 100));
    await mined(harness.move(alice.address, bob.address, 0));
    expect(await policy.trackedBalance(alice.address)).to.equal(100);
    expect(await policy.trackedBalance(bob.address)).to.equal(0);
    expect(await policy.quoteSellRate(alice.address, 100)).to.equal(LOW);
  });

  it('coalesces acquisitions in the same second without losing tokens', async function () {
    const { policy, harness, alice } = await setup();
    await mined(harness.acquireTwice(alice.address, 11, 29));
    expect(await policy.acquisitionCount(alice.address)).to.equal(1);
    expect(await policy.trackedBalance(alice.address)).to.equal(40);
    expect(await policy.quoteSellRate(alice.address, 40)).to.equal(HIGH);
  });

  it('prevents outsiders from creating, transferring or deleting age records', async function () {
    const { policy, outsider, alice, bob } = await setup();
    await expect(policy.connect(outsider).recordAcquisition(alice.address, 1)).to.be.revertedWithCustomError(
      policy,
      'OnlyToken',
    );
    await expect(policy.connect(outsider).recordDisposal(alice.address, 1)).to.be.revertedWithCustomError(
      policy,
      'OnlyToken',
    );
    await expect(
      policy.connect(outsider).recordTransfer(alice.address, bob.address, 1),
    ).to.be.revertedWithCustomError(policy, 'OnlyToken');
  });

  it('rejects invalid amounts/accounts and enforces its documented arithmetic bound', async function () {
    const { policy, harness, alice, bob } = await setup();
    await expect(policy.quoteSellRate(alice.address, 0)).to.be.revertedWithCustomError(
      policy,
      'InvalidAmount',
    );
    await expect(harness.acquire(ZERO, 1)).to.be.revertedWithCustomError(policy, 'InvalidAccount');
    const max = await policy.MAX_BALANCE();
    await mined(harness.acquire(alice.address, max));
    expect(await policy.quoteSellRate(alice.address, max)).to.equal(HIGH);
    await expect(harness.acquire(alice.address, 1)).to.be.revertedWithCustomError(policy, 'BalanceLimit');
    await expect(harness.dispose(alice.address, max + 1n)).to.be.revertedWithCustomError(
      policy,
      'InvalidAmount',
    );
    await expect(harness.move(alice.address, bob.address, max + 1n)).to.be.revertedWithCustomError(
      policy,
      'InvalidAmount',
    );
    await expect(harness.move(alice.address, ZERO, 1)).to.be.revertedWithCustomError(
      policy,
      'InvalidAccount',
    );
  });

  it('rounds upward by less than one rate unit compared with the exact rational rate', async function () {
    const { policy, harness, alice } = await setup();
    const born = await mined(harness.acquire(alice.address, 3));
    await mineAt(born + 12345);
    const rate = await policy.quoteSellRate(alice.address, 2);
    const denominator = BigInt(DURATION);
    const numerator = LOW * denominator + (HIGH - LOW) * BigInt(DURATION - 12345);
    expect(rate * denominator).to.be.at.least(numerator);
    expect(rate * denominator - numerator).to.be.lessThan(denominator);
  });

  it('matches an independent lot model through 180 mixed buys, sells and transfers', async function () {
    const { policy, harness, alice, bob } = await setup();
    const people = [alice.address, bob.address];
    const lots = [[], []];
    let seed = 802731;
    const random = (n) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const balance = (i) => lots[i].reduce((sum, lot) => sum + lot.amount, 0n);
    for (let n = 0; n < 180; n++) {
      const i = random(2),
        other = 1 - i;
      const now = await timestamp();
      await network.provider.send('evm_setNextBlockTimestamp', [now + 1 + random(18000)]);
      let action = random(3);
      if (!balance(i)) action = 0;
      if (action === 0) {
        const amount = BigInt(1 + random(1000));
        const time = await mined(harness.acquire(people[i], amount));
        lots[i].push({ amount, time });
      } else {
        const amount = 1n + BigInt(random(Number(balance(i))));
        if (action === 1) {
          await mined(harness.dispose(people[i], amount));
          remove(lots[i], amount);
        } else {
          const time = await mined(harness.move(people[i], people[other], amount));
          remove(lots[i], amount);
          lots[other].push({ amount, time });
        }
      }
      const time = await timestamp();
      for (let who = 0; who < 2; who++) {
        const total = balance(who);
        expect(await policy.trackedBalance(people[who])).to.equal(total);
        if (total) {
          for (const amount of [1n, total, (total + 1n) / 2n]) {
            expect(await policy.quoteSellRate(people[who], amount)).to.equal(
              modelRate(lots[who], amount, time),
            );
          }
        }
      }
    }
  });

  it('quotes and clears 512 acquisitions without iterating through every lot', async function () {
    const { policy, harness, alice } = await setup();
    const lots = [];
    for (let i = 0; i < 512; i++) {
      const time = await mined(harness.acquire(alice.address, 10));
      lots.push({ time, amount: 10n });
    }
    const time = await timestamp();
    expect(await policy.quoteSellRate(alice.address, 5001)).to.equal(modelRate(lots, 5001n, time));
    const quoteGas = await policy.quoteSellRate.estimateGas(alice.address, 5001);
    const disposalGas = await harness.dispose.estimateGas(alice.address, 5120);
    expect(quoteGas).to.be.lessThan(220000n);
    expect(disposalGas).to.be.lessThan(240000n);
    console.log(`    measured gas at 512 acquisitions: quote=${quoteGas}, full disposal=${disposalGas}`);
    await mined(harness.dispose(alice.address, 5120));
    expect(await policy.trackedBalance(alice.address)).to.equal(0);
  });

  it('computes the stated $2m volume example with the documented protocol split', async function () {
    const buyVolume = 1000000n,
      sellVolume = 1000000n,
      scale = 100000000n;
    const buyTax = (buyVolume * 5000000n) / scale;
    const sellTax = (sellVolume * 7000000n) / scale;
    const protocolBuy = buyTax / 10n;
    const protocolSell = sellTax / 10n;
    expect(buyTax + sellTax).to.equal(120000n);
    expect(protocolBuy + protocolSell).to.equal(12000n);
    expect((buyTax + sellTax - protocolBuy - protocolSell) / 100n).to.equal(1080n);
  });
});

describe('Accounting review regressions', function () {
  it('recovers state on destination overflow and preserves timestamps at uint128 capacity', async function () {
    const { policy, harness, alice, bob } = await setup(365 * DAY);
    const cap = await policy.MAX_BALANCE();
    const first = await mined(harness.acquire(alice.address, cap - 2n));
    await mineAt(first + 365 * DAY);
    await mined(harness.acquireTwice(alice.address, 1n, 1n));
    expect(await policy.quoteSellRate(alice.address, cap)).to.equal(LOW + 1n);
    await mined(harness.acquire(bob.address, 1n));
    await expect(harness.move(bob.address, alice.address, 1n)).to.be.revertedWithCustomError(
      policy,
      'BalanceLimit',
    );
    expect(await policy.trackedBalance(bob.address)).to.equal(1n);
    expect(await policy.trackedBalance(alice.address)).to.equal(cap);
    await mined(harness.dispose(alice.address, 2n));
    expect(await policy.quoteSellRate(alice.address, cap - 2n)).to.equal(LOW);
  });
  it('checks every possible partial sale across mature and young prefixes after truncation and reuse', async function () {
    for (const seconds of [1, 19, 31337]) {
      const { policy, harness, alice } = await setup(seconds);
      const lots = [];
      for (let n = 0; n < 23; n++) {
        const amount = BigInt((n % 7) + 1);
        if (n === 8 || n === 16) {
          await mineAt((await timestamp()) + seconds);
          await mined(harness.dispose(alice.address, 9n));
          remove(lots, 9n);
        }
        const time = await mined(harness.acquire(alice.address, amount));
        lots.push({ amount, time });
      }
      const total = lots.reduce((a, b) => a + b.amount, 0n);
      const t = await timestamp();
      for (let amount = 1n; amount <= total; amount++) {
        expect(await policy.quoteSellRate(alice.address, amount)).to.equal(
          modelRate(lots, amount, t, seconds),
        );
      }
    }
  });
});
