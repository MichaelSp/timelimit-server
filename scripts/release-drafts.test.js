const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const yaml = require('js-yaml')

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const root = path.join(__dirname, '..', '.github', 'workflows')
const scripts = Object.fromEntries([
  ['docker', 'docker-image.yml', 'build-and-push', ['draft', 'save_draft']],
  ['publisher', 'release-publish.yml', 'release', ['draft', 'freeze_draft', 'verify_tag', 'publish_draft']],
].map(([name, file, job, ids]) => {
  const workflow = yaml.load(readFileSync(path.join(root, file), 'utf8'))
  const steps = workflow.jobs[job].steps
  return [name, Object.fromEntries(ids.map(id => {
    const step = steps.find(candidate => candidate.id === id)
    assert.ok(step && step.with && typeof step.with.script === 'string', `Missing ${name} step ${id}`)
    return [id, new AsyncFunction('github', 'context', 'core', 'process', 'require', step.with.script)]
  }))]
}))

const sha1 = 'a'.repeat(40)
const sha2 = 'b'.repeat(40)
const sha3 = 'c'.repeat(40)
const digest1 = `sha256:${'1'.repeat(64)}`
const digest2 = `sha256:${'2'.repeat(64)}`
const frozen = '<!-- timelimit-release-version-frozen -->'
const marker = digest => `<!-- timelimit-image-digest:${digest} -->`
const bodyDir = mkdtempSync(path.join(os.tmpdir(), 'release-drafts-test-'))
let bodyIndex = 0
test.after(() => rmSync(bodyDir, { recursive: true, force: true }))

function release(id, tag, sha = sha1, digest = digest1, extra = {}) {
  return {
    id,
    tag_name: tag,
    name: `Docker Image docker-v2.44.1`,
    target_commitish: sha,
    body: `Release notes\n\n${marker(digest)}`,
    draft: true,
    prerelease: false,
    ...extra,
  }
}

function octokit(initial = []) {
  const releases = structuredClone(initial)
  let nextId = Math.max(0, ...releases.map(item => item.id)) + 1
  let untagged = 0
  const refs = new Map()
  const tags = new Map()
  const controls = {}
  const notFound = () => Object.assign(new Error('Not found'), { status: 404 })
  const git = {
    getRef: async ({ ref }) => {
      if (controls.refError) throw controls.refError
      const object = refs.get(ref)
      if (!object) throw notFound()
      return { data: { object: structuredClone(object) } }
    },
    getTag: async ({ tag_sha }) => {
      const object = tags.get(tag_sha)
      if (!object) throw notFound()
      return { data: { object: structuredClone(object) } }
    },
  }
  const repos = {
    listReleases: async () => ({ data: structuredClone(releases) }),
    getRelease: async ({ release_id }) => {
      const item = releases.find(candidate => candidate.id === release_id)
      assert.ok(item, `Release ${release_id} not found`)
      return { data: structuredClone(item) }
    },
    updateRelease: async ({ release_id, owner, repo, ...changes }) => {
      const item = releases.find(candidate => candidate.id === release_id)
      assert.ok(item, `Release ${release_id} not found`)
      // GitHub assigns a synthetic tag when a draft PATCH omits tag_name.
      if (item.draft && !Object.hasOwn(changes, 'tag_name')) {
        changes.tag_name = `untagged-${(++untagged).toString(16).padStart(16, '0')}`
      }
      Object.assign(item, changes)
      if (changes.draft === false) {
        const ref = `tags/${item.tag_name}`
        if (!refs.has(ref)) refs.set(ref, { type: 'commit', sha: item.target_commitish })
        if (controls.afterPublish) controls.afterPublish(refs, ref)
      }
      const result = structuredClone(item)
      if (controls.updateResponse) controls.updateResponse(result)
      return { data: result }
    },
    createRelease: async ({ owner, repo, ...fields }) => {
      const item = { id: nextId++, prerelease: false, ...fields }
      releases.push(item)
      return { data: structuredClone(item) }
    },
  }
  return {
    releases,
    refs,
    tags,
    controls,
    github: {
      rest: { repos, git },
      paginate: async (method, options) => (await method(options)).data,
    },
  }
}

