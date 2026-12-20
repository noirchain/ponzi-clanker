// Public reads only. No signer, no write-capable RPC methods.
const fs = require('node:fs');
const { Interface, keccak256, parseEther, ZeroAddress } = require('ethers');
const path = 'evidence/verified/';
const manager = '0x498581fF718922c3f8e6A244956aF099B2652b2b';
const url = 'https://mainnet.base.org';

async function rpc(method, ...params) {
  if (!['eth_call', 'eth_getCode', 'eth_getBlockByNumber', 'eth_chainId'].includes(method))
    throw Error(method);
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
    signal: AbortSignal.timeout(12000),
  });
  const { result, error } = await r.json();
  if (error || result == null) throw Error(JSON.stringify(error));
  return result;
}

async function main() {
  const chain = await rpc('eth_chainId');
  if (BigInt(chain) !== 8453n) throw Error('chain');
  const { number, hash, timestamp } = await rpc('eth_getBlockByNumber', 'latest', false);
  const state = {
    chainId: 8453,
    number: Number(number),
    hash,
    time: new Date(Number(timestamp) * 1000).toISOString(),
    contracts: {},
  };
  const docs = {};
  for (const label of [
    'Factory',
    'Hook',
    'Implementation',
    'Helper',
    'FeeEscrow',
    'Deployer',
    'Validation',
  ]) {
    const d = JSON.parse(fs.readFileSync(path + label + '.json'));
    const code = await rpc('eth_getCode', d.address, number);
    if (code === '0x' || code !== d.runtimeBytecode.onchainBytecode) throw Error(label + ' runtime mismatch');
    docs[label] = d;
    state.contracts[label] = {
      address: d.address,
      codeHash: keccak256(code),
      sourcify: d.runtimeMatch,
      matchId: d.matchId,
    };
  }
  const code = await rpc('eth_getCode', manager, number);
  async function read(label, fn, args = []) {
    const { abi, address } = docs[label],
      i = new Interface(abi);
    const out = i.decodeFunctionResult(
      fn,
      await rpc('eth_call', { to: address, data: i.encodeFunctionData(fn, args) }, number),
    );
    return out.length === 1 ? out[0] : out;
  }
  for (const key of [
    'hook',
    'tokenDeployer',
    'dividendDeployer',
    'launchValidation',
    'launchCreationEnabled',
    'configVersion',
    'launchSupply',
    'tickSpacing',
    'poolManager',
  ])
    state[key] = await read('Factory', key);
  state.defaultExclusions = await read('Factory', 'defaultDividendExclusions');
  state.bands = (await read('Factory', 'bandTemplate')).map((b) => b.toObject(true));
  state.policy = (await read('Factory', 'taxPolicy')).toObject(true);
  state.helper = await read('Implementation', 'claimHelper');
  state.wrapped = await read('Implementation', 'wrappedNative');
  state.wrappedCodeHash = keccak256(await rpc('eth_getCode', state.wrapped, number));
  state.helperHook = await read('Helper', 'hook');
  state.helperFactory = await read('Helper', 'factory');
  state.escrow = await read('Hook', 'feeEscrow');
  const deployer = new Interface(['function implementation() view returns(address)']);
  state.implementation = deployer.decodeFunctionResult(
    'implementation',
    await rpc(
      'eth_call',
      { to: state.dividendDeployer, data: deployer.encodeFunctionData('implementation') },
      number,
    ),
  )[0];
  for (const [field, label] of Object.entries({
    helper: 'Helper',
    helperFactory: 'Factory',
    helperHook: 'Hook',
    hook: 'Hook',
    escrow: 'FeeEscrow',
    implementation: 'Implementation',
    tokenDeployer: 'Deployer',
    launchValidation: 'Validation',
  })) {
    if (state[field].toLowerCase() !== docs[label].address.toLowerCase()) throw Error(field);
  }
  if (state.poolManager.toLowerCase() !== manager.toLowerCase()) throw Error('wrong manager');
  state.poolManager = { address: manager, codeHash: keccak256(code) };
  state.quotes = {};
  for (const q of [ZeroAddress, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'])
    state.quotes[q] = (await read('Factory', 'quoteConfig', [q])).toObject(true);
  state.fixedPreviews = {};
  for (const sell of [7000000, 4000000, 1000000]) {
    const config = [5000000, sell, 0, 0, 100000000, 0, parseEther('10000')];
    state.fixedPreviews[sell] = (await read('Factory', 'previewTaxConfiguration', [config])).toObject(true);
  }
  const out = JSON.stringify(state, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n';
  if ((await rpc('eth_getBlockByNumber', number, false)).hash !== hash) throw Error('block changed');
  fs.writeFileSync('evidence/latest-base-read.json', out);
  console.log(out);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
