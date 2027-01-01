import assert from 'node:assert/strict'
import test from 'node:test'
import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { config } from '../config'
import { ManagementDependencies, addExtraTime, createRule, deleteRule, listRules, updateRule } from './manage'

function fixture () {
  const users = [
    { familyId: 'FAMILY1', userId: 'PARENT1', name: 'Parent', type: 'parent', mail: 'parent@example.com' },
    { familyId: 'FAMILY1', userId: 'CHILD1', name: 'Alex', type: 'child', mail: '' },
    { familyId: 'FAMILY2', userId: 'CHILD1', name: 'Alex', type: 'child', mail: '' },
  ]
  const categories = [
    { familyId: 'FAMILY1', childId: 'CHILD1', categoryId: 'CAT001', title: 'Games', parentCategoryId: 'CAT002', extraTimeDay: -1, extraTimeInMillis: 100 },
    { familyId: 'FAMILY1', childId: 'CHILD1', categoryId: 'CAT002', title: 'All', parentCategoryId: '', extraTimeDay: -1, extraTimeInMillis: 200 },
    { familyId: 'FAMILY2', childId: 'CHILD1', categoryId: 'CAT001', title: 'Games', parentCategoryId: '', extraTimeDay: -1, extraTimeInMillis: 999 },
  ].map(row => ({ ...row, save: async () => {} }))
  const rules: Array<{ familyId: string; categoryId: string; ruleId: string; maximumTimeInMillis: number; dayMaskAsBitmask: number; applyToExtraTimeUsage: boolean; startMinuteOfDay: number; endMinuteOfDay: number; sessionDurationMilliseconds: number; sessionPauseMilliseconds: number; perDay: number; expiresAt: string | null; save: () => Promise<void>; destroy: () => Promise<void> }> = [
    { familyId: 'FAMILY1', categoryId: 'CAT001', ruleId: 'RULE01', maximumTimeInMillis: 600, dayMaskAsBitmask: 127, applyToExtraTimeUsage: false, startMinuteOfDay: 0, endMinuteOfDay: 1439, sessionDurationMilliseconds: 0, sessionPauseMilliseconds: 0, perDay: 0, expiresAt: null as string | null },
    { familyId: 'FAMILY2', categoryId: 'CAT001', ruleId: 'RULE02', maximumTimeInMillis: 999, dayMaskAsBitmask: 127, applyToExtraTimeUsage: false, startMinuteOfDay: 0, endMinuteOfDay: 1439, sessionDurationMilliseconds: 0, sessionPauseMilliseconds: 0, perDay: 0, expiresAt: null as string | null },
  ].map(row => ({ ...row, save: async () => {}, destroy: async () => {
    const index = rules.findIndex(item => item.familyId === row.familyId && item.ruleId === row.ruleId)
    if (index !== -1) rules.splice(index, 1)
  } }))
  const family = { hasFullVersion: true }
  const versions: Record<string, unknown>[] = []
  const notifications: unknown[] = []
  const model = <T extends object>(rows: T[]) => ({
    findAll: async ({ where }: { where: Record<string, unknown> }) => rows.filter(row => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value)),
    findOne: async ({ where }: { where: Record<string, unknown> }) => rows.find(row => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value)) || null,
  })
  const afterCommit: Array<() => void> = []
  const transaction = { legacy: { database: {
    user: model(users), category: { ...model(categories), update: async (values: Record<string, unknown>) => { versions.push(values) } },
    timelimitRule: { ...model(rules), create: async (row: typeof rules[number]) => {
      rules.push({ ...row, save: async () => {}, destroy: async () => {
        const index = rules.findIndex(item => item.familyId === row.familyId && item.ruleId === row.ruleId)
        if (index !== -1) rules.splice(index, 1)
      } })
    } }, family: { findOne: async () => family },
    device: { findAll: async () => [{ deviceId: 'DEVICE1', deviceAuthToken: 'token' }] },
  }, transaction: {} }, enqueueAfterCommit: (f: () => void) => afterCommit.push(f) } as unknown as SimpleDatabaseTransaction
  const database = { transaction: async <T>(fn: (t: SimpleDatabaseTransaction) => Promise<T>) => {
    const result = await fn(transaction)
    for (const callback of afterCommit.splice(0)) callback()
    return result
  } } as unknown as SimpleDatabase
  const deps = { database, websocket: { triggerSyncByDeviceAuthToken: (value: unknown) => notifications.push(value) }, connectedDevicesManager: {} } as unknown as ManagementDependencies
  return { deps, users, categories, rules, family, versions, notifications }
}
const email = 'PARENT@example.com'
const target = { user: 'alex', category: 'games' }

