// `.github/actions/reclaim-disk` is the one disk guard for every job that reclaims runner disk, and
// it runs `sudo rm -rf` over a path list built from inputs and `RUNNER_TOOL_CACHE`. Its branches are
// exercised here against the real script, read out of `action.yaml`, with `sudo` and `df` stubbed
// on PATH: `sudo` records what it was asked to do and runs
// nothing, and `df` reports a chosen number of free GB.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { load } = require("js-yaml");

const ACTION = load(readFileSync(join(__dirname, "../.github/actions/reclaim-disk/action.yaml"), "utf8"));
const STEP = ACTION.runs.steps.find((step) => step.name === "Reclaim runner disk");
const DEFAULTS = { dropRuntimes: ACTION.inputs["drop-runtimes"].default, floor: ACTION.inputs["minimum-free-gb"].default };

// Deleted on every run, whatever the inputs.
const ALWAYS = [
  "/usr/local/lib/android",
  "/usr/share/dotnet",
  "/opt/ghc",
  "/usr/local/.ghcup",
  "/usr/share/swift",
  "/usr/local/share/powershell",
  "/usr/local/share/boost",
  "/usr/local/share/chromium",
  "/opt/az",
  "/opt/microsoft",
  "/opt/google",
  "/usr/share/miniconda",
  "/usr/local/lib/heroku",
];
const TOOLS = ["CodeQL", "go", "node", "Python"];

const run = ({ dropRuntimes = DEFAULTS.dropRuntimes, floor = DEFAULTS.floor, freeGb = 50, toolCache, dockerFails = false } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "reclaim-disk-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const cache = join(directory, "toolcache");
    for (const tool of TOOLS) mkdirSync(join(cache, tool), { recursive: true });

    // One line per call: the arguments, tab-separated. Nothing is executed.
    writeFileSync(
      join(bin, "sudo"),
      `#!/usr/bin/env bash
(IFS=$'\\t'; printf '%s\\n' "$*") >> "${directory}/calls"
if [ "$1" = docker ] && [ "${dockerFails ? 1 : 0}" = 1 ]; then exit 1; fi
exit 0
`,
    );
    writeFileSync(
      join(bin, "df"),
      `#!/usr/bin/env bash
case "$*" in
  *--output=avail*) printf 'Avail\\n %sG\\n' "${freeGb}" ;;
  *) printf 'Filesystem Size Used Avail Use%% Mounted on\\n/dev/root 72G 10G %sG 14%% /\\n' "${freeGb}" ;;
esac
`,
    );
    chmodSync(join(bin, "sudo"), 0o755);
    chmodSync(join(bin, "df"), 0o755);
    writeFileSync(join(directory, "step.sh"), STEP.run);

    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: directory,
      DROP_RUNTIMES: String(dropRuntimes),
      MINIMUM_FREE_GB: String(floor),
      GITHUB_STEP_SUMMARY: join(directory, "summary"),
    };
    if (toolCache !== undefined) env.RUNNER_TOOL_CACHE = toolCache === "<cache>" ? cache : toolCache;

    // How a composite `shell: bash` step runs its script.
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(directory, "step.sh")], {
      encoding: "utf8",
      env,
    });
    const read = (name) => {
      try {
        return readFileSync(join(directory, name), "utf8");
      } catch {
        return "";
      }
    };
    const calls = read("calls").split("\n").filter(Boolean).map((line) => line.split("\t"));
    const removed = calls
      .filter(([command, ...args]) => command === "rm" && args.includes("-rf"))
      .flatMap(([, ...args]) => args.filter((arg) => !arg.startsWith("-")));
    return { ...result, cache, calls, removed, summary: read("summary"), output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const sorted = (paths) => [...paths].sort();

test("the step reads its inputs through env, with the documented defaults", () => {
  assert.equal(STEP.shell, "bash");
  assert.equal(STEP.env.DROP_RUNTIMES, "${{ inputs.drop-runtimes }}");
  assert.equal(STEP.env.MINIMUM_FREE_GB, "${{ inputs.minimum-free-gb }}");
  assert.equal(DEFAULTS.dropRuntimes, "false");
  assert.equal(DEFAULTS.floor, "40");
});

test("drop-runtimes: true deletes the JDKs and the whole tool cache's contents, plus the default set", () => {
  const result = run({ dropRuntimes: true, toolCache: "<cache>" });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(
    sorted(result.removed),
    sorted([...ALWAYS, "/usr/lib/jvm", ...TOOLS.map((tool) => join(result.cache, tool))]),
  );
});

test("drop-runtimes: false deletes only CodeQL from the tool cache, and no JDK", () => {
  const result = run({ dropRuntimes: false, toolCache: "<cache>" });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(sorted(result.removed), sorted([...ALWAYS, join(result.cache, "CodeQL")]));
});

// `${RUNNER_TOOL_CACHE:?}` is what keeps an unset or EMPTY variable from turning the tool-cache entry
// into `/*` or `/CodeQL`. `set -u` alone covers only unset, so both are driven.
for (const [label, toolCache] of [
  ["unset", undefined],
  ["empty", ""],
]) {
  for (const dropRuntimes of [true, false]) {
    test(`RUNNER_TOOL_CACHE ${label}, drop-runtimes: ${dropRuntimes}: aborts before any sudo call`, () => {
      const result = run({ dropRuntimes, toolCache });
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.stderr, /RUNNER_TOOL_CACHE/);
      assert.deepEqual(result.calls, [], "no sudo call may run");
      assert.ok(!result.removed.some((path) => path === "/*" || path === "/CodeQL" || /^\/[^/]*$/.test(path)));
    });
  }
}

test("a failing docker image prune does not fail the step, and the deletions after it still run", () => {
  const result = run({ toolCache: "<cache>", dockerFails: true });
  assert.equal(result.status, 0, result.output);
  assert.ok(result.calls.some(([command, ...args]) => command === "docker" && args.join(" ") === "image prune --all --force"));
  assert.ok(result.removed.includes("/usr/local/lib/heroku"));
});

test("free space below the floor fails with ::error:: and exit 1", () => {
  const result = run({ toolCache: "<cache>", floor: 40, freeGb: 39 });
  assert.equal(result.status, 1, result.output);
  assert.match(result.stderr, /^::error::only 39G free after reclaim; this job needs ~40G$/m);
  assert.match(result.summary, /### Runner disk/, "the summary is written before the floor check");
});

test("free space exactly at the floor passes", () => {
  const result = run({ toolCache: "<cache>", floor: 40, freeGb: 40 });
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, /^40G free after reclaim$/m);
  assert.doesNotMatch(result.output, /::error::/);
});

test("minimum-free-gb: 0 never fails", () => {
  const result = run({ toolCache: "<cache>", floor: 0, freeGb: 0 });
  assert.equal(result.status, 0, result.output);
});
