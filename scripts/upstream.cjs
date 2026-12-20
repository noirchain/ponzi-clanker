const fs = require('node:fs');
const crypto = require('node:crypto');
const { keccak256 } = require('ethers');
const base = require('../evidence/base-read.json');
const pins = require('../integration/sources.json');
const asset = require('../evidence/asset-read.json');
const dir = 'evidence/verified/';

function check(label, d) {
  const sorted = Object.entries(d.sources)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [k, v.content]);
  if (
    crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex') !== pins[label] ||
    keccak256(d.runtimeBytecode.onchainBytecode) !== base.contracts[label].codeHash ||
    d.address.toLowerCase() !== base.contracts[label].address.toLowerCase() ||
    +d.chainId !== 8453
  )
    throw Error('Upstream changed: ' + label);
  return d.sources;
}

function sources(label) {
  return check(label, JSON.parse(fs.readFileSync(dir + label + '.json')));
}
const pinsByName = {
  PoolManager: [base.poolManager.address, base.poolManager.codeHash],
  WETH: [base.wrapped, base.wrappedCodeHash],
  proxy: [asset.proxy, asset.proxyHash],
  impl: [asset.impl, asset.implHash],
};

function codeFor(name) {
  const code = fs.readFileSync(dir + name + '.hex', 'utf8');
  if (keccak256(code) !== pinsByName[name][1]) throw Error(name + ' runtime changed');
  return code;
}

async function get(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw Error('HTTP ' + res.status);
  return res.json();
}

async function prepare() {
  fs.mkdirSync(dir, { recursive: true });
  for (const [label, { address }] of Object.entries(base.contracts)) {
    const file = dir + label + '.json';
    if (!fs.existsSync(file)) {
      const d = await get('https://sourcify.dev/server/v2/contract/8453/' + address + '?fields=all');
      check(label, d);
      fs.writeFileSync(file, JSON.stringify(d));
    }
    sources(label);
  }
  for (const [name, [address, hash]] of Object.entries(pinsByName)) {
    if (!fs.existsSync(dir + name + '.hex')) {
      const { result } = await get('https://mainnet.base.org', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [address, 'latest'] }),
      });
      if (keccak256(result) !== hash) throw Error(name + ' runtime changed');
      fs.writeFileSync(dir + name + '.hex', result);
    }
    codeFor(name);
  }
}

if (require.main === module)
  prepare().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

module.exports = { sources, codeFor, prepare };