test('adds extra time through parent dispatch and notifies all family devices', async () => {
  const f = fixture()
  const result = await addExtraTime(f.deps, email, { ...target, day: '29.02.2024', milliseconds: 300000 })
  assert.deepEqual(result, { user: 'Alex', category: 'Games', day: '29.02.2024', addedMilliseconds: 300000 })
  assert.equal(f.categories[0].extraTimeInMillis, 300100)
  assert.equal(f.categories[1].extraTimeInMillis, 300200)
  assert.equal(f.categories[2].extraTimeInMillis, 999)
  assert.equal(f.categories[0].extraTimeDay, Math.floor(Date.UTC(2024, 1, 29) / 86400000))
  assert.ok(f.versions[0].baseVersion)
  assert.deepEqual(f.notifications, [{ deviceAuthToken: 'token', isImportant: true }])
})

test('accepts explicit epoch and year-boundary dates without using the server clock', async () => {
  const f = fixture()
  for (const [day, expected] of [['01.01.1970', 0], ['31.12.2024', 20088], ['01.01.2025', 20089]] as const) {
    const result = await addExtraTime(f.deps, email, { ...target, day, milliseconds: 1 })
    assert.equal(result.day, day)
    assert.equal(f.categories[0].extraTimeDay, expected)
    assert.equal(f.categories[1].extraTimeDay, expected)
  }
})

test('extra time rejects unauthorized and ambiguous targets without changes', async () => {
  const f = fixture()
  const add = (user = target.user, category = target.category, parent = email) =>
    addExtraTime(f.deps, parent, { user, category, day: '01.01.2025', milliseconds: 300000 })
  await assert.rejects(add(target.user, target.category, 'unknown@example.com'), /Parent account/)
  await assert.rejects(add('missing'), /User not found/)
  await assert.rejects(add(target.user, 'missing'), /Category not found/)
  f.users.push({ familyId: 'FAMILY1', userId: 'CHILD2', name: 'ALEX', type: 'child', mail: '' })
  await assert.rejects(add(), /User name is ambiguous/)
  f.users.pop()
  f.categories[1].title = 'GAMES'
  await assert.rejects(add(), /Category name is ambiguous/)
  assert.equal(f.categories[0].extraTimeInMillis, 100)
  assert.equal(f.categories[1].extraTimeInMillis, 200)
  assert.deepEqual(f.notifications, [])
})

test('lists scoped rules and updates supplied fields while preserving the others', async () => {
  const f = fixture()
  const listed = await listRules(f.deps.database, email, target)
  assert.equal(listed.rules.length, 1)
  assert.equal(listed.rules[0].ruleId, 'RULE01')
  await updateRule(f.deps, email, { ...target, ruleId: 'RULE01', changes: { maximumTimeInMillis: 1200, perDay: true, expiresAt: 12345 } })
  assert.equal(f.rules[0].maximumTimeInMillis, 1200)
  assert.equal(f.rules[0].dayMaskAsBitmask, 127)
  assert.equal(f.rules[0].perDay, 1)
  assert.equal(f.rules[0].expiresAt, '12345')
  assert.equal(f.rules[1].maximumTimeInMillis, 999)
  assert.ok(f.versions[0].timeLimitRulesVersion)
  assert.equal(f.notifications.length, 1)
  await updateRule(f.deps, email, { ...target, ruleId: 'RULE01', changes: { expiresAt: null } })
  assert.equal(f.rules[0].expiresAt, null)
})

const newRule = { maximumTimeInMillis: 1200, dayMask: 31, applyToExtraTimeUsage: true, start: 60, end: 120,
  sessionDurationMilliseconds: 300, sessionPauseMilliseconds: 200, perDay: true, expiresAt: 12345 }

