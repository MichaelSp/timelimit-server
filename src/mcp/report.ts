import { SimpleDatabase } from '../database/simple'
import { MinuteOfDay } from '../util/minuteofday'

/** Report the full-day category counter for a user in the authenticated parent's family. */
export async function reportUsage (
  database: SimpleDatabase,
  email: string,
  args: { user: string; category: string; day: 'today' | 'yesterday' },
): Promise<unknown> {
  if (typeof email !== 'string' || !email) throw new Error('Parent account not found or ambiguous')
  const normalizedEmail = email.toLowerCase()

  return database.transaction(async (transaction) => {
    const db = transaction.legacy.database
    const options = { transaction: transaction.legacy.transaction }
    // SQL LOWER varies by dialect and can miss Unicode matches or collisions, so scan
    // parent emails and apply the same JavaScript normalization to every candidate.
    const parents = (await db.user.findAll({
      ...options,
      where: { type: 'parent' },
      attributes: ['familyId', 'mail', 'type'],
      raw: true,
    })).filter((parent) => typeof parent.mail === 'string' && parent.mail.toLowerCase() === normalizedEmail && parent.type === 'parent')

    if (parents.length !== 1) throw new Error('Parent account not found or ambiguous')
    const familyId = parents[0].familyId

    const users = (await db.user.findAll({
      ...options,
      where: { familyId, name: args.user },
      attributes: ['familyId', 'userId', 'name', 'timeZone'],
    })).filter((user) => user.familyId === familyId && user.name === args.user)
    if (users.length !== 1) throw new Error('User not found or ambiguous')
    const user = users[0]

    const categories = (await db.category.findAll({
      ...options,
      where: { familyId, childId: user.userId, title: args.category },
      attributes: ['familyId', 'childId', 'categoryId', 'title'],
    })).filter((category) => category.familyId === familyId && category.childId === user.userId && category.title === args.category)
    if (categories.length !== 1) throw new Error('Category not found or ambiguous')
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
