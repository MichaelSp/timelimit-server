import type { RequestHandler } from 'express'
import { createRemoteJWKSet, jwtVerify, type RemoteJWKSet } from 'jose'

export interface McpConfig {
  issuer: string
  audience: string
  resource: string
  origins: string[]
}

function httpsUrl(value: string, name: string, allowQuery = false): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Invalid ${name}`)
  }
  if (url.protocol !== 'https:' || url.username || url.password || (!allowQuery && url.search) || url.hash) {
    throw new Error(`Invalid ${name}: expected an HTTPS URL without credentials or fragment${allowQuery ? '' : ' or query'}`)
  }
  return url
}

export function readMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig | undefined {
  if (!env.MCP_ENABLED || env.MCP_ENABLED === 'no') return undefined
  if (env.MCP_ENABLED !== 'yes') throw new Error('MCP_ENABLED must be yes or no')
  const issuer = env.MCP_OIDC_ISSUER || ''
  const audience = env.MCP_OIDC_AUDIENCE || ''
  const resource = env.MCP_RESOURCE_URL || ''
  const issuerUrl = httpsUrl(issuer, 'MCP_OIDC_ISSUER')
  const resourceUrl = httpsUrl(resource, 'MCP_RESOURCE_URL')
  if (issuerUrl.href.replace(/\/$/, '') !== issuer.replace(/\/$/, '') || !audience.trim() || audience !== audience.trim() ||
      resourceUrl.href !== resource || resourceUrl.pathname !== '/mcp') {
    throw new Error('Invalid MCP issuer, audience, or resource URL')
  }
  const origins = (env.MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean)
  for (const origin of origins) {
    const url = httpsUrl(origin, 'MCP_ALLOWED_ORIGINS')
    if (url.origin !== origin) throw new Error('MCP_ALLOWED_ORIGINS must contain HTTPS origins')
  }
  return { issuer, audience, resource, origins }
}

export function createTokenVerifier(config: McpConfig): (token: string) => Promise<string> {
  let provider: { keySet: RemoteJWKSet; userinfoEndpoint: unknown } | undefined
  let discovery: Promise<{ keySet: RemoteJWKSet; userinfoEndpoint: unknown }> | undefined
  async function getProvider() {
    if (provider) return provider
    if (!discovery) {
      discovery = (async () => {
        const response = await fetch(`${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, {
          redirect: 'error', signal: AbortSignal.timeout(10000),
        })
        if (!response.ok) throw new Error('OIDC discovery failed')
        const metadata: unknown = await response.json()
        if (!metadata || typeof metadata !== 'object' || !('issuer' in metadata) ||
            metadata.issuer !== config.issuer || !('jwks_uri' in metadata) || typeof metadata.jwks_uri !== 'string') {
          throw new Error('Invalid OIDC discovery metadata')
        }
        const jwks = httpsUrl(metadata.jwks_uri, 'jwks_uri')
        provider = {
          keySet: createRemoteJWKSet(jwks, { timeoutDuration: 10000 }),
          userinfoEndpoint: 'userinfo_endpoint' in metadata ? metadata.userinfo_endpoint : undefined,
        }
        return provider
      })().finally(() => { discovery = undefined })
    }
    return discovery
  }
  return async token => {
    const { keySet, userinfoEndpoint } = await getProvider()
    const { payload, protectedHeader } = await jwtVerify(token, keySet, {
      issuer: config.issuer, audience: config.audience,
      algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'],
      requiredClaims: ['iss', 'aud', 'exp', 'sub'],
    })
    // Do not accept an ID token simply because it has the same issuer and audience.
    if ((protectedHeader.typ?.toLowerCase() !== 'at+jwt' && payload.token_use !== 'access') ||
        payload.token_use === 'id' || typeof payload.sub !== 'string' || !payload.sub ||
        (payload.email !== undefined &&
          (typeof payload.email !== 'string' || !payload.email.trim() || payload.email !== payload.email.trim())) ||
        (payload.email_verified !== undefined && payload.email_verified !== true)) {
      throw new Error('Invalid access token claims')
    }
    if (typeof payload.email === 'string' && payload.email_verified === true) return payload.email

    if (typeof userinfoEndpoint !== 'string') throw new Error('Missing userinfo endpoint')
    const endpoint = httpsUrl(userinfoEndpoint, 'userinfo_endpoint', true)
    const response = await fetch(endpoint, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error('OIDC userinfo failed')
    const userinfo: unknown = await response.json()
    if (!userinfo || typeof userinfo !== 'object' ||
        !('sub' in userinfo) || userinfo.sub !== payload.sub ||
        !('email' in userinfo) || typeof userinfo.email !== 'string' ||
        !userinfo.email.trim() || userinfo.email !== userinfo.email.trim() ||
        !('email_verified' in userinfo) || userinfo.email_verified !== true ||
        (payload.email !== undefined && payload.email !== userinfo.email)) {
      throw new Error('Invalid userinfo claims')
    }
    return userinfo.email
  }
}

export function validateOrigin(config: McpConfig): RequestHandler {
  return (req, res, next) => {
    const origin = req.get('Origin')
    if (origin && !config.origins.includes(origin)) {
      res.sendStatus(403)
      return
    }
    next()
  }
}
