'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, 'semantic-release.js');

function repository(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'semantic-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    RELEASE_BRANCH_REF: 'refs/heads/master',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'master');
  const commit = message => git('commit', '--allow-empty', '-q', '-m', message);
  const run = () => spawnSync(process.execPath, [script], { cwd, env, encoding: 'utf8' });
  const version = expected => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    if (expected === null) assert.equal(result.stdout.trim(), 'release=false');
    else assert.match(result.stdout, new RegExp(`^release=true\\nversion=${expected.replaceAll('.', '\\.') }\\ncommit=[0-9a-f]+\\n$`));
  };
  return { git, commit, run, version };
}

test('no tags: only release conventional changes, using the highest bump', t => {
  const r = repository(t);
  r.commit('initial import');
  r.commit('chore: update docs');
  r.version(null);
  r.commit('fix: repair');
  r.version('v0.0.1');
  r.commit('feat(parser): add support');
  r.commit('perf: optimize');
  r.version('v0.1.0');
  r.commit('refactor(api)!: remove old API');
  r.version('v1.0.0');
});

test('breaking footers and unscoped exclamation marks cause a major release', t => {
  for (const message of ['fix!: break', 'docs: change\n\nBREAKING CHANGE: incompatible', 'other\n\nBREAKING-CHANGE: incompatible']) {
    const r = repository(t);
    r.commit('initial');
    r.git('tag', 'v2.3.4');
    r.commit(message);
    r.version('v3.0.0');
  }
});

test('numeric versions, canonical stable tags, identical tag dates, and no new changes', t => {
  const r = repository(t);
  r.commit('initial');
  for (const tag of ['v1.9.9', 'v1.10.0', 'v01.99.0', 'v99.0.0-rc.1', 'timelimit-50.0.0', '2.0.0']) r.git('tag', tag);
  r.version(null);
  r.commit('fix: update');
  r.version('v1.10.1');
  r.git('tag', 'v1.10.1');
  r.version(null);
  r.commit('docs: only documentation');
  r.version(null);
});

test('a stale checkout does not release after its descendant was released', t => {
  const r = repository(t);
  r.commit('feat: initial');
  const old = r.git('rev-parse', 'HEAD');
  r.commit('feat: newer');
  r.git('tag', 'v1.0.0');
  r.git('checkout', '-q', '--detach', old);
  r.version(null);
});

test('unreachable tags cannot become the baseline or be overwritten', t => {
  const r = repository(t);
  r.commit('initial');
  r.git('tag', 'v1.0.0');
  r.git('checkout', '-q', '-b', 'other');
  r.commit('unrelated work');
  r.git('tag', 'v1.0.1');
  r.git('tag', 'v99.0.0');
  r.git('checkout', '-q', 'master');
  r.commit('fix: work');
  const result = r.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Release tag v1\.0\.1 already exists/);
});

test('ignores descendant tags outside the release branch', t => {
  const r = repository(t);
  r.commit('feat: initial');
  r.git('checkout', '-q', '-b', 'other');
  r.commit('unrelated work');
  r.git('tag', 'v5.0.0');
  r.git('checkout', '-q', 'master');
  r.version('v0.1.0');
});

test('normalizes commit types and ignores breaking examples outside footers', t => {
  const r = repository(t);
  r.commit('initial');
  r.git('tag', 'v1.0.0');
  r.commit('FIX: patch\n\nExample:\n```\nBREAKING CHANGE: sample\n```');
  r.commit('FEAT(scope): feature\n\nExample in body:\nBREAKING CHANGE: this is not a footer.');
  r.version('v1.1.0');
  r.commit('chore: true trailer\n\nRefs #123\nBREAKING-CHANGE: incompatible\ncontinued on another line');
  r.version('v2.0.0');
});

test('indented code is not mistaken for a fence hiding a breaking footer', t => {
  const r = repository(t);
  r.commit('initial');
  r.git('tag', 'v1.0.0');
  r.commit('fix: change\n\n    ```\n    indented code\n\nBREAKING CHANGE: incompatible');
  r.version('v2.0.0');
});

test('breaking footers can have descriptions spanning blank paragraphs', t => {
  const r = repository(t);
  r.commit('initial');
  r.git('tag', 'v1.0.0');
  r.commit('fix: change\n\nBREAKING CHANGE: incompatible\n\nMigration requires a new setting.');
  r.version('v2.0.0');
});

test('nonlinear stable release histories fail closed', t => {
  const r = repository(t);
  r.commit('initial');
  r.git('checkout', '-q', '-b', 'other');
  r.commit('feature branch');
  r.git('tag', 'v1.0.0');
  r.git('checkout', '-q', 'master');
  r.commit('main branch');
  r.git('tag', 'v2.0.0');
  r.git('merge', '-q', '--no-ff', '-m', 'merge', 'other');
  r.commit('fix: after merge');
  const result = r.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ambiguous history/);
});
