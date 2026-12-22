import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const isKey = key => /^0x[0-9a-fA-F]{64}$/.test(key ?? '');
const isAddress = value => /^0x[0-9a-fA-F]{40}$/.test(value ?? '');

export function deploymentArgs(mode, args) {
  if (!['send', 'estimate'].includes(mode)) throw new Error('Expected send or estimate');
  const seen = new Set();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    // Accept complete spellings only; clap also accepts abbreviated and alternate signer forms.
    if (seen.has(arg)) throw new Error('Invalid deployment argument: duplicate option');
    seen.add(arg);
    if (arg === '--json' && mode === 'send') continue;
    const value = args[++i];
    const valid = arg === '--rpc-url' ? /^https?:\/\/[^\s]+$/.test(value ?? '')
      : arg === '--gas-limit' ? /^[1-9][0-9]*$/.test(value ?? '')
        : arg === '--create' ? /^0x(?:[0-9a-fA-F]{2})+$/.test(value ?? '')
          : arg === '--from' && mode === 'estimate' && isAddress(value);
    if (!valid) throw new Error('Invalid deployment argument; deployment signer must come from the protected environment');
  }

  return [...args];
}

export function childEnvironment() {
  return { PATH: process.env.PATH, LANG: 'C', NO_COLOR: '1' };
}

export function runFoundry(args, env = childEnvironment()) {
  const result = spawnSync('cast', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: args[0] === 'send' ? 330_000 : 30_000 });
  if (result.error || result.status !== 0) throw new Error(`Foundry ${args[0]} failed`);
  return result.stdout;
}

export function signerAddress(key) {
  if (!isKey(key)) throw new Error('Missing or invalid protected EVM signer');
  const address = runFoundry(['wallet', 'address', '--private-key', key]).trim();
  if (!isAddress(address)) throw new Error('Could not derive the protected EVM signer address');
  return address;
}

// `beforeSend` runs right before the broadcast, after the HyperEVM estimate; it stops the send by throwing.
export function castDeploy(mode, input, { key, hyperFee, beforeSend } = {}) {
  const args = deploymentArgs(mode, input);
  if (mode === 'send' && !isKey(key)) throw new Error('Missing or invalid protected EVM signer');
  const env = childEnvironment();
  const cast = args => runFoundry(args, env);

  if (hyperFee) {
    if (!/^[1-9][0-9]*$/.test(hyperFee)) throw new Error('Invalid HyperEVM max fee');
    env.ETH_GAS_PRICE = hyperFee;
    env.ETH_PRIORITY_GAS_PRICE = '0';
    env.ETH_TIMEOUT = '300';

    // Pending-block estimates can use a small block even for a sender on big blocks.
    if (mode === 'send' && !args.includes('--gas-limit')) {
      const from = cast(['wallet', 'address', '--private-key', key]).trim();
      if (!isAddress(from)) throw new Error('Could not derive the HyperEVM sender');
      const estimate = cast(['estimate', ...args.filter(arg => arg !== '--json'), '--from', from]).trim();
      if (!/^[1-9][0-9]*$/.test(estimate)) throw new Error('Invalid HyperEVM gas estimate');
      const limit = (BigInt(estimate) * 12n + 9n) / 10n;
      if (limit > 30_000_000n) throw new Error('HyperEVM gas estimate with headroom exceeds a big block');
      args.push('--gas-limit', String(limit));
    }
  }

  if (mode === 'send') beforeSend?.();
  const output = cast([mode, ...args, ...(mode === 'send' ? ['--private-key', key] : [])]);
  return mode === 'send'
    ? output.replace(new RegExp(`(?:0x)?${key.slice(2)}`, 'gi'), '[REDACTED]')
    : output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    process.stdout.write(castDeploy(mode, args, {
      key: process.env.EVM_DEPLOYER_PRIVATE_KEY,
      hyperFee: process.env.HYPEREVM_MAX_FEE_PER_GAS,
    }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
