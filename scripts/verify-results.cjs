// Offline consistency checks for the exported Hardhat receipts.
const fs = require('node:fs');
const assert = require('node:assert/strict');

function read(name) {
  const d = JSON.parse(fs.readFileSync('evidence/' + name + '.json'));
  assert.equal(d.chainId, 31337);
  return d;
}
const hashes = new Set();

function checkMoney(a) {
  const f = a.flow;
  assert.equal(BigInt(f.gross), BigInt(f.protocol) + BigInt(f.redirected) + BigInt(f.dividend));
  assert.equal(f.dividend, f.credited);
  assert.equal(f.credited, a.fees);
  assert.equal(BigInt(f.released) + BigInt(a.escrow), BigInt(a.fees));
  assert.equal(BigInt(a.fees) + BigInt(f.deposits), BigInt(a.allocated));
  assert.equal(a.paid, f.paidEvents);
  assert.equal(BigInt(a.allocated), BigInt(a.paid) + BigInt(a.owed) + BigInt(a.residue));
  assert.equal(BigInt(a.required), BigInt(a.owed) + BigInt(a.residue));
  assert.equal(a.required, a.available);
}

function checkPayment(p) {
  assert.match(p.hash, /^0x[a-f0-9]{64}$/);
  assert(!hashes.has(p.hash));
  hashes.add(p.hash);
  assert.equal(p.status, 1);
  let paid = 0n;
  for (const r of p.rows) {
    assert.equal(r.result, 'paid');
    assert.equal(r.remaining, '0');
    assert.equal(r.receiverBlockDelta, r.amount);
    assert.equal(r.expected, r.amount);
    assert.equal(r.balanceVerified, true);
    assert(BigInt(r.amount) > 0n);
    paid += BigInt(r.amount);
  }
  return paid;
}
for (const label of ['native', 'usdc', 'stable']) {
  const d = read('cycles-' + label);
  assert.equal(d.cycles.length, 3);
  const first = d.cycles[0].payment.scheduled;
  let paid = 0n,
    fees = 0n;
  for (const [i, c] of d.cycles.entries()) {
    const p = c.payment;
    assert.equal(p.scheduled, first + i * 3600);
    assert.equal(p.scheduled % 3600, 0);
    assert.equal(c.feeTime, p.scheduled - 1);
    assert(p.time >= p.scheduled && p.time - p.scheduled < 3600);
    assert(c.feeBlock < p.block);
    assert.notEqual(c.executor, p.rows[0].receiver);
    const amount = checkPayment(p);
    assert.equal(BigInt(c.after) - BigInt(c.before), amount);
    assert.equal(BigInt(c.trackerPaid), amount);
    assert.equal(BigInt(c.accruedBefore) - BigInt(c.paidBefore), amount);
    assert.equal(c.escrowRelease, c.creator);
    if (label === 'native') {
      assert.equal(p.asset, '0x' + '0'.repeat(40));
      assert.equal(c.holderWeth, '0');
      assert.equal(BigInt(c.unwrappedWei), amount);
    }
    assert.equal(BigInt(c.gross), BigInt(c.creator) + BigInt(c.protocol));
    paid += amount;
    fees += BigInt(c.creator);
    checkMoney(c.accounting);
    assert.equal(BigInt(c.accounting.paid), paid);
    assert.equal(BigInt(c.accounting.fees), fees);
    assert.equal(c.accounting.owed, '0');
  }
  const unit = label === 'native' ? 'wei' : 'base units';
  const name = { native: 'ETH', usdc: 'USDC fixture', stable: 'ERC20 test double' }[label];
  console.log(`${name} | 3 hourly runs | ${paid} ${unit} paid | ${fees - paid} ${unit} retained`);
}
const d = read('batches');
checkMoney(d.accounting);
assert.equal(d.batches.length, 11);
assert.equal(
  d.batches.reduce((a, p) => a + checkPayment(p), 0n),
  BigInt(d.accounting.paid),
);
const rows = d.batches.flatMap((p) => p.rows);
assert.equal(rows.length, 162);
assert.equal(new Set(rows.map((r) => r.holder)).size, 162);
const r = read('process-recovery');
assert.equal(r.signal, 'SIGKILL');
assert.equal(r.sends, 1);
assert.equal(r.paid, r.receiverDelta);
checkMoney(r.recovered.observation.accounting);
assert.equal(r.paid, r.recovered.observation.accounting.paid);
console.log('Batch test | 162 recipients | 11 confirmed transactions');
console.log('Restart test | 1 broadcast | confirmed receiver balance');
