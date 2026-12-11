// Import-free: sparse checkouts ship this file without the release scripts.
import { pathToFileURL } from 'node:url';

const repo = 'eco-incorp/kitchen';

const fail = reason => { throw new Error(`Kitchen write approval: ${reason}`); };
const positiveId = id => Number.isSafeInteger(id) && id > 0;

// Every write runs from main. Kitchen EVM release, deploy, verification and fee writers (`--evm-line`) may also run from a
// maintenance branch `releases/kitchen-evm/<M>.<m>.x`; their scripts bind the release to that line.
export async function requireWriteApproval(environment, env = process.env, request = fetch, { evmLine = false } = {}) {
  const { GH_TOKEN: token, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: sha } = env;
  const line = /^refs\/heads\/(releases\/kitchen-evm\/(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.x)$/.exec(env.GITHUB_REF ?? '');
  const branch = env.GITHUB_REF === 'refs/heads/main' ? 'main'
    : evmLine && line ? line[1] : undefined;
  if (env.GITHUB_REPOSITORY !== repo || !branch ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || attempt !== '1' || !/^[1-9]\d*$/.test(id ?? '') ||
      !positiveId(Number(id)) || !/^[a-f0-9]{40}$/.test(sha ?? '') || !token?.trim() ||
      !/^[a-z][a-z0-9-]*$/.test(environment ?? '')) {
    fail('requires a fresh dispatch from main, or from a Kitchen EVM maintenance branch for an EVM writer, in the Kitchen repository');
  }

  const read = path => request(`https://api.github.com/repos/${repo}/${path}`, {
    redirect: 'error', signal: AbortSignal.timeout(15_000), headers: {
      accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
    },
  }).then(response => {
    if (!response.ok) throw new Error('approval API refused the request');
    return response.json();
  }).catch(() => fail('could not read the GitHub protection or review state'));
  const [run, policy, reviews] = await Promise.all([
    read(`actions/runs/${id}`), read(`environments/${environment}`), read(`actions/runs/${id}/approvals`),
  ]);
  if (run?.id !== Number(id) || run.run_attempt !== 1 || run.event !== 'workflow_dispatch' ||
      run.head_branch !== branch || run.head_sha !== sha || !positiveId(run.actor?.id)) {
    fail('GitHub run does not match the fresh dispatch');
  }

  const rule = Array.isArray(policy?.protection_rules) &&
    policy.protection_rules.find(rule => rule?.type === 'required_reviewers');
  if (policy?.name !== environment || !positiveId(policy.id) || !rule ||
      typeof rule.prevent_self_review !== 'boolean' || !Array.isArray(rule.reviewers) ||
      !rule.reviewers.some(entry => positiveId(entry?.reviewer?.id))) {
    fail('could not verify the required reviewers policy on the write environment');
  }

  const matching = Array.isArray(reviews) && reviews.filter(review => Array.isArray(review?.environments) &&
    review.environments.some(entry => entry?.id === policy.id && entry.name === environment));
  if (!matching?.length || !matching.every(review => review.state === 'approved' &&
      positiveId(review.user?.id) && (!rule.prevent_self_review || review.user.id !== run.actor.id))) {
    fail('no valid GitHub approval for this environment and run');
  }
}

// `[--evm-line] <environment>`: the flag opts a Kitchen EVM release, deploy, verification or fee writer into maintenance lines.
export function approvalArguments(argv) {
  const evmLine = argv[0] === '--evm-line';
  return { environment: argv[evmLine ? 1 : 0], evmLine };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { environment, evmLine } = approvalArguments(process.argv.slice(2));
  await requireWriteApproval(environment, process.env, fetch, { evmLine }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
