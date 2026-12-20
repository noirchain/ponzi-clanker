const { expect } = require('chai');
const { ethers: e, network } = require('hardhat');
const { loadFixture } = require('@nomicfoundation/hardhat-network-helpers');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http'),
  fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { native, latest, timeAt, mined, unit } = require('./fixture.cjs');
const { hour } = require('../keeper/hourly.cjs');

describe('Worker process boundary', function () {
  it('kills the running loop after mining but before RPC response, then restarts from disk', async function () {
    this.timeout(30000);
    const x = await loadFixture(native);
    const signer = e.Wallet.createRandom();
    await network.provider.send('hardhat_setBalance', [signer.address, e.toQuantity(unit('10'))]);
    await mined(x.buy(x.alice));
    const amount = await x.d.withdrawableDividendOf(x.alice);
    const before = await x.balance(x.alice.address);
    await timeAt(hour(await latest()) + 3600);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponzi-loop-'));
    let sends = 0,
      child,
      hash;
    const server = http.createServer(async (req, res) => {
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const { method, params, id } = JSON.parse(body);
        if (
          ![
            'eth_getBlockByNumber',
            'eth_getBalance',
            'eth_chainId',
            'eth_call',
            'eth_gasPrice',
            'eth_getLogs',
            'eth_getTransactionCount',
            'eth_getTransactionReceipt',
            'eth_getTransactionByHash',
            'eth_sendRawTransaction',
          ].includes(method)
        )
          throw Error('unexpected method');
        const result = await network.provider.send(method, params);
        if (method === 'eth_sendRawTransaction' && ++sends === 1) {
          hash = result;
          child.kill('SIGKILL');
          res.destroy();
          return;
        }
        res.end(JSON.stringify({ id, result, jsonrpc: '2.0' }));
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const config = path.join(dir, 'fixture.json');
      fs.writeFileSync(
        config,
        JSON.stringify({
          rpcs: ['http://127.0.0.1:' + server.address().port],
          file: path.join(dir, 'worker.db'),
          token: x.t.target,
          tracker: x.d.target,
          executor: x.helper.target,
          launchBlock: x.receipt.blockNumber,
          launchHash: x.receipt.blockHash,
        }),
      );
      async function boot(args) {
        child = spawn(process.execPath, ['keeper/local.cjs', config, ...args], {
          env: { PATH: process.env.PATH, PONZI_HARDHAT_TEST_KEY: signer.privateKey },
          timeout: 10000,
          killSignal: 'SIGKILL',
        });
        let out = '',
          err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        const [code, signal] = await once(child, 'close');
        return { code, signal, out, err };
      }
      const cut = await boot([]);
      expect(cut.signal, cut.err).to.equal('SIGKILL');
      expect(hash).to.match(/^0x[0-9a-f]{64}$/);
      const recovered = await boot(['--once']);
      expect(recovered.code, recovered.err).to.equal(0);
      const summary = JSON.parse(recovered.out);
      expect(summary.queue).to.equal(0);
      expect(summary.observation.accounting.owed).to.equal('0');
      expect(BigInt(summary.observation.accounting.paid)).to.equal(amount);
      expect(sends).to.equal(1);
      expect((await x.balance(x.alice.address)) - before).to.equal(amount);
      expect((await e.provider.getTransactionReceipt(hash)).status).to.equal(1);
      if (process.env.SAVE_LOCAL_EVIDENCE === '1')
        fs.writeFileSync(
          'evidence/process-recovery.json',
          JSON.stringify(
            {
              chainId: 31337,
              hash,
              sends,
              signal: cut.signal,
              paid: String(amount),
              receiverDelta: String((await x.balance(x.alice.address)) - before),
              recovered: summary,
            },
            null,
            2,
          ) + '\n',
        );
    } finally {
      server.closeAllConnections();
      server.close();
      if (child?.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
