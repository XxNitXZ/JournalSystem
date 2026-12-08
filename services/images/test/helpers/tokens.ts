// Tokens for the tests (NIT-343), shaped exactly like services/common JwtTokenService signs them, with the test-only
// key that the Java tests also use (TestTokens.SECRET). Never a real secret.
import { SignJWT } from 'jose'

export const TEST_SECRET_TEXT = 'test-only-jwt-secret-for-medicore-unit-tests-0123456789'
export const TEST_SECRET = new TextEncoder().encode(TEST_SECRET_TEXT)
export const OTHER_SECRET = new TextEncoder().encode('a-different-key-that-medicore-never-uses-0123456789')

export type Claims = Record<string, unknown>

export interface SignOptions {
  key?: Uint8Array
  header?: Record<string, unknown>
  now?: Date
}

/** Signs any claims with HS256 (header {"alg":"HS256"} unless given), the way NimbusJwtEncoder does. */
export async function sign(claims: Claims, options: SignOptions = {}): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', ...options.header })
    .sign(options.key ?? TEST_SECRET)
}

/** The claims of JwtTokenService.userToken for a synthetic account, valid for 30 minutes from `now`. */
export function userClaims(role: string, overrides: Claims = {}, now: Date = new Date()): Claims {
  const iat = Math.floor(now.getTime() / 1000)
  const accountIds: Record<string, number> = { DOCTOR: 101, STAFF: 102, PATIENT: 103 }
  return {
    iss: 'medicore',
    sub: String(accountIds[role] ?? 104),
    iat,
    exp: iat + 30 * 60,
    typ: 'user',
    role,
    email: `${role.toLowerCase()}@example.test`,
    ...overrides,
  }
}

/** The claims of JwtTokenService.serviceToken. */
export function serviceClaims(name: string, overrides: Claims = {}, now: Date = new Date()): Claims {
  const iat = Math.floor(now.getTime() / 1000)
  return { iss: 'medicore', sub: name, iat, exp: iat + 60, typ: 'service', role: 'SERVICE', ...overrides }
}

export const userToken = (role: string, overrides: Claims = {}, options: SignOptions = {}) =>
  sign(userClaims(role, overrides, options.now), options)

/** Removes claims (a key mapped to undefined is not serialized by JSON). */
export function without(claims: Claims, ...names: string[]): Claims {
  const copy = { ...claims }
  for (const name of names) delete copy[name]
  return copy
}
