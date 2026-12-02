import { describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/postgres-js'
import { eq } from 'drizzle-orm'
import { isDeadConnection, retryReadsOnDeadConnection } from '../server/db/client'
import { appConfig } from '../server/db/schema'

const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })

/** Just enough of postgres-js for drizzle: unsafe() gives a lazy query with .values(), and fails the first `fails` times */
function fakeSql(fails: number, err: () => Error = reset) {
  const calls: string[] = []
  const sql = {
    options: { parsers: {}, serializers: {} },
    unsafe(query: string) {
      calls.push(query)
      const go = () => (calls.length <= fails ? Promise.reject(err()) : Promise.resolve([['signup_mode', 'open']]))
      return { values: go, then: (a: never, b: never) => go().then(a, b) }
    },
  }
  return { sql, calls }
}

describe('database reads survive a dropped connection', () => {
  it('knows a dead connection from a query error', () => {
    expect(isDeadConnection(reset())).toBe(true)
    expect(isDeadConnection(Object.assign(new Error('x'), { code: 'CONNECTION_CLOSED' }))).toBe(true)
    expect(isDeadConnection(Object.assign(new Error('dup'), { code: '23505' }))).toBe(false)
    expect(isDeadConnection(null)).toBe(false)
  })

  it('runs a select once more when the first try hits ECONNRESET', async () => {
    const { sql, calls } = fakeSql(1)
    const db = drizzle(retryReadsOnDeadConnection(sql as never, 0) as never, { schema: { appConfig } })
    const [row] = await db.select().from(appConfig).where(eq(appConfig.key, 'signup_mode'))
    expect(row).toEqual({ key: 'signup_mode', value: 'open' })
    expect(calls).toHaveLength(2)
  })

  it('gives up after one retry', async () => {
    const { sql, calls } = fakeSql(5)
    const db = drizzle(retryReadsOnDeadConnection(sql as never, 0) as never, { schema: { appConfig } })
    await expect(db.select().from(appConfig)).rejects.toThrow()
    expect(calls).toHaveLength(2)
  })

  it('does not retry other errors', async () => {
    const { sql, calls } = fakeSql(1, () => Object.assign(new Error('bad'), { code: '42P01' }))
    const db = drizzle(retryReadsOnDeadConnection(sql as never, 0) as never, { schema: { appConfig } })
    await expect(db.select().from(appConfig)).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('never retries a write: it may already have happened', async () => {
    const { sql, calls } = fakeSql(1)
    const db = drizzle(retryReadsOnDeadConnection(sql as never, 0) as never, { schema: { appConfig } })
    await expect(db.insert(appConfig).values({ key: 'k', value: 'v' })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })
})