async function run(api, workflow, id, env = {}) {
  const outputs = {}
  const core = { setOutput: (key, value) => { outputs[key] = String(value) }, info: () => {} }
  await scripts[workflow][id](api.github, { repo: { owner: 'owner', repo: 'repo' } }, core, { env }, require)
  return outputs
}

function saveEnv(draft, tag, sha, digest = digest1, body = 'New release notes') {
  const bodyPath = path.join(bodyDir, `${bodyIndex++}.json`)
  writeFileSync(bodyPath, JSON.stringify(body))
  return {
    DRAFT_ID: draft.id || '',
    DRAFT_SHA: draft.sha || '',
    DRAFT_TAG: draft.tag || '',
    RELEASE_TAG: tag,
    EVENT_SHA: sha,
    IMAGE_DIGEST: digest,
    RELEASE_NAME: `Docker Image ${tag}`,
    RELEASE_BODY_PATH: bodyPath,
  }
}

function freezeEnv(draft) {
  return { DRAFT_ID: draft.id, RELEASE_TAG: draft.tag, RELEASE_SHA: draft.sha, RELEASE_DIGEST: draft.digest }
}

function assertImage(item, tag, sha, digest) {
  assert.equal(item.tag_name, tag)
  assert.equal(item.target_commitish, sha)
  assert.equal(item.draft, true)
  assert.deepEqual(item.body.match(/<!-- timelimit-image-digest:[\s\S]*? -->/g), [marker(digest)])
}

test('creates one Docker draft, ignoring other drafts and reporting published stable tags', async () => {
  const other = release(4, 'timelimit-2.0.0', sha1, digest1, { name: 'Chart release' })
  const published = release(5, 'docker-v2.43.0', sha1, digest1, { draft: false })
  const prerelease = release(6, 'docker-v2.44.0', sha1, digest1, { draft: false, prerelease: true })
  const api = octokit([other, published, prerelease])
  const draft = await run(api, 'docker', 'draft')
  assert.ok(!draft.id)
  assert.ok(!draft.sha)
  assert.ok(!draft.tag)
  assert.equal(draft.published_tags, 'docker-v2.43.0')
  await run(api, 'docker', 'save_draft', saveEnv(draft, 'docker-v2.44.1', sha1))
  assert.equal(api.releases.length, 4)
  assert.deepEqual(api.releases.slice(0, 3), [other, published, prerelease])
  assertImage(api.releases[3], 'docker-v2.44.1', sha1, digest1)
})

test('transports and saves large multibyte release notes without shell expansion or truncation', async () => {
  const api = octokit()
  const draft = await run(api, 'docker', 'draft')
  const payloadPath = path.join(bodyDir, 'shell-payload-ran')
  const notes = `Release notes\n$(touch "${payloadPath}")\n"quotes" and \\backslashes\\\nRELEASE_BODY_JSON\n` + '漢🙂'.repeat(25000)
  const json = JSON.stringify(notes)
  assert.ok(Buffer.byteLength(json) > 128 * 1024)

  const workflow = yaml.load(readFileSync(path.join(root, 'docker-image.yml'), 'utf8'))
  const step = workflow.jobs['build-and-push'].steps.find(candidate => candidate.name === 'Store generated release body')
  assert.ok(step && typeof step.run === 'string')
  const expression = '${{ toJSON(steps.release.outputs.body) }}'
  assert.ok(step.run.includes(expression))
  const script = step.run.replace(expression, () => json)
  execFileSync('bash', ['-e', '-o', 'pipefail'], {
    env: { ...process.env, RUNNER_TEMP: bodyDir },
    input: script,
  })
  const bodyPath = path.join(bodyDir, 'release-body.json')
  assert.equal(JSON.parse(readFileSync(bodyPath, 'utf8')), notes)
  assert.equal(existsSync(payloadPath), false)

  const env = saveEnv(draft, 'docker-v2.44.1', sha1)
  env.RELEASE_BODY_PATH = bodyPath
  await run(api, 'docker', 'save_draft', env)
  assert.equal(api.releases.length, 1)
  assertImage(api.releases[0], 'docker-v2.44.1', sha1, digest1)
  assert.equal(api.releases[0].body, `${notes}\n\n${marker(digest1)}`)
  assert.equal(existsSync(payloadPath), false)
})

