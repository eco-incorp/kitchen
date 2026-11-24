// Resolves one field of one network out of `.github/chains.json`, for the deploy workflows.
//
// Usage: node .github/scripts/chain.mjs --target <evm|svm> --chain <name> --field <field>
//
// WHY A SCRIPT AND NOT A `case`. Every deploy workflow needs the same two facts about a network —
// which endpoint to talk to, and which identity to assert before broadcasting — and there are multiple
// workflows and networks. As `case` arms those are copies to keep in agreement, and the
// failure when they disagree is the bad kind: a chain whose arm names another chain's endpoint
// deploys to the wrong network, and a CREATE3 salt spent on the wrong chain is unrecoverable. One
// table with one reader means a network is configured once.
//
// --field rpc returns the configured URL; callers must capture and mask it before logging.
// Alchemy credentials come from the environment, never command-line arguments.
//
// NAMES ARE OURS. `<chain>-<network>`, so a dispatch reads `base-mainnet` / `base-testnet` /
// `solana-devnet` rather than a vendor's rollup name. Alchemy's own slug is a separate field for
// exactly that reason — `base-testnet` is `base-sepolia` to them, and the day it is not, this table
// changes and nothing else does.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { rpcUrl } from "./chain-rpc.mjs";

const TABLE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "chains.json");

const arg = (name, { required = true } = {}) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) {
    if (required) {
      throw new Error(`missing --${name}`);
    }

    return undefined;
  }

  return process.argv[index + 1];
};

// `--table` exists for the tests, which drive this against fixtures rather than the real table.
const table = JSON.parse(readFileSync(arg("table", { required: false }) ?? TABLE, "utf8"));
const target = arg("target");
const networks = table[target];
if (!networks) {
  throw new Error(`--target must be one of ${Object.keys(table).filter((key) => key !== "$comment").join(", ")} — got ${target}`);
}

const chain = arg("chain");
const entry = networks[chain];
if (!entry) {
  // The whole list, because the operator who typed a wrong name is the one who needs it, and a
  // dispatch that failed at the first step has cost nothing yet.
  throw new Error(`'${chain}' is not a ${target} network. Known: ${Object.keys(networks).join(", ")}`);
}

const field = arg("field");
if (field === "rpc" || (field === "host" && entry.publicRpc !== undefined)) {
  const endpoint = rpcUrl(entry, process.env.ALCHEMY_API_KEY);
  process.stdout.write(field === "host" ? new URL(endpoint).host : endpoint);
  process.exit(0);
}
// `host` is assembled rather than stored, so the table holds the slug — the thing that can differ
// from our own name — and not a hostname repeated thirty-six times. The field actually READ is
// therefore `alchemy`, and it goes through the same guard as any other: assembling first would turn
// a missing slug into the literal host `undefined.g.alchemy.com`, exit 0, and a run that dies later
// inside `cast chain-id` on a DNS failure for a host nobody typed.
const key = field === "host" ? "alchemy" : field;
const value = entry[key];
// `undefined` and empty both refuse: a field read as an empty string would reach `cast chain-id` as
// a missing expectation and compare successfully against nothing.
if (value === undefined || value === "") {
  const asked = key === field ? `'${field}'` : `'${key}' (which --field ${field} is built from)`;
  throw new Error(`${chain} has no ${asked}. It carries: ${Object.keys(entry).join(", ")}`);
}
process.stdout.write(field === "host" ? `${value}.g.alchemy.com` : String(value));
