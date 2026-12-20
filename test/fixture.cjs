const { ethers: e, network } = require('hardhat');
const base = require('../evidence/base-config.json');
const { codeFor } = require('../scripts/upstream.cjs');
const hash = (b) => require('keccak')('keccak256').update(b).digest();
const zero = e.ZeroAddress,
  unit = e.parseEther,
  min = unit('10000'),
  duration = 7 * 86400;
const latest = async () => (await e.provider.getBlock('latest')).timestamp;
const timeAt = async (t) => {
  await network.provider.send('evm_setNextBlockTimestamp', [t]);
  await network.provider.send('evm_mine');
};
const mined = async (tx) => (await tx).wait();
const deploy = async (name, ...args) =>
  (await (await e.getContractFactory(name)).deploy(...args)).waitForDeployment();
const logs = (r, c, name) =>
  r.logs
    .filter((l) => l.address.toLowerCase() === c.target.toLowerCase())
    .map((l) => c.interface.parseLog(l))
    .filter((x) => x?.name === name)
    .map((x) => x.args);

// Normal V4 hook flags and the V5 launch-token suffix are both enforced by their constructors/factory.

function saltFor(deployer, codeHash, creator) {
  const preimage = Buffer.from('ff' + deployer.slice(2) + '00'.repeat(32) + codeHash.slice(2), 'hex');
  const input = Buffer.alloc(creator ? 64 : 32);
  if (creator) Buffer.from(creator.slice(2), 'hex').copy(input, 12);
  for (let n = 0; ; n++) {
    input.writeUInt32BE(n, input.length - 4);
    (creator ? hash(input) : input).copy(preimage, 21);
    const candidate = hash(preimage);
    if (creator ? candidate.readUInt16BE(30) === 0xcccc : (candidate.readUInt16BE(30) & 0x3fff) === 0x2acc) {
      return [e.toBeHex(n, 32), e.getAddress('0x' + candidate.subarray(12).toString('hex'))];
    }
  }
}

