// Finding and checking the caller of a request (NIT-341), like Spring Security in the Java services:
//
// 1. CookieBearerTokenResolver: an `Authorization: Bearer` header first (Keycloak users, service calls), otherwise the first
//    non-blank `medicore_token` cookie (the browser), taken as it is (no URL decoding, like the servlet container).
//    Spring's DefaultBearerTokenResolver ignores other schemes (e.g. Basic) but rejects a malformed Bearer value
//    with 401.
// 2. No token, or a token that fails verification: 401.
// 3. A valid token without the required role: 403. A service token never reaches user endpoints (403).
//
// Used as a Fastify `onRequest` hook, so it runs before the request body (the upload) is read: a rejected request
// never gets as far as the multipart parser or the database.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { HttpError } from '../errors.ts'
import { KeysUnavailableError } from './keycloak.ts'
import type { TokenVerifier } from './keycloak.ts'
import { InvalidTokenError } from './tokens.ts'
import type { Principal, UserPrincipal, UserRole } from './tokens.ts'

export const TOKEN_COOKIE = 'medicore_token'

// The pattern of Spring's DefaultBearerTokenResolver (RFC 6750 b64token), case-insensitive.
const BEARER = /^Bearer (?<token>[a-zA-Z0-9\-._~+/]+=*)$/i

declare module 'fastify' {
  interface FastifyRequest {
    /** The verified caller; set by requireUser for the routes that use it. */
    principal?: Principal
  }
}

/** The token of a request, or null if it carries none. Throws for a malformed Bearer header. */
export function resolveToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization
  if (typeof header === 'string' && /^bearer/i.test(header)) {
    const match = BEARER.exec(header)
    if (!match?.groups?.token) throw new InvalidTokenError('malformed bearer header')
    return match.groups.token
  }
  return tokenCookie(request.headers.cookie)
}

/** The first non-blank `medicore_token` value of a Cookie header, as Spring's CookieBearerTokenResolver picks it. */
function tokenCookie(header: string | undefined): string | null {
  if (header === undefined) return null
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=')
    if (equals < 0 || pair.slice(0, equals).trim() !== TOKEN_COOKIE) continue
    const value = pair.slice(equals + 1).trim()
    if (value !== '') return value
  }
  return null
}

/** An onRequest hook: only a signed-in user with one of `roles` passes. */
export function requireUser(verify: TokenVerifier, roles: readonly UserRole[]) {
  return async function checkUser(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    let principal: Principal
    try {
      const token = resolveToken(request)
      if (token === null) throw new HttpError(401)
      principal = await verify(token)
    } catch (failure) {
      if (failure instanceof KeysUnavailableError) request.log.warn('Keycloak\'s public keys could not be read; its tokens are refused')
      if (failure instanceof InvalidTokenError) throw new HttpError(401)
      throw failure
    }
    if (principal.kind !== 'user' || !roles.includes(principal.role)) throw new HttpError(403)
    request.principal = principal
  }
}

/** The signed-in user of a request that passed requireUser. */
export function signedInUser(request: FastifyRequest): UserPrincipal {
  const principal = request.principal
  if (principal?.kind !== 'user') throw new HttpError(401)
  return principal
}
