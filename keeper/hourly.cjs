// Local v5 runner. Requires the suite to bind PonziClaimHelper at deployment.
const { DatabaseSync } = require('node:sqlite');
const {
  Interface,
  Transaction,
  ZeroAddress,
  toQuantity: hex,
  keccak256,
  getAddress,
  zeroPadValue,
} = require('ethers');
const { contracts } = require('../cache/suite/ponzi.json');
const dividend = new Interface(contracts.TaxDividend.abi);
const helper = new Interface(contracts.PonziClaimHelper.abi);
const hookABI = new Interface(contracts.TaxLaunchHook.abi);
const factoryABI = new Interface(contracts.TaxRWAERC20LaunchpadFactory.abi);
const escrowABI = new Interface(contracts.FeeEscrow.abi);
const tokenABI = new Interface(contracts.TaxLaunchToken.abi);
const assetABI = new Interface(['function balanceOf(address) view returns (uint256)']);
const str = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const sum = (xs) => xs.reduce((a, b) => a + BigInt(b), 0n);
const unique = (xs) => [...new Set(xs)];
const hour = (t) => Math.floor(t / 3600) * 3600;
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const addr = (x) => getAddress(x);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const batchLimit = (n) => 300000n + BigInt(n) * 540000n;
const parse = (receipt, address, iface, name) =>
  receipt.logs
    .filter((l) => same(l.address, address))
    .map((l) => iface.parseLog(l))
    .filter((v) => v?.name === name)
    .map((v) => v.args);

// Only unprivileged reads can fail over. Broadcast is never implicitly retried.

