// A restore prefix ending in `<suffix>-` also matches longer suffixes that begin with it.
// Identical suffixes may intentionally share a cache; overlapping distinct suffixes may not.

const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { load } = require("js-yaml");

const ROOT = resolve(__dirname, "..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const ACTION = load(readFileSync(join(ROOT, ".github/actions/setup-rust/action.yaml"), "utf8"));
const DEFAULT_SUFFIX = ACTION.inputs["cache-key-suffix"].default;
const DEFAULT_DIRECTORY = ACTION.inputs["working-directory"].default;

const callers = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/.test(name))
  .flatMap((file) =>
    Object.entries(load(readFileSync(join(WORKFLOWS, file), "utf8")).jobs ?? {}).flatMap(([job, body]) =>
      (body.steps ?? [])
        .filter((step) => step.uses === "./.github/actions/setup-rust")
        .map((step) => ({
          where: `${file} ${job} (${step.name ?? "unnamed step"})`,
          directory: String(step.with?.["working-directory"] ?? DEFAULT_DIRECTORY),
          suffix: String(step.with?.["cache-key-suffix"] ?? DEFAULT_SUFFIX),
        })),
    ),
  );

test("the restore key is the cache key's `<suffix>-` prefix this rule is about", () => {
  const cache = ACTION.runs.steps.find((step) => step.uses?.startsWith("actions/cache@"));
  const key = "${{ runner.os }}-cargo-v2-${{ inputs.working-directory }}-${{ inputs.cache-key-suffix }}-";
  assert.ok(cache.with.key.startsWith(key), cache.with.key);
  assert.deepEqual(cache.with["restore-keys"].split("\n").filter(Boolean), [key]);
});

test("only main saves the cache, and every other ref restores the same entry", () => {
  const save = ACTION.runs.steps.find((step) => step.uses?.startsWith("actions/cache@"));
  const restore = ACTION.runs.steps.find((step) => step.uses?.startsWith("actions/cache/restore@"));
  assert.equal(save.if, "github.ref == 'refs/heads/main'");
  assert.equal(restore.if, "github.ref != 'refs/heads/main'");
  assert.deepEqual(restore.with, save.with);
});

test("Kitchen Rust jobs use explicit cache suffixes in the Solana workspace", () => {
  assert.ok(callers.length > 0, "no setup-rust caller found");
  for (const { where, directory, suffix } of callers) {
    assert.match(suffix, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${where}: use a nonempty static cache suffix`);
    assert.notEqual(suffix, DEFAULT_SUFFIX, `${where}: choose a cache suffix`);
    assert.equal(directory, "svm", `${where}: cache the Solana workspace`);
  }
});

test("no setup-rust suffix restores another job's cache by prefix", () => {
  const collisions = [];
  for (const a of callers) {
    for (const b of callers) {
      if (a.directory === b.directory && b.suffix.startsWith(`${a.suffix}-`)) {
        collisions.push(`${a.where} \`${a.suffix}\` restores ${b.where} \`${b.suffix}\` (${a.directory}/)`);
      }
    }
  }
  assert.deepEqual(collisions, []);
});
