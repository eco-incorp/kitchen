const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const script = join(__dirname, '../.github/scripts/check-tree.mjs');

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'kitchen-boundary-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const add = (path, bytes, mode = '100644') => {
    const oid = git(['hash-object', '-w', '--stdin'], bytes);
    git(['update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`]);
  };
  const scan = () => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  return { add, git, scan };
}

test('accepts a text-only Kitchen tree and rejects an out-of-scope path without logging it', t => {
  const { add, scan } = repository(t);
  add('svm/programs/kitchen/src/example.rs', 'fn main() {}\n');
  assert.equal(scan().status, 0);

  add('svm/programs/kitchen-sbf-features/Cargo.toml', '[package]\n');
  add('svm/programs/kitchen-sbf-features/src/lib.rs', '#![no_std]\n');
  assert.equal(scan().status, 0);

  add('other/unreviewed-example.txt', 'fixture content only');
  const result = scan();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path or file mode/);
  assert.doesNotMatch(result.stdout + result.stderr, /unreviewed-example|fixture content/);
});

test('allows only the two files of the Solana feature-pin crate', t => {
  const { add, scan } = repository(t);
  add('svm/programs/kitchen-sbf-features/src/other.rs', 'fn main() {}\n');
  assert.equal(scan().status, 1);
});

test('does not print opaque payloads or allow them under text names', t => {
  const { add, scan } = repository(t);
  add('docs/example.md', Buffer.from('OPAQUE MARKER\x00'));
  const result = scan();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected UTF-8 text/);
  assert.doesNotMatch(result.stdout + result.stderr, /OPAQUE MARKER|example\.md/);
});

test('rejects an extra dependency and a changed public fixture', t => {
  const { add, git, scan } = repository(t);
  git(['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},evm/lib/unreviewed`]);
  assert.match(scan().stderr, /path or file mode/);
  git(['update-index', '--force-remove', '--', 'evm/lib/unreviewed']);
  add('evm/test/kitchen/fixtures/kitchen-evm-1.1.0-implementation.runtime.hex', '0x00\n');
  assert.match(scan().stderr, /fixture digest/);
});

test('rejects unapproved dependency URLs without printing the value', t => {
  const { add, git, scan } = repository(t);
  git(['update-index', '--add', '--cacheinfo', `160000,${'b'.repeat(40)},evm/lib/forge-std`]);
  add('.gitmodules', '[submodule "evm/lib/forge-std"]\npath = evm/lib/forge-std\nurl = https://example.invalid/elsewhere\n');
  const result = scan();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dependency configuration/);
  assert.doesNotMatch(result.stdout + result.stderr, /example\.invalid|elsewhere/);
});

test('accepts the two Claude Code aliases to tracked Kitchen skills', t => {
  const { add, scan } = repository(t);
  for (const name of ['kitchen-deploy', 'kitchen-release']) {
    add(`.agents/skills/${name}/SKILL.md`, '# Kitchen skill\n');
    add(`.claude/skills/${name}`, `../../.agents/skills/${name}`, '120000');
  }
  assert.equal(scan().status, 0);

  add('docs/extra.md', '../README.md', '120000');
  assert.match(scan().stderr, /path or file mode/);
});

test('rejects a Claude Code alias with a missing or redirected target', t => {
  const { add, scan } = repository(t);
  const alias = '.claude/skills/kitchen-deploy';
  add(alias, '../../.agents/skills/kitchen-deploy', '120000');
  assert.match(scan().stderr, /path or file mode/);

  add('.agents/skills/kitchen-deploy/SKILL.md', '# Kitchen skill\n');
  add(alias, '../../.agents/skills/other-skill', '120000');
  const result = scan();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path or file mode/);
  assert.doesNotMatch(result.stdout + result.stderr, /other-skill/);
});
