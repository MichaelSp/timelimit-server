'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.GITHUB_REPOSITORY = 'example/repo';
process.env.GH_TOKEN = 'test-token';
const { publish, recover } = require('./publish-semantic-release.js');

test('reserved tags recover after lookup, promotion and release failures, and reject conflicts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-release-'));
  const previousCwd = process.cwd();
  const previousPath = process.env.PATH;
  const previousFetch = global.fetch;
  const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const previousSystemConfig = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    process.chdir(previousCwd);
    process.env.PATH = previousPath;
    delete process.env.RELEASE_BRANCH_REF;
    delete process.env.PROMOTED;
    global.fetch = previousFetch;
    if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    if (previousSystemConfig === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousSystemConfig;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', remote);
  git('commit', '--allow-empty', '-q', '-m', 'feat: initial');
  git('push', '-q', 'origin', 'master');
  const commit = git('rev-parse', 'HEAD');
  const digest = `sha256:${'a'.repeat(64)}`;
  process.chdir(repo);
  process.env.RELEASE_BRANCH_REF = 'HEAD';
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\n[ "$3" = inspect ] || touch "$PROMOTED"\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.PROMOTED = path.join(root, 'promoted');
  let lookupError = true;
  let createError = true;
  let created = null;
  let conflictingDigest = false;
  let promotions = 0;
  const response = (status, data, headers = {}) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => data, text: async () => JSON.stringify(data),
    headers: { get: key => headers[key.toLowerCase()] || null }
  });
  global.fetch = async (url, options = {}) => {
    if (url.startsWith('https://ghcr.io/token')) return response(200, { token: 'registry-token' });
    if (url.startsWith('https://ghcr.io/v2/')) {
      if (!fs.existsSync(process.env.PROMOTED)) return response(404);
      return response(200, null, { 'docker-content-digest': conflictingDigest ? `sha256:${'b'.repeat(64)}` : digest });
    }
    if (options.method === 'POST') {
      if (createError) return response(500, { message: 'unavailable' });
      created = JSON.parse(options.body);
      return response(201, created);
    }
    if (lookupError) return response(503);
    return created ? response(200, { ...created, draft: false, prerelease: false }) : response(404);
  };
  await assert.rejects(publish('v0.1.0', commit, digest), /Release lookup failed/);
  assert.equal(git('rev-parse', 'v0.1.0^{commit}'), commit);
  assert.equal(fs.existsSync(process.env.PROMOTED), false);
  git('commit', '--allow-empty', '-q', '-m', 'feat: newer');
  lookupError = false;
  await assert.rejects(recover(), /Release creation failed/);
  assert.equal(fs.existsSync(process.env.PROMOTED), true);
  promotions = fs.statSync(process.env.PROMOTED).mtimeMs;
  createError = false;
  await recover();
  assert.equal(created.tag_name, 'v0.1.0');
  assert.equal(Object.hasOwn(created, 'target_commitish'), false);
  assert.match(created.body, new RegExp(digest));
  assert.equal(fs.statSync(process.env.PROMOTED).mtimeMs, promotions);
  created.body = 'Maintainer-edited release notes';
  await recover();
  conflictingDigest = true;
  await assert.rejects(recover(), /Conflicting image/);
  const newer = git('rev-parse', 'HEAD');
  await assert.rejects(publish('v0.2.0', newer, digest), /Conflicting image/);
  assert.throws(() => git('rev-parse', '--verify', 'refs/tags/v0.2.0'));
  conflictingDigest = false;
  git('push', '-q', 'origin', 'master');
  git('checkout', '-q', '--detach', commit);
  await assert.rejects(publish('v0.2.0', commit, digest), /Release branch advanced/);
  assert.throws(() => git('rev-parse', '--verify', 'refs/tags/v0.2.0'));
  git('checkout', '-q', 'master');
  await assert.rejects(publish('v0.1.0', newer, digest), /exists or cannot be checked/);
});