test('creates and deletes a discoverable rule through parent dispatch with synchronization', async () => {
  const f = fixture()
  const created = await createRule(f.deps, email, { ...target, rule: newRule })
  assert.deepEqual((await listRules(f.deps.database, email, target)).rules.find(rule => rule.ruleId === created.rule.ruleId), created.rule)
  assert.ok(f.versions[0].timeLimitRulesVersion)
  assert.deepEqual(f.notifications, [{ deviceAuthToken: 'token', isImportant: true }])
  await deleteRule(f.deps, email, { ...target, ruleId: created.rule.ruleId })
  assert.equal((await listRules(f.deps.database, email, target)).rules.length, 1)
  assert.equal(f.rules.find(rule => rule.ruleId === 'RULE02')?.maximumTimeInMillis, 999)
  assert.ok(f.versions[1].timeLimitRulesVersion)
  assert.equal(f.notifications.length, 2)
})

test('rejects invalid creation and unscoped or ambiguous deletion without side effects', async () => {
  const f = fixture()
  await assert.rejects(createRule(f.deps, email, { ...target, rule: { ...newRule, start: 200, end: 100 } }), /time slot out of range/)
  await assert.rejects(createRule(f.deps, email, { ...target, rule: { ...newRule, dayMask: 128 } }))
  await assert.rejects(deleteRule(f.deps, email, { ...target, ruleId: 'RULE02' }), /Rule not found/)
  await assert.rejects(deleteRule(f.deps, email, { user: 'alex', category: 'all', ruleId: 'RULE01' }), /Rule not found/)
  await assert.rejects(createRule(f.deps, 'unknown@example.com', { ...target, rule: newRule }), /Parent account/)
  f.users.push({ familyId: 'FAMILY1', userId: 'CHILD2', name: 'ALEX', type: 'child', mail: '' })
  await assert.rejects(createRule(f.deps, email, { ...target, rule: newRule }), /ambiguous/)
  await assert.rejects(deleteRule(f.deps, email, { ...target, ruleId: 'RULE01' }), /ambiguous/)
  assert.equal(f.rules.length, 2)
  assert.deepEqual(f.versions, [])
  assert.deepEqual(f.notifications, [])
})

test('denies unknown or ambiguous parents, users, categories and cross-family rules', async () => {
  const f = fixture()
  const change = () => updateRule(f.deps, email, { ...target, ruleId: 'RULE01', changes: { maximumTimeInMillis: 1 } })
  await assert.rejects(listRules(f.deps.database, 'child@example.com', target), /Parent account/)
  await assert.rejects(updateRule(f.deps, email, { ...target, ruleId: 'RULE02', changes: { maximumTimeInMillis: 1 } }), /Rule not found/)
  f.users.push({ familyId: 'FAMILY2', userId: 'PARENT2', name: 'Other', type: 'parent', mail: 'parent@example.com' })
  await assert.rejects(change(), /Parent account/)
  f.users.pop()
  f.users.push({ familyId: 'FAMILY1', userId: 'CHILD2', name: 'ALEX', type: 'child', mail: '' })
  await assert.rejects(change(), /ambiguous/)
  f.users.pop()
  f.categories[1].title = 'GAMES'
  await assert.rejects(change(), /ambiguous/)
  await assert.rejects(createRule(f.deps, email, { ...target, rule: newRule }), /ambiguous/)
  await assert.rejects(deleteRule(f.deps, email, { ...target, ruleId: 'RULE01' }), /ambiguous/)
  assert.equal(f.rules[0].maximumTimeInMillis, 600)
  assert.deepEqual(f.notifications, [])
})

test('enforces premium, valid dates and action validation without modifying state', async () => {
  const f = fixture()
  f.family.hasFullVersion = false
  if (!config.alwaysPro) await assert.rejects(addExtraTime(f.deps, email, { ...target, day: '29.02.2024', milliseconds: 1 }), /premium/)
  await assert.rejects(addExtraTime(f.deps, email, { ...target, day: '29.02.2023', milliseconds: 1 }), /valid calendar date/)
  await assert.rejects(addExtraTime(f.deps, email, { ...target, day: '31.12.1969', milliseconds: 1 }), /valid calendar date/)
  await assert.rejects(updateRule(f.deps, email, { ...target, ruleId: 'RULE01', changes: { start: 1000, end: 100 } }), /time slot out of range/)
  assert.equal(f.categories[0].extraTimeInMillis, 100)
  assert.equal(f.rules[0].startMinuteOfDay, 0)
  assert.deepEqual(f.versions, [])
  assert.deepEqual(f.notifications, [])
})
