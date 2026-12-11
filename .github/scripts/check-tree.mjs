import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const libraries = new Map([
  ['evm/lib/forge-std', 'https://github.com/foundry-rs/forge-std'],
  ['evm/lib/openzeppelin-contracts', 'https://github.com/OpenZeppelin/openzeppelin-contracts'],
  ['evm/lib/openzeppelin-contracts-upgradeable', 'https://github.com/OpenZeppelin/openzeppelin-contracts-upgradeable'],
]);
const topLevel = new Set([
  '.gitignore', '.gitmodules', '.releaserc.js', '.github/CODEOWNERS', 'CLAUDE.md', 'README.md', 'LICENSE.md', 'THIRD_PARTY_NOTICES.md',
  'package.json', 'package-lock.json',
  'evm/FEES.md', 'evm/foundry.lock', 'evm/foundry.toml', 'evm/remappings.txt',
  'evm/release-artifacts/pot-profile.json',
  'openspec/specs/signed-cook/spec.md',
  'svm/Anchor.toml', 'svm/Cargo.lock', 'svm/Cargo.toml', 'svm/rust-toolchain.toml', 'svm/rustfmt.toml',
  'svm/programs/kitchen-sbf-features/Cargo.toml', 'svm/programs/kitchen-sbf-features/src/lib.rs',
]);
// Only these Claude Code aliases may be tracked as symlinks.
const skillLinks = new Map([
  ['.claude/skills/kitchen-deploy', '.agents/skills/kitchen-deploy'],
  ['.claude/skills/kitchen-release', '.agents/skills/kitchen-release'],
]);
const fixture = 'evm/test/kitchen/fixtures/kitchen-evm-1.1.0-implementation.runtime.hex';
const fixtureDigest = '058c48955d4f85912774979dd204b2e327435d31b1a1087e60517afdd4efe214';
const textTree = /^(?:\.github\/(?:actions\/|scripts\/|workflows\/)?|\.agents\/skills\/|docs\/|test\/|evm\/(?:src|test|script)\/|svm\/programs\/kitchen\/)(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:cjs|js|json|md|mjs|rs|sh|sol|toml|txt|yaml|yml)$/;

const git = (args, input) => execFileSync('git', args, {
  input, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
});
const records = buffer => buffer.toString().split('\0').filter(Boolean);
const reject = reason => { throw new Error(reason); };

const allowedPath = (mode, path) => {
  if (mode === '160000') return libraries.has(path);
  if (mode === '120000') return skillLinks.has(path);
  return topLevel.has(path) || path === fixture || textTree.test(path);
};
// An alias holds the exact relative target bytes and points at a tracked regular SKILL.md.
const aliasesSkill = (path, blob, regularFiles) => {
  const target = skillLinks.get(path);
  return regularFiles.has(`${target}/SKILL.md`) && blob.equals(Buffer.from(`../../${target}`));
};
const checkBlob = ({ path, mode }, blob, regularFiles) => {
  if (mode === '120000') return aliasesSkill(path, blob, regularFiles) || reject('path or file mode');
  if (path === fixture) return createHash('sha256').update(blob).digest('hex') === fixtureDigest || reject('fixture digest');
  return (isUtf8(blob) && !blob.includes(0)) || reject('expected UTF-8 text');
};

// Scan the exact staged blobs, not workspace files. Never include paths, values, or bytes in errors.
function checkTree() {
  const entries = records(git(['ls-files', '--stage', '-z']));
  const blobs = [];
  const gitlinks = new Set();
  const regularFiles = new Set();
  let config;
  for (const entry of entries) {
    const match = /^(100644|100755|120000|160000) ([0-9a-f]{40,64}) 0\t([^\r\n]+)$/.exec(entry);
    if (!match) reject('path or file mode');
    const [, mode, oid, path] = match;
    if (!allowedPath(mode, path)) reject('path or file mode');
    if (mode === '160000') {
      gitlinks.add(path);
      continue;
    }
    if (mode !== '120000') regularFiles.add(path);
    if (path === '.gitmodules') config = oid;
    blobs.push({ oid, path, mode });
  }

  // Every gitlink needs its exact path and URL; a missing configuration lists nothing.
  const expected = new Set([...gitlinks].flatMap(path => [
    `submodule.${path}.path\n${path}`, `submodule.${path}.url\n${libraries.get(path)}`,
  ]));
  const actual = config ? records(git(['config', '--blob', config, '--no-includes', '--null', '--list'])) : [];
  if (actual.length !== expected.size || !actual.every(setting => expected.delete(setting))) reject('dependency configuration');

  const bytes = git(['cat-file', '--batch'], blobs.map(({ oid }) => `${oid}\n`).join(''));
  let offset = 0;
  for (const entry of blobs) {
    const end = bytes.indexOf(10, offset);
    const [name, type, size] = bytes.toString('ascii', offset, end).split(' ');
    const length = Number(size);
    if (end < offset || name !== entry.oid || type !== 'blob' || !Number.isSafeInteger(length)
        || length < 0 || bytes[end + 1 + length] !== 10) reject('invalid Git blob');
    checkBlob(entry, bytes.subarray(end + 1, end + 1 + length), regularFiles);
    offset = end + 2 + length;
  }
  console.log(`Checked ${entries.length} tracked Kitchen entries`);
}

try {
  checkTree();
} catch (error) {
  const reasons = ['path or file mode', 'dependency configuration', 'expected UTF-8 text', 'fixture digest', 'invalid Git blob'];
  const message = reasons.includes(error.message) ? error.message : 'could not inspect the complete Git tree';
  console.error(`Kitchen content boundary: ${message}`);
  process.exitCode = 1;
}
