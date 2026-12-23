// Stands in for Keycloak (NIT-984): a key pair made for each run, and access tokens shaped like the realm medicore's.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import type { CryptoKey, JWK } from 'jose'
import type { KeycloakConfig, KeySource } from '../../src/auth/keycloak.ts'
import type { Claims } from './tokens.ts'

export const KEYCLOAK: KeycloakConfig = {
  issuer: 'http://localhost/auth/realms/medicore',
  jwksUrl: 'http://localhost:1/no-keycloak',
  audience: 'medicore-api',
}

export interface TestKey { privateKey: CryptoKey; publicJwk: JWK }

export async function newKey(kid: string): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  return { privateKey, publicJwk: { ...await exportJWK(publicKey), kid, alg: 'RS256', use: 'sig' } }
}

export const KEY = await newKey('key-1')
export const keycloakKeys: KeySource = createLocalJWKSet({ keys: [KEY.publicJwk] })

export function keycloakClaims(role: string, overrides: Claims = {}): Claims {
  const iat = Math.floor(Date.now() / 1000)
  const accountIds: Record<string, string> = { DOCTOR: '101', STAFF: '102', PATIENT: '103' }
  return {
    iss: KEYCLOAK.issuer, aud: KEYCLOAK.audience, sub: 'e14557b0-5115-4417-a726-125675dbc6ef', iat, exp: iat + 300,
    typ: 'Bearer', azp: 'mediportal', realm_access: { roles: [role] }, email: `${role.toLowerCase()}@example.test`,
    account_id: accountIds[role] ?? '104', ...overrides,
  }
}

export const keycloakToken = (role: string, overrides: Claims = {}, key: TestKey = KEY) =>
  new SignJWT(keycloakClaims(role, overrides)).setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: key.publicJwk.kid! })
    .sign(key.privateKey)
