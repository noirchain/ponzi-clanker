const { expect } = require('chai');
const { ethers: e, network } = require('hardhat');
const { loadFixture } = require('@nomicfoundation/hardhat-network-helpers');
const { native, stable, usdc, latest, timeAt, min, unit, logs, deploy, mined } = require('./fixture.cjs');
const { Hourly, hour } = require('../keeper/hourly.cjs');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const raw = network.provider;
const receipts = (k) => k.history().filter((x) => x.kind === 'receipt');
const observations = (k) => k.history().filter((x) => x.kind === 'observation');
const total = (xs) => xs.reduce((a, b) => a + BigInt(b), 0n);
const next = async () => hour(await latest()) + 3600;
const boundary = async () => timeAt(await next());
const wrap = (fn) => ({ send: (m, p) => fn(m, p, () => raw.send(m, p)) });
const checkTotals = async (x, k) => {
  const a = observations(k).at(-1).accounting;
  expect(BigInt(a.allocated)).to.equal(BigInt(a.paid) + BigInt(a.owed) + BigInt(a.residue));
  expect(a.available).to.equal(a.required);
  expect(a.fees).to.equal(a.allocated);
  expect(await x.d.rewardBackingDeficit()).to.equal(0);
  expect(await x.d.totalDividendsWithdrawn()).to.equal(BigInt(a.paid));
  return a;
};
let clean = [];

