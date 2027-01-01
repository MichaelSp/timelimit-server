import assert from 'node:assert/strict'
import test from 'node:test'
import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { listUsageNames, reportUsage } from './report'

type Row = Record<string, string | number>

function fixture () {
  const users: Row[] = [
    { familyId: 'family-a', userId: 'parent', name: 'Parent', type: 'parent', mail: 'parent@example.com', timeZone: 'UTC' },
    { familyId: 'family-a', userId: 'child', name: 'Alex', type: 'child', mail: '', timeZone: 'America/Los_Angeles' },
    { familyId: 'family-b', userId: 'child', name: 'Alex', type: 'child', mail: '', timeZone: 'UTC' },
  ]
  const categories: Row[] = [
    { familyId: 'family-a', childId: 'child', categoryId: 'games', title: 'Games' },
    { familyId: 'family-b', childId: 'child', categoryId: 'games', title: 'Games' },
  ]
  const usage: Row[] = []
  // Simulate a case-insensitive collation so post-query checks are exercised too.
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) =>
    typeof value === 'string' && typeof row[key] === 'string'
      ? row[key].toString().toLowerCase() === value.toLowerCase()
      : row[key] === value,
  )
  const model = (rows: Row[]) => ({
    findAll: async ({ where }: { where: Row }) => rows.filter((row) => matches(row, where)),
    findOne: async ({ where }: { where: Row }) => rows.find((row) => matches(row, where)) || null,
  })
  const transaction = {
    legacy: { database: { user: model(users), category: model(categories), usedTime: model(usage) }, transaction: {} },
  } as unknown as SimpleDatabaseTransaction
  const database = {
    transaction: async <T>(inner: (t: SimpleDatabaseTransaction) => Promise<T>) => inner(transaction),
  } as unknown as SimpleDatabase
  const report = (args = { user: 'Alex', category: 'Games', day: '10.03.2024' }, email = 'parent@example.com') =>
    reportUsage(database, email, args)
  const list = (user?: string, email = 'parent@example.com') => listUsageNames(database, email, user)
  return { users, categories, usage, report, list }
}

test('reports the full-day counter in the selected user timezone, without counting overlapping slots or another family', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2024-03-11T06:30:00Z'))
  const f = fixture()
  const day = Math.floor(Date.UTC(2024, 2, 10) / 86400000)
  f.usage.push(
    { familyId: 'family-a', categoryId: 'games', dayOfEpoch: day, startMinuteOfDay: 0, endMinuteOfDay: 1439, usedTime: 3600000 },
    { familyId: 'family-a', categoryId: 'games', dayOfEpoch: day, startMinuteOfDay: 600, endMinuteOfDay: 700, usedTime: 600000 },
    { familyId: 'family-b', categoryId: 'games', dayOfEpoch: day, startMinuteOfDay: 0, endMinuteOfDay: 1439, usedTime: 999999 },
  )
  assert.deepEqual(await f.report(), {
    user: 'Alex', category: 'Games', day: '10.03.2024', date: '2024-03-10',
    timezone: 'America/Los_Angeles', usedTimeMilliseconds: 3600000,
  })
})

test('reports the explicitly requested calendar date independently of the current time, including leap days', async () => {
  const f = fixture()
  for (const [day, date] of [['09.03.2024', '2024-03-09'], ['29.02.2024', '2024-02-29'], ['29.02.2000', '2000-02-29'], ['01.01.0099', '0099-01-01']]) {
    assert.deepEqual(await f.report({ user: 'Alex', category: 'Games', day }), {
      user: 'Alex', category: 'Games', day, date,
      timezone: 'America/Los_Angeles', usedTimeMilliseconds: 0,
    })
  }
})

test('rejects relative, malformed and nonexistent dates', async () => {
  const f = fixture()
  for (const day of ['today', 'yesterday', 'tomorrow', '2024-02-29', '1.02.2024', '01.2.2024',
    ' 01.02.2024', '01.02.2024 ', '01.02.2024\n', '00.01.2024', '01.00.2024', '01.13.2024',
    '31.04.2024', '29.02.2023', '29.02.1900', '01.01.0000']) {
    await assert.rejects(f.report({ user: 'Alex', category: 'Games', day }), /valid calendar date/)
  }
})

test('matches verified parent email case-insensitively without trimming', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2024-03-11T06:30:00Z'))
  const f = fixture()
  assert.deepEqual(await f.report(undefined, 'PARENT@Example.COM'), await f.report())
  f.users[0].mail = 'PaReNt@Example.COM'
  assert.deepEqual(await f.report(), await f.report(undefined, 'PARENT@EXAMPLE.COM'))
  await assert.rejects(f.report(undefined, ' parent@example.com'), /Parent account/)
  await assert.rejects(f.report(undefined, 'parent@example.com '), /Parent account/)
  await assert.rejects(f.report(undefined, ''), /Parent account/)
  await assert.rejects(f.report(undefined, null as unknown as string), /Parent account/)
})