test('successive pushes reuse the same draft even when the version changes', async () => {
  const api = octokit([release(11, 'docker-v2.44.1')])
  for (const [tag, sha, digest] of [
    ['docker-v2.44.1', sha2, digest2],
    ['docker-v2.45.0', sha3, digest1],
  ]) {
    const draft = await run(api, 'docker', 'draft')
    assert.equal(draft.id, '11')
    assert.equal(draft.sha, api.releases[0].target_commitish)
    assert.equal(draft.tag, api.releases[0].tag_name)
    await run(api, 'docker', 'save_draft', saveEnv(draft, tag, sha, digest))
    assert.equal(api.releases.length, 1)
    assert.equal(api.releases[0].id, 11)
    assertImage(api.releases[0], tag, sha, digest)
  }
})

test('recovers a legacy untagged Docker draft rather than creating another', async () => {
  const legacy = release(21, 'untagged-0123456789abcdef')
  const other = release(22, 'untagged-fedcba9876543210', sha1, digest1, { name: 'Other project' })
  const api = octokit([legacy, other])
  const draft = await run(api, 'docker', 'draft')
  assert.equal(draft.id, '21')
  assert.equal(draft.sha, sha1)
  assert.equal(draft.tag, 'docker-v2.44.1')
  await run(api, 'docker', 'save_draft', saveEnv(draft, 'docker-v2.45.0', sha2, digest2))
  assert.equal(api.releases.length, 2)
  assert.equal(api.releases[0].id, 21)
  assertImage(api.releases[0], 'docker-v2.45.0', sha2, digest2)
  assert.deepEqual(api.releases[1], other)
})

test('both workflows reject multiple recognized Docker drafts', async () => {
  for (const workflow of ['docker', 'publisher']) {
    for (const [first, second] of [
      [release(31, 'docker-v2.44.1'), release(32, 'docker-v2.45.0')],
      [release(31, 'docker-v2.44.1'), release(32, 'untagged-0123456789abcdef')],
      [release(31, 'untagged-0123456789abcdef'), release(32, 'untagged-fedcba9876543210')],
    ]) {
      const api = octokit([first, second])
      await assert.rejects(run(api, workflow, 'draft'))
      assert.deepEqual(api.releases, [first, second])
    }
  }
})

test('publisher ignores unrelated drafts and selects a canonical Docker release', async () => {
  const unrelated = release(37, 'timelimit-2.0.0', sha1, digest1, { name: 'Chart release' })
  const api = octokit([unrelated, release(38, 'docker-v2.44.1')])
  const draft = await run(api, 'publisher', 'draft')
  assert.deepEqual(draft, { id: '38', tag: 'docker-v2.44.1', sha: sha1, digest: digest1 })
  await run(api, 'publisher', 'freeze_draft', freezeEnv(draft))
  assertImage(api.releases[1], draft.tag, sha1, digest1)
  assert.equal(api.releases[1].body.split(frozen).length - 1, 1)
  assert.deepEqual(api.releases[0], unrelated)
})

test('both workflows ignore prerelease drafts', async () => {
  for (const workflow of ['docker', 'publisher']) {
    const prerelease = release(35, 'docker-v2.44.1', sha1, digest1, { prerelease: true })
    const api = octokit([prerelease])
    const draft = await run(api, workflow, 'draft')
    assert.ok(!draft.id)
    assert.deepEqual(api.releases, [prerelease])
  }
})

test('legacy Docker titles with invalid digest markers fail closed', async () => {
  for (const workflow of ['docker', 'publisher']) {
    for (const body of ['Notes', `Notes\n\n${marker(digest1)}\n\n${marker(digest2)}`, 'Notes\n\n<!-- timelimit-image-digest:invalid -->']) {
      const item = release(36, 'untagged-0123456789abcdef', sha1, digest1, { body })
      const api = octokit([item])
      await assert.rejects(run(api, workflow, 'draft'))
      assert.deepEqual(api.releases, [item])
    }
  }
})

test('both workflows reject drafts without an exact commit SHA', async () => {
  for (const workflow of ['docker', 'publisher']) {
    const item = release(39, 'docker-v2.44.1', 'master')
    const api = octokit([item])
    await assert.rejects(run(api, workflow, 'draft'))
    assert.deepEqual(api.releases, [item])
  }
})

test('frozen drafts cannot be built over', async () => {
  const item = release(41, 'docker-v2.44.1', sha1, digest1, { body: `Notes\n\n${marker(digest1)}\n\n${frozen}` })
  const api = octokit([item])
  await assert.rejects(run(api, 'docker', 'draft'))
  assert.deepEqual(api.releases, [item])
})

