const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const files = ['evm-mainnet', 'evm-testnet', 'solana-devnet', 'solana-mainnet', 'solana-testnet'];
const source = 'historical-release';
const explorers = new Set([
  'arbiscan.io', 'arc.etherscan.io', 'base.blockscout.com', 'basescan.org', 'bscscan.com', 'celoscan.io',
  'etherscan.io', 'explorer.inkonchain.com', 'explorer.testnet.arc.io', 'hyperevmscan.io', 'monadscan.com',
  'optimistic.etherscan.io', 'plasmascan.to', 'polygonscan.com', 'robin.etherscan.io',
  'sepolia.basescan.org', 'sepolia.etherscan.io', 'sonicscan.org', 'uniscan.xyz', 'worldscan.org',
]);
const numbers = new Set(['block', 'chainId', 'kitchenGeneration', 'routerGeneration', 'schemaVersion', 'slot']);
const tokens = new Set([
  'abisSha256', 'cluster', 'deployer', 'deploymentSignature', 'factory', 'feeConfig', 'genesisHash', 'implementation',
  'implementationTxHash', 'kitchen', 'kitchenProgramDataAddress', 'kitchenVersion', 'nativeSymbol', 'owner',
  'potAddressing', 'potInitCodeHash', 'potProfileHash', 'potProxyInitCodeHash', 'programId', 'proxy', 'proxyKind',
  'router', 'routerAddressing', 'routerSetTxHash', 'routerTxHash', 'setRouter', 'soSha256', 'upgradeAuthority',
  'upgradeTxHash', 'version',
]);
const expectText = (value, pattern, message) => assert.ok(typeof value === 'string' && pattern.test(value), message);

function checkField(value, path) {
  const field = path.at(-1);
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      assert.ok(!/(?:run|attempt)(?:[_-]?(?:id|number|url))?$/i.test(key), 'workflow provenance field');
      checkField(child, [...path, key]);
    }
    return;
  }

  if (field === 'provenance') assert.equal(value, source);
  else if (field === 'release') expectText(value, /^kitchen-(?:evm|svm)-v\d+\.\d+\.\d+$/, 'expected a release tag');
  else if (field === 'checkedAt' || field === 'verifiedAt') {
    expectText(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/, 'expected a timestamp');
  } else if (field === 'executionFeeWei' || field === 'executionFeeLamports') expectText(value, /^\d+$/, 'expected a fee amount');
  else if (numbers.has(field)) assert.ok(Number.isSafeInteger(value) && value >= 0);
  else if (field === 'codeAndConfigMatched') assert.equal(typeof value, 'boolean');
  else if (tokens.has(field)) expectText(value, /^(?!\d+$)[a-z0-9.-]+$/i, 'expected a public identity value');
  else if (path.at(-2) === 'contracts' && path.at(-4) === 'kitchenExplorerVerification'
      && ['Kitchen', 'KitchenProxy', 'Pot', 'Router'].includes(field)) {
    assert.ok(URL.canParse(value), 'expected a public explorer address');
    const url = new URL(value);
    assert.ok(url.protocol === 'https:' && explorers.has(url.host) && !url.username && !url.password
      && /^\/address\/0x[0-9a-f]{40}\/?$/i.test(url.pathname), 'expected a public explorer address');
    assert.ok(['', '?tab=contract'].includes(url.search) && ['', '#code'].includes(url.hash), 'unexpected explorer URL suffix');
  } else if (path.at(-2) === 'codeHashes' && ['Kitchen', 'KitchenProxy', 'Pot', 'Router'].includes(field)) {
    expectText(value, /^0x[0-9a-f]{64}$/i, 'expected a code hash');
  } else assert.fail('unexpected snapshot field');
}

for (const file of files) {
  test(`${file} keeps only public deployment evidence`, () => {
    const snapshot = JSON.parse(readFileSync(join(__dirname, '../docs/kitchen/deployments', `${file}.json`), 'utf8'));
    assert.equal(snapshot.provenance, source);
    checkField(snapshot, []);
  });
}

test('rejects workflow links, numeric run fields, and run-attempt paths even without a URL', () => {
  for (const release of [
    'https://github.com/example/source/actions/runs/10',
    'https://api.github.com/repos/example/source/actions/runs/10/attempts/2',
    '10/attempts/2', '1234567890',
  ]) assert.throws(() => checkField({ release }, []), /expected a release tag/);
  for (const run of [{ deploymentRun: 1234567890 }, { verificationRun: '10/attempts/2' }, { run_id: '10' }]) {
    assert.throws(() => checkField({ readback: run }, []), /workflow provenance field/);
  }
});
