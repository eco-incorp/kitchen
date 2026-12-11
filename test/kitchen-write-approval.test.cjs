const assert = require('node:assert/strict');
const { test } = require('node:test');

const helper = import('../.github/scripts/kitchen-write-approval.mjs');
const environment = 'release-deploy';
const branch = 'refs/heads/main';
const sha = 'b'.repeat(40);
const env = {
  GH_TOKEN: 'fixture-token', GITHUB_REPOSITORY: 'eco-incorp/kitchen', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: sha, GITHUB_REF: branch,
};
const run = { id: 42, event: 'workflow_dispatch', head_branch: 'main', head_sha: sha, run_attempt: 1, actor: { id: 100 } };
const policy = { id: 61, name: environment, protection_rules: [
  { type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'Team', reviewer: { id: 9 } }] },
] };
const approval = { state: 'approved', user: { id: 101 }, environments: [{ id: policy.id, name: environment }] };

async function fixture({ variables = env, rule = policy, reviews = [approval], job = run, badStatus, release } = {}) {
  const { requireWriteApproval } = await helper;
  return requireWriteApproval(environment, variables, async (url, opts) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(opts.method ?? 'GET', 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.authorization, 'Bearer fixture-token');
    const path = new URL(url).pathname.slice('/repos/eco-incorp/kitchen/'.length);
    const resources = {
      [`environments/${environment}`]: rule,
      'actions/runs/42': job,
      'actions/runs/42/approvals': reviews,
    };
    assert.ok(Object.hasOwn(resources, path));
    return Response.json(resources[path], { status: path === badStatus ? 403 : 200 });
  }, { release });
}

test('a fresh dispatch with approved protection can write', async () => {
  await fixture();
});

test('only a release publisher may write from its package maintenance branch', async () => {
  const branch = 'releases/kitchen-evm/1.5.x';
  const variables = { ...env, GITHUB_REF: `refs/heads/${branch}`, RELEASE_PACKAGE: 'kitchen-evm' };
  const job = { ...run, head_branch: branch };
  await fixture({ variables, job, release: true });
  await fixture({ release: true });
  for (const options of [
    { variables, job },
    { variables, job: run, release: true },
    { variables: { ...variables, RELEASE_PACKAGE: 'kitchen-svm' }, job, release: true },
    { variables: { ...variables, GITHUB_REF: 'refs/heads/releases/kitchen-evm/1.5' }, job, release: true },
  ]) {
    await assert.rejects(fixture(options), /Kitchen write approval/);
  }
});

test('a configured reviewer can approve their own dispatch only when the policy permits it', async () => {
  const rule = { ...policy, protection_rules: [{ ...policy.protection_rules[0], prevent_self_review: false }] };
  const reviews = [{ ...approval, user: run.actor }];
  await fixture({ rule, reviews });
  await assert.rejects(fixture({ reviews }), /Kitchen write approval/);
});

test('auto-created environment, unavailable API, and unrelated or stale approvals do not authorize a write', async () => {
  for (const options of [
    { rule: { ...policy, protection_rules: [] } },
    { rule: { ...policy, protection_rules: [{ ...policy.protection_rules[0], reviewers: [] }] } },
    { rule: { ...policy, protection_rules: [{ ...policy.protection_rules[0], prevent_self_review: undefined }] } },
    { reviews: [] },
    { reviews: [{ ...approval, state: 'rejected' }] },
    { reviews: [{ ...approval, state: 'pending' }] },
    { reviews: [{ ...approval, state: 'bypassed' }] },
    { reviews: [{ ...approval, user: null }] },
    { reviews: [{ ...approval, user: run.actor }] },
    { reviews: [{ ...approval, environments: [{ ...approval.environments[0], id: 74 }] }] },
    { reviews: [{ ...approval, environments: [{ ...approval.environments[0], name: 'different-environment' }] }] },
    { variables: { ...env, GITHUB_RUN_ATTEMPT: '2' } },
    { variables: { ...env, GITHUB_EVENT_NAME: 'pull_request' } },
    { job: { ...run, head_sha: 'a'.repeat(40) } },
    { variables: { ...env, GITHUB_REF: 'refs/heads/topic' } },
    { badStatus: `environments/${environment}` },
    { badStatus: 'actions/runs/42/approvals' },
  ]) {
    await assert.rejects(fixture(options), /Kitchen write approval/);
  }
});