async function setup(get = native, opts = {}) {
  const x = await loadFixture(get);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponzi-local-'));
  const signer = e.Wallet.createRandom();
  await raw.send('hardhat_setBalance', [signer.address, e.toQuantity(unit('100'))]);
  const alerts = [];
  const cfg = {
    signer,
    file: path.join(dir, 'state.db'),
    token: x.t.target,
    tracker: x.d.target,
    executor: x.helper.target,
    launchBlock: x.receipt.blockNumber,
    launchHash: x.receipt.blockHash,
    batch: 16,
    page: 32,
    alert: (m) => alerts.push(m),
    rpcs: [raw],
    ...opts,
  };
  let k = new Hourly(cfg);
  const restart = (changes = {}) => {
    k.close();
    k = new Hourly({ ...cfg, ...changes });
    return k;
  };
  clean.push(() => {
    k.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Each worker test starts at a predictable point inside a fresh hour.
  await timeAt((await next()) + 30);
  await k.tick();
  return { x, k, signer, restart, alerts, cfg };
}

describe('Durable hourly worker on local v5 candidate', function () {
  afterEach(() => {
    for (const close of clean) close();
    clean = [];
  });
  for (const get of [native, stable, usdc])
    it('pays a fee from one second before cutoff, then two consecutive hours: ' + get.name, async () => {
      const { x, k, signer } = await setup(get);
      const evidence = [];
      for (let i = 0; i < 3; i++) {
        const dueAt = await next();
        await raw.send('evm_setNextBlockTimestamp', [dueAt - 1]);
        const r = await mined(x.buy(x.alice));
        const fee = logs(r, x.hook, 'DividendTaxCredited')[0].amount;
        const protocol = logs(r, x.hook, 'ProtocolFeeCredited')[0].amount;
        const gross = logs(r, x.hook, 'Trade')[0].quoteFeeAmount;
        expect(fee + protocol).to.equal(gross);
        expect(fee).to.equal(get === native ? unit('0.0045') : 45000000n);
        const due = await x.d.withdrawableDividendOf(x.alice);
        const before = await x.balance(x.alice.address);
        const pendingBefore = await x.d.pendingDividendFunding();
        const accruedBefore = await x.d.accumulativeDividendOf(x.alice);
        const paidBefore = await x.d.withdrawnDividends(x.alice);
        expect(accruedBefore - paidBefore).to.equal(due);
        expect(due).to.be.within(fee - 2n, fee);
        await k.tick();
        expect(receipts(k)).to.have.length(i);
        await timeAt(dueAt);
        await k.tick();
        const payment = receipts(k).at(-1);
        expect(receipts(k)).to.have.length(i + 1);
        expect(payment.scheduled).to.equal(dueAt);
        expect(payment.time).to.equal(dueAt + 1);
        expect(payment.status).to.equal(1);
        expect(payment.rows[0].balanceVerified).to.equal(true);
        expect(BigInt(payment.rows[0].amount)).to.equal(due);
        expect((await e.provider.getTransaction(payment.hash)).from).to.equal(signer.address);
        expect((await x.balance(x.alice.address)) - before).to.equal(due);
        expect(await x.d.withdrawableDividendOf(x.alice)).to.equal(0);
        const accounting = await checkTotals(x, k);
        expect(accounting.owed).to.equal('0');
        const proof = {};
        const transfer = await e.provider.getTransactionReceipt(payment.hash);
        const paid = logs(transfer, x.d, 'DividendPaid')[0];
        expect(paid.receiver).to.equal(x.alice.address);
        expect(paid.amount).to.equal(due);
        const released = logs(transfer, x.escrow, 'Claimed').find((l) => l.recipient === x.d.target);
        expect(released.destination).to.equal(x.d.target);
        expect(released.amount).to.equal(pendingBefore);
        if (get === native) {
          const weth = new e.Contract(
            await x.d.wrappedNative(),
            [
              'event Withdrawal(address indexed src,uint256 wad)',
              'function balanceOf(address) view returns(uint256)',
            ],
            e.provider,
          );
          const withdrawals = logs(transfer, weth, 'Withdrawal');
          expect(withdrawals).to.have.length(1);
          expect(withdrawals[0].src).to.equal(x.d.target);
          expect(withdrawals[0].wad).to.equal(due);
          expect(await weth.balanceOf(x.alice.address)).to.equal(0);
          proof.unwrappedWei = String(withdrawals[0].wad);
          proof.holderWeth = String(await weth.balanceOf(x.alice.address));
        }
        evidence.push({
          ...proof,
          trackerPaid: String(paid.amount),
          escrowRelease: String(released.amount),
          accruedBefore: String(accruedBefore),
          paidBefore: String(paidBefore),
          executor: signer.address,
          feeBlock: r.blockNumber,
          feeBlockHash: r.blockHash,
          feeHash: r.hash,
          feeTime: dueAt - 1,
          protocol: String(protocol),
          creator: String(fee),
          gross: String(gross),
          before: String(before),
          after: String(await x.balance(x.alice.address)),
          payment,
          accounting,
        });
      }
      if (process.env.SAVE_LOCAL_EVIDENCE === '1')
        fs.writeFileSync(
          'evidence/cycles-' + get.name + '.json',
          JSON.stringify(
            {
              chainId: 31337,
              source: 'local Hardhat candidate, synthetic time',
              asset:
                get === native
                  ? 'test ETH'
                  : get === usdc
                    ? 'USDC runtime, local state'
                    : 'six-decimal test token',
              token: x.t.target,
              tracker: x.d.target,
              hook: x.hook.target,
              helper: x.helper.target,
              escrow: x.escrow.target,
              cycles: evidence,
            },
            null,
            2,
          ) + '\n',
        );
    });
  it('keeps old liabilities on top-up, partial sale, transfer below threshold and full exit', async () => {
    const { x, k } = await setup();
    const { alice, bob, t, d, buy, sell, policy } = x;
    await mined(buy(alice));
    const old = await d.withdrawableDividendOf(alice);
    await mined(buy(alice));
    await mined(buy(bob));
    expect(await d.withdrawableDividendOf(alice)).to.be.greaterThan(old);
    await mined(sell(alice, (await t.balanceOf(alice)) / 2n));
    const saved = await d.withdrawableDividendOf(alice);
    await mined(t.connect(alice).transfer(bob, (await t.balanceOf(alice)) - min + 1n));
    expect((await d.userInfo(alice)).share).to.equal(0);
    await mined(buy(bob));
    await mined(sell(alice, min - 1n));
    expect(await policy.trackedBalance(alice)).to.equal(0);
    expect(await d.withdrawableDividendOf(alice)).to.equal(saved);
    const before = await x.balance(alice.address);
    await boundary();
    await k.tick();
    expect((await x.balance(alice.address)) - before).to.equal(saved);
    expect((await checkTotals(x, k)).owed).to.equal('0');
  });
  it('manual withdrawal and competing keeper race after signing cannot double pay', async () => {
    let x,
      once = true;
    const rpc = wrap(async (m, p, send) => {
      if (m === 'eth_sendRawTransaction' && once) {
        once = false;
        await mined(x.d.connect(x.alice).withdrawDividends());
        await mined(x.pay([x.bob.address, x.bob.address], x.other));
      }
      return send();
    });
    const f = await setup(native, { rpcs: [rpc] });
    x = f.x;
    await mined(x.buy(x.alice));
    await mined(x.buy(x.bob));
    const owed = (await x.d.withdrawableDividendOf(x.alice)) + (await x.d.withdrawableDividendOf(x.bob));
    await boundary();
    await f.k.tick();
    expect(await x.d.totalDividendsWithdrawn()).to.equal(owed);
    expect(receipts(f.k)[0].rows.map((r) => r.result)).to.deep.equal([
      'cleared elsewhere',
      'cleared elsewhere',
    ]);
    await f.k.tick();
    expect(receipts(f.k)).to.have.length(1);
    await checkTotals(x, f.k);
  });
  it('isolates gas exhaustion and reverts, then retries after restart within the same hour', async () => {
    const { x, k, restart } = await setup();
    const rejects = [];
    await mined(x.buy(x.alice));
    for (const mode of [1, 2, 4]) {
      const r = await deploy('LocalReceiver');
      await mined(r.configure(mode, e.ZeroAddress, '0x'));
      await mined(x.t.connect(x.alice).transfer(r.target, min));
      rejects.push(r);
    }
    await mined(x.buy(x.bob));
    const owed = await Promise.all(rejects.map((r) => x.d.withdrawableDividendOf(r.target)));
    const due = await next();
    await timeAt(due);
    await k.tick();
    expect(receipts(k)[0].rows.map((r) => r.result)).to.deep.equal(['paid', 'owed', 'owed', 'owed', 'paid']);
    expect(BigInt((await checkTotals(x, k)).owed)).to.equal(total(owed));
    for (const r of rejects) await mined(r.configure(0, e.ZeroAddress, '0x'));
    const k2 = restart();
    await k2.tick();
    expect(receipts(k2)[1].time - due).to.be.lessThan(10);
    for (const [i, r] of rejects.entries()) expect(await x.balance(r.target)).to.equal(owed[i]);
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
  it('a false-returning stablecoin transfer stays owed with no native substitution', async () => {
    const { x, k } = await setup(stable);
    await mined(x.buy(x.alice));
    await mined(x.buy(x.bob));
    await mined(x.asset.blockPayment(x.alice, true));
    const due = await x.d.withdrawableDividendOf(x.alice);
    await boundary();
    await k.tick();
    expect(await x.d.withdrawableDividendOf(x.bob)).to.equal(0);
    expect(await x.d.withdrawableDividendOf(x.alice)).to.equal(due);
    await mined(x.asset.blockPayment(x.alice, false));
    await k.tick();
    expect(await x.d.withdrawnDividends(x.alice)).to.equal(due);
    expect((await checkTotals(x, k)).owed).to.equal('0');
  });
  it('reconciles a timeout AFTER mining across restart without sending twice', async () => {
    let sends = 0;
    const faulty = wrap(async (m, p, send) => {
      if (m === 'eth_sendRawTransaction') {
        sends++;
        await send();
        throw Error('lost response');
      }
      return send();
    });
    const { x, k, restart } = await setup(native, { rpcs: [faulty] });
    await mined(x.buy(x.alice));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('lost response');
    const id = k.status().pending.hash;
    expect(await x.d.withdrawableDividendOf(x.alice)).to.equal(0);
    const k2 = restart();
    await k2.tick();
    expect(receipts(k2)[0].hash).to.equal(id);
    expect(receipts(k2)[0].rows[0].balanceVerified).to.equal(true);
    expect(sends).to.equal(1);
    expect(k2.status().pending).to.equal(null);
    await checkTotals(x, k2);
  });
  it('rechecks nonce, receipt and liability then replays the same bytes on a dropped send', async () => {
    const sent = [];
    const rpc = wrap(async (m, p, send) => {
      if (m === 'eth_sendRawTransaction') {
        sent.push(p[0]);
        if (sent.length === 1) throw Error('before send');
      }
      return send();
    });
    const { x, k, restart } = await setup(native, { rpcs: [rpc] });
    await mined(x.buy(x.alice));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('before send');
    const k2 = restart();
    await k2.tick();
    expect(sent).to.have.length(2);
    expect(sent[0]).to.equal(sent[1]);
    expect(k2.history().some((v) => v.kind === 'unknown' && !v.visible && v.current[0] !== '0')).to.equal(
      true,
    );
    expect(await x.d.withdrawableDividendOf(x.alice)).to.equal(0);
  });
  it('keeps a visible pending transaction across restart until mined', async () => {
    const { x, k, restart } = await setup();
    await mined(x.buy(x.alice));
    await boundary();
    await raw.send('evm_setAutomine', [false]);
    try {
      await k.tick();
      const hash = k.status().pending.hash;
      const k2 = restart();
      await k2.tick();
      expect(receipts(k2)).to.be.empty;
      await raw.send('evm_mine');
      await k2.tick();
      expect(receipts(k2)[0].hash).to.equal(hash);
      expect(k2.history().filter((x) => x.kind === 'prepared')).to.have.length(1);
    } finally {
      await raw.send('evm_setAutomine', [true]);
    }
  });
  it('pays overdue on boot, records missed hours, rejects wrong-chain RPC and fails over', async () => {
    const wrong = wrap((m, p, send) => (m === 'eth_chainId' ? '0x2105' : send()));
    const broken = wrap((m, p, send) => {
      if (m === 'eth_getLogs') throw Error('unavailable');
      return send();
    });
    const { x, restart, alerts } = await setup();
    await mined(x.buy(x.alice));
    await mined(x.buy(x.bob));
    await mined(x.d.connect(x.alice).withdrawDividends());
    const t = (await next()) + 3600 + 173;
    await timeAt(t);
    const k2 = restart({ rpcs: [wrong, broken, raw] });
    await k2.tick();
    expect(receipts(k2)[0].time).to.equal(t + 1);
    expect(k2.status().cutoff.missed).to.equal(1);
    expect(alerts.join(' ')).to.include('not local').and.include('eth_getLogs').and.include('missed UTC');
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
  it('retains a due queue through insufficient gas and pays immediately on refill', async () => {
    const { x, k, signer, restart } = await setup();
    await mined(x.buy(x.alice));
    await boundary();
    await raw.send('hardhat_setBalance', [signer.address, '0x0']);
    await expect(k.tick()).to.be.rejectedWith('insufficient executor gas');
    expect(k.status().queue).to.deep.equal([x.alice.address]);
    await raw.send('hardhat_setBalance', [signer.address, e.toQuantity(unit('1'))]);
    const k2 = restart();
    await k2.tick();
    expect(receipts(k2)[0].rows[0].balanceVerified).to.equal(true);
  });
  it('pays 162 distinct beneficiaries over 11 batches despite a restart mid-pass', async () => {
    let count = 0;
    const fault = wrap(async (m, p, send) => {
      const result = await send();
      if (m === 'eth_sendRawTransaction' && ++count === 4) throw Error('process lost response');
      return result;
    });
    const { x, k, restart } = await setup(native, { rpcs: [fault] });
    await mined(x.buy(x.alice, unit('0.4')));
    const holders = Array.from({ length: 160 }, (_, i) => e.getAddress(e.toBeHex(0x90000 + i, 20)));
    for (const h of holders) await mined(x.t.connect(x.alice).transfer(h, min));
    await mined(x.buy(x.bob));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('process lost response');
    const k2 = restart();
    await k2.tick();
    const batches = receipts(k2),
      rows = batches.flatMap((b) => b.rows);
    expect(batches).to.have.length(11);
    expect(rows).to.have.length(162);
    expect(new Set(rows.map((x) => x.holder)).size).to.equal(162);
    expect(rows.every((x) => x.balanceVerified && x.remaining === '0' && x.result === 'paid')).to.equal(true);
    const a = await checkTotals(x, k2);
    expect(a.owed).to.equal('0');
    expect(total(rows.map((x) => x.amount))).to.equal(BigInt(a.paid));
    console.log(
      '    local batches',
      batches.length,
      'total gas',
      String(total(batches.map((b) => b.gasUsed))),
      'max gas',
      Math.max(...batches.map((b) => Number(b.gasUsed))),
      'simulated inclusion seconds',
      batches.at(-1).time - batches[0].scheduled,
    );
    if (process.env.SAVE_LOCAL_EVIDENCE === '1')
      fs.writeFileSync(
        'evidence/batches.json',
        JSON.stringify({ chainId: 31337, batches, accounting: a }, null, 2) + '\n',
      );
  });
});

describe('Executor isolation and canonical outcomes', function () {
  afterEach(() => {
    for (const close of clean) close();
    clean = [];
  });
  it('identifies a different confirmed transaction using the reserved nonce, then rereads and pays', async () => {
    let drop = true;
    const rpc = wrap(async (m, p, send) => {
      if (m === 'eth_sendRawTransaction' && drop) {
        drop = false;
        throw Error('crash before submit');
      }
      return send();
    });
    const { x, k, signer, restart, alerts } = await setup(native, { rpcs: [rpc] });
    await mined(x.buy(x.alice));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('crash before submit');
    const original = k.status().pending;
    const unrelated = await mined(
      signer.connect(e.provider).sendTransaction({ to: x.bob.address, value: 0n }),
    );
    const k2 = restart();
    await k2.tick();
    const reconciled = k2.history().find((v) => v.kind === 'nonce-consumed');
    expect(reconciled.observed).to.equal(unrelated.hash);
    expect(reconciled.expected).to.equal(original.hash);
    expect(alerts.join(' ')).to.include('different transaction');
    expect(receipts(k2)[0].nonce).to.equal(original.nonce + 1);
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
  it('does not trust a missing receipt when the transaction is visible or its nonce is consumed', async () => {
    let sends = 0;
    const missing = wrap(async (m, p, send) => {
      if (m === 'eth_sendRawTransaction') sends++;
      if (m === 'eth_getTransactionReceipt') return null;
      return send();
    });
    const { x, k, restart } = await setup(native, { rpcs: [missing] });
    await mined(x.buy(x.alice));
    await boundary();
    await k.tick();
    await k.tick();
    expect(k.status().pending).not.to.equal(null);
    expect(receipts(k)).to.be.empty;
    const k2 = restart({ rpcs: [missing, raw] });
    await k2.tick();
    expect(sends).to.equal(1);
    expect(receipts(k2)).to.have.length(1);
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
  it('survives same-block independent triggers from a holder and two keepers', async () => {
    const { x } = await setup(stable);
    await mined(x.buy(x.alice));
    const due = await x.d.withdrawableDividendOf(x.alice),
      before = await x.balance(x.alice.address);
    await raw.send('evm_setAutomine', [false]);
    try {
      const calls = await Promise.all([
        x.pay([x.alice.address], x.bob),
        x.d.connect(x.alice).withdrawDividends({ gasLimit: 800000 }),
        x.pay([x.alice.address], x.other),
      ]);
      await raw.send('evm_mine');
      const rs = await Promise.all(calls.map((tx) => tx.wait()));
      expect(new Set(rs.map((r) => r.blockNumber)).size).to.equal(1);
      expect(rs.flatMap((r) => logs(r, x.d, 'DividendPaid'))).to.have.length(1);
      expect((await x.balance(x.alice.address)) - before).to.equal(due);
      expect(await x.d.withdrawnDividends(x.alice)).to.equal(due);
    } finally {
      await raw.send('evm_setAutomine', [true]);
    }
  });
  it('rechecks old recipients after a failed audit read, without repeating a successful payout', async () => {
    let fault = false;
    const intermittent = wrap(async (m, p, send) => {
      const result = await send();
      if (m === 'eth_sendRawTransaction') fault = true;
      if (fault && m === 'eth_call' && p[0].data === e.id('totalDividendsAllocated()').slice(0, 10))
        throw Error('audit offline');
      return result;
    });
    const { x, k, restart } = await setup(native, { rpcs: [intermittent] });
    await mined(x.buy(x.alice));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('audit offline');
    expect(k.status().needsAudit).to.equal(true);
    const k2 = restart({ rpcs: [raw] });
    await k2.tick();
    expect(k2.status().needsAudit).to.equal(false);
    expect(receipts(k2)).to.have.length(1);
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
});

describe('USDC runtime with local-only issuer state', function () {
  afterEach(() => {
    for (const close of clean) close();
    clean = [];
  });
  it('records a blocked transfer without paying, then confirms receipt after the restriction is lifted', async () => {
    const { x, k } = await setup(usdc);
    await mined(x.buy(x.alice));
    await mined(x.buy(x.bob));
    await mined(x.asset.blacklist(x.alice.address));
    const due = await x.d.withdrawableDividendOf(x.alice);
    await boundary();
    await k.tick();
    expect(receipts(k)[0].rows.map((r) => r.result)).to.deep.equal(['owed', 'paid']);
    expect(BigInt((await checkTotals(x, k)).owed)).to.equal(due);
    await mined(x.asset.unBlacklist(x.alice.address));
    await k.tick();
    const paid = receipts(k)[1];
    const r = await e.provider.getTransactionReceipt(paid.hash);
    const transfers = logs(r, x.asset, 'Transfer').filter((l) => l.to === x.alice.address);
    expect(transfers).to.have.length(1);
    expect(transfers[0].amount).to.equal(due);
    expect(paid.rows[0].balanceVerified).to.equal(true);
    expect((await checkTotals(x, k)).owed).to.equal('0');
  });
});

describe('Transport recovery and split verification', function () {
  afterEach(() => {
    for (const close of clean) close();
    clean = [];
  });
  it('rotates a failed broadcast route only after checking receipt, mempool, nonce and entitlement', async () => {
    let primary = 0,
      backup = 0,
      attempt;
    const unavailable = wrap((m, p, send) => {
      if (m === 'eth_sendRawTransaction') {
        primary++;
        attempt = p[0];
        throw Error('transport down');
      }
      return send();
    });
    const fallback = wrap((m, p, send) => {
      if (m === 'eth_sendRawTransaction') {
        backup++;
        expect(p[0]).to.equal(attempt);
      }
      return send();
    });
    const { x, k, restart } = await setup(native, { rpcs: [unavailable, fallback] });
    await mined(x.buy(x.alice));
    await boundary();
    await expect(k.tick()).to.be.rejectedWith('transport down');
    expect(backup).to.equal(0);
    const k2 = restart();
    await k2.tick();
    expect([primary, backup]).to.deep.equal([1, 1]);
    expect(k2.history().filter((r) => r.kind === 'unknown')).to.have.length(1);
    expect((await checkTotals(x, k2)).owed).to.equal('0');
  });
  it('reconciles gross swap fees, zero-share redirects, escrow releases and exit payment', async () => {
    const { x, k } = await setup(usdc);
    await mined(x.buy(x.alice, 1000n));
    await mined(x.buy(x.alice));
    await mined(x.buy(x.bob));
    await mined(x.sell(x.bob, await x.t.balanceOf(x.bob)));
    await mined(x.d.connect(x.alice).withdrawDividends());
    await boundary();
    await k.tick();
    const a = await checkTotals(x, k),
      f = a.flow;
    expect(BigInt(f.redirected)).to.be.greaterThan(0);
    expect(BigInt(f.gross)).to.equal(total([f.protocol, f.redirected, a.paid, a.owed, a.residue]));
    expect(f.dividend).to.equal(f.credited).and.equal(f.released);
    expect(f.paidEvents).to.equal(a.paid);
    expect(a.owed).to.equal('0');
  });
});

describe('Native payment evidence', function () {
  afterEach(() => {
    for (const close of clean) close();
    clean = [];
  });
  it('separates voluntary funding from swap earnings and sends only native ETH', async () => {
    const { x, k } = await setup();
    await mined(x.buy(x.alice));
    const weth = new e.Contract(
      await x.d.wrappedNative(),
      [
        'function deposit() payable',
        'function approve(address,uint256) returns(bool)',
        'function balanceOf(address) view returns(uint256)',
      ],
      x.bob,
    );
    const extra = unit('0.001');
    await mined(weth.deposit({ value: extra }));
    await mined(weth.approve(x.d.target, extra));
    await mined(x.d.connect(x.bob).depositDividends(extra));
    const owed = await x.d.withdrawableDividendOf(x.alice),
      before = await x.balance(x.alice.address);
    await boundary();
    await k.tick();
    const a = observations(k).at(-1).accounting;
    expect(BigInt(a.flow.deposits)).to.equal(extra);
    expect(BigInt(a.allocated)).to.equal(BigInt(a.fees) + extra);
    expect(BigInt(a.paid) + BigInt(a.residue)).to.equal(BigInt(a.allocated));
    expect((await x.balance(x.alice.address)) - before).to.equal(owed);
    expect(await weth.balanceOf(x.alice)).to.equal(0);
  });
});