async function fixture(erc = false, control = false) {
  if (network.name !== 'hardhat' || (await e.provider.getNetwork()).chainId !== 31337n)
    throw Error('isolated Hardhat only');
  const [owner, alice, bob, other, protocol] = await e.getSigners();
  const manager = base.poolManager.address;
  await network.provider.send('hardhat_setCode', [manager, codeFor('PoolManager')]);
  await network.provider.send('hardhat_setCode', [base.wrapped, codeFor('WETH')]);
  const { contracts } = require('../cache/suite/' + (control ? 'control' : 'ponzi') + '.json');
  const bind = (name, address) => new e.Contract(address, contracts[name].abi, owner);
  const libraries = {};
  function factory(name) {
    let { abi, code, links } = contracts[name];
    for (const lib of Object.values(links)) {
      for (const [label, offsets] of Object.entries(lib)) {
        for (const { start, length } of offsets) {
          code = code.slice(0, start * 2) + libraries[label].slice(2) + code.slice((start + length) * 2);
        }
      }
    }
    return new e.ContractFactory(name === 'TaxLaunchOperations' ? [] : abi, '0x' + code, owner);
  }
  const make = async (n, ...args) => (await factory(n).deploy(...args)).waitForDeployment();
  const creator = await deploy('LocalCreate');
  const { data } = await factory('TaxLaunchHook').getDeployTransaction(
    manager,
    owner.address,
    ...(control ? [] : [duration]),
  );
  const [salt, address] = saltFor(creator.target, e.keccak256(data));
  await mined(creator.install(salt, data));
  const hook = bind('TaxLaunchHook', address);
  const escrow = await make('FeeEscrow', manager, address);
  const helper = await make(control ? 'TaxDividendClaimHelper' : 'PonziClaimHelper', address);
  const impl = await make('TaxDividend', base.wrapped, helper.target);
  const dd = await make('TaxDividendDeployer', owner.address, impl.target);
  const td = await make('TaxLaunchTokenDeployer', owner.address);
  libraries.TaxLaunchOperations = (await make('TaxLaunchOperations')).target;
  const p = structuredClone(base.policy);
  p.protocolFeeConfiguration.protocolFeeRecipient = protocol.address;
  const f = await make('TaxRWAERC20LaunchpadFactory', manager, address, td.target, dd.target, [
    base.launchSupply,
    base.tickSpacing,
    p,
    base.bands,
  ]);
  await mined(td.initializeFactory(f.target));
  await mined(dd.initializeFactory(f.target));
  await mined(hook.initialize(f.target, escrow.target));
  const registry = await make('AnnouncementRegistry', f.target);
  await mined(f.setAnnouncementRegistry(registry.target));
  const asset = erc === 'usdc' ? await circleFixture(owner) : erc ? await deploy('LocalSixDecimal') : null;
  const quote = asset?.target || zero;
  for (const excluded of base.defaultExclusions) await mined(f.setDefaultDividendExclusion(excluded, true));
  const pair = erc ? require('../evidence/asset-read.json').proxy : zero;
  await mined(f.registerQuote(quote, base.quotes[pair].startTickToken0Frame));
  await mined(f.setLaunchCreationEnabled(true));
  const params = {
    creator: owner.address,
    feeSlots: [],
    tokenName: 'ponzi',
    tokenSymbol: 'ponzi',
    tokenContractURI: '',
    creatorSalt: e.ZeroHash,
    quoteToken: quote,
    expectedConfigVersion: await f.configVersion(),
    deadline: (await latest()) + 3600,
    metadataEditable: false,
    metadataKeys: [],
    metadataValues: [],
    taxConfiguration: {
      buyTaxRate: 5_000_000,
      sellTaxRate: 7_000_000,
      creatorAllocationShare: 0,
      burnAllocationShare: 0,
      dividendAllocationShare: 100_000_000,
      integratorAllocationShare: 0,
      minimumDividendHolding: min,
    },
    creatorFeeRecipient: owner.address,
    integratorFeeRecipient: zero,
    antiSnipeEnabled: false,
  };
  const [tokenSalt, predicted] = saltFor(td.target, await f.launchTokenInitCodeHash(params), owner.address);
  params.creatorSalt = tokenSalt;
  const receipt = await mined(f.createLaunch(params));
  const [{ token, poolId }] = logs(receipt, f, 'Launched');
  if (token !== predicted) throw Error('token binding');
  const t = bind('TaxLaunchToken', token);
  const d = bind('TaxDividend', await f.dividendOf(token));
  const policy = control ? null : bind('PonziAcquisitionTax', await t.policy());
  const router = control
    ? await make('PonziRouter', manager, address, false)
    : bind('PonziRouter', await hook.route());
  const token0 = BigInt(token) < BigInt(quote);
  const key = [token0 ? token : quote, token0 ? quote : token, 0, base.tickSpacing, address];
  const balance = (who, blockTag = 'latest') =>
    erc ? asset.balanceOf(who, { blockTag }) : e.provider.getBalance(who, blockTag);
  const trade = (who, buy, amount, limit = 1n, deadline = 2n ** 64n, route = router) =>
    route
      .connect(who)
      .trade(key, buy ? !token0 : token0, -amount, limit, deadline, { value: !erc && buy ? amount : 0n });
  const buy = (who, amount = erc ? 1000_000000n : unit('0.1'), limit) => trade(who, true, amount, limit);
  const sell = (who, amount, limit) => trade(who, false, amount, limit);
  for (const who of [owner, alice, bob, other]) {
    await mined(t.connect(who).approve(router.target, e.MaxUint256));
    if (erc) {
      await mined(asset.mint(who.address, 1000000_000000n));
      await mined(asset.connect(who).approve(router.target, e.MaxUint256));
    }
  }
  return {
    owner,
    alice,
    bob,
    other,
    protocol,
    asset,
    quote,
    t,
    d,
    helper,
    hook,
    router,
    policy,
    escrow,
    manager,
    f,
    key,
    poolId,
    receipt,
    make,
    trade,
    buy,
    sell,
    balance,
    pay: (holders, who = owner) =>
      helper.connect(who).pay(token, holders, { gasLimit: 300000 + 540000 * holders.length }),
  };
}

async function circleFixture(owner) {
  const pins = require('../evidence/asset-read.json');
  const proxy = await deploy('LocalRuntime', codeFor('proxy'));
  await network.provider.send('hardhat_setCode', [pins.impl, codeFor('impl')]);
  await network.provider.send('hardhat_setStorageAt', [
    proxy.target,
    pins.slot,
    e.zeroPadValue(pins.impl, 32),
  ]);
  const asset = new e.Contract(
    proxy.target,
    [
      'function initialize(string,string,string,uint8,address,address,address,address)',
      'function initializeV2(string)',
      'function initializeV2_1(address)',
      'function initializeV2_2(address[],string)',
      'function configureMinter(address,uint256) returns(bool)',
      'function mint(address,uint256) returns(bool)',
      'function approve(address,uint256) returns(bool)',
      'function blacklist(address)',
      'function unBlacklist(address)',
      'function balanceOf(address) view returns(uint256)',
      'function decimals() view returns(uint8)',
      'function transfer(address,uint256) returns(bool)',
      'event Transfer(address indexed from,address indexed to,uint256 amount)',
    ],
    owner,
  );
  await mined(asset.initialize('USD Coin', 'USDC', 'USD', 6, owner, owner, owner, owner));
  await mined(asset.initializeV2('USD Coin'));
  await mined(asset.initializeV2_1(owner));
  await mined(asset.initializeV2_2([], 'USDC'));
  await mined(asset.configureMinter(owner, e.MaxUint256));
  return asset;
}
const native = () => fixture(),
  stable = () => fixture(true),
  usdc = () => fixture('usdc'),
  original = () => fixture(false, true);

module.exports = {
  fixture,
  usdc,
  native,
  stable,
  original,
  latest,
  timeAt,
  min,
  unit,
  duration,
  logs,
  deploy,
  mined,
};
