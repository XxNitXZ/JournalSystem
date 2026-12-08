// The PostgreSQL connection pool (NIT-342), the counterpart of Spring Boot's HikariCP pool. One pool per process;
// every query borrows a connection and gives it back.
import pg from 'pg'
import type { DatabaseConfig } from '../config.ts'

export const SCHEMA = 'images'

export function createPool(db: DatabaseConfig, onIdleError?: (error: Error) => void): pg.Pool {
  const pool = new pg.Pool({
    host: db.host,
    port: db.port,
    database: db.database,
    user: db.user,
    password: db.password,
    max: db.poolMax,
    connectionTimeoutMillis: db.connectionTimeoutMs,
    idleTimeoutMillis: 30_000,
    // Server-side limits per statement, and unqualified table names resolve to the service's own schema (as the
    // role's search_path also says; stated here too so that nothing depends on it).
    statement_timeout: db.statementTimeoutMs,
    query_timeout: db.statementTimeoutMs + 2_000,
    application_name: 'medicore-images',
    options: `-c search_path=${SCHEMA}`,
  })
  // A connection that breaks while idle (e.g. PostgreSQL restarted) must not crash the process; the pool replaces it.
  pool.on('error', (error) => onIdleError?.(error))
  return pool
}

const UNAVAILABLE_CODES = new Set([
  '57P01', '57P02', '57P03', // the server is shutting down or starting
  '53300', // too many connections
  '57014', // statement timeout
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
])

/** True when the database could not be reached or did not answer in time (503), false for other errors (500). */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && (UNAVAILABLE_CODES.has(code) || code.startsWith('08'))) return true
  // node-postgres' own messages for a pool or connection that fails before PostgreSQL answers.
  return /timeout exceeded when trying to connect|Connection terminated|Query read timeout|Client was closed/i
    .test(error.message)
}
