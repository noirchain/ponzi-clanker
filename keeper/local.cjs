// This entry point deliberately accepts only loopback HTTP and ephemeral test keys.
// The worker separately checks chain 31337 and the fixture's launch block hash.
const { Wallet } = require('ethers');
const { Hourly, run } = require('./hourly.cjs');
const fs = require('node:fs');

function loopback(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.username || u.password)
    throw Error('only local Hardhat RPC allowed');
  let id = 0;
  return {
    async send(method, params) {
      const r = await fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) throw Error('RPC HTTP ' + r.status);
      const body = await r.json();
      if (body.error || !('result' in body)) throw Error('RPC failed ' + method);
      return body.result;
    },
  };
}

async function main() {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const signer = new Wallet(process.env.PONZI_HARDHAT_TEST_KEY);
  delete process.env.PONZI_HARDHAT_TEST_KEY;
  const worker = new Hourly({ ...config, rpcs: config.rpcs.map(loopback), signer });
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort());
  try {
    if (process.argv.includes('--once')) await worker.tick();
    else await run(worker, controller.signal);
    const status = worker.status();
    console.log(
      JSON.stringify({
        last: status?.last,
        queue: status?.queue.length,
        retry: status?.retry.length,
        pending: status?.pending?.hash,
        observation: worker
          .history()
          .filter((x) => x.kind === 'observation')
          .at(-1),
      }),
    );
    if (status?.pending || status?.queue.length || status?.retry.length || status?.needsAudit)
      process.exitCode = 2;
  } finally {
    worker.close();
  }
}

main().catch(() => {
  console.error('keeper failed, check fixture, RPC and journal');
  process.exitCode = 1;
});