test('matches Unicode case variants and rejects Unicode collisions across families', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2024-03-11T06:30:00Z'))
  const f = fixture()
  f.users[0].mail = 'K@example.com'
  assert.deepEqual(await f.report(undefined, 'k@example.com'), await f.report(undefined, 'K@example.com'))
  f.users.push({ familyId: 'family-b', userId: 'parent', type: 'parent', mail: 'k@example.com' })
  await assert.rejects(f.report(undefined, 'k@example.com'), /Parent account/)
  await assert.rejects(f.report(undefined, 'K@example.com'), /Parent account/)
})

test('rejects case-insensitive parent ambiguity across families even with an exact match', async () => {
  const f = fixture()
  f.users.push({ familyId: 'family-b', userId: 'parent', type: 'parent', mail: 'PARENT@example.com' })
  await assert.rejects(f.report(), /Parent account/)
  await assert.rejects(f.report(undefined, 'PARENT@example.com'), /Parent account/)
})

test('does not authorize child accounts or count them as parent matches', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2024-03-11T06:30:00Z'))
  const f = fixture()
  f.users[1].mail = 'PARENT@example.com'
  assert.deepEqual(await f.report(undefined, 'PARENT@example.com'), await f.report())
  f.users[0].type = 'child'
  await assert.rejects(f.report(), /Parent account/)
  f.users[0].type = 'PARENT'
  await assert.rejects(f.report(), /Parent account/)
})

test('rejects missing and ambiguous users and categories within the authorized family', async () => {
  const f = fixture()
  assert.deepEqual(await f.report({ user: 'alex', category: 'games', day: '10.03.2024' }), await f.report())
  f.users.push({ familyId: 'family-b', userId: 'other', name: 'Other', timeZone: 'UTC' })
  await assert.rejects(f.report({ user: 'Other', category: 'Games', day: '10.03.2024' }), /User not found/)
  f.categories.push({ familyId: 'family-b', childId: 'child', categoryId: 'other', title: 'Private' })
  await assert.rejects(f.report({ user: 'Alex', category: 'Private', day: '10.03.2024' }), /Category not found/)
  f.users.push({ familyId: 'family-a', userId: 'child2', name: 'aLEX', timeZone: 'UTC' })
  await assert.rejects(f.report(), /User name is ambiguous/)
  await assert.rejects(f.list('Alex'), /User name is ambiguous/)
  f.users.pop()
  f.categories.push({ familyId: 'family-a', childId: 'child', categoryId: 'other', title: 'gAMES' })
  await assert.rejects(f.report(), /Category name is ambiguous/)
})

test('discovers only authorized family names and handles empty categories', async () => {
  const f = fixture()
  f.users.push({ familyId: 'family-b', userId: 'secret', name: 'Secret', timeZone: 'UTC' })
  f.categories.push({ familyId: 'family-b', childId: 'child', categoryId: 'private', title: 'Private' })
  assert.deepEqual(await f.list(), { users: ['Parent', 'Alex'] })
  assert.deepEqual(await f.list('aLEX'), { user: 'Alex', timezone: 'America/Los_Angeles', categories: ['Games'] })
  assert.deepEqual(await f.list('parent'), { user: 'Parent', timezone: 'UTC', categories: [] })
  await assert.rejects(f.list('Secret'), /User not found/)
  await assert.rejects(f.list('Alex', 'unknown@example.com'), /Parent account/)
  f.users.push({ familyId: 'family-a', userId: 'duplicate', name: 'ALEX', timeZone: 'Asia/Tokyo' })
  await assert.rejects(f.list('Alex'), /ambiguous/)
  f.users.pop()
  await assert.rejects(f.list(undefined, 'unknown@example.com'), /Parent account/)
  f.users.push({ familyId: 'family-b', userId: 'parent', type: 'parent', mail: 'PARENT@example.com' })
  await assert.rejects(f.list(), /Parent account/)
})

test('matches Unicode case variants and rejects name collisions even with an exact match', async () => {
  const f = fixture()
  f.users[1].name = 'Kim'
  f.categories[0].title = 'Kids'
  const args = { user: 'kim', category: 'kids', day: '10.03.2024' }
  assert.deepEqual(await f.report(args), await f.report({ ...args, user: 'Kim', category: 'Kids' }))
  f.categories.push({ familyId: 'family-a', childId: 'child', categoryId: 'other', title: 'kids' })
  await assert.rejects(f.report(args), /Category name is ambiguous/)
})

test('rejects an invalid stored timezone instead of silently using the server timezone', async () => {
  const f = fixture()
  f.users[1].timeZone = 'not/a-zone'
  await assert.rejects(f.report(), /invalid time zone/)
})
