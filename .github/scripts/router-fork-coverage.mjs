// Refuses unless the Router fork suites ACTUALLY RAN.
//
// Usage: node .github/scripts/router-fork-coverage.mjs <forge-test-json> [--suite <id>]...
//        [--manifest <path>] [--summary <path>]
//
// A skipped Foundry suite can exit successfully. Require the expected cases to pass.
//
// So the job asserts the RESULT instead of the exit code. Coverage is a NAMED LIST
// (`.github/router-fork-coverage.json`) and every name in it has to come back `Success`. Four
// different ways for coverage to leave quietly are all refused here:
//
//   renamed/deleted case  -> named in the manifest, absent from the report
//   unregistered addition -> in the report, absent from the manifest
//   skipped case          -> present, status Skipped; the failure above
//   failed case           -> present, status Failure; `forge` already exits non-zero, but a
//                            passing-count check that ignored status would be a lie waiting
//
// WHY A NAMED LIST AND NOT A COUNT. A count cannot tell a rename from a swap of one case for
// another, and the thing being guarded is that SPECIFIC pools on SPECIFIC chains were traded
// against.
import { readFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = resolve(HERE, "..", "router-fork-coverage.json");

const flag = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};

// Repeatable: `--suite A --suite B`. Absent means "every suite in the manifest", which is what the
// combined run asserts; the per-chain runs each name their own.
const flagAll = (name) =>
  process.argv.reduce((acc, arg, i) => (arg === `--${name}` && process.argv[i + 1] ? [...acc, process.argv[i + 1]] : acc), []);

const die = (...lines) => {
  for (const line of lines) {
    console.error(line);
  }
  process.exit(1);
};

const reportPath = process.argv[2];
if (!reportPath || reportPath.startsWith("--")) {
  die("usage: router-fork-coverage.mjs <forge-test-json> [--suite <id>]... [--manifest <p>] [--summary <p>]");
}

const manifest = JSON.parse(readFileSync(flag("manifest") ?? DEFAULT_MANIFEST, "utf8"));
const expectedSuites = flagAll("suite");
for (const id of expectedSuites) {
  if (!manifest.suites[id]) {
    die(`REFUSING: --suite '${id}' is not in the manifest. Known: ${Object.keys(manifest.suites).join(", ")}`);
  }
}
const wanted = expectedSuites.length > 0 ? expectedSuites : Object.keys(manifest.suites);

// A `forge test --json` run that died before emitting a report leaves an empty or truncated file.
// Parsed explicitly so that arrives as "the run produced no report" rather than as a stack trace
// from `JSON.parse`, which reads like a bug in this script instead of a failed test run.
let report;
try {
  const raw = readFileSync(reportPath, "utf8").trim();
  if (raw === "") {
    die(
      `REFUSING: ${reportPath} is empty — \`forge test --json\` produced no report.`,
      "The run died before any suite finished, so nothing was exercised. Its output above says why;",
      "the usual cause is an endpoint that cannot serve the suite's pinned block (an `ERROR",
      "sharedbackend: Failed to send/recv` line means the RPC, not the test).",
    );
  }
  report = JSON.parse(raw);
} catch (error) {
  if (error?.code === "ENOENT") {
    die(`REFUSING: ${reportPath} does not exist — \`forge test --json\` never wrote a report.`);
  }
  if (error instanceof SyntaxError) {
    die(`REFUSING: ${reportPath} is not valid JSON (${error.message}).`);
  }
  throw error;
}

const problems = [];
const rows = [];

for (const id of wanted) {
  const suite = manifest.suites[id];
  const result = report[id];
  if (!result) {
    problems.push(
      `${id}: the run reported NOTHING for this suite. It was renamed, moved, or never selected by ` +
        `the --match-path that ran. Reported: ${Object.keys(report).join(", ") || "(nothing)"}`,
    );
    continue;
  }

  const results = result.test_results ?? {};
  const expected = new Set(suite.tests);
  const reported = Object.keys(results);

  const missing = suite.tests.filter((name) => !(name in results));
  const unregistered = reported.filter((name) => !expected.has(name));
  const notPassing = reported
    .filter((name) => expected.has(name) && results[name]?.status !== "Success")
    .map((name) => `${name} => ${results[name]?.status}`);

  // Report a skipped or reverted setUp() directly rather than treating it as an unregistered case.
  const setUpResult = results["setUp()"];
  if (setUpResult) {
    if (setUpResult.status === "Skipped") {
      problems.push(
        `${id}: SKIPPED ENTIRELY — \`setUp()\` => Skipped, so none of its ${suite.tests.length} cases ran.\n` +
          `    Set RUN_FORK_TESTS=true and provide ${suite.rpcEnv} to run it; a skipped fork suite is NOT a passing one.`,
      );
    } else {
      problems.push(
        `${id}: \`setUp()\` => ${setUpResult.status} (${setUpResult.reason ?? "no reason given"}), so no case ran.\n` +
          `    A ForkCredentialsMissing reason means ${suite.rpcEnv} was empty; anything else is a real failure.`,
      );
    }
    continue;
  }

  if (missing.length > 0) {
    problems.push(
      `${id}: the manifest names ${missing.length} case(s) the run never reported — renamed or deleted:\n` +
        missing.map((name) => `      ${name}`).join("\n"),
    );
  }
  if (unregistered.length > 0) {
    problems.push(
      `${id}: the run reported ${unregistered.length} case(s) this file does not name, so nothing asserts their outcome:\n` +
        unregistered.map((name) => `      ${name}`).join("\n") +
        `\n    Add each to \`.github/router-fork-coverage.json\`.`,
    );
  }
  if (notPassing.length > 0) {
    problems.push(
      `${id}: ${notPassing.length} named case(s) did not pass:\n` + notPassing.map((line) => `      ${line}`).join("\n"),
    );
  }

  if (missing.length === 0 && unregistered.length === 0 && notPassing.length === 0) {
    rows.push({ id, suite, count: suite.tests.length });
  }
}

if (problems.length > 0) {
  die("REFUSING: Router fork coverage is not what `.github/router-fork-coverage.json` says it is.", "", ...problems.map((p) => `  - ${p}`));
}

const lines = rows.map(
  ({ id, suite, count }) => `| \`${id.split(":")[1]}\` | ${suite.chain} | ${suite.block.toLocaleString("en-US")} | ${count} | ${suite.what} |`,
);
const total = rows.reduce((sum, row) => sum + row.count, 0);
const table = [
  `Router fork coverage VERIFIED: ${total} real fork cases executed against pinned blocks.`,
  "",
  "| Suite | Chain | Pinned block | Cases | What it exercises |",
  "| --- | --- | ---: | ---: | --- |",
  ...lines,
].join("\n");

console.log(table);
const summary = flag("summary") ?? process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  appendFileSync(summary, `### Router fork coverage\n\n${table}\n\n`);
}
