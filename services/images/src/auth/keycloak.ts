// User tokens from Keycloak in Node (NIT-984, NIT-1019), the same rules as services/common (KeycloakClaimsConverter,
// IssuerRoutingJwtDecoder; docs/architecture.md §9): RS256 with Keycloak's public keys, issuer, audience, expiry with
// 60 s clock skew, and MediCore's account from `account_id`, never from `sub` (Keycloak's own user id).
import { compactVerify, createLocalJWKSet, createRemoteJWKSet, decodeJwt } from 'jose'
import type { CompactJWSHeaderParameters, CryptoKey, FlattenedJWSInput } from 'jose'
import { checkHeaderAndTimes, InvalidTokenError, parsePayload, USER_ROLES, verifyToken } from './tokens.ts'
import type { Principal, UserPrincipal, UserRole } from './tokens.ts'

export interface KeycloakConfig {
  /** Required `iss`: the realm's address as the browser sees it. */
  issuer: string
  /** Where this service fetches the public keys; in the cluster not the issuer's address. */
  jwksUrl: string
  /** Required in `aud`. */
  audience: string
}

export type KeySource = (header: CompactJWSHeaderParameters, token: FlattenedJWSInput) => Promise<CryptoKey>
export type TokenVerifier = (token: string) => Promise<Principal>

/** Keycloak's keys can't be fetched, so its tokens can't be checked: refused (401), and logged for the operator. */
export class KeysUnavailableError extends InvalidTokenError {
  constructor() {
    super('Keycloak\'s public keys are unavailable')
    this.name = 'KeysUnavailableError'
  }
}

const KEYS_MAX_AGE_MS = 5 * 60_000
const RETRY_AFTER_MS = 30_000
const OUTAGE_TOLERANCE_MS = 4 * 60 * 60_000

/**
 * Keycloak's public keys: fetched for the first Keycloak token (so the service starts without Keycloak), kept for
 * 5 minutes, and fetched again for an unknown key id, at most every 30 seconds. While Keycloak is down, the last keys
 * stay usable for up to 4 hours.
 */
export function remoteKeys(jwksUrl: string): KeySource {
  const remote = createRemoteJWKSet(new URL(jwksUrl),
    { timeoutDuration: 3000, cooldownDuration: RETRY_AFTER_MS, cacheMaxAge: KEYS_MAX_AGE_MS })
  let lastSuccess = 0
  let retryAt = 0
  const lastKeys = () => {
    const keys = remote.jwks()
    if (keys === undefined || Date.now() - lastSuccess > OUTAGE_TOLERANCE_MS) throw new KeysUnavailableError()
    return createLocalJWKSet(keys)
  }
  return async (header, token) => {
    // During an outage only one attempt every 30 seconds, so that not every request waits for the time limit.
    if (Date.now() < retryAt && remote.jwks() !== undefined) return lastKeys()(header, token)
    try {
      const key = await remote(header, token)
      lastSuccess = Date.now()
      return key
    } catch (failure) {
      // The keys were read, but none fits: a bad token, not an outage.
      const code = (failure as { code?: unknown }).code
      if (code === 'ERR_JWKS_NO_MATCHING_KEY' || code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS') throw failure
      retryAt = Date.now() + RETRY_AFTER_MS
      return lastKeys()(header, token)
    }
  }
}

/** `account_id` as Keycloak stores it: digits only, no sign or leading zero, within a Java long. */
function accountId(value: unknown): string | null {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n ? value : null
}

/** The one MediCore role in `realm_access.roles`; null for none or several (an account has exactly one). */
function role(claims: Record<string, unknown>): UserRole | null {
  const names = (claims.realm_access as { roles?: unknown } | null | undefined)?.roles
  if (!Array.isArray(names)) return null
  const roles = USER_ROLES.filter((candidate) => names.includes(candidate))
  return roles.length === 1 ? roles[0]! : null
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : null)

/** Verifies a Keycloak access token and returns its user. Throws InvalidTokenError for anything else. */
export async function verifyKeycloakToken(token: string, keys: KeySource, config: KeycloakConfig,
  now: Date = new Date()): Promise<UserPrincipal> {
  let header: Record<string, unknown>
  let claims: Record<string, unknown>
  try {
    const verified = await compactVerify(token, keys, { algorithms: ['RS256'] })
    header = verified.protectedHeader
    claims = parsePayload(verified.payload)
  } catch (failure) {
    if (failure instanceof InvalidTokenError) throw failure
    throw new InvalidTokenError('signature or format')
  }
  if (claims.iss !== config.issuer) throw new InvalidTokenError('issuer')
  checkHeaderAndTimes(header, claims, now)
  if (![claims.aud].flat().includes(config.audience)) throw new InvalidTokenError('audience')
  // An ID or refresh token has another `typ`.
  if (claims.typ !== 'Bearer') throw new InvalidTokenError('token type')
  const id = accountId(claims.account_id)
  const userRole = role(claims)
  const email = text(claims.email)
  if (id === null || userRole === null || email === null) throw new InvalidTokenError('user claims')
  return {
    kind: 'user',
    accountId: id,
    email,
    role: userRole,
    fhirPatientId: text(claims.fhirPatientId),
    fhirPractitionerId: text(claims.fhirPractitionerId),
  }
}

/**
 * Accepts Keycloak's tokens and MediCore's own (the login cookie until MediPortal has switched, service tokens until
 * NIT-1005). The unverified `iss` only chooses the check: each one uses its own key and algorithm and requires its own
 * issuer, so naming another issuer never gives a weaker check.
 */
export function tokenVerifier(jwtSecret: Uint8Array, config: KeycloakConfig,
  keys: KeySource = remoteKeys(config.jwksUrl)): TokenVerifier {
  return async (token) => {
    let issuer: unknown
    try {
      issuer = decodeJwt(token).iss
    } catch {
      throw new InvalidTokenError('format')
    }
    return issuer === config.issuer ? verifyKeycloakToken(token, keys, config) : verifyToken(token, jwtSecret)
  }
}
