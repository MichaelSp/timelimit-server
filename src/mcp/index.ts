import express from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'
import { SimpleDatabase } from '../database/simple'
import { createTokenVerifier, readMcpConfig, validateOrigin } from './auth'
import { listUsageNames, parseUsageDay, reportUsage, UsageLookupError } from './report'

const requestsPerIpPerMinute = new RateLimiterMemory({
  keyPrefix: 'timelimit:mcp:request:ip',
  points: 60,
  duration: 60,
})

export function createMcpRouter(database: SimpleDatabase) {
  const router = express.Router()
  const config = readMcpConfig()
  if (!config) return router

  const verify = createTokenVerifier(config)
  const metadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', config.resource).href

  router.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*')
    res.json({
      resource: config.resource,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'email'],
    })
  })

  router.use('/mcp', validateOrigin(config), async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      next()
      return
    }

    try {
      await requestsPerIpPerMinute.consume(req.ip || 'unknown')
    } catch (error) {
      if (!(error instanceof RateLimiterRes)) {
        next(error)
        return
      }
      res.set('Retry-After', Math.ceil(error.msBeforeNext / 1000).toString())
      res.sendStatus(429)
      return
    }

    next()
  }, (req, res, next) => {
    const origin = req.get('Origin')
    if (origin) {
      res.set('Access-Control-Allow-Origin', origin)
      res.vary('Origin')
      res.set('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id')
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id')
      res.sendStatus(204)
      return
    }
    next()
  })

  router.all('/mcp', async (req, res, next) => {
    const auth = req.get('Authorization') || ''
    const match = /^Bearer ([^\s]+)$/i.exec(auth)
    let email: string
    try {
      if (!match) throw new Error('Missing bearer token')
      email = await verify(match[1])
    } catch {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl}", scope="openid email"`)
      res.status(401).json({ error: 'invalid_token' })
      return
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST, GET, OPTIONS')
      res.sendStatus(405)
      return
    }
    res.locals.mcpEmail = email
    next()
  }, express.json({ limit: '1mb' }), async (req, res) => {
    const server = new McpServer({ name: 'timelimit', version: '1.0.0' })
    server.registerTool('usage', {
      description: 'Read recorded usage for a user and category on a calendar date in the user’s configured time zone. Calculate the date on the client. Names are case-insensitive; use list_usage_names to discover them. This does not report remaining allowance.',
      inputSchema: {
        user: z.string().min(1).describe('User name'),
        category: z.string().min(1).describe('Category name'),
        day: z.string().regex(/^\d{2}\.\d{2}\.\d{4}$/).refine(value => parseUsageDay(value) !== null, 'Day must be a valid calendar date in DD.MM.YYYY format.').describe('Calendar date in DD.MM.YYYY format'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async args => {
      try {
        const result = await reportUsage(database, res.locals.mcpEmail as string, args)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof UsageLookupError ? error.message : 'Unable to retrieve usage.' }] }
      }
    })
    server.registerTool('list_usage_names', {
      description: 'List users in your family, or categories for a user. Use these names with the usage tool; user matching is case-insensitive.',
      inputSchema: {
        user: z.string().min(1).optional().describe('User name; omit to list family users'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async args => {
      try {
        const result = await listUsageNames(database, res.locals.mcpEmail as string, args.user)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof UsageLookupError ? error.message : 'Unable to list usage names.' }] }
      }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
      }
    }
  })
  return router
}
