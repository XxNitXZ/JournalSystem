// Starts the Images service (NIT-341, NIT-342): the counterpart of a Spring Boot main class. It creates the real
// dependencies (connection pool, Clinical client), builds the app (app.ts) and listens on PORT (3000).
//
// Startup order: listen first (liveness answers at once), then run the migrations, retrying every 5 s until they
// succeed. Until then /health/ready answers DOWN, so Kubernetes sends no traffic and the Deployment waits. A database
// that is not reachable yet (or a missing `images` schema) therefore delays readiness instead of crashing the pod.
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyBaseLogger } from 'fastify'
import { buildApp, loggerOptions } from './app.ts'
import { tokenVerifier } from './auth/keycloak.ts'
import { ClinicalClient } from './clinical/clinicalClient.ts'
import { loadConfig, toLoggable } from './config.ts'
import type { Config } from './config.ts'
import { loadMigrations, migrate } from './db/migrate.ts'
import { createPool, isDatabaseUnavailable } from './db/pool.ts'
import { PgImageRepository } from './images/imageRepository.ts'

const MIGRATION_RETRY_MS = 5_000
const READINESS_PING_MS = 2_000

function configOrExit(): Config {
  try {
    return loadConfig()
  } catch (failure) {
    // Only our own messages, which never contain values; then stop, like a Spring app with a missing property.
    console.error(`Images service not started: ${failure instanceof Error ? failure.message : 'invalid configuration'}`)
    process.exit(1)
  }
}

const config = configOrExit()
// The app's logger, once the app exists (the pool is created first).
const logger: { current?: FastifyBaseLogger } = {}
let migrated = false

const pool = createPool(config.db, (error) => logger.current?.warn({ errorType: error.name }, 'idle database connection failed'))

/** The database answers within READINESS_PING_MS. */
async function ping(): Promise<boolean> {
  const timeout = sleep(READINESS_PING_MS).then(() => false)
  const query = pool.query('SELECT 1').then(() => true, () => false)
  return Promise.race([query, timeout])
}

const app = await buildApp({
  verifyToken: tokenVerifier(config.jwtSecret, config.keycloak),
  maxImageBytes: config.maxImageBytes,
  maxConcurrentUploads: config.maxConcurrentUploads,
  maxConcurrentDownloads: config.maxConcurrentDownloads,
  logger: loggerOptions(config.logLevel),
  images: new PgImageRepository(pool),
  patients: new ClinicalClient({
    baseUrl: config.clinicalUrl,
    serviceName: config.serviceName,
    jwtSecret: config.jwtSecret,
    connectTimeoutMs: config.clinicalConnectTimeoutMs,
    responseTimeoutMs: config.clinicalResponseTimeoutMs,
  }),
  isReady: async () => migrated && await ping(),
})
logger.current = app.log
app.log.info({ config: toLoggable(config) }, 'starting the Images service')

async function migrateUntilDone(): Promise<void> {
  const migrations = await loadMigrations()
  for (;;) {
    try {
      const applied = await migrate(pool, migrations)
      migrated = true
      app.log.info({ applied, latest: migrations.at(-1)?.version ?? 0 }, 'database schema up to date')
      return
    } catch (failure) {
      // Our own MigrationError messages hold no values; for other errors only their kind and code are logged.
      const reason = failure instanceof Error && failure.name === 'MigrationError' ? failure.message
        : isDatabaseUnavailable(failure) ? 'database not reachable yet'
          : `${failure instanceof Error ? failure.name : 'error'} ${(failure as { code?: string } | null)?.code ?? ''}`.trim()
      app.log.error({ reason }, `migration failed; retrying in ${MIGRATION_RETRY_MS / 1000} s`)
      await sleep(MIGRATION_RETRY_MS)
    }
  }
}

// Kubernetes stops a pod with SIGTERM: finish the requests in progress, close the pool, exit.
let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  app.log.info({ signal }, 'stopping')
  try {
    await app.close()
    await pool.end()
  } finally {
    process.exit(0)
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))

try {
  await app.listen({ host: config.host, port: config.port })
} catch (failure) {
  app.log.fatal({ errorType: failure instanceof Error ? failure.name : 'error' }, 'could not listen')
  process.exit(1)
}
void migrateUntilDone()
