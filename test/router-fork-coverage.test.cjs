// Drives `.github/scripts/router-fork-coverage.mjs` with SYNTHETIC `forge test --json` reports, to
// reach the refusals a green tree never reaches, and holds `.github/router-fork-coverage.json` to
// the Solidity it claims to describe.
//
// Synthetic reports verify that skipped or incomplete runs fail. The manifest tests below
// check that every fork test is registered without requiring an archive RPC.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");

const ROOT = resolve(__dirname, "..");
const GUARD = join(ROOT, ".github", "scripts", "router-fork-coverage.mjs");
const MANIFEST_PATH = join(ROOT, ".github", "router-fork-coverage.json");
const MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

const BASE = "test/router/RouterFork.t.sol:RouterForkTest";
const BSC = "test/router/RouterInfinityFork.t.sol:RouterInfinityForkTest";
const ETH = "test/router/RouterUsdtFork.t.sol:RouterUsdtForkTest";

// `--summary` to a scratch file rather than letting the script inherit GITHUB_STEP_SUMMARY: under
// `act` or a self-hosted runner that variable is set, and a test run would otherwise append its
// synthetic tables to the real job summary.
const runGuard = (report, extra = []) => {
  const dir = mkdtempSync(join(tmpdir(), "router-fork-"));
  try {
    const reportPath = join(dir, "report.json");
    writeFileSync(reportPath, typeof report === "string" ? report : JSON.stringify(report));
    const result = spawnSync(process.execPath, [GUARD, reportPath, "--summary", join(dir, "summary.md"), ...extra], {
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// A report in which every case named by the manifest passed.
const passingReport = (suiteIds = Object.keys(MANIFEST.suites)) =>
  Object.fromEntries(
    suiteIds.map((id) => [
      id,
      { duration: { secs: 1, nanos: 0 }, test_results: Object.fromEntries(MANIFEST.suites[id].tests.map((name) => [name, { status: "Success" }])) },
    ]),
  );

test("a report where every named case passed is accepted, and says how many ran", () => {
  const { status, stdout } = runGuard(passingReport());
  assert.equal(status, 0, stdout);
  const total = Object.values(MANIFEST.suites).reduce((sum, suite) => sum + suite.tests.length, 0);
  assert.match(stdout, new RegExp(`${total} real fork cases`));
  // The pinned blocks belong in the evidence: a run that cannot say which block it forked has not
  // said anything reproducible.
  for (const suite of Object.values(MANIFEST.suites)) {
    assert.ok(stdout.includes(suite.block.toLocaleString("en-US")), `summary omits the pinned block ${suite.block}`);
  }
});

// Foundry reports a skipped setUp() as a single result and exits zero.
test("the skip that `forge test` exits 0 on is refused, and named as a skip", () => {
  const skipped = {
    [BASE]: { test_results: { "setUp()": { status: "Skipped", reason: "skipped" } } },
    [BSC]: { test_results: { "setUp()": { status: "Skipped", reason: "skipped" } } },
    [ETH]: { test_results: { "setUp()": { status: "Skipped", reason: "skipped" } } },
  };
  const { status, stderr } = runGuard(skipped);
  assert.equal(status, 1);
  assert.match(stderr, /REFUSING/);
  assert.match(stderr, /SKIPPED ENTIRELY/);
  // Every suite reported, not just the first — a guard that stopped at the first problem would hide
  // the rest of the gap behind one fix.
  assert.match(stderr, /BASE_RPC_URL/);
  assert.match(stderr, /BSC_RPC_URL/);
  assert.match(stderr, /ETHEREUM_RPC_URL/);
  assert.match(stderr, /a skipped fork suite is NOT a passing one/);
});

test("a setUp that reverted on missing credentials is refused, and reads as a credential problem", () => {
  const { status, stderr } = runGuard(
    { [BASE]: { test_results: { "setUp()": { status: "Failure", reason: 'ForkCredentialsMissing("BASE_RPC_URL")' } } } },
    ["--suite", BASE],
  );
  assert.equal(status, 1);
  assert.match(stderr, /ForkCredentialsMissing\("BASE_RPC_URL"\)/);
  assert.match(stderr, /no case ran/);
});

test("a renamed case is refused — the manifest names it, the run never reported it", () => {
  const report = passingReport([BASE]);
  const results = report[BASE].test_results;
  results["testSwapV3_UniswapV3_renamed()"] = results["testSwapV3_UniswapV3()"];
  delete results["testSwapV3_UniswapV3()"];
  const { status, stderr } = runGuard(report, ["--suite", BASE]);
  assert.equal(status, 1);
  assert.match(stderr, /renamed or deleted/);
  assert.match(stderr, /testSwapV3_UniswapV3\(\)/);
});

test("a case the manifest does not name is refused — nothing would assert its outcome", () => {
  const report = passingReport([BASE]);
  report[BASE].test_results["testSwapV3_SomeNewVenue()"] = { status: "Success" };
  const { status, stderr } = runGuard(report, ["--suite", BASE]);
  assert.equal(status, 1);
  assert.match(stderr, /does not name/);
  assert.match(stderr, /testSwapV3_SomeNewVenue\(\)/);
});

test("a named case that failed is refused", () => {
  const report = passingReport([BASE]);
  report[BASE].test_results["testSwapV4_UniswapV4()"] = { status: "Failure", reason: "assertion failed" };
  const { status, stderr } = runGuard(report, ["--suite", BASE]);
  assert.equal(status, 1);
  assert.match(stderr, /did not pass/);
  assert.match(stderr, /testSwapV4_UniswapV4\(\) => Failure/);
});

test("a suite absent from the report is refused, not treated as vacuously covered", () => {
  const { status, stderr } = runGuard(passingReport([BASE]));
  assert.equal(status, 1);
  assert.match(stderr, /reported NOTHING for this suite/);
  assert.ok(stderr.includes(BSC));
  assert.ok(stderr.includes(ETH));
});

test("an empty or unparseable report is refused rather than read as zero problems", () => {
  assert.match(runGuard("").stderr, /is empty/);
  assert.equal(runGuard("").status, 1);
  assert.match(runGuard("{ not json").stderr, /not valid JSON/);
  assert.equal(runGuard("{ not json").status, 1);
});

test("--suite refuses a name the manifest does not carry", () => {
  const { status, stderr } = runGuard(passingReport(), ["--suite", "test/router/Nope.t.sol:Nope"]);
  assert.equal(status, 1);
  assert.match(stderr, /is not in the manifest/);
});

// ---------------------------------------------------------------------------------------------
// The manifest against the Solidity it describes. No credentials, no forge — these run in ordinary
// CI, which is the point: they are what catches an unregistered case on a PR from a repo fork.
// ---------------------------------------------------------------------------------------------

// Blanks comment bodies — and, for a caller that wants CODE rather than text, string bodies too.
// Newlines survive either way, so a reported position still points at the right line.
//
// Comments are not declarations: without this, `// function testDisabled() public {}` demands a
// manifest entry for a case forge will never run, and adding it makes the RUNTIME guard refuse it
// as renamed-or-deleted. Neither is a `FORK_BLOCK` or a `vm.envOr` that has been commented out.
//
// A SINGLE PASS, not a pair of regexes. `/\*[\s\S]*?\*//g` plus `//[^\n]*/g` has no idea which
// construct it is inside: a `/*` written inside a `//` comment pairs with any later `*/` and
// deletes every real declaration between them, and an unregistered case in that span then passes.
//
// `blankStrings` is why the two tests below read the file differently. The declaration scan must
// not see a declaration written inside a string literal; the pin/RPC test asserts ON string
// literals (`vm.envOr("BASE_RPC_URL"`), so blanking them there would assert nothing at all.
const strip = (source, blankStrings) => {
  let out = "";
  let state = "code";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const following = source[index + 1];
    // Newlines survive every state, so a reported position still points at the right line.
    const blank = character === "\n" ? "\n" : " ";
    if (state === "code") {
      if (character === "/" && following === "/") {
        state = "line";
        out += "  ";
        index += 1;
      } else if (character === "/" && following === "*") {
        state = "block";
        out += "  ";
        index += 1;
      } else if (character === '"' || character === "'") {
        state = "string";
        quote = character;
        out += blankStrings ? " " : character;
      } else {
        out += character;
      }
    } else if (state === "line") {
      state = character === "\n" ? "code" : state;
      out += blank;
    } else if (state === "block") {
      if (character === "*" && following === "/") {
        state = "code";
        out += "  ";
        index += 1;
      } else {
        out += blank;
      }
    } else if (character === "\\") {
      // The escaped character is part of the string whatever it is, including a closing quote.
      out += blankStrings ? " " + (following === "\n" ? "\n" : " ") : character + (following ?? "");
      index += 1;
    } else {
      state = character === quote ? "code" : state;
      out += blankStrings ? blank : character;
    }
  }

  return out;
};

const read = (suite) => readFileSync(join(ROOT, "evm", suite.path), "utf8");

test("every suite's test functions are exactly the ones the manifest names", () => {
  for (const [id, suite] of Object.entries(MANIFEST.suites)) {
    const source = strip(read(suite), true);
    // Foundry treats any PUBLIC OR EXTERNAL function whose name starts with `test` as a case, and
    // nothing else — so that is what this matches, on the visibility rather than on the
    // indentation. Keying on four leading spaces disagreed with the runtime guard in both
    // directions: an `internal function test_helper()` was required in the manifest here and then
    // refused there as renamed-or-deleted (an unsatisfiable manifest), and a case indented any
    // other way was invisible here and surfaced only as "unregistered" in the credentialed job —
    // the case this test exists to catch WITHOUT credentials. No `forge fmt --check` runs anywhere
    // in CI, so the indentation was convention, not a rule.
    //
    // VISIBILITY IS NOT NECESSARILY THE NEXT TOKEN. Solidity takes `virtual`, `override` and
    // modifier invocations in any order after the parameter list, so `function testHidden()
    // virtual public` is a case forge collects. Everything up to the body is captured and scanned,
    // rather than requiring the keyword to sit immediately after the `)`.
    //
    // Captured with its parameter list so a FUZZ case (which forge reports as `name(uint256)`, not
    // `name()`) cannot silently be matched against a `name()` entry.
    const declared = [...source.matchAll(/\bfunction\s+(test[A-Za-z0-9_]*)\s*\(([^)]*)\)([^{;]*)[{;]/g)]
      .filter(([, , , attributes]) => /\b(public|external)\b/.test(attributes))
      .map(([, name, params]) => {
        assert.equal(params.trim(), "", `${suite.path}: ${name} takes parameters; forge reports fuzz cases with their types, so the manifest entry must carry them too`);
        return `${name}()`;
      });
    assert.ok(declared.length > 0, `${suite.path}: no public or external test functions found — did the file move, or the declarations change shape?`);
    assert.deepEqual(
      [...declared].sort(),
      [...suite.tests].sort(),
      `${id}: \`.github/router-fork-coverage.json\` disagrees with ${suite.path}. A case added here runs in the credentialed job and nothing asserts its outcome; a case removed there leaves the manifest naming a test that cannot run.`,
    );
  }
});

test("every suite's pinned block and RPC variable are the ones its Solidity uses", () => {
  for (const [id, suite] of Object.entries(MANIFEST.suites)) {
    const source = strip(read(suite), false);
    const pin = source.match(/uint256\s+constant\s+FORK_BLOCK\s*=\s*([0-9_]+);/);
    assert.ok(pin, `${suite.path}: no FORK_BLOCK constant — a fork suite that is not pinned reads chain head, and every amount it asserts moves with it`);
    assert.equal(
      Number(pin[1].replace(/_/g, "")),
      suite.block,
      `${id}: the manifest says block ${suite.block}, ${suite.path} pins ${pin[1]}. The job summary reports the manifest's number as the block that was forked.`,
    );
    assert.ok(
      source.includes(`vm.envOr("${suite.rpcEnv}"`),
      `${id}: the manifest fills ${suite.rpcEnv}, but ${suite.path} does not read it — the job would supply an endpoint the suite ignores and skip anyway`,
    );
  }
});

// `chain` is the field with no counterpart in the Solidity, so nothing above can hold it to
// anything: it selects the endpoint (`.github/scripts/chain.mjs`) and names the per-suite report
// file, and editing it alone is a break that compiles, passes every other check here, and only
// shows up as a suite run against the wrong network.
test("every suite's chain is a real network, unique, and the one its RPC variable names", () => {
  const networks = JSON.parse(readFileSync(join(ROOT, ".github", "chains.json"), "utf8")).evm;
  const seen = new Map();
  for (const [id, suite] of Object.entries(MANIFEST.suites)) {
    assert.ok(
      networks[suite.chain],
      `${id}: '${suite.chain}' is not a network in .github/chains.json, so the job cannot resolve an endpoint for it`,
    );
    // The report files are keyed by chain, so two suites sharing one would overwrite each other's
    // report and the guard would check the same run twice.
    assert.ok(
      !seen.has(suite.chain),
      `${id} and ${seen.get(suite.chain)} both claim '${suite.chain}'; the job keys each suite's report file by chain, so one would overwrite the other`,
    );
    seen.set(suite.chain, id);
    assert.equal(
      suite.rpcEnv,
      `${suite.chain.split("-")[0].toUpperCase()}_RPC_URL`,
      `${id}: '${suite.chain}' and ${suite.rpcEnv} name different chains. The workflow resolves the endpoint from \`chain\` and exports it as \`rpcEnv\`, so a mismatch points the suite at the wrong network.`,
    );
    // `rpcEnv` only carries the network PREFIX, and every network in the table has a same-prefix
    // `-testnet` sibling — so `base-mainnet` -> `base-testnet` agrees with `BASE_RPC_URL` and
    // passes everything above. The job would then fork Base Sepolia at a Base-mainnet block. These
    // suites swap against real pools at pinned mainnet heights; a testnet is never the right
    // answer, and this is the credential-free check, so it has to be caught here rather than in
    // the credentialed job's pool assertions.
    assert.ok(
      suite.chain.endsWith("-mainnet"),
      `${id}: '${suite.chain}' is not a mainnet. The suite pins block ${suite.block} against real pools, which exist on mainnet only.`,
    );
  }
});
