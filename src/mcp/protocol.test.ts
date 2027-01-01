import assert from 'node:assert/strict'
import { once } from 'node:events'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import express from 'express'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { createTokenVerifier, readMcpConfig } from './auth'
import { createMcpRouter } from './index'

type Row = Record<string, string | number>

function usageDatabase (dayOfEpoch: number) {
  const users: Row[] = [
    { familyId: 'family-a', userId: 'parent', name: 'Parent', type: 'parent', mail: 'parent@example.com', timeZone: 'UTC' },
    { familyId: 'family-a', userId: 'child', name: 'child', timeZone: 'America/Los_Angeles' },
    { familyId: 'family-b', userId: 'child', name: 'child', timeZone: 'UTC' },
  ]
  const categories = [
    { familyId: 'family-a', childId: 'child', categoryId: 'GAME01', title: 'games', parentCategoryId: '', extraTimeDay: -1, extraTimeInMillis: 0 },
    { familyId: 'family-b', childId: 'child', categoryId: 'GAME01', title: 'games', parentCategoryId: '', extraTimeDay: -1, extraTimeInMillis: 999 },
  ].map(row => ({ ...row, save: async () => {} }))
  const usage: Row[] = [
    { familyId: 'family-b', categoryId: 'GAME01', dayOfEpoch, startMinuteOfDay: 0, endMinuteOfDay: 1439, usedTime: 999999 },
    { familyId: 'family-a', categoryId: 'GAME01', dayOfEpoch, startMinuteOfDay: 600, endMinuteOfDay: 700, usedTime: 123 },
    { familyId: 'family-a', categoryId: 'GAME01', dayOfEpoch, startMinuteOfDay: 0, endMinuteOfDay: 1439, usedTime: 3600000 },
  ]
  const model = <T extends object>(rows: T[]) => ({
    findAll: async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter(row => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value)),
    findOne: async ({ where }: { where: Record<string, unknown> }) =>
      rows.find(row => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value)) || null,
  })
  const afterCommit: Array<() => void> = []
  const transaction = {
    legacy: { database: {
      user: model(users), category: { ...model(categories), update: async () => {} },
      usedTime: model(usage), timelimitRule: model([]),
      family: { findOne: async () => ({ hasFullVersion: true }) },
      device: { findAll: async () => [] },
    }, transaction: {} },
    enqueueAfterCommit: (callback: () => void) => afterCommit.push(callback),
  } as unknown as SimpleDatabaseTransaction
  const database = {
    transaction: async <T>(inner: (t: SimpleDatabaseTransaction) => Promise<T>) => {
      const result = await inner(transaction)
      for (const callback of afterCommit.splice(0)) callback()
      return result
    },
  } as unknown as SimpleDatabase
  return { database, users, categories }
}

