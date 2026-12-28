import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { MinuteOfDay } from '../util/minuteofday'

export class UsageLookupError extends Error {}

/** Report the full-day category counter for a user in the authenticated parent's family. */
export async function reportUsage (
  database: SimpleDatabase,
  email: string,
  args: { user: string; category: string; day: 'today' | 'yesterday' },
): Promise<unknown> {
  return database.transaction(async (transaction) => {
    const db = transaction.legacy.database
    const options = { transaction: transaction.legacy.transaction }
    const familyId = await authorizedFamily(db, options, email)
    const user = await findUser(db, options, familyId, args.user)

    const categories = (await db.category.findAll({
      ...options,
      where: { familyId, childId: user.userId },
      attributes: ['familyId', 'childId', 'categoryId', 'title'],
    })).filter((category) => category.familyId === familyId && category.childId === user.userId && category.title.toLowerCase() === args.category.toLowerCase())
    if (categories.length === 0) throw new UsageLookupError('Category not found for this user. Use list_usage_names to discover categories.')
    if (categories.length > 1) throw new UsageLookupError('Category name is ambiguous for this user.')
    const category = categories[0]

    let parts: Intl.DateTimeFormatPart[]
    try {
      parts = new Intl.DateTimeFormat('en-US', {
        timeZone: user.timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date(Date.now()))
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw new Error('User has an invalid time zone', { cause: error })
    }
    const year = Number(parts.find((part) => part.type === 'year')!.value)
    const month = Number(parts.find((part) => part.type === 'month')!.value)
    const day = Number(parts.find((part) => part.type === 'day')!.value)
    const dayOfEpoch = Math.floor(Date.UTC(year, month - 1, day) / 86400000) - (args.day === 'yesterday' ? 1 : 0)
    const date = new Date(dayOfEpoch * 86400000).toISOString().slice(0, 10)

    // Additional counting slots overlap the all-day record and must not be added to it.
    const usedTime = await db.usedTime.findOne({
      ...options,
      where: {
        familyId, categoryId: category.categoryId, dayOfEpoch,
        startMinuteOfDay: MinuteOfDay.MIN, endMinuteOfDay: MinuteOfDay.MAX,
      },
      attributes: ['usedTime'],
    })

    return {
      user: user.name,
      category: category.title,
      day: args.day,
      date,
      timezone: user.timeZone,
      usedTimeMilliseconds: usedTime?.usedTime ?? 0,
    }
  })
}

type LegacyDatabase = SimpleDatabaseTransaction['legacy']['database']
type QueryOptions = { transaction: SimpleDatabaseTransaction['legacy']['transaction'] }

async function authorizedFamily (db: LegacyDatabase, options: QueryOptions, email: string) {
  if (typeof email !== 'string' || !email) throw new UsageLookupError('Parent account not found or ambiguous.')
  const parents = (await db.user.findAll({
    ...options,
    where: { type: 'parent' },
    attributes: ['familyId', 'mail', 'type'],
    raw: true,
  })).filter((parent) => typeof parent.mail === 'string' && parent.mail.toLowerCase() === email.toLowerCase() && parent.type === 'parent')
  if (parents.length !== 1) throw new UsageLookupError('Parent account not found or ambiguous.')
  return parents[0].familyId
}

async function findUser (db: LegacyDatabase, options: QueryOptions, familyId: string, name: string) {
  const users = (await db.user.findAll({
    ...options,
    where: { familyId },
    attributes: ['familyId', 'userId', 'name', 'timeZone'],
  })).filter((user) => user.familyId === familyId && user.name.toLowerCase() === name.toLowerCase())
  if (users.length === 0) throw new UsageLookupError('User not found in your family. Use list_usage_names to discover users.')
  if (users.length > 1) throw new UsageLookupError('User name is ambiguous in your family.')
  return users[0]
}

/** Discover only names belonging to the authenticated parent's family. */
export async function listUsageNames (database: SimpleDatabase, email: string, userName?: string) {
  return database.transaction(async (transaction) => {
    const db = transaction.legacy.database
    const options = { transaction: transaction.legacy.transaction }
    const familyId = await authorizedFamily(db, options, email)
    if (userName !== undefined) {
      const user = await findUser(db, options, familyId, userName)
      const categories = await db.category.findAll({
        ...options,
        where: { familyId, childId: user.userId },
        attributes: ['familyId', 'childId', 'title'],
      })
      return { user: user.name, categories: categories.filter(category => category.familyId === familyId && category.childId === user.userId).map(category => category.title) }
    }
    const users = await db.user.findAll({ ...options, where: { familyId }, attributes: ['familyId', 'name'] })
    return { users: users.filter(user => user.familyId === familyId).map(user => user.name) }
  })
}
