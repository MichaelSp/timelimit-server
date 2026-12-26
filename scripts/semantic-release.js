'use strict';

const { execFileSync, spawnSync } = require('node:child_process');

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

function isAncestor(ancestor, descendant) {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base failed: ${result.stderr?.toString() || result.error || result.status}`);
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i] ? 1 : -1;
  }
  return 0;
}

function breakingFooter(message) {
  const lines = message.trim().split(/\r?\n/);
  const trailer = /^(?:BREAKING CHANGE|[A-Za-z0-9-]+)(?::[ \t]*\S|[ \t]+#\S)/;
  let fence = null;
  let footer = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    if (!footer && !lines[i - 1].trim() && trailer.test(line)) footer = true;
    if (footer && /^(?:BREAKING CHANGE|BREAKING-CHANGE):[ \t]*\S/.test(line)) return true;
  }
  return false;
}

function calculateRelease() {
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const branchHead = git('rev-parse', '--verify', `${process.env.RELEASE_BRANCH_REF || 'HEAD'}^{commit}`);
  if (!isAncestor(head, branchHead)) throw new Error('Checkout is not on the release branch');
  const tags = git('tag', '--list').split('\n').flatMap(name => {
    const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(name);
    if (!match) return [];
    return [{ name, parts: match.slice(1).map(BigInt), commit: git('rev-parse', '--verify', `${name}^{commit}`) }];
  });

  // A later queued run may already have released a descendant of this checkout.
  if (tags.some(tag => tag.commit !== head && isAncestor(head, tag.commit) && isAncestor(tag.commit, branchHead))) return null;

  const reachable = tags.filter(tag => isAncestor(tag.commit, head)).sort(compareVersions);
  const previous = reachable.at(-1);
  if (previous && reachable.some(tag => !isAncestor(tag.commit, previous.commit))) {
    throw new Error('Stable release tags have an ambiguous history');
  }

  const range = previous ? `${previous.commit}..${head}` : head;
  const messages = git('log', '--format=%B%x00', range).split('\0');
  let bump = 0;
  for (const message of messages) {
    const subject = message.trimStart().split('\n', 1)[0];
    const conventional = /^(\w+)(?:\([^\r\n()]+\))?(!)?:[ \t]+\S/.exec(subject);
    if ((conventional && conventional[2]) || breakingFooter(message)) {
      bump = 3;
      break;
    }
    const type = conventional?.[1].toLowerCase();
    if (type === 'feat') bump = Math.max(bump, 2);
    if (type === 'fix' || type === 'perf') bump = Math.max(bump, 1);
  }
  if (!bump) return null;

  const parts = previous ? [...previous.parts] : [0n, 0n, 0n];
  const index = 3 - bump;
  parts[index]++;
  for (let i = index + 1; i < parts.length; i++) parts[i] = 0n;
  const version = `v${parts.join('.')}`;
  if (tags.some(tag => tag.name === version)) {
    throw new Error(`Release tag ${version} already exists`);
  }
  return { version, commit: head };
}

try {
  const release = calculateRelease();
  if (release) {
    console.log(`release=true\nversion=${release.version}\ncommit=${release.commit}`);
  } else {
    console.log('release=false');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
