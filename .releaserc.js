const { execFileSync } = require('node:child_process');
const { analyzeCommits } = require('@semantic-release/commit-analyzer');
const { generateNotes } = require('@semantic-release/release-notes-generator');

const packages = new Map([
  ['kitchen-evm', {
    root: 'evm',
    files: ['abis.json', 'pot-profile.json'],
    inputs: ['evm/src/', 'evm/foundry.toml', 'evm/foundry.lock', 'evm/remappings.txt', '.gitmodules',
      'evm/lib/openzeppelin-contracts', 'evm/lib/openzeppelin-contracts-upgradeable',
      '.github/evm-deploy-identity.json', '.github/scripts/evm-create3-salt.mjs', '.github/scripts/v12-evm-abis.mjs'],
    tooling: ['.github/scripts/evm-addresses.mjs', '.github/scripts/evm-kitchen-profile.mjs',
      'evm/script/generate-kitchen-pot-profile.mjs', '.github/workflows/release-kitchen-evm.yml'],
  }],
  ['kitchen-svm', {
    root: 'svm',
    files: ['kitchen.so', 'kitchen-idl.json'],
    inputs: ['svm/programs/kitchen/src/', 'svm/programs/kitchen/Cargo.toml', 'svm/programs/kitchen-sbf-features/',
      'svm/Anchor.toml', 'svm/Cargo.toml', 'svm/Cargo.lock'],
    tooling: ['svm/programs/kitchen/tests/', 'svm/rust-toolchain.toml', '.github/workflows/release-kitchen-svm.yml'],
  }],
]);

const releasePackage = process.env.RELEASE_PACKAGE;
const pkg = packages.get(releasePackage);
if (!pkg) throw new Error(`Select a Kitchen package with RELEASE_PACKAGE, got: ${releasePackage ?? '(unset)'}`);

const parserOpts = {
  headerPattern: /^(\w*)(?:\((.*)\))?!?: (.*)$/,
  headerCorrespondence: ['type', 'scope', 'subject'],
  breakingHeaderPattern: /^(\w*)(?:\((.*)\))?!: (.*)$/,
};
const releaseRules = [{ breaking: true, release: 'minor' }];
const matches = (patterns, file) => patterns.some(pattern =>
  pattern.endsWith('/') ? file.startsWith(pattern) : file === pattern || file.startsWith(`${pattern}/`));
const withoutBreakingMarkers = commit => ({
  ...commit,
  message: commit.message.replace(/^(\w*)(\([^)]*\))?!:/, '$1$2:')
    .replace(/^[\s|*]*BREAKING[ -]CHANGES?[:\s][^\n]*(?:\n(?![\s]*$)[^\n]*)*/gim, '').trimEnd(),
});

function packageContext(context) {
  const commits = context.commits.flatMap(commit => {
    const sha = commit.hash ?? commit.commit?.long;
    if (!/^[0-9a-f]{7,40}$/.test(sha ?? '')) throw new Error('Expected a Git commit hash');
    const files = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', sha],
      { cwd: context.cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
    if (files.some(file => matches(pkg.inputs, file))) return [commit];
    if (files.some(file => matches(pkg.tooling, file))) return [withoutBreakingMarkers(commit)];
    return [];
  });
  return { ...context, commits };
}

module.exports = {
  branches: ['main'],
  tagFormat: `${releasePackage}-v\${version}`,
  plugins: [
    {
      analyzeCommits: (_options, context) => analyzeCommits({ parserOpts, releaseRules }, packageContext(context)),
      generateNotes: (_options, context) => generateNotes({ parserOpts }, packageContext(context)),
      verifyRelease: (_options, { nextRelease, cwd, env }) => {
        const tag = `${releasePackage}-v${nextRelease.version}`;
        const git = args => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        if (git(['tag', '--list', tag]).trim()) throw new Error(`${tag} already exists locally`);
        try {
          git(['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`]);
        } catch (error) {
          if (error.status === 2) return;
          throw new Error(`Could not verify ${tag} is free on origin`, { cause: error });
        }
        throw new Error(`${tag} already exists on origin`);
      },
    },
    ['@semantic-release/github', {
      assets: [...pkg.files, 'addresses.json', 'manifest.json'].map(file => `${pkg.root}/release-artifacts/${file}`),
      successCommentCondition: false,
      failCommentCondition: false,
      releasedLabels: false,
    }],
  ],
};
