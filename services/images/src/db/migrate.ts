// Schema migrations for the `images` schema (NIT-342), in the spirit of Flyway in the Spring services:
//
// - migrations/V<version>__<name>.sql, applied in version order, each exactly once;
// - the applied versions and a SHA-256 of each file are recorded in images.schema_migrations; a changed or missing
//   file that was already applied stops the migration (the service then never becomes ready). The SHA-256 is taken
//   after CRLF -> LF, so a Windows checkout (core.autocrlf=true) has the same checksum as the LF file in Git, which
//   every recorded checksum was computed from; any other change, including whitespace, is still a change;
// - everything runs in one transaction that first takes a PostgreSQL advisory lock, so several replicas starting at
//   once wait for each other and the second one finds nothing left to do (repeatable and concurrency-safe).
//
// The schema itself and the images_svc role are created by the database owner (infrastructure/database/
// provision-images.sql), because a service role cannot create schemas.
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import type pg from 'pg'
import { SCHEMA } from './pool.ts'

export interface Migration {
  version: number
  name: string
  sql: string
  checksum: string
}

/** Resolved relative to this file, so it works from src/ (tests) and from dist/ (the image). */
export const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url)
const FILE = /^V(\d{1,6})__([a-z0-9_]{1,64})\.sql$/
// Any fixed number works; it only has to be the same for every replica of this service.
const LOCK_KEY = 74_200_309

/** The file's text with CRLF line endings turned into LF (only CR directly before LF; a lone CR is kept). */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/** The checksum recorded in schema_migrations: SHA-256 (hex) of the migration text after normalizeLineEndings. */
export function migrationChecksum(text: string): string {
  return createHash('sha256').update(normalizeLineEndings(text)).digest('hex')
}

export async function loadMigrations(dir: URL = MIGRATIONS_DIR): Promise<Migration[]> {
  const migrations: Migration[] = []
  for (const file of await readdir(dir)) {
    const match = FILE.exec(file)
    if (!match) continue
    // Run and checksum the same text, the LF form, whatever line endings the checkout gave the file.
    const sql = normalizeLineEndings(await readFile(new URL(file, dir), 'utf8'))
    migrations.push({ version: Number(match[1]), name: match[2]!, sql, checksum: migrationChecksum(sql) })
  }
  migrations.sort((a, b) => a.version - b.version)
  migrations.forEach((m, i) => {
    if (i > 0 && m.version === migrations[i - 1]!.version) throw new Error(`Duplicate migration version ${m.version}`)
  })
  return migrations
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

/** Applies the pending migrations; returns the versions it applied (empty if the schema was up to date). */
export async function migrate(pool: pg.Pool, migrations: Migration[]): Promise<number[]> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY])
    const schema = await client.query<{ exists: boolean }>(
      'SELECT to_regnamespace($1) IS NOT NULL AS exists', [SCHEMA])
    if (!schema.rows[0]?.exists) {
      throw new MigrationError(`Schema ${SCHEMA} does not exist: run the database provisioning first`)
    }
    await client.query(`SET LOCAL search_path = ${SCHEMA}`)
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer     PRIMARY KEY,
        name       text        NOT NULL,
        checksum   char(64)    NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`)
    const applied = await client.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version')
    const known = new Map(migrations.map((m) => [m.version, m]))
    for (const row of applied.rows) {
      const file = known.get(row.version)
      if (!file) throw new MigrationError(`Applied migration V${row.version} has no file`)
      if (file.checksum !== row.checksum) throw new MigrationError(`Migration V${row.version} was changed after it was applied`)
    }
    const done = new Set(applied.rows.map((row) => row.version))
    const newlyApplied: number[] = []
    for (const migration of migrations) {
      if (done.has(migration.version)) continue
      await client.query(migration.sql)
      await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
        [migration.version, migration.name, migration.checksum])
      newlyApplied.push(migration.version)
    }
    await client.query('COMMIT')
    return newlyApplied
  } catch (failure) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw failure
  } finally {
    client.release()
  }
}
