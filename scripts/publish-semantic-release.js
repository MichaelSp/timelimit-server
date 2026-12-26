'use strict';

// Release tags reserve a version and record the immutable staging manifest digest.
const { execFileSync, spawnSync } = require('node:child_process');

const image = 'ghcr.io/michaelsp/timelimit-server/timelimit';
const repository = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN;
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const marker = 'semantic-release-image ';
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function body(version, digest) {
  return `Image: \`${image}:${version}\`\nDigest: \`${digest}\``;
}

function verifyRemoteTag(version) {
  const local = git('rev-parse', '--verify', `refs/tags/${version}`);
  const result = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', `refs/tags/${version}`], { encoding: 'utf8' });
  if (result.status !== 0 || result.stdout.trim() !== `${local}\trefs/tags/${version}`) {
    throw new Error(`Release tag ${version} changed or could not be verified`);
  }
}

async function github(path, options = {}) {
  return fetch(`${api}/repos/${repository}${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {})
    }
  });
}

async function registryDigest(version) {
  const auth = await fetch('https://ghcr.io/token?scope=repository:michaelsp/timelimit-server/timelimit:pull');
  if (!auth.ok) throw new Error(`Registry authentication failed: ${auth.status}`);
  const { token: registryToken } = await auth.json();
  if (!registryToken) throw new Error('Registry did not return a token');
  const response = await fetch(`https://ghcr.io/v2/michaelsp/timelimit-server/timelimit/manifests/${version}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${registryToken}`,
      Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'
    }
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Registry lookup failed for ${version}: ${response.status}`);
  const digest = response.headers.get('docker-content-digest');
  if (!digestPattern.test(digest || '')) throw new Error(`Missing registry digest for ${version}`);
  return digest;
}

async function finish(version, digest) {
  if (!digestPattern.test(digest)) throw new Error(`Invalid digest for ${version}`);
  verifyRemoteTag(version);
  const releasePath = `/releases/tags/${encodeURIComponent(version)}`;
  const release = await github(releasePath);
  if (release.status !== 404 && !release.ok) throw new Error(`Release lookup failed for ${version}: ${release.status}`);
  if (release.ok) {
    const existing = await release.json();
    if (existing.tag_name !== version || existing.draft || existing.prerelease) {
      throw new Error(`Conflicting GitHub release ${version}`);
    }
  }
  let published = await registryDigest(version);
  if (published && published !== digest) throw new Error(`Conflicting image ${version}: ${published}`);
  if (!published) {
    execFileSync('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', `${image}:${version}`, `${image}@${digest}`], { stdio: 'inherit' });
    published = await registryDigest(version);
    if (published !== digest) throw new Error(`Image digest mismatch after publishing ${version}`);
  }
  if (release.status === 404) {
    verifyRemoteTag(version);
    const created = await github('/releases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: version, body: body(version, digest) })
    });
    if (!created.ok) throw new Error(`Release creation failed for ${version}: ${created.status} ${await created.text()}`);
  }
}

async function recover() {
  const branch = process.env.RELEASE_BRANCH_REF || 'HEAD';
  const refs = git('for-each-ref', '--format=%(refname:strip=2)%00%(objecttype)%00%(contents:subject)', 'refs/tags');
  if (!refs) return;
  for (const line of refs.split('\n')) {
    const [version, type, subject] = line.split('\0');
    if (type !== 'tag' || !subject.startsWith(marker)) continue;
    if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) throw new Error(`Invalid managed tag ${version}`);
    const digest = subject.slice(marker.length);
    const commit = git('rev-parse', '--verify', `${version}^{commit}`);
    const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', commit, branch]);
    if (ancestry.status !== 0) throw new Error(`Managed release ${version} is not on the release branch`);
    await finish(version, digest);
  }
}

async function publish(version, commit, digest) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) || !digestPattern.test(digest)) throw new Error('Invalid release version or digest');
  if (git('rev-parse', '--verify', 'HEAD^{commit}') !== commit) throw new Error('Release commit is not checked out');
  const existing = await registryDigest(version);
  if (existing && existing !== digest) throw new Error(`Conflicting image ${version}: ${existing}`);
  execFileSync('docker', ['buildx', 'imagetools', 'inspect', `${image}@${digest}`], { stdio: 'inherit' });
  const remote = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', `refs/tags/${version}`], { stdio: 'inherit' });
  if (remote.status !== 2) throw new Error(`Release tag ${version} exists or cannot be checked`);
  const branch = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/master'], { encoding: 'utf8' });
  if (branch.status !== 0 || branch.stdout.trim() !== `${commit}\trefs/heads/master`) {
    throw new Error('Release branch advanced or could not be verified; refusing to reserve a tag');
  }
  // Ref creation is non-forcing, so another writer cannot replace an existing tag.
  git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'tag', '-a', version, commit, '-m', `${marker}${digest}`);
  execFileSync('git', ['push', 'origin', `refs/tags/${version}:refs/tags/${version}`], { stdio: 'inherit' });
  await finish(version, digest);
}

if (require.main === module) {
  (async () => {
    if (!repository || !token) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required');
    const [command, ...args] = process.argv.slice(2);
    if (command === 'recover' && !args.length) await recover();
    else if (command === 'publish' && args.length === 3) await publish(...args);
    else throw new Error('Usage: publish-semantic-release.js recover | publish VERSION COMMIT DIGEST');
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { recover, publish };
