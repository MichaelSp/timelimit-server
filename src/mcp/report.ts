import { SimpleDatabase, SimpleDatabaseTransaction } from '../database/simple'
import { MinuteOfDay } from '../util/minuteofday'

export class UsageLookupError extends Error {}

/** Parse a Gregorian calendar date without interpreting it in the server's time zone. */
export function parseUsageDay (value: string): { dayOfEpoch: number; date: string } | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value)
  if (!match || match[0].length !== value.length) return null
  const day = Number(match[1])
  const month = Number(match[2])
  const year = Number(match[3])
  if (year === 0 || month < 1 || month > 12 || day < 1) return null
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return { dayOfEpoch: Math.floor(date.getTime() / 86400000), date: date.toISOString().slice(0, 10) }
}

/** Report the full-day category counter for a user in the authenticated parent's family. */
export async function reportUsage (
  database: SimpleDatabase,
  email: string,
  args: { user: string; category: string; day: string },
): Promise<unknown> {
  const parsedDay = parseUsageDay(args.day)
  if (!parsedDay) throw new UsageLookupError('Day must be a valid calendar date in DD.MM.YYYY format.')
  const { dayOfEpoch, date } = parsedDay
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

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: user.timeZone })
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw new Error('User has an invalid time zone', { cause: error })
    }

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
      return { user: user.name, timezone: user.timeZone, categories: categories.filter(category => category.familyId === familyId && category.childId === user.userId).map(category => category.title) }
    }
    const users = await db.user.findAll({ ...options, where: { familyId }, attributes: ['familyId', 'name'] })
    return { users: users.filter(user => user.familyId === familyId).map(user => user.name) }
  })
}
