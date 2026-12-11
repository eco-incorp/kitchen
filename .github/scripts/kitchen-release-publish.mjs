import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { assertReleaseManifest, childStatus, KITCHEN_REPO, protectedLine, releaseSource, sha256, validateRelease } from './release-artifacts.mjs';

const packageFiles = new Map([
  ['kitchen-evm', ['abis.json', 'pot-profile.json']],
  ['kitchen-svm', ['kitchen.so', 'kitchen-idl.json']],
]);
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha = /^[0-9a-f]{40}$/;
const registry = 'https://npm.pkg.github.com';
const extraInstallFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundledDependencies', 'bundleDependencies', 'scripts', 'bin', 'engines', 'os', 'cpu', 'libc', 'main', 'exports'];

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid ${label} JSON`);
  }
}

// A failed read before the first write leaves nothing published; say so instead of pointing at a tag that does not exist.
export function publishKitchen(dir, notes, env = process.env, run = execFileSync) {
  let wrote = false, last;
  const tracked = (command, args, options) => {
    if ((command === 'gh' && (args[0] === 'release' || args.includes('POST'))) || (command === 'npm' && args[0] === 'publish')) {
      wrote = true;
    }
    last = command;
    return run(command, args, options);
  };
  try {
    return publish(dir, notes, env, tracked);
  } catch (error) {
    if (wrote || (error.stdout === undefined && error.stderr === undefined)) throw error;
    throw new Error(`${last} failed before any write (${childStatus(error)}); nothing was published`, { cause: error });
  }
}

function publish(dir, notes, env, run) {
  const { RELEASE_PACKAGE: pkg, BASELINE: baseline, BASELINE_REF: baselineRef, VERSION: version, COMMIT: commit,
    GH_TOKEN: token } = env;
  if (env.PUBLISH !== 'true' || env.PLAN_ONLY !== 'false') throw new Error('Requires an explicit publish opt-in');
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('Publish requires a workflow dispatch');
  if (env.DEFAULT_BRANCH !== 'main' || env.GITHUB_REPOSITORY !== KITCHEN_REPO) {
    throw new Error('Publish only from default main in the Kitchen repository');
  }
  const source = releaseSource(env.GITHUB_REF, pkg);
  if (!token?.trim()) throw new Error('Missing job-scoped GitHub token');

  const artifacts = packageFiles.get(pkg);
  if (!artifacts || !stableVersion.test(version) || !stableVersion.test(baseline)
    || !sha.test(baselineRef) || !sha.test(commit) || env.GITHUB_SHA !== commit) {
    throw new Error('Missing or invalid release plan');
  }

  const stdio = ['ignore', 'pipe', 'pipe'];
  const childEnv = { PATH: env.PATH };
  const local = (tool, args) => run(tool, args, { env: childEnv, encoding: 'utf8', stdio }).trim();
  const prefix = `refs/tags/${pkg}-v`;
  const tag = `${pkg}-v${version}`;
  const baselineTag = `${prefix}${baseline}`;
  const tagRef = `refs/tags/${tag}`;
  const git = (...args) => local('git', args);
  // Release listings grow with history; keep projected output and a large buffer so reads never truncate.
  const gh = (...args) => run('gh', args, {
    env: { ...childEnv, GH_TOKEN: token, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, encoding: 'utf8', stdio,
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  const repo = `repos/${KITCHEN_REPO}`;
  const api = `${repo}/git`;
  if (git('rev-parse', 'HEAD') !== commit) throw new Error('Release checkout does not match the planned commit');

  const localTags = new Map(git('for-each-ref', '--format=%(objectname) %(refname)', `${prefix}*`)
    .split('\n').filter(Boolean).map(line => line.split(' ').reverse()));
  // GitHub "Latest" is numeric: it goes to this release only if no published stable release of the package is higher.
  const { gt } = createRequire(import.meta.url)('semver');
  // Read every page explicitly: each must be HTTP 200 with a JSON array, so an empty, 204 or malformed page fails closed
  // instead of reading as "no higher release". A page shorter than the page size is the last.
  const releases = [];
  for (let page = 1; ; page++) {
    if (page > 100) throw new Error('GitHub Releases listing exceeds 100 pages');
    const response = gh('api', '--include', `${repo}/releases?per_page=100&page=${page}`);
    const split = /\r?\n\r?\n/.exec(response);
    const status = /^HTTP\/\S+ (\d{3})/.exec(response)?.[1];
    const rows = split ? parseJson(response.slice(split.index + split[0].length), 'GitHub Releases page') : undefined;
    if (status !== '200' || !Array.isArray(rows)) throw new Error(`Invalid GitHub Releases page ${page}`);
    releases.push(...rows.map(({ tag_name, draft, prerelease } = {}) => ({ tag_name, draft, prerelease })));
    if (rows.length < 100) break;
  }
  if (releases.some(row => typeof row?.tag_name !== 'string' || typeof row.draft !== 'boolean' || typeof row.prerelease !== 'boolean')) {
    throw new Error('Invalid GitHub Release listing');
  }
  // The baseline is a published release; a listing without it is incomplete, not proof that nothing is higher.
  if (!releases.some(row => row.tag_name === `${pkg}-v${baseline}` && !row.draft && !row.prerelease)) {
    throw new Error(`GitHub Releases listing lacks the published baseline ${pkg}-v${baseline}`);
  }
  const latest = !releases.some(({ tag_name: name, draft, prerelease } = {}) => {
    const value = typeof name === 'string' && name.startsWith(`${pkg}-v`) ? name.slice(pkg.length + 2) : '';
    return draft === false && prerelease === false && stableVersion.test(value) && gt(value, version);
  });
  if (source.line) {
    const rules = parseJson(gh('api', `${repo}/rules/branches/${encodeURIComponent(source.branch)}`, '--paginate', '--slurp'),
      'branch rules');
    if (!Array.isArray(rules) || !protectedLine(rules.flat())) {
      throw new Error(`${source.branch} is not protected as a maintenance line; nothing was published`);
    }
  }
  if (localTags.has(tagRef)) throw new Error(`${tag} already exists locally`);
  if (localTags.get(baselineTag) !== baselineRef) throw new Error('Approved baseline ref moved');

  const files = [...artifacts, 'addresses.json', 'manifest.json'];
  for (const name of files) {
    const file = lstatSync(join(dir, name));
    if (!file.isFile() || !file.size) throw new Error(`Missing or invalid release file: ${name}`);
  }
  if (!readFileSync(notes, 'utf8').trim()) throw new Error('Missing release notes');
  const license = run('git', ['show', `${commit}:LICENSE.md`], { env: childEnv, stdio });
  if (!license.length) throw new Error('Missing committed LICENSE.md');

  const temp = mkdtempSync(join(env.RUNNER_TEMP, 'kitchen-packages-'));
  try {
    const stage = join(temp, 'package');
    const userconfig = join(temp, 'npmrc');
    const [owner] = KITCHEN_REPO.split('/');
    const name = `@${owner}/${pkg}`;
    const spec = `${name}@${version}`;
    const distTag = `release-${version}`;
    const npmFiles = [...files, 'LICENSE.md'];
    const expectedMetadata = {
      name, version, files: npmFiles,
      description: `Kitchen ${pkg === 'kitchen-evm' ? 'EVM' : 'SVM'} release artifacts`,
      license: 'SEE LICENSE IN LICENSE.md',
      repository: { type: 'git', url: `git+https://github.com/${KITCHEN_REPO}.git` },
      publishConfig: { registry },
    };
    mkdirSync(stage);
    writeFileSync(userconfig, '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n', { mode: 0o600 });
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(expectedMetadata, null, 2)}\n`);
    writeFileSync(join(stage, 'LICENSE.md'), license);
    for (const file of files) copyFileSync(join(dir, file), join(stage, file));

    const { manifest } = validateRelease(stage, pkg, version, artifacts);
    if (manifest.commit !== commit) throw new Error('Release files do not match the planned commit');
    assertReleaseManifest(manifest, tag, sha256(readFileSync(join(stage, 'addresses.json'))));

    const npm = (...args) => run('npm', [...args, '--userconfig', userconfig, '--globalconfig', '/dev/null',
      '--registry', registry, '--cache', join(temp, 'cache'), '--logs-max=0', '--ignore-scripts'], {
      cwd: stage, env: { ...childEnv, NODE_AUTH_TOKEN: token }, encoding: 'utf8', stdio,
    });
    const readRegistry = (allowMissing) => {
      let output;
      try {
        output = npm('view', spec, '--json', '--prefer-online');
      } catch (error) {
        if (allowMissing && error.stdout && parseJson(error.stdout, 'registry error')?.error?.code === 'E404') return undefined;
        throw error;
      }
      return parseJson(output, 'registry metadata');
    };
    const checkMirror = (metadata) => {
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || metadata.name !== name || metadata.version !== version
        || extraInstallFields.some(key => Object.hasOwn(metadata, key))) {
        throw new Error('Unexpected registry install metadata');
      }
      const listed = npm('dist-tag', 'ls', name).trim().split('\n');
      const tags = listed.filter(line => line.startsWith(`${distTag}:`));
      if (tags.length !== 1 || tags[0] !== `${distTag}: ${version}`) throw new Error('Unexpected registry dist-tag');
      // Publishing with --tag never moves npm `latest`; fail if anything pointed it at a lower maintenance patch.
      if (!latest && listed.includes(`latest: ${version}`)) throw new Error('Registry latest dist-tag points at a maintenance release');

      const { tarball, integrity, shasum } = metadata.dist ?? {};
      const url = typeof tarball === 'string' ? URL.parse(tarball) : null;
      if (!url || url.origin !== registry || url.username || url.password || url.search || url.hash) {
        throw new Error('Unexpected registry tarball URL');
      }
      if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity ?? '')) throw new Error('Missing SHA-512 mirror integrity');
      const download = mkdtempSync(join(temp, 'mirror-'));
      const packed = parseJson(npm('pack', url.href, '--json', '--pack-destination', download), 'registry pack');
      const filename = `${owner}-${pkg}-${version}.tgz`;
      if (!Array.isArray(packed) || packed.length !== 1 || packed[0]?.filename !== filename) {
        throw new Error('Invalid registry tarball name');
      }

      const archive = join(download, filename);
      const bytes = readFileSync(archive);
      if (integrity !== `sha512-${createHash('sha512').update(bytes).digest('base64')}`
        || (shasum !== undefined && shasum !== createHash('sha1').update(bytes).digest('hex'))) {
        throw new Error('Registry mirror integrity mismatch');
      }
      const expected = ['package/package.json', ...npmFiles.map(file => `package/${file}`)].sort();
      if (!isDeepStrictEqual(local('tar', ['-tf', archive]).split('\n').sort(), expected)) {
        throw new Error('Registry mirror has unexpected files');
      }
      const entries = local('tar', ['-tvf', archive]).split('\n');
      if (entries.length !== expected.length || entries.some(entry => !entry.startsWith('-'))) {
        throw new Error('Registry mirror entries must be regular files');
      }
      const extract = (file, maxBuffer) => run('tar', ['-xOf', archive, `package/${file}`], {
        env: childEnv, maxBuffer, stdio,
      });
      if (!isDeepStrictEqual(parseJson(extract('package.json', 1024 * 1024), 'mirror package'), expectedMetadata)) {
        throw new Error('Unexpected mirror install metadata');
      }
      for (const file of npmFiles) {
        const expected = readFileSync(join(stage, file));
        if (!expected.equals(extract(file, expected.length + 1))) throw new Error(`Registry mirror bytes differ: ${file}`);
      }
    };

    const present = readRegistry(true);
    if (present !== undefined) checkMirror(present);

    const requireRemoteTags = (created) => {
      const pages = parseJson(gh('api', `${api}/matching-refs/tags/${pkg}-v`, '--paginate', '--slurp'), 'remote refs');
      if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('Invalid remote package refs');
      const remoteTags = new Map();
      for (const entry of pages.flat()) {
        if (typeof entry?.ref !== 'string' || !entry.ref.startsWith(prefix) || !sha.test(entry.object?.sha)
          || remoteTags.has(entry.ref)) throw new Error('Invalid remote package refs');
        remoteTags.set(entry.ref, entry.object.sha);
      }
      if (!created && remoteTags.has(tagRef)) throw new Error(`${tag} already exists on origin`);
      if (created && remoteTags.get(tagRef) !== commit) throw new Error('Candidate tag moved during publication');
      if (created) remoteTags.delete(tagRef);
      if (remoteTags.size !== localTags.size || [...localTags].some(([ref, id]) => remoteTags.get(ref) !== id)) {
        throw new Error('The remote package tags changed after planning');
      }
    };
    const requireCurrentSource = () => {
      if (gh('api', `${api}/ref/heads/${source.branch}`, '--jq', '.object.sha') !== commit) {
        throw new Error(`Release source moved on ${source.branch} since dispatch`);
      }
    };
    const requireCandidateTag = () => {
      if (gh('api', `${api}/ref/tags/${tag}`, '--jq', '.object.sha') !== commit) {
        throw new Error('Candidate tag moved during publication');
      }
    };
    requireRemoteTags(false);
    requireCurrentSource();

    // Create (never update) the ref so a racing publisher cannot reuse the candidate tag.
    gh('api', `${api}/refs`, '--method', 'POST', '-f', `ref=${tagRef}`, '-f', `sha=${commit}`);
    try {
      gh('release', 'create', tag, ...files.map(file => join(stage, file)), '--repo', KITCHEN_REPO,
        '--verify-tag', '--draft', '--title', tag, '--notes-file', notes);
      requireCandidateTag();
      requireCurrentSource();
      requireRemoteTags(true);
      gh('release', 'edit', tag, '--repo', KITCHEN_REPO, '--draft=false', `--latest=${latest}`);
    } catch (error) {
      throw new Error(`${tag} was created; inspect the tag and release before retrying`, { cause: error });
    }

    try {
      requireCandidateTag();
      if ((gh('api', `${repo}/releases/latest`, '--jq', '.tag_name') === tag) !== latest) {
        throw new Error(`GitHub Latest release does not match the numeric policy (${tag} latest: ${latest})`);
      }
      const release = parseJson(gh('api', `${repo}/releases/tags/${tag}`), 'published GitHub Release');
      if (!Number.isSafeInteger(release?.id) || release.id <= 0 || release.tag_name !== tag
        || release.draft !== false || release.prerelease !== false || typeof release.published_at !== 'string'
        || !Number.isFinite(Date.parse(release.published_at))) {
        throw new Error('Unexpected published GitHub Release state');
      }
      const pages = parseJson(gh('api', `${repo}/releases/${release.id}/assets`, '--paginate', '--slurp'), 'release assets');
      if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('Invalid GitHub Release assets response');
      const expected = new Set(files);
      const seen = new Set();
      for (const asset of pages.flat()) {
        if (seen.has(asset?.name)) throw new Error(`Duplicate GitHub Release asset: ${asset.name}`);
        if (!expected.delete(asset?.name) || asset.state !== 'uploaded') throw new Error('Unexpected GitHub Release assets');
        seen.add(asset.name);
        const bytes = readFileSync(join(stage, asset.name));
        // The Releases API reports the server-computed SHA-256 digest for each uploaded asset.
        if (asset.size !== bytes.length || asset.digest !== `sha256:${sha256(bytes)}`) {
          throw new Error(`GitHub Release asset bytes differ: ${asset.name}`);
        }
      }
      if (expected.size) throw new Error(`Missing GitHub Release assets: ${[...expected].join(', ')}`);
    } catch (error) {
      const detail = error.stdout === undefined && error.stderr === undefined ? `: ${error.message}` : '';
      throw new Error(`${tag} promotion attempted; verify the tag and release readback before retrying${detail}`, { cause: error });
    }

    try {
      if (present === undefined) npm('publish', '.', '--tag', distTag);
      checkMirror(readRegistry(false));
    } catch (error) {
      throw new Error(`GitHub Release ${tag} is published; inspect only the package mirror`, { cause: error });
    }

    console.log(`Published ${tag} and verified ${spec}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    publishKitchen(...process.argv.slice(2, 4));
  } catch (error) {
    const childFailure = error.stdout !== undefined || error.stderr !== undefined || error instanceof SyntaxError;
    console.error(childFailure ? 'Release command failed; inspect the tag, release and mirror before retrying' : error.message);
    process.exitCode = 1;
  }
}