test('save fails closed if a selected draft changes, freezes, disappears, or another appears', async () => {
  const changes = [
    api => { api.releases[0].target_commitish = sha3 },
    api => { api.releases[0].tag_name = 'docker-v2.46.0' },
    api => { api.releases[0].draft = false },
    api => { api.releases[0].body += `\n\n${frozen}` },
    api => { api.releases.splice(0, 1) },
    api => { api.releases.push(release(52, 'docker-v2.46.0')) },
  ]
  for (const change of changes) {
    const api = octokit([release(51, 'docker-v2.44.1')])
    const draft = await run(api, 'docker', 'draft')
    change(api)
    const before = structuredClone(api.releases)
    await assert.rejects(run(api, 'docker', 'save_draft', saveEnv(draft, 'docker-v2.45.0', sha2, digest2)))
    assert.deepEqual(api.releases, before)
  }
  const api = octokit()
  const draft = await run(api, 'docker', 'draft')
  api.releases.push(release(53, 'docker-v2.44.1'))
  const before = structuredClone(api.releases)
  await assert.rejects(run(api, 'docker', 'save_draft', saveEnv(draft, 'docker-v2.45.0', sha2, digest2)))
  assert.deepEqual(api.releases, before)
})

test('publisher selects and freezes a legacy draft with its original tag and digest', async () => {
  const other = release(62, 'untagged-fedcba9876543210', sha1, digest1, { name: 'Other project' })
  const api = octokit([release(61, 'untagged-0123456789abcdef'), other])
  const draft = await run(api, 'publisher', 'draft')
  assert.deepEqual(draft, { id: '61', tag: 'docker-v2.44.1', sha: sha1, digest: digest1 })
  await run(api, 'publisher', 'freeze_draft', freezeEnv(draft))
  assertImage(api.releases[0], draft.tag, sha1, digest1)
  assert.equal(api.releases[0].body.split(frozen).length - 1, 1)
  assert.deepEqual(api.releases[1], other)
  const once = structuredClone(api.releases)
  await run(api, 'publisher', 'freeze_draft', freezeEnv(draft))
  assert.deepEqual(api.releases, once)
})

test('freezing an already frozen draft rejects changed, missing, or duplicated digests', async () => {
  for (const body of [
    `Notes\n\n${marker(digest2)}\n\n${frozen}`,
    `Notes\n\n${frozen}`,
    `Notes\n\n${marker(digest1)}\n\n${marker(digest1)}\n\n${frozen}`,
  ]) {
    const api = octokit([release(70, 'docker-v2.44.1', sha1, digest1, {
      body: `Notes\n\n${marker(digest1)}\n\n${frozen}`,
    })])
    const draft = await run(api, 'publisher', 'draft')
    api.releases[0].body = body
    const before = structuredClone(api.releases)
    await assert.rejects(run(api, 'publisher', 'freeze_draft', freezeEnv(draft)))
    assert.deepEqual(api.releases, before)
  }
})

test('tag verification accepts absent, matching, and annotated refs but rejects mismatches and API errors', async () => {
  const env = { RELEASE_TAG: 'docker-v2.44.1', RELEASE_SHA: sha1 }
  const ref = `tags/${env.RELEASE_TAG}`
  const api = octokit()
  await run(api, 'publisher', 'verify_tag', env)
  api.refs.set(ref, { type: 'commit', sha: sha1 })
  await run(api, 'publisher', 'verify_tag', env)
  api.refs.set(ref, { type: 'tag', sha: sha2 })
  api.tags.set(sha2, { type: 'tag', sha: sha3 })
  api.tags.set(sha3, { type: 'commit', sha: sha1 })
  await run(api, 'publisher', 'verify_tag', env)
  api.tags.set(sha3, { type: 'commit', sha: sha2 })
  await assert.rejects(run(api, 'publisher', 'verify_tag', env))
  api.refs.set(ref, { type: 'commit', sha: sha2 })
  await assert.rejects(run(api, 'publisher', 'verify_tag', env))
  api.controls.refError = Object.assign(new Error('Forbidden'), { status: 403 })
  await assert.rejects(run(api, 'publisher', 'verify_tag', env))
})

