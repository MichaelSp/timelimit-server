import { CreateTimeLimitRuleAction, DeleteTimeLimitRuleAction, IncrementCategoryExtraTimeAction, ParentAction, UpdateTimelimitRuleAction } from '../action'
import { TimelimitRule } from '../model/timelimitrule'
import { generateIdWithinFamily } from '../util/token'
import { VisibleConnectedDevicesManager } from '../connected-devices'
import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { notifyClientsAboutChangesDelayed } from '../function/websocket'
import { Cache } from '../function/sync/apply-actions/cache'
import { dispatchParentAction } from '../function/sync/apply-actions/dispatch-parent-action'
import { WebsocketApi } from '../websocket'
import { parseUsageDay, UsageLookupError } from './report'

export type ManagementDependencies = { database: SimpleDatabase; websocket: WebsocketApi; connectedDevicesManager: VisibleConnectedDevicesManager }
type Transaction = SimpleDatabaseTransaction

type RuleChanges = {
  maximumTimeInMillis?: number; dayMask?: number; applyToExtraTimeUsage?: boolean
  start?: number; end?: number; sessionDurationMilliseconds?: number
  sessionPauseMilliseconds?: number; perDay?: boolean; expiresAt?: number | null
}

async function target (transaction: Transaction, email: string, userName: string, categoryName: string) {
  const db = transaction.legacy.database
  const options = { transaction: transaction.legacy.transaction }
  const parents = (await db.user.findAll({ ...options, where: { type: 'parent' }, attributes: ['familyId', 'userId', 'mail', 'type'] }))
    .filter(p => p.type === 'parent' && typeof p.mail === 'string' && typeof email === 'string' && email !== '' && p.mail.toLowerCase() === email.toLowerCase())
  if (parents.length !== 1) throw new UsageLookupError('Parent account not found or ambiguous.')
  const parent = parents[0]
  const users = (await db.user.findAll({ ...options, where: { familyId: parent.familyId }, attributes: ['familyId', 'userId', 'name'] }))
    .filter(u => u.familyId === parent.familyId && u.name.toLowerCase() === userName.toLowerCase())
  if (!users.length) throw new UsageLookupError('User not found in your family. Use list_usage_names to discover users.')
  if (users.length !== 1) throw new UsageLookupError('User name is ambiguous in your family.')
  const user = users[0]
  const categories = (await db.category.findAll({ ...options, where: { familyId: parent.familyId, childId: user.userId }, attributes: ['familyId', 'childId', 'categoryId', 'title'] }))
    .filter(c => c.familyId === parent.familyId && c.childId === user.userId && c.title.toLowerCase() === categoryName.toLowerCase())
  if (!categories.length) throw new UsageLookupError('Category not found for this user. Use list_usage_names to discover categories.')
  if (categories.length !== 1) throw new UsageLookupError('Category name is ambiguous for this user.')
  return { parent, user, category: categories[0] }
}

function describeRule (rule: { ruleId: string; maximumTimeInMillis: number; dayMaskAsBitmask: number; applyToExtraTimeUsage: boolean; startMinuteOfDay: number; endMinuteOfDay: number; sessionDurationMilliseconds: number; sessionPauseMilliseconds: number; perDay: number; expiresAt: string | null }) {
  return { ruleId: rule.ruleId, maximumTimeInMillis: rule.maximumTimeInMillis, dayMask: rule.dayMaskAsBitmask,
    applyToExtraTimeUsage: rule.applyToExtraTimeUsage, start: rule.startMinuteOfDay, end: rule.endMinuteOfDay,
    sessionDurationMilliseconds: rule.sessionDurationMilliseconds, sessionPauseMilliseconds: rule.sessionPauseMilliseconds,
    perDay: !!rule.perDay, expiresAt: rule.expiresAt === null ? null : Number(rule.expiresAt) }
}

export async function listRules (database: SimpleDatabase, email: string, args: { user: string; category: string }) {
  return database.transaction(async transaction => {
    const { parent, user, category } = await target(transaction, email, args.user, args.category)
    const rules = await transaction.legacy.database.timelimitRule.findAll({ where: { familyId: parent.familyId, categoryId: category.categoryId }, transaction: transaction.legacy.transaction })
    return { user: user.name, category: category.title, rules: rules.filter(r => r.familyId === parent.familyId && r.categoryId === category.categoryId).map(describeRule) }
  })
}

async function apply (deps: ManagementDependencies, transaction: Transaction, parent: { familyId: string; userId: string }, action: ParentAction) {
  const family = await transaction.legacy.database.family.findOne({ where: { familyId: parent.familyId }, transaction: transaction.legacy.transaction, attributes: ['hasFullVersion'] })
  if (!family) throw new UsageLookupError('Family not found.')
  const cache = new Cache({ transaction, familyId: parent.familyId, deviceId: '', hasFullVersion: family.hasFullVersion, connectedDevicesManager: deps.connectedDevicesManager })
  await dispatchParentAction({ action, cache, parentUserId: parent.userId, sourceDeviceId: null, fromChildSelfLimitAddChildUserId: null, authentication: 'password' })
  await cache.saveModifiedVersionNumbers()
  await notifyClientsAboutChangesDelayed({ familyId: parent.familyId, sourceDeviceId: null, websocket: deps.websocket, transaction, generalLevel: cache.triggeredSyncLevel, targetedLevels: cache.targetedTriggeredSyncLevels })
}

