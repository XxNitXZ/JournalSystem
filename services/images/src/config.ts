// Settings from environment variables, read once at startup (the Node counterpart of application.properties with
// ${ENV} placeholders). Nothing secret is ever logged: toLoggable() leaves the secrets out.

import type { KeycloakConfig } from './auth/keycloak.ts'

export interface DatabaseConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
  /** Most connections in the pool. */
  poolMax: number
  /** How long to wait for a free or new connection before failing (ms). */
  connectionTimeoutMs: number
  /** Server-side limit for one SQL statement (ms). */
  statementTimeoutMs: number
}

export interface Config {
  host: string
  port: number
  logLevel: string
  /** HS256 key: the UTF-8 bytes of JWT_SECRET, exactly like JwtSecurityConfig.signingKey in services/common. */
  jwtSecret: Uint8Array
  /** User tokens from Keycloak: required issuer and audience, and where to fetch the public keys. */
  keycloak: KeycloakConfig
  /** `sub` of the service tokens this service signs for /internal/** calls. */
  serviceName: string
  clinicalUrl: string
  /** Connect and response timeouts for calls to other MediCore services (architecture.md §10: 3 s / 10 s). */
  clinicalConnectTimeoutMs: number
  clinicalResponseTimeoutMs: number
  /** Largest accepted image (bytes). */
  maxImageBytes: number
  /** Uploads handled at the same time; more get 503 (bounds memory: each holds at most maxImageBytes). */
  maxConcurrentUploads: number
  /** Image downloads streamed at the same time (NIT-344); more wait briefly in a bounded queue, then get 503. */
  maxConcurrentDownloads: number
  db: DatabaseConfig
}

export const MIN_SECRET_BYTES = 32
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

type Env = Readonly<Record<string, string | undefined>>

function text(env: Env, name: string, fallback?: string): string {
  const value = env[name]?.trim()
  if (value) return value
  if (fallback !== undefined) return fallback
  throw new Error(`${name} must be set`)
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`)
  }
  return value
}

export function loadConfig(env: Env = process.env): Config {
  const secret = env.JWT_SECRET ?? ''
  const jwtSecret = new TextEncoder().encode(secret)
  // Same rule and message as JwtProperties; the value itself is never part of a message.
  if (secret.trim() === '' || jwtSecret.byteLength < MIN_SECRET_BYTES) {
    throw new Error(`JWT_SECRET must be set and at least ${MIN_SECRET_BYTES} bytes long`)
  }
  const clinicalUrl = text(env, 'CLINICAL_URL', 'http://localhost:8092').replace(/\/+$/, '')
  if (!/^https?:\/\/[^/\s]+$/.test(clinicalUrl)) throw new Error('CLINICAL_URL must be an http(s) base URL')
  const keycloakIssuer = text(env, 'KEYCLOAK_ISSUER', 'http://localhost/auth/realms/medicore')
  const jwksUrl = text(env, 'KEYCLOAK_JWKS_URL', `${keycloakIssuer}/protocol/openid-connect/certs`)
  if (!URL.canParse(jwksUrl) || !/^https?:/.test(jwksUrl)) throw new Error('KEYCLOAK_JWKS_URL must be an http(s) URL')
  return {
    host: text(env, 'HOST', '0.0.0.0'),
    port: integer(env, 'PORT', 3000, 1, 65535),
    logLevel: text(env, 'LOG_LEVEL', 'info'),
    jwtSecret,
    keycloak: { issuer: keycloakIssuer, jwksUrl, audience: 'medicore-api' },
    serviceName: 'images',
    clinicalUrl,
    clinicalConnectTimeoutMs: integer(env, 'CLINICAL_CONNECT_TIMEOUT_MS', 3000, 1, 60000),
    clinicalResponseTimeoutMs: integer(env, 'CLINICAL_RESPONSE_TIMEOUT_MS', 10000, 1, 120000),
    maxImageBytes: MAX_IMAGE_BYTES,
    maxConcurrentUploads: integer(env, 'MAX_CONCURRENT_UPLOADS', 4, 1, 64),
    maxConcurrentDownloads: integer(env, 'MAX_CONCURRENT_DOWNLOADS', 8, 1, 64),
    db: {
      host: text(env, 'PGHOST', 'localhost'),
      port: integer(env, 'PGPORT', 5432, 1, 65535),
      database: text(env, 'PGDATABASE', 'medinexus_db'),
      user: text(env, 'PGUSER', 'images_svc'),
      password: text(env, 'IMAGES_DB_PASSWORD'),
      poolMax: integer(env, 'PG_POOL_MAX', 10, 1, 100),
      connectionTimeoutMs: integer(env, 'PG_CONNECTION_TIMEOUT_MS', 3000, 100, 60000),
      statementTimeoutMs: integer(env, 'PG_STATEMENT_TIMEOUT_MS', 10000, 100, 120000),
    },
  }
}

/** The settings without secrets, for the startup log line. */
export function toLoggable(config: Config): Record<string, unknown> {
  const { jwtSecret: _secret, db, ...rest } = config
  const { password: _password, ...database } = db
  return { ...rest, db: database }
}
