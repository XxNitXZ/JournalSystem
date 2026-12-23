// MediCore's own JWTs in Node (NIT-341; Keycloak's are in keycloak.ts), the same rules as the Spring services (docs/architecture.md §9):
//
// - services/common JwtSecurityConfig: HS256 only, key = the UTF-8 bytes of JWT_SECRET (not base64-decoded).
// - Spring Security's JwtValidators.createDefaultWithIssuer("medicore"): the `typ` header is absent or "JWT"
//   (case-insensitive), `exp` and `nbf` are checked with 60 s clock skew, `iss` must be "medicore". Spring's Jwt
//   class also requires `exp` to be after `iat` when both are present (found by test/javaContract.test.ts).
// - MediCoreClaimsValidator: `sub`, `role` and `exp` are required; a user token (typ=user) has a positive account id
//   as `sub`, a role of PATIENT/DOCTOR/STAFF and an `email`; a service token (typ=service) has role SERVICE and a
//   service name as `sub`. Anything else is rejected.
//
// jose's compactVerify checks only the signature and algorithm; the claim checks below are written out so that the
// boundaries are exactly Spring's (jose's own exp check differs by one second at the edge).
import { compactVerify, SignJWT } from 'jose'

export const ISSUER = 'medicore'
export const CLOCK_SKEW_MS = 60_000
export const SERVICE_TOKEN_TTL_SECONDS = 60
export const USER_ROLES = ['PATIENT', 'DOCTOR', 'STAFF'] as const
export type UserRole = (typeof USER_ROLES)[number]

const SERVICE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const LONG_MAX = 9223372036854775807n
const decoder = new TextDecoder('utf-8', { fatal: true })

export interface UserPrincipal {
  kind: 'user'
  /** identity.users.id as a canonical decimal string (it is a Java long; JavaScript numbers are not wide enough). */
  accountId: string
  email: string
  role: UserRole
  fhirPatientId: string | null
  fhirPractitionerId: string | null
}

export interface ServicePrincipal {
  kind: 'service'
  name: string
}

export type Principal = UserPrincipal | ServicePrincipal

/** Thrown for every token that is not acceptable; the caller answers 401 (never says why). */
export class InvalidTokenError extends Error {
  constructor(reason: string) {
    super(`Invalid token: ${reason}`)
    this.name = 'InvalidTokenError'
  }
}

/** Java's Long.parseLong(sub) > 0: optional sign, decimal digits, within the long range. */
function accountId(subject: string): string | null {
  if (!/^[+-]?\d{1,19}$/.test(subject)) return null
  const value = BigInt(subject)
  return value > 0n && value <= LONG_MAX ? value.toString() : null
}

/** A claim as Jwt.getClaimAsString reads it: null when absent, otherwise its text. */
function claimAsString(claims: Record<string, unknown>, name: string): string | null {
  const value = claims[name]
  if (value === undefined || value === null) return null
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function numericDate(claims: Record<string, unknown>, name: string): number | undefined {
  const value = claims[name]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new InvalidTokenError(`${name} is not a date`)
  // Spring reads a NumericDate as whole seconds (Instant.ofEpochSecond(number.longValue())).
  return Math.trunc(value)
}

export function parsePayload(payload: Uint8Array): Record<string, unknown> {
  const parsed: unknown = JSON.parse(decoder.decode(payload))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InvalidTokenError('payload')
  return parsed as Record<string, unknown>
}

/** What Spring checks on every token, whoever issued it: the `typ` header, `exp`, `nbf` and `iat`. */
export function checkHeaderAndTimes(header: Record<string, unknown>, claims: Record<string, unknown>, now: Date): void {
  // JwtTypeValidator.jwt(): no `typ` header, or "JWT" in any case.
  const typ = header.typ
  if (typ !== undefined && !(typeof typ === 'string' && (typ.trim() === '' || typ.toUpperCase() === 'JWT'))) {
    throw new InvalidTokenError('typ header')
  }
  // JwtTimestampValidator (60 s skew); MediCoreClaimsValidator requires exp.
  const exp = numericDate(claims, 'exp')
  const nbf = numericDate(claims, 'nbf')
  const iat = numericDate(claims, 'iat')
  if (exp === undefined) throw new InvalidTokenError('no expiry')
  // Spring's Jwt (AbstractOAuth2Token) refuses a token whose expiry is not after its issue time.
  if (iat !== undefined && exp <= iat) throw new InvalidTokenError('expires before it was issued')
  if (now.getTime() - CLOCK_SKEW_MS > exp * 1000) throw new InvalidTokenError('expired')
  if (nbf !== undefined && now.getTime() + CLOCK_SKEW_MS < nbf * 1000) throw new InvalidTokenError('not yet valid')
}

/**
 * Verifies one of MediCore's own tokens the way every Spring service does and returns its principal. Throws InvalidTokenError for a forged,
 * expired, malformed or wrongly shaped token.
 */
export async function verifyToken(token: string, key: Uint8Array, now: Date = new Date()): Promise<Principal> {
  let header: Record<string, unknown>
  let claims: Record<string, unknown>
  try {
    const verified = await compactVerify(token, key, { algorithms: ['HS256'] })
    header = verified.protectedHeader
    claims = parsePayload(verified.payload)
  } catch (failure) {
    if (failure instanceof InvalidTokenError) throw failure
    throw new InvalidTokenError('signature or format')
  }

  // JwtIssuerValidator.
  if (claims.iss !== ISSUER) throw new InvalidTokenError('issuer')
  checkHeaderAndTimes(header, claims, now)

  // MediCoreClaimsValidator.
  if (claims.sub !== undefined && typeof claims.sub !== 'string') throw new InvalidTokenError('subject type')
  const subject = claims.sub
  const role = claimAsString(claims, 'role')
  const type = claimAsString(claims, 'typ')
  if (subject === undefined || role === null) throw new InvalidTokenError('missing claims')
  if (type === 'user') {
    const id = accountId(subject)
    const email = claimAsString(claims, 'email')
    if (id === null || !(USER_ROLES as readonly string[]).includes(role) || email === null) {
      throw new InvalidTokenError('user claims')
    }
    return {
      kind: 'user',
      accountId: id,
      email,
      role: role as UserRole,
      fhirPatientId: claimAsString(claims, 'fhirPatientId'),
      fhirPractitionerId: claimAsString(claims, 'fhirPractitionerId'),
    }
  }
  if (type === 'service') {
    if (role !== 'SERVICE' || !SERVICE_NAME.test(subject)) throw new InvalidTokenError('service claims')
    return { kind: 'service', name: subject }
  }
  throw new InvalidTokenError('token type')
}

/**
 * A 60-second service token for one call to another service's /internal/** endpoint, exactly like
 * JwtTokenService.serviceToken in services/common: header {"alg":"HS256"}, iss=medicore, sub=<service>, typ=service,
 * role=SERVICE.
 */
export async function signServiceToken(serviceName: string, key: Uint8Array, now: Date = new Date()): Promise<string> {
  if (!SERVICE_NAME.test(serviceName)) throw new Error('Invalid service name')
  const issuedAt = Math.floor(now.getTime() / 1000)
  return new SignJWT({ typ: 'service', role: 'SERVICE' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setSubject(serviceName)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + SERVICE_TOKEN_TTL_SECONDS)
    .sign(key)
}
