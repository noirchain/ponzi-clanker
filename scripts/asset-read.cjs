// Verify the Circle contracts used as code-only local fixtures at the same public block.
const { id, keccak256, getAddress, toQuantity } = require('ethers');
const fs = require('node:fs');
const base = require('../evidence/base-read.json');
const dir = 'evidence/verified/';
const proxy = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const slot = id('org.zeppelinos.proxy.implementation');

async function read(method, params) {
  const body = JSON.stringify({ id: 1, method, params, jsonrpc: '2.0' });
  const { result } = await (
    await fetch('https://mainnet.base.org', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(15000),
    })
  ).json();
  if (!result || result === '0x') throw Error('missing public runtime or slot');
  return result;
}

async function verify() {
  fs.mkdirSync(dir, { recursive: true });
  const block = toQuantity(base.number);
  const impl = getAddress('0x' + (await read('eth_getStorageAt', [proxy, slot, block])).slice(-40));
  const result = { block: base.number, slot, proxy, impl };
  for (const key of ['proxy', 'impl']) {
    const code = await read('eth_getCode', [result[key], block]);
    result[key + 'Hash'] = keccak256(code);
    fs.writeFileSync(dir + key + '.hex', code);
  }
  console.log(JSON.stringify(result, null, 2));
}

verify().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