export async function addExtraTime (deps: ManagementDependencies, email: string, args: { user: string; category: string; day: string; milliseconds: number }) {
  const day = parseUsageDay(args.day)
  if (!day || day.dayOfEpoch < 0) throw new UsageLookupError('Day must be a valid calendar date on or after 01.01.1970 in DD.MM.YYYY format.')
  return deps.database.transaction(async transaction => {
    const { parent, user, category } = await target(transaction, email, args.user, args.category)
    await apply(deps, transaction, parent, new IncrementCategoryExtraTimeAction({ categoryId: category.categoryId, day: day.dayOfEpoch, addedExtraTime: args.milliseconds }))
    return { user: user.name, category: category.title, day: args.day, addedMilliseconds: args.milliseconds }
  })
}

export async function createRule (deps: ManagementDependencies, email: string, args: { user: string; category: string; rule: Required<Omit<RuleChanges, 'expiresAt'>> & { expiresAt?: number | null } }) {
  return deps.database.transaction(async transaction => {
    const { parent, user, category } = await target(transaction, email, args.user, args.category)
    const ruleId = generateIdWithinFamily()
    const { maximumTimeInMillis, expiresAt, ...fields } = args.rule
    // Use the same parameter validation as updates before constructing the create action.
    new UpdateTimelimitRuleAction({ ruleId, maximumTimeInMillis, ...fields, expiresAt: expiresAt ?? undefined })
    const rule = new TimelimitRule({ ruleId, categoryId: category.categoryId, maxTimeInMillis: maximumTimeInMillis, ...fields, expiresAt: expiresAt ?? undefined })
    await apply(deps, transaction, parent, new CreateTimeLimitRuleAction({ rule }))
    return { user: user.name, category: category.title, rule: { ruleId, maximumTimeInMillis, ...fields, expiresAt: expiresAt ?? null } }
  })
}

export async function deleteRule (deps: ManagementDependencies, email: string, args: { user: string; category: string; ruleId: string }) {
  return deps.database.transaction(async transaction => {
    const { parent, user, category } = await target(transaction, email, args.user, args.category)
    const rule = await transaction.legacy.database.timelimitRule.findOne({ where: { familyId: parent.familyId, categoryId: category.categoryId, ruleId: args.ruleId }, transaction: transaction.legacy.transaction })
    if (!rule || rule.familyId !== parent.familyId || rule.categoryId !== category.categoryId || rule.ruleId !== args.ruleId) throw new UsageLookupError('Rule not found for this category. Use list_rules to discover rules.')
    await apply(deps, transaction, parent, new DeleteTimeLimitRuleAction({ ruleId: rule.ruleId }))
    return { user: user.name, category: category.title, ruleId: rule.ruleId }
  })
}

export async function updateRule (deps: ManagementDependencies, email: string, args: { user: string; category: string; ruleId: string; changes: RuleChanges }) {
  return deps.database.transaction(async transaction => {
    const { parent, user, category } = await target(transaction, email, args.user, args.category)
    const rule = await transaction.legacy.database.timelimitRule.findOne({ where: { familyId: parent.familyId, categoryId: category.categoryId, ruleId: args.ruleId }, transaction: transaction.legacy.transaction })
    if (!rule || rule.familyId !== parent.familyId || rule.categoryId !== category.categoryId || rule.ruleId !== args.ruleId) throw new UsageLookupError('Rule not found for this category. Use list_rules to discover rules.')
    const old = describeRule(rule)
    const changes = args.changes
    const action = new UpdateTimelimitRuleAction({ ruleId: rule.ruleId,
      maximumTimeInMillis: changes.maximumTimeInMillis ?? old.maximumTimeInMillis, dayMask: changes.dayMask ?? old.dayMask,
      applyToExtraTimeUsage: changes.applyToExtraTimeUsage ?? old.applyToExtraTimeUsage,
      start: changes.start ?? old.start, end: changes.end ?? old.end,
      sessionDurationMilliseconds: changes.sessionDurationMilliseconds ?? old.sessionDurationMilliseconds,
      sessionPauseMilliseconds: changes.sessionPauseMilliseconds ?? old.sessionPauseMilliseconds,
      perDay: changes.perDay ?? old.perDay, expiresAt: changes.expiresAt === undefined ? old.expiresAt ?? undefined : changes.expiresAt ?? undefined })
    await apply(deps, transaction, parent, action)
    return { user: user.name, category: category.title, rule: { ...old, ...changes } }
  })
}
