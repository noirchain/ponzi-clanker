const fs = require('node:fs');
const { applyPatch } = require('diff');
const solc = require(require.resolve('solc', { paths: [require.resolve('hardhat')] }));
const { sources, prepare } = require('./upstream.cjs');
const { createHash } = require('node:crypto');
const get = (p) => fs.readFileSync(p, 'utf8');

function build(control) {
  if (!solc.version().startsWith('0.8.26+commit.8a97fa7a')) throw Error('wrong solc');
  const input = {
    language: 'Solidity',
    sources: {},
    settings: {
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      remappings: [
        'v4-core/=lib/v4-core/',
        '@openzeppelin/=lib/v4-core/lib/openzeppelin-contracts/',
        'solmate/=lib/v4-core/lib/solmate/',
      ],
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences', 'evm.deployedBytecode.object'],
        },
      },
    },
  };
  const src = input.sources;
  for (const label of ['Factory', 'Helper']) {
    for (const [k, { content }] of Object.entries(sources(label))) {
      if (src[k] && src[k].content !== content) throw Error(k);
      src[k] = { content };
    }
  }

  for (const p of [
    'integration/PonziRouter.sol',
    'integration/PonziClaimHelper.sol',
    'src/PonziAcquisitionTax.sol',
  ]) {
    src[p] = { content: get(p) };
  }

  if (!control) {
    for (const name of ['TaxLaunchHook', 'TaxLaunchToken']) {
      const key = 'src/tax/' + name + '.sol';
      const content = applyPatch(src[key].content, get('integration/' + name + '.patch'), { fuzzFactor: 0 });
      if (!content) throw Error('patch mismatch ' + key);
      src[key] = { content };
    }
  }

  const name = control ? 'control' : 'ponzi';
  fs.mkdirSync('cache/suite', { recursive: true });
  const path = 'cache/suite/' + name + '.json';
  const id = createHash('sha256')
    .update(solc.version() + JSON.stringify(input))
    .digest('hex');
  if (fs.existsSync(path) && JSON.parse(get(path)).id === id) return;
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  for (const e of out.errors || [])
    if (e.severity === 'error' || /exceeds/.test(e.message)) console.error(e.formattedMessage);
  if (out.errors?.some((e) => e.severity === 'error')) throw Error('solc failed');
  const contracts = {};
  for (const [source, file] of Object.entries(out.contracts)) {
    if (!source.startsWith('src/') && !source.startsWith('integration/')) continue;
    for (const [contractName, contract] of Object.entries(file)) {
      const { bytecode, deployedBytecode } = contract.evm;
      if (!bytecode.object) continue;
      const size = deployedBytecode.object.length / 2;
      if (size > 24_576 || bytecode.object.length / 2 > 49_152) {
        throw Error('contract too large ' + contractName);
      }
      contracts[contractName] = {
        abi: contract.abi,
        code: bytecode.object,
        links: bytecode.linkReferences,
        size,
      };
    }
  }
  console.log(name, id, 'hook bytes', contracts.TaxLaunchHook.size);
  fs.writeFileSync(path, JSON.stringify({ id, contracts }));
}

prepare()
  .then(() => {
    build(false);
    build(true);
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
