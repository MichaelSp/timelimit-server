import assert from 'node:assert/strict'
import { once } from 'node:events'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import express from 'express'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { SimpleDatabase } from '../database/simple'
import { createTokenVerifier, readMcpConfig } from './auth'
import { createMcpRouter } from './index'

test('OIDC access tokens and stateless MCP requests', async () => {
  const issuer = 'https://identity.example'
  const audience = 'https://service.example/mcp'
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const { privateKey: otherKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'key1', alg: 'RS256', use: 'sig' }
  const originalFetch = globalThis.fetch
  let discoveredIssuer = issuer
  const previous = { ...process.env }
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer: discoveredIssuer, jwks_uri: `${issuer}/keys` })
    }
    if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] })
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

    const app = express()
    app.use(createMcpRouter({} as SimpleDatabase))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const metadata = await originalFetch(`${base}/.well-known/oauth-protected-resource/mcp`)
      assert.deepEqual(await metadata.json(), { resource: audience, authorization_servers: [issuer], bearer_methods_supported: ['header'] })
      const missing = await originalFetch(`${base}/mcp`, { method: 'POST' })
      assert.equal(missing.status, 401)
      assert.match(missing.headers.get('www-authenticate') || '', /oauth-protected-resource\/mcp/)
      const invalid = await originalFetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer invalid' } })
      assert.equal(invalid.status, 401)
      const forbidden = await originalFetch(`${base}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example' } })
      assert.equal(forbidden.status, 403)
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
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
      const toolsBody = await tools.json() as { result: { tools: { name: string }[] } }
      assert.deepEqual(toolsBody.result.tools.map(tool => tool.name), ['usage'])
      const usage = await call('tools/call', { name: 'usage', arguments: { user: 'child', category: 'games', day: 'today' } })
      const usageBody = await usage.json() as { result: { isError: boolean } }
      assert.equal(usageBody.result.isError, true)
      const get = await originalFetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })
      assert.equal(get.status, 405)
      for (let i = 0; i < 54; i++) {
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