test('publishing a frozen draft preserves the expected tag, commit, and digest', async () => {
  const item = release(81, 'docker-v2.44.1', sha1, digest1, { body: `Notes\n\n${marker(digest1)}\n\n${frozen}` })
  for (const existing of [false, true]) {
    const api = octokit([item])
    const draft = await run(api, 'publisher', 'draft')
    if (existing) api.refs.set(`tags/${draft.tag}`, { type: 'commit', sha: sha1 })
    await run(api, 'publisher', 'publish_draft', freezeEnv(draft))
    assert.equal(api.releases.length, 1)
    assert.equal(api.releases[0].id, item.id)
    assert.equal(api.releases[0].draft, false)
    assert.equal(api.releases[0].tag_name, draft.tag)
    assert.equal(api.releases[0].target_commitish, sha1)
    assert.equal(api.releases[0].body, item.body)
    assert.deepEqual(api.refs.get(`tags/${draft.tag}`), { type: 'commit', sha: sha1 })
  }
})

test('publishing rejects changed draft state and wrong existing refs', async () => {
  for (const change of [
    api => { api.releases[0].draft = false },
    api => { api.releases[0].tag_name = 'docker-v2.45.0' },
    api => { api.releases[0].target_commitish = sha2 },
    api => { api.releases[0].body = `Notes\n\n${marker(digest1)}` },
    api => { api.releases[0].body = `Notes\n\n${marker(digest2)}\n\n${frozen}` },
    api => { api.releases[0].body = `Notes\n\n${frozen}` },
    api => { api.releases[0].body = `Notes\n\n${marker(digest1)}\n\n${marker(digest1)}\n\n${frozen}` },
    api => { api.refs.set('tags/docker-v2.44.1', { type: 'commit', sha: sha2 }) },
    api => { api.controls.refError = Object.assign(new Error('Forbidden'), { status: 403 }) },
  ]) {
    const item = release(82, 'docker-v2.44.1', sha1, digest1, { body: `Notes\n\n${marker(digest1)}\n\n${frozen}` })
    const api = octokit([item])
    const draft = await run(api, 'publisher', 'draft')
    change(api)
    const before = structuredClone(api.releases)
    await assert.rejects(run(api, 'publisher', 'publish_draft', freezeEnv(draft)))
    assert.deepEqual(api.releases, before)
  }
})

test('publishing detects a changed ref or invalid release response', async () => {
  for (const alter of [
    api => { api.controls.afterPublish = (refs, ref) => refs.set(ref, { type: 'commit', sha: sha2 }) },
    api => { api.controls.afterPublish = (refs, ref) => refs.delete(ref) },
    api => { api.controls.updateResponse = result => { result.tag_name = 'untagged-bad' } },
    api => { api.controls.updateResponse = result => { result.target_commitish = sha2 } },
    api => { api.controls.updateResponse = result => { result.draft = true } },
  ]) {
    const item = release(83, 'docker-v2.44.1', sha1, digest1, { body: `Notes\n\n${marker(digest1)}\n\n${frozen}` })
    const api = octokit([item])
    const draft = await run(api, 'publisher', 'draft')
    alter(api)
    await assert.rejects(run(api, 'publisher', 'publish_draft', freezeEnv(draft)))
  }
})

test('publisher refuses invalid digest markers and changes before freezing', async () => {
  for (const body of ['No digest', `${marker(digest1)}\n${marker(digest2)}`]) {
    const api = octokit([release(71, 'docker-v2.44.1', sha1, digest1, { body })])
    await assert.rejects(run(api, 'publisher', 'draft'))
  }
  for (const change of [
    api => { api.releases[0].target_commitish = sha2 },
    api => { api.releases[0].tag_name = 'docker-v2.45.0' },
    api => { api.releases[0].draft = false },
    api => { api.releases[0].body = `Notes\n\n${marker(digest2)}` },
    api => { api.releases[0].body = 'Notes' },
    api => { api.releases[0].body += `\n\n${marker(digest1)}` },
  ]) {
    const api = octokit([release(72, 'docker-v2.44.1')])
    const draft = await run(api, 'publisher', 'draft')
    change(api)
    const before = structuredClone(api.releases)
    await assert.rejects(run(api, 'publisher', 'freeze_draft', freezeEnv(draft)))
    assert.deepEqual(api.releases, before)
  }
})
