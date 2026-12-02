import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

/** Socket errors that mean the connection was dead before the query got an answer */
const DEAD_CONNECTION = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED'])

export function isDeadConnection(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && DEAD_CONNECTION.has(code)
}

type Sql = ReturnType<typeof postgres>

/**
 * A pooled connection can be cut off by Neon's proxy (or anything between us and it) while it sits idle, and
 * we only find out when the next query on it fails with ECONNRESET. postgres-js drops that connection, so a
 * second try runs on a fresh one. Only plain SELECTs are tried again: a write may already have happened when
 * the reply got lost. Queries inside a transaction go through their own client and are never retried.
 */
export function retryReadsOnDeadConnection(sql: Sql, delayMs = 100): Sql {
  const unsafe = sql.unsafe.bind(sql)
  const wrapped = ((query: string, params?: unknown[], options?: unknown) => {
    if (!/^\s*select\b/i.test(query)) return unsafe(query, params as never, options as never)
    const run = async <T>(once: () => PromiseLike<T>): Promise<T> => {
      try {
        return await once()
      } catch (err) {
        if (!isDeadConnection(err)) throw err
        await new Promise((r) => setTimeout(r, delayMs))
        return await once()
      }
    }
    // Drizzle either awaits the query itself or its .values(); both start the query, so offer both, lazily
    return {
      values: () => run(() => unsafe(query, params as never, options as never).values()),
      then: (ok?: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
        run(() => unsafe(query, params as never, options as never)).then(ok, fail),
    }
  }) as unknown as Sql['unsafe']
  sql.unsafe = wrapped
  return sql
}

export function createDb(url: string) {
  if (!url) throw new Error('NUXT_DATABASE_URL is not set')
  // prepare: false keeps it compatible with Neon's pooled (pgbouncer) endpoint.
  // On the hour five jobs start together, each working on up to 8 households at once (NUXT_JOBS_CONCURRENCY),
  // and requests come in on top: 20 connections leave room for all of it, the rest waits its turn.
  // idle_timeout: postgres-js keeps idle connections forever by default, and after a burst most of the 20 sit
  // unused until the next one. Neon's proxy can drop such a connection without us noticing, and the next query
  // on it then fails with ECONNRESET. Closing them after 30 idle seconds means we rarely reuse a stale one;
  // max_lifetime keeps even busy connections short-lived. The retry below catches the rest.
  const client = postgres(url, { prepare: false, max: 20, idle_timeout: 30, max_lifetime: 60 * 10, onnotice: () => {} })
  return drizzle(retryReadsOnDeadConnection(client), { schema })
}

export type Db = ReturnType<typeof createDb>
export { schema }
