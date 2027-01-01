import express from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'
import { SimpleDatabase } from '../database/simple'
import { createTokenVerifier, readMcpConfig, validateOrigin } from './auth'
import { listUsageNames, parseUsageDay, reportUsage, UsageLookupError } from './report'
import { addExtraTime, createRule, deleteRule, listRules, ManagementDependencies, updateRule } from './manage'
import { StaticMessageException } from '../exception'

const requestsPerIpPerMinute = new RateLimiterMemory({
  keyPrefix: 'timelimit:mcp:request:ip',
  points: 60,
  duration: 60,
})

export function createMcpRouter(database: SimpleDatabase, dependencies: Omit<ManagementDependencies, 'database'>) {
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
      description: 'List users in your family, or categories and the configured timezone for a user. Use this to discover names and the target user’s timezone for usage or extra time. User matching is case-insensitive; ambiguous names are rejected.',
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
    const deps = { database, ...dependencies }
    const names = { user: z.string().min(1).describe('User name; discover with list_usage_names'), category: z.string().min(1).describe('Category name; discover with list_usage_names') }
    const date = z.string().refine(value => {
      const parsed = parseUsageDay(value)
      return parsed !== null && parsed.dayOfEpoch >= 0
    }, 'Day must be a valid calendar date on or after 01.01.1970 in DD.MM.YYYY format.').describe('Calendar date on or after 01.01.1970 in DD.MM.YYYY, calculated by the client')
    const result = async (operation: () => Promise<unknown>) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await operation()) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: error instanceof UsageLookupError ? error.message : error instanceof StaticMessageException ? error.staticMessage : 'Unable to complete operation.' }] }
      }
    }
    server.registerTool('list_rules', {
      description: 'List existing time-limit rules for a user and category in your family. Use the returned ruleId with update_rule or delete_rule.',
      inputSchema: names,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, args => result(() => listRules(database, res.locals.mcpEmail as string, args)))
    server.registerTool('add_extra_time', {
      description: 'Add extra time to a user’s category for a specific calendar day. Use known user and category names directly; call list_usage_names to discover missing names. If no date is specified, call list_usage_names with the user to get their configured timezone, then calculate the current calendar date in that timezone using a known current time. Calculate any relative date on the client; if the date cannot be determined reliably, ask the user instead of guessing. Supply DD.MM.YYYY and milliseconds (5 minutes = 300000 milliseconds). Report the successful result including user, category, day and added time. Requires the family premium version and also changes the parent category if present.',
      inputSchema: { ...names, day: date, milliseconds: z.number().int().nonnegative().describe('Extra time to add in milliseconds; 5 minutes = 300000 milliseconds') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, args => result(() => addExtraTime(deps, res.locals.mcpEmail as string, args)))
    server.registerTool('create_rule', {
      description: 'Create a time-limit rule for a user and category in your family. Provide every rule field; expiresAt is optional. Returns the new rule and its generated ruleId.',
      inputSchema: { ...names, rule: z.object({
        maximumTimeInMillis: z.number().int().nonnegative().describe('Maximum usage in milliseconds'),
        dayMask: z.number().int().min(0).max(127).describe('Weekday bitmask (0–127)'),
        applyToExtraTimeUsage: z.boolean().describe('Whether the rule applies to extra time usage'),
        start: z.number().int().min(0).max(1439).describe('Start minute of day, inclusive'),
        end: z.number().int().min(0).max(1439).describe('End minute of day, inclusive; must be at least start'),
        sessionDurationMilliseconds: z.number().int().nonnegative().describe('Session duration in milliseconds'),
        sessionPauseMilliseconds: z.number().int().nonnegative().describe('Session pause in milliseconds'),
        perDay: z.boolean().describe('Whether the limit applies per day'),
        expiresAt: z.number().int().positive().nullable().optional().describe('Expiration Unix timestamp in milliseconds, or null for no expiration'),
      }).strict() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, args => result(() => createRule(deps, res.locals.mcpEmail as string, args)))
    server.registerTool('delete_rule', {
      description: 'Permanently delete a time-limit rule for a user and category in your family. First use list_rules to identify its ruleId.',
      inputSchema: { ...names, ruleId: z.string().min(1).describe('Rule ID returned by list_rules') },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    }, args => result(() => deleteRule(deps, res.locals.mcpEmail as string, args)))
    server.registerTool('update_rule', {
      description: 'Modify an existing rule in your family. First use list_rules to identify its ruleId and current fields. Only supplied fields change.',
      inputSchema: { ...names, ruleId: z.string().min(1), changes: z.object({
        maximumTimeInMillis: z.number().int().nonnegative().optional().describe('Maximum usage in milliseconds'),
        dayMask: z.number().int().min(0).max(127).optional().describe('Weekday bitmask (0–127)'),
        applyToExtraTimeUsage: z.boolean().optional(),
        start: z.number().int().min(0).max(1439).optional().describe('Start minute of day, inclusive'),
        end: z.number().int().min(0).max(1439).optional().describe('End minute of day, inclusive'),
        sessionDurationMilliseconds: z.number().int().nonnegative().optional(),
        sessionPauseMilliseconds: z.number().int().nonnegative().optional(),
        perDay: z.boolean().optional(),
        expiresAt: z.number().int().positive().nullable().optional().describe('Expiration Unix timestamp in milliseconds, or null to remove expiration'),
      }).strict().refine(changes => Object.keys(changes).length > 0, 'Provide at least one field to change.') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, args => result(() => updateRule(deps, res.locals.mcpEmail as string, args)))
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