async function bounded(fn, ms) {
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('RPC deadline')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class Hourly {
  constructor({
    rpcs,
    signer,
    file,
    token,
    tracker,
    executor,
    launchBlock,
    launchHash,
    batch = 16,
    page = 1500,
    timeout = 8000,
    alert = console.error,
  }) {
    check(
      batch >= 1 && batch <= 16 && Number.isInteger(batch) && Number.isInteger(page) && page > 0,
      'invalid page or batch size',
    );
    check(rpcs.length && launchHash && Number.isSafeInteger(launchBlock), 'missing RPC or launch block');
    this.token = addr(token);
    this.tracker = addr(tracker);
    this.helper = addr(executor);
    Object.assign(this, { rpcs, signer, launchBlock, launchHash, batch, page, timeout, alert });
    this.id = [31337, this.token, this.tracker, this.helper, launchHash, signer.address].join('/');
    this.db = new DatabaseSync(file);
    this.db.exec(
      `PRAGMA synchronous = FULL;
       PRAGMA busy_timeout = 1000;
       CREATE TABLE IF NOT EXISTS state (
         id TEXT PRIMARY KEY,
         rev INTEGER,
         data TEXT
       );
       CREATE TABLE IF NOT EXISTS history (
         seq INTEGER PRIMARY KEY,
         id TEXT,
         data TEXT
       );`,
    );
  }

  close() {
    this.db.close();
  }

  history() {
    return this.db
      .prepare('SELECT data FROM history WHERE id=? ORDER BY seq')
      .all(this.id)
      .map((r) => JSON.parse(r.data));
  }

  load() {
    return this.db.prepare('SELECT * FROM state WHERE id=?').get(this.id);
  }

  status() {
    const row = this.load();
    return row ? JSON.parse(row.data) : null;
  }

  save(record) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db
        .prepare('UPDATE state SET data=?,rev=rev+1 WHERE id=? AND rev=?')
        .run(str(this.state), this.id, this.rev);
      check(result.changes === 1, 'competing process, reload state');
      if (record) this.db.prepare('INSERT INTO history(id,data) VALUES (?,?)').run(this.id, str(record));
      this.db.exec('COMMIT');
      this.rev++;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async request(rpc, method, params) {
    return bounded(() => rpc.send(method, params), this.timeout);
  }

  async selectRpc() {
    const routes = [];
    for (const rpc of this.rpcs) {
      try {
        check(BigInt(await this.request(rpc, 'eth_chainId', [])) === 31337n, 'not local');
        const block = await this.request(rpc, 'eth_getBlockByNumber', [hex(this.launchBlock), false]);
        check(block?.hash === this.launchHash, 'anchor mismatch');
        const head = await this.request(rpc, 'eth_getBlockByNumber', ['latest', false]);
        routes.push({ rpc, block, head });
      } catch (e) {
        this.alert('RPC rejected: ' + e.message);
      }
    }
    routes.sort((a, b) => Number(b.head.number) - Number(a.head.number));
    check(routes.length, 'no matching RPC');
    const [best] = routes;
    const age = Math.floor(Date.now() / 1000) - Number(best.head.timestamp);
    if (age > 60) this.alert('RPC head age seconds ' + age);
    this.active = routes.filter((x) => x.head.hash === best.head.hash).map((x) => x.rpc);
    return best;
  }

  async read(method, ...params) {
    let err;
    for (const rpc of this.active)
      try {
        const result = await this.request(rpc, method, params);
        if (result !== null || rpc === this.active.at(-1)) return result;
      } catch (e) {
        err = e;
        this.alert('read failure: ' + method);
      }
    throw err;
  }

  async block(n) {
    return this.read('eth_getBlockByNumber', n === 'latest' ? n : hex(n), false);
  }

  async call(to, abi, fn, args = [], n = 'latest') {
    const out = await this.read(
      'eth_call',
      { to, data: abi.encodeFunctionData(fn, args) },
      n === 'latest' ? n : hex(n),
    );
    return abi.decodeFunctionResult(fn, out)[0];
  }

  readTracker(fn, args = [], n) {
    return this.call(this.tracker, dividend, fn, args, n);
  }

  due(h, n) {
    return this.readTracker('withdrawableDividendOf', [h], n);
  }

  async balance(who, n) {
    if (this.asset === ZeroAddress) return BigInt(await this.read('eth_getBalance', who, hex(n)));
    return this.call(this.asset, assetABI, 'balanceOf', [who], n);
  }

  async initialize(block) {
    this.asset = await this.readTracker('quoteToken');
    check(
      (await this.readTracker('taxToken')) === this.token &&
        (await this.readTracker('claimHelper')) === this.helper &&
        (await this.call(this.token, tokenABI, 'dividend')) === this.tracker &&
        (await this.call(this.helper, helper, 'MAX_PAYMENTS')) === 16n,
      'suite mismatch',
    );
    const initial = {
      anchor: this.launchHash,
      scan: this.launchBlock - 1,
      holders: [],
      retry: [],
      queue: [],
      next: hour(Number(block.timestamp)) + 3600,
      pending: null,
      cutoff: null,
      last: null,
    };
    this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,0,?)').run(this.id, str(initial));
    const row = this.load();
    this.state = JSON.parse(row.data);
    this.rev = row.rev;
    if (this.state.scan >= this.launchBlock)
      check((await this.block(this.state.scan))?.hash === this.state.anchor, 'index reorg or stale RPC');
    if (this.state.last)
      check(
        (await this.block(this.state.last.number))?.hash === this.state.last.hash,
        'receipt reorg or stale RPC',
      );
  }

  async discover(head) {
    const state = this.state,
      n = Number(head.number);
    for (let start = state.scan + 1; start <= n; start += this.page) {
      const end = Math.min(start + this.page - 1, n);
      const logs = await this.read('eth_getLogs', {
        address: this.tracker,
        topics: [dividend.getEvent('DividendShareChanged').topicHash],
        fromBlock: hex(start),
        toBlock: hex(end),
      });
      state.holders = unique([...state.holders, ...logs.map((l) => dividend.parseLog(l).args.holder)]);
    }
    check((await this.block(n))?.hash === head.hash, 'unstable head');
    state.scan = n;
    state.anchor = head.hash;
  }

  // Post-payment cross-check. Keep fee history independent of the payment cursor.
  async reconcileFees(n) {
    const state = this.state,
      hook = await this.readTracker('hook'),
      escrow = await this.readTracker('feeEscrow');
    const owner = await this.readTracker('owner');
    const { poolId } = await this.call(owner, factoryABI, 'creatorRights', [this.token]);
    const flow = state.flow || {
      gross: '0',
      protocol: '0',
      redirected: '0',
      dividend: '0',
      credited: '0',
      released: '0',
      paidEvents: '0',
      deposits: '0',
    };
    const add = (key, value) => {
      flow[key] = String(BigInt(flow[key]) + value);
    };
    const fields = {
      Trade: 'gross',
      ProtocolFeeCredited: 'protocol',
      DividendTaxRedirected: 'redirected',
      DividendTaxCredited: 'dividend',
      Credited: 'credited',
      Claimed: 'released',
      DividendPaid: 'paidEvents',
      VoluntaryDividendDeposited: 'deposits',
    };
    for (let start = (state.flowBlock ?? this.launchBlock - 1) + 1; start <= n; start += this.page) {
      const span = { fromBlock: hex(start), toBlock: hex(Math.min(start + this.page - 1, n)) };
      for (const [address, abi, names, index] of [
        [
          hook,
          hookABI,
          ['Trade', 'ProtocolFeeCredited', 'DividendTaxRedirected', 'DividendTaxCredited'],
          poolId,
        ],
        [escrow, escrowABI, ['Credited', 'Claimed'], zeroPadValue(this.tracker, 32)],
        [this.tracker, dividend, ['DividendPaid', 'VoluntaryDividendDeposited'], null],
      ]) {
        const logs = await this.read('eth_getLogs', {
          ...span,
          address,
          topics: [names.map((name) => abi.getEvent(name).topicHash), index],
        });
        for (const log of logs) {
          const { name, args } = abi.parseLog(log);
          if (abi === escrowABI && args.currency !== this.asset) continue;
          if (name === 'DividendTaxCredited') check(args.dividend === this.tracker, 'wrong tracker');
          add(fields[name], name === 'Trade' ? args.quoteFeeAmount : args.amount);
        }
      }
    }
    check(
      BigInt(flow.gross) === sum([flow.protocol, flow.redirected, flow.dividend]),
      'gross fees inconsistent',
    );
    check(flow.credited === flow.dividend, 'escrow credit mismatch');
    return flow;
  }

  async audit(n) {
    const state = this.state;
    let owed = 0n,
      shares = 0n,
      withdrawn = 0n;
    for (const h of state.holders) {
      const [due, paid, share] = await Promise.all([
        this.due(h, n),
        this.readTracker('withdrawnDividends', [h], n),
        this.readTracker('userInfo', [h], n),
      ]);
      owed += due;
      withdrawn += paid;
      shares += share;
    }
    const [allocated, fees, paid, available, required, eligible, escrow] = await Promise.all(
      [
        'totalDividendsAllocated',
        'totalDividendFeesAccrued',
        'totalDividendsWithdrawn',
        'availableRewardBacking',
        'requiredRewardBacking',
        'totalShares',
        'pendingDividendFunding',
      ].map((fn) => this.readTracker(fn, [], n)),
    );
    check(shares === eligible && withdrawn === paid, 'incomplete share history');
    const residue = allocated - paid - owed;
    check(residue >= 0n && required === owed + residue && fees <= allocated, 'liabilities inconsistent');
    if (available < required) this.alert('backing deficit ' + (required - available));
    const flow = await this.reconcileFees(n);
    check(
      fees + BigInt(flow.deposits) === allocated &&
        BigInt(flow.dividend) === fees &&
        BigInt(flow.paidEvents) === paid &&
        BigInt(flow.released) + escrow === fees,
      'money path mismatch',
    );
    check((await this.block(n)).hash === state.anchor, 'audit block changed');
    state.flow = flow;
    state.flowBlock = n;
    return {
      block: n,
      flow,
      fees,
      allocated,
      paid,
      owed,
      residue,
      available,
      escrow,
      required,
      holders: state.holders.length,
    };
  }

  async schedule(head) {
    const state = this.state,
      now = Number(head.timestamp),
      scheduled = hour(now);
    if (state.next > now) return;
    await this.discover(head);
    const missed = (scheduled - state.next) / 3600;
    if (now > scheduled + 30) this.alert('late start seconds ' + (now - scheduled));
    if (missed) this.alert('missed UTC boundaries: ' + missed);
    state.queue = unique([...state.queue, ...state.holders, ...state.retry]);
    state.retry = [];
    state.cutoff = { scheduled, oldestDue: state.next, missed, block: state.scan, started: now };
    state.next = scheduled + 3600;
    state.needsAudit = true;
    this.save({ kind: 'due', ...state.cutoff, holders: state.holders.length });
  }

  async prepareBatch(group) {
    const state = this.state,
      from = this.signer.address;
    const balances = [];
    for (const h of group) {
      const due = await this.due(h);
      if (due > 0n)
        balances.push({
          holder: h,
          due: due.toString(),
          receiver: await this.readTracker('receiverOf', [h]),
        });
    }
    if (!balances.length) {
      state.queue.splice(0, group.length);
      this.save({ kind: 'no-liability', group });
      return;
    }
    const block = await this.block('latest');
    const nonce = Number(await this.read('eth_getTransactionCount', from, 'pending'));
    check(
      nonce === Number(await this.read('eth_getTransactionCount', from, 'latest')),
      'dedicated executor nonce busy',
    );
    const tip = 1000000000n,
      cap = BigInt(block.baseFeePerGas) * 2n + tip,
      gas = batchLimit(balances.length);
    check(
      BigInt(await this.read('eth_getBalance', from, 'latest')) >= gas * cap,
      'insufficient executor gas',
    );
    const tx = {
      chainId: 31337,
      type: 2,
      nonce,
      to: this.helper,
      gasLimit: gas,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: cap,
      value: 0,
      data: helper.encodeFunctionData('pay', [this.token, balances.map((x) => x.holder)]),
    };
    const raw = await this.signer.signTransaction(tx),
      hash = keccak256(raw);
    state.pending = {
      hash,
      nonce,
      raw,
      balances,
      group,
      start: Number(block.number),
      time: Number(block.timestamp),
    };
    this.save({ kind: 'prepared', nonce, hash, balances });
    await this.broadcast();
  }

  async broadcast() {
    const p = this.state.pending,
      tx = Transaction.from(p.raw);
    check(
      tx.hash === p.hash &&
        tx.chainId === 31337n &&
        tx.to === this.helper &&
        tx.from === this.signer.address &&
        tx.value === 0n &&
        tx.nonce === p.nonce &&
        tx.data === helper.encodeFunctionData('pay', [this.token, p.balances.map((x) => x.holder)]),
      'journal transaction mismatch',
    );
    const attempt = p.attempts || 0;
    p.attempts = attempt + 1;
    // Rotate only after reconciliation of the previous attempt, including on restart.
    const route = attempt % this.active.length;
    this.save({ kind: 'broadcast-intent', hash: p.hash, route, attempt: p.attempts });
    const hash = await this.request(this.active[route], 'eth_sendRawTransaction', [p.raw]);
    check(hash === p.hash, 'unexpected broadcast hash');
  }

  // If another transaction consumed our nonce, positively identify it before
  // releasing the journal. Never replace a transaction on a missing receipt alone.
  async reconcileReplacement(p) {
    const head = await this.block('latest');
    let low = p.start,
      high = Number(head.number);
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const count = Number(await this.read('eth_getTransactionCount', this.signer.address, hex(mid)));
      if (count > p.nonce) high = mid;
      else low = mid + 1;
    }
    const b = await this.read('eth_getBlockByNumber', hex(low), true);
    const other = b.transactions.find(
      (t) => same(t.from, this.signer.address) && Number(t.nonce) === p.nonce,
    );
    if (!other || other.hash === p.hash) return false;
    const receipt = await this.read('eth_getTransactionReceipt', other.hash);
    if (
      !receipt ||
      receipt.blockHash !== b.hash ||
      receipt.transactionHash !== other.hash ||
      (await this.block(low)).hash !== b.hash
    )
      return false;
    this.state.pending = null;
    this.state.last = { number: low, hash: b.hash };
    this.save({
      kind: 'nonce-consumed',
      expected: p.hash,
      observed: other.hash,
      nonce: p.nonce,
      status: Number(receipt.status),
      block: low,
    });
    this.alert('different transaction consumed executor nonce ' + p.nonce);
    // The original queue remains intact. Each liability is read again before signing.
    return true;
  }

  async reconcile(allowReplay) {
    const state = this.state,
      p = state.pending;
    const r = await this.read('eth_getTransactionReceipt', p.hash);
    if (!r) {
      const tx = await this.read('eth_getTransactionByHash', p.hash);
      const nonce = Number(await this.read('eth_getTransactionCount', this.signer.address, 'latest'));
      const pendingNonce = Number(await this.read('eth_getTransactionCount', this.signer.address, 'pending'));
      const current = await Promise.all(p.balances.map((b) => this.due(b.holder)));
      this.save({ kind: 'unknown', hash: p.hash, nonce, pendingNonce, visible: !!tx, current });
      if (nonce > p.nonce && (await this.reconcileReplacement(p))) return true;
      if (tx || !allowReplay || nonce !== p.nonce || pendingNonce !== nonce) {
        this.alert('unresolved broadcast ' + p.hash);
        return false;
      }
      // Transaction absent and nonce still free. Replay only identical signed bytes.
      // Even if another RPC already has it, there can be only one execution.
      await this.broadcast();
      return this.reconcile(false);
    }
    const n = Number(r.blockNumber),
      block = await this.block(n);
    check(
      r.transactionHash === p.hash &&
        block.hash === r.blockHash &&
        same(r.to, this.helper) &&
        same(r.from, this.signer.address),
      'unconfirmed or mismatched receipt',
    );
    const success = Number(r.status) === 1;
    const paid = parse(r, this.tracker, dividend, 'DividendPaid');
    const attempts = parse(r, this.helper, helper, 'Attempt');
    const rows = [];
    if (success) check(attempts.length === p.balances.length, 'missing per-holder outcome');
    for (const [i, b] of p.balances.entries()) {
      const events = paid.filter((x) => x.holder === b.holder);
      if (success)
        check(
          attempts[i].token === this.token &&
            attempts[i].holder === b.holder &&
            Number(attempts[i].success) === events.length,
          'payment evidence mismatch',
        );
      const event = events[0],
        remaining = await this.due(b.holder, n);
      if (event) check(event.taxToken === this.token && event.amount > 0n, 'unexpected payment');
      const receiver = event?.receiver || b.receiver;
      if (event && receiver !== b.receiver) this.alert('receiver changed ' + b.holder);
      const row = {
        holder: b.holder,
        receiver,
        expected: b.due,
        amount: event?.amount || 0n,
        remaining,
        result: event ? 'paid' : remaining ? 'owed' : 'cleared elsewhere',
      };
      if (remaining) state.retry.push(b.holder);
      rows.push(row);
    }
    check(paid.length === rows.filter((x) => x.amount > 0n).length, 'other payment');
    for (const receiver of unique(rows.filter((x) => x.amount > 0n).map((x) => x.receiver))) {
      const change = (await this.balance(receiver, n)) - (await this.balance(receiver, n - 1));
      const matching = rows.filter((x) => x.receiver === receiver && x.amount > 0n);
      const matches = change === sum(matching.map((x) => x.amount));
      for (const row of matching)
        Object.assign(row, { receiverBlockDelta: change, balanceVerified: matches });
      if (!matches) this.alert('inspect other balance changes ' + receiver);
    }
    state.last = { number: n, hash: block.hash };
    state.pending = null;
    state.needsAudit = true;
    state.queue.splice(0, p.group.length);
    this.save({
      kind: 'receipt',
      scheduled: state.cutoff.scheduled,
      hash: p.hash,
      nonce: p.nonce,
      block: n,
      blockHash: block.hash,
      time: Number(block.timestamp),
      status: Number(r.status),
      gasUsed: BigInt(r.gasUsed),
      asset: this.asset,
      rows,
    });
    if (!success || rows.some((x) => x.remaining)) this.alert('retry required ' + p.hash);
    return true;
  }

  async tick() {
    check(!this.running, 'already running');
    this.running = true;
    try {
      const { block } = await this.selectRpc();
      await this.initialize(block);
      if (this.state.pending && !(await this.reconcile(true))) return this.status();
      const state = this.state;
      await this.schedule(await this.block('latest'));
      if (state.retry.length) {
        state.queue = unique([...state.queue, ...state.retry]);
        state.retry = [];
        this.save();
      }

      while (state.queue.length) {
        await this.prepareBatch(state.queue.slice(0, this.batch));
        if (state.pending && !(await this.reconcile(false))) return this.status();
        // A slow pass must not defer another due boundary until the next restart.
        await this.schedule(await this.block('latest'));
      }
      if (state.needsAudit) {
        const head = await this.block('latest');
        await this.discover(head);
        const accounting = await this.audit(Number(head.number));
        state.needsAudit = false;
        this.save({
          kind: 'observation',
          time: Number(head.timestamp),
          scheduled: state.cutoff.scheduled,
          retry: state.retry,
          accounting,
        });
      }
      return this.status();
    } catch (err) {
      this.alert(err.message);
      throw err;
    } finally {
      this.running = false;
    }
  }
}

async function run(worker, signal) {
  const { setTimeout: sleep } = require('node:timers/promises');
  while (!signal.aborted) {
    try {
      await worker.tick();
    } catch {
      /* Failure already raised through alert. Keep the journal. */
    }
    const seconds = Math.min(10, 3600 - ((Date.now() / 1000) % 3600));
    await sleep(seconds * 1000, null, { signal }).catch(() => {});
  }
}

module.exports = { Hourly, run, hour };