test('OIDC access tokens and stateless MCP requests', async () => {
  const issuer = 'https://identity.example'
  const audience = 'https://service.example/mcp'
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const { privateKey: otherKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'key1', alg: 'RS256', use: 'sig' }
  const originalFetch = globalThis.fetch
  let discoveredIssuer = issuer
  let userinfoEndpoint: unknown = `${issuer}/userinfo`
  let userinfo: unknown = { sub: 'person', email: 'parent@example.com', email_verified: true }
  let userinfoStatus = 200
  let userinfoCalls = 0
  let lastUserinfoInit: RequestInit | undefined
  const previous = { ...process.env }
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer: discoveredIssuer, jwks_uri: `${issuer}/keys`, userinfo_endpoint: userinfoEndpoint })
    }
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] })
    if (url === `${issuer}/userinfo`) {
      userinfoCalls++
      lastUserinfoInit = init
      if (userinfoStatus === 302) {
        assert.equal(init?.redirect, 'error')
        throw new TypeError('Redirect not allowed')
      }
      if (userinfo === 'malformed') return new Response('{', { status: userinfoStatus })
      return Response.json(userinfo, { status: userinfoStatus })
    }
    return originalFetch(input, init)
  }
  process.env.MCP_ENABLED = 'yes'
  process.env.MCP_OIDC_ISSUER = issuer
  process.env.MCP_OIDC_AUDIENCE = audience
  process.env.MCP_RESOURCE_URL = audience
  process.env.MCP_ALLOWED_ORIGINS = 'https://client.example'
  const config = readMcpConfig()!
  const verify = createTokenVerifier(config)
  const makeToken = (claims: Record<string, unknown>, options: { typ?: string; key?: CryptoKey } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'key1', typ: options.typ || 'at+jwt' })
      .sign(options.key || privateKey)
  const claims = { iss: issuer, aud: audience, sub: 'person', exp: Math.floor(Date.now() / 1000) + 60,
    email: 'parent@example.com', email_verified: true }
  try {
    const token = await makeToken(claims)
    assert.equal(await verify(token), 'parent@example.com')
    assert.equal(userinfoCalls, 0)
    const withoutEmail = { iss: issuer, aud: audience, sub: 'person', exp: claims.exp }
    const fallbackToken = await makeToken(withoutEmail)
    assert.equal(await verify(fallbackToken), claims.email)
    assert.equal(lastUserinfoInit?.redirect, 'error')
    assert.ok(lastUserinfoInit?.signal)
    assert.equal(new Headers(lastUserinfoInit?.headers).get('authorization'), `Bearer ${fallbackToken}`)
    assert.equal(await verify(await makeToken({ ...withoutEmail, email: claims.email })), claims.email)
    assert.equal(await verify(await makeToken({ ...withoutEmail, email_verified: true })), claims.email)
    for (const badUserinfo of [
      { sub: 'other', email: claims.email, email_verified: true },
      { sub: 'person', email: claims.email, email_verified: false },
      { sub: 'person', email: claims.email, email_verified: 'true' },
      { sub: 'person', email: '', email_verified: true },
      { sub: 'person', email_verified: true },
      null,
      'malformed',
    ]) {
      userinfo = badUserinfo
      await assert.rejects(verify(fallbackToken))
    }
    userinfo = { sub: 'person', email: 'other@example.com', email_verified: true }
    await assert.rejects(verify(await makeToken({ ...withoutEmail, email: claims.email })))
    userinfo = { sub: 'person', email: claims.email, email_verified: true }
    for (const status of [401, 302]) {
      userinfoStatus = status
      await assert.rejects(verify(fallbackToken))
    }
    userinfoStatus = 200
    for (const endpoint of [undefined, '', 'not a URL', 'http://identity.example/userinfo', 'https://user:pass@identity.example/userinfo']) {
      userinfoEndpoint = endpoint
      const endpointVerifier = createTokenVerifier(config)
      assert.equal(await endpointVerifier(token), claims.email)
      await assert.rejects(endpointVerifier(fallbackToken))
    }
    userinfoEndpoint = `${issuer}/userinfo`
    const callsBeforeInvalid = userinfoCalls
    for (const bad of [
      await makeToken({ ...withoutEmail, iss: 'https://other.example' }),
      await makeToken({ ...withoutEmail, aud: 'other' }),
      await makeToken({ ...withoutEmail, exp: Math.floor(Date.now() / 1000) - 1 }),
      await makeToken({ ...withoutEmail, token_use: 'id' }),
      await makeToken(withoutEmail, { typ: 'JWT' }),
      await makeToken(withoutEmail, { key: otherKey }),
      await makeToken({ ...withoutEmail, email_verified: false }),
      await makeToken({ ...withoutEmail, email: '' }),
    ]) await assert.rejects(verify(bad))
    assert.equal(userinfoCalls, callsBeforeInvalid)
    for (const bad of [
      await makeToken({ ...claims, iss: 'https://other.example' }),
      await makeToken({ ...claims, aud: 'other' }),
      await makeToken({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 }),
      await makeToken({ ...claims, exp: undefined }),
      await makeToken({ ...claims, email_verified: false }),
      await makeToken({ ...claims, email_verified: 'true' }),
      await makeToken({ ...claims, token_use: 'id' }),
      await makeToken(claims, { typ: 'JWT' }),
      await makeToken(claims, { key: otherKey }),
    ]) await assert.rejects(verify(bad))
    assert.equal(await verify(await makeToken({ ...claims, token_use: 'access' }, { typ: 'JWT' })), claims.email)
    discoveredIssuer = 'https://other.example'
    await assert.rejects(createTokenVerifier(config)(token))
    discoveredIssuer = issuer

    const dayOfEpoch = Math.floor(Date.UTC(2024, 1, 29) / 86400000)
    const fixture = usageDatabase(dayOfEpoch)
    const app = express()
    app.use(createMcpRouter(fixture.database, { websocket: {}, connectedDevicesManager: {} } as Parameters<typeof createMcpRouter>[1]))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const metadata = await originalFetch(`${base}/.well-known/oauth-protected-resource/mcp`)
      assert.deepEqual(await metadata.json(), { resource: audience, authorization_servers: [issuer],
        bearer_methods_supported: ['header'], scopes_supported: ['openid', 'email'] })
      const missing = await originalFetch(`${base}/mcp`, { method: 'POST' })
      assert.equal(missing.status, 401)
      assert.match(missing.headers.get('www-authenticate') || '', /oauth-protected-resource\/mcp/)
      assert.match(missing.headers.get('www-authenticate') || '', /scope="openid email"/)
      const invalid = await originalFetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer invalid' } })
      assert.equal(invalid.status, 401)
      const forbidden = await originalFetch(`${base}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example' } })
      assert.equal(forbidden.status, 403)
      const mixedCaseToken = await makeToken({ ...claims, email: 'Parent@Example.COM' })
      const headers = { authorization: `Bearer ${mixedCaseToken}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', origin: 'https://client.example' }
      const call = (method: string, params: object) => originalFetch(`${base}/mcp`, {
        method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      const initialized = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      assert.equal(initialized.status, 200)
      assert.equal(initialized.headers.get('mcp-session-id'), null)
      assert.equal(initialized.headers.get('access-control-allow-origin'), 'https://client.example')
      const initBody = await initialized.json() as { result: { serverInfo: { name: string } } }
      assert.equal(initBody.result.serverInfo.name, 'timelimit')
      const tools = await call('tools/list', {})
      const toolsBody = await tools.json() as { result: { tools: { name: string; description: string }[] } }
      assert.deepEqual(toolsBody.result.tools.map(tool => tool.name), ['usage', 'list_usage_names', 'list_rules', 'add_extra_time', 'create_rule', 'delete_rule', 'update_rule'])
      const extraTimeDescription = toolsBody.result.tools.find(tool => tool.name === 'add_extra_time')!.description
      assert.match(extraTimeDescription, /5 minutes = 300000 milliseconds/)
      assert.match(extraTimeDescription, /configured timezone/)
      assert.match(extraTimeDescription, /ask the user instead of guessing/)
      const users = await call('tools/call', { name: 'list_usage_names', arguments: {} })
      const usersBody = await users.json() as { result: { content: { text: string }[] } }
      assert.deepEqual(JSON.parse(usersBody.result.content[0].text), { users: ['Parent', 'child'] })
      const categories = await call('tools/call', { name: 'list_usage_names', arguments: { user: 'CHILD' } })
      const categoriesBody = await categories.json() as { result: { content: { text: string }[] } }
      assert.deepEqual(JSON.parse(categoriesBody.result.content[0].text), { user: 'child', timezone: 'America/Los_Angeles', categories: ['games'] })
      const extraTime = await call('tools/call', { name: 'add_extra_time', arguments: { user: 'CHILD', category: 'GAMES', day: '29.02.2024', milliseconds: 300000 } })
      const extraTimeBody = await extraTime.json() as { result: { isError?: boolean; content: { text: string }[] } }
      assert.notEqual(extraTimeBody.result.isError, true)
      assert.deepEqual(JSON.parse(extraTimeBody.result.content[0].text), { user: 'child', category: 'games', day: '29.02.2024', addedMilliseconds: 300000 })
      assert.equal(fixture.categories[0].extraTimeDay, dayOfEpoch)
      assert.equal(fixture.categories[0].extraTimeInMillis, 300000)
      assert.equal(fixture.categories[1].extraTimeInMillis, 999)
      const rules = await call('tools/call', { name: 'list_rules', arguments: { user: 'child', category: 'games' } })
      const rulesBody = await rules.json() as { result: { content: { text: string }[] } }
      assert.deepEqual(JSON.parse(rulesBody.result.content[0].text), { user: 'child', category: 'games', rules: [] })
      const invalidRule = await call('tools/call', { name: 'create_rule', arguments: { user: 'child', category: 'games', rule: { maximumTimeInMillis: -1 } } })
      const invalidRuleBody = await invalidRule.json() as { result: { isError: boolean } }
      assert.equal(invalidRuleBody.result.isError, true)
      const missingRule = await call('tools/call', { name: 'delete_rule', arguments: { user: 'child', category: 'games', ruleId: 'RULE01' } })
      const missingRuleBody = await missingRule.json() as { result: { isError: boolean } }
      assert.equal(missingRuleBody.result.isError, true)
      const invalidDay = await call('tools/call', { name: 'add_extra_time', arguments: { user: 'child', category: 'games', day: '29.02.2023', milliseconds: 100 } })
      const invalidDayBody = await invalidDay.json() as { result: { isError: boolean } }
      assert.equal(invalidDayBody.result.isError, true)
      const usage = await call('tools/call', { name: 'usage', arguments: { user: 'CHILD', category: 'GAMES', day: '29.02.2024' } })
      const usageBody = await usage.json() as { result: { isError?: boolean; content: { type: string; text: string }[] } }
      assert.equal(usage.status, 200)
      assert.notEqual(usageBody.result.isError, true)
      assert.equal(usageBody.result.content[0].type, 'text')
      assert.deepEqual(JSON.parse(usageBody.result.content[0].text), {
        user: 'child', category: 'games', day: '29.02.2024',
        date: new Date(dayOfEpoch * 86400000).toISOString().slice(0, 10),
        timezone: 'America/Los_Angeles', usedTimeMilliseconds: 3600000,
      })
      for (const day of ['today', 'tomorrow', '29.02.2023', '31.04.2024', '2024-02-29', '1.01.2024']) {
        const response = await call('tools/call', { name: 'usage', arguments: { user: 'child', category: 'games', day } })
        const body = await response.json() as { result: { isError: boolean } }
        assert.equal(body.result.isError, true, day)
      }
      const missingUser = await call('tools/call', { name: 'usage', arguments: { user: 'unknown', category: 'games', day: '29.02.2024' } })
      const missingUserBody = await missingUser.json() as { result: { isError: boolean; content: { text: string }[] } }
      assert.equal(missingUser.status, 200)
      assert.equal(missingUserBody.result.isError, true)
      assert.equal(missingUserBody.result.content[0].text, 'User not found in your family. Use list_usage_names to discover users.')
      fixture.users.push({ familyId: 'family-b', userId: 'parent', type: 'parent', mail: 'PARENT@example.com' })
      const ambiguous = await call('tools/call', { name: 'usage', arguments: { user: 'child', category: 'games', day: '29.02.2024' } })
      const ambiguousBody = await ambiguous.json() as { result: { isError: boolean; content: { text: string }[] } }
      assert.equal(ambiguous.status, 200)
      assert.equal(ambiguousBody.result.isError, true)
      assert.equal(ambiguousBody.result.content[0].text, 'Parent account not found or ambiguous.')
      const get = await originalFetch(`${base}/mcp`, { headers: { authorization: `Bearer ${fallbackToken}` } })
      assert.equal(get.status, 405)
      assert.equal(new Headers(lastUserinfoInit?.headers).get('authorization'), `Bearer ${fallbackToken}`)
      for (let i = 0; i < 39; i++) {
        const response = await originalFetch(`${base}/mcp`, { method: 'POST' })
        assert.equal(response.status, 401)
      }
      const rateLimited = await originalFetch(`${base}/mcp`, { method: 'POST' })
      assert.equal(rateLimited.status, 429)
      assert.ok(Number(rateLimited.headers.get('retry-after')) > 0)
    } finally {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  } finally {
    globalThis.fetch = originalFetch
    for (const name of ['MCP_ENABLED', 'MCP_OIDC_ISSUER', 'MCP_OIDC_AUDIENCE', 'MCP_RESOURCE_URL', 'MCP_ALLOWED_ORIGINS']) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  }
})

test('MCP configuration is disabled by default and rejects unsafe configuration', () => {
  assert.equal(readMcpConfig({}), undefined)
  assert.throws(() => readMcpConfig({ MCP_ENABLED: 'yes' }))
  assert.throws(() => readMcpConfig({ MCP_ENABLED: 'yes', MCP_OIDC_ISSUER: 'http://example.com',
    MCP_OIDC_AUDIENCE: 'resource', MCP_RESOURCE_URL: 'https://example.com/mcp' }))
  assert.throws(() => readMcpConfig({ MCP_ENABLED: 'yes', MCP_OIDC_ISSUER: 'https://identity.example',
    MCP_OIDC_AUDIENCE: 'resource', MCP_RESOURCE_URL: 'https://example.com/mcp', MCP_ALLOWED_ORIGINS: '*' }))
})
