// Service token compatibility with the Java services (NIT-341, NIT-343). verifyToken must accept and reject exactly what
// services/common's JwtDecoder (Spring Security's default validators with issuer + MediCoreClaimsValidator) does.
//
// fixtures/java-tokens.json was signed by the real JwtTokenService (test/java-contract/JavaTokenContract.java), so
// the first tests prove that the Java services' tokens are read correctly here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { decodeProtectedHeader, decodeJwt } from 'jose'
import { InvalidTokenError, signServiceToken, verifyToken } from '../src/auth/tokens.ts'
import { oldLoginToken, OTHER_SECRET, TEST_SECRET, sign, serviceClaims, without } from './helpers/tokens.ts'

interface JavaTokens {
  issuedAt: string
  serviceTtlSeconds: number
  tokens: Record<'service', string>
}
const java = JSON.parse(readFileSync(new URL('./fixtures/java-tokens.json', import.meta.url), 'utf8')) as JavaTokens
const issuedAt = new Date(java.issuedAt)
const after = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000)

const rejects = (token: string | Promise<string>, now?: Date) =>
  assert.rejects(async () => verifyToken(await token, TEST_SECRET, now), InvalidTokenError)

describe('a token signed by the Java JwtTokenService', () => {
  test('a service token gives the service name', async () => {
    assert.deepEqual(await verifyToken(java.tokens.service, TEST_SECRET, after(1)), { kind: 'service', name: 'clinical' })
  })

  test('expiry has the same 60 s clock skew as Spring (JwtTimestampValidator)', async () => {
    const lastValid = after(java.serviceTtlSeconds + 60)
    assert.equal((await verifyToken(java.tokens.service, TEST_SECRET, lastValid)).kind, 'service')
    await rejects(java.tokens.service, new Date(lastValid.getTime() + 1))
  })

  test('the same token fails with another key', async () => {
    await assert.rejects(verifyToken(java.tokens.service, OTHER_SECRET, after(1)), InvalidTokenError)
  })
})

describe('signServiceToken matches JwtTokenService.serviceToken', () => {
  test('same header and claims as the Java fixture, for this service', async () => {
    const now = new Date('2026-03-01T12:00:00Z')
    const token = await signServiceToken('images', TEST_SECRET, now)
    assert.deepEqual(decodeProtectedHeader(token), decodeProtectedHeader(java.tokens.service))
    const claims = decodeJwt(token)
    assert.deepEqual(Object.keys(claims).sort(), Object.keys(decodeJwt(java.tokens.service)).sort())
    assert.deepEqual(claims, {
      iss: 'medicore', sub: 'images', iat: now.getTime() / 1000, exp: now.getTime() / 1000 + 60,
      typ: 'service', role: 'SERVICE',
    })
    assert.deepEqual(await verifyToken(token, TEST_SECRET, now), { kind: 'service', name: 'images' })
  })

  test('refuses an invalid service name, like Java', async () => {
    await assert.rejects(signServiceToken('Images', TEST_SECRET), /Invalid service name/)
  })
})

describe('rejected like the Java decoder', () => {
  test('forged: signed with another key, or the signature altered', async () => {
    await rejects(sign(serviceClaims('images'), { key: OTHER_SECRET }))
    const token = await sign(serviceClaims('images'))
    const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA')
    await rejects(tampered)
  })

  test('payload changed after signing (another service)', async () => {
    const [header, , signature] = (await sign(serviceClaims('search'))).split('.')
    const payload = Buffer.from(JSON.stringify(serviceClaims('images'))).toString('base64url')
    await rejects(`${header}.${payload}.${signature}`)
  })

  test('another algorithm: none, HS384, HS512', async () => {
    const claims = Buffer.from(JSON.stringify(serviceClaims('images'))).toString('base64url')
    const none = Buffer.from('{"alg":"none"}').toString('base64url')
    await rejects(`${none}.${claims}.`)
    for (const alg of ['HS384', 'HS512']) await rejects(sign(serviceClaims('images'), { header: { alg } }))
  })

  test('malformed: not a JWT, empty, two parts, garbage', async () => {
    for (const token of ['', 'abc', 'a.b', 'a.b.c', 'eyJhbGciOiJIUzI1NiJ9.e30.', '...']) await rejects(token)
  })

  test('expired, and not before (nbf) in the future', async () => {
    const now = new Date('2026-05-01T00:00:00Z')
    const t = now.getTime() / 1000
    await rejects(sign(serviceClaims('images', { iat: t - 1800, exp: t - 61 })), now)
    assert.equal((await verifyToken(await sign(serviceClaims('images', { iat: t - 1800, exp: t - 60 })), TEST_SECRET, now)).kind, 'service')
    await rejects(sign(serviceClaims('images', { nbf: t + 61 })), now)
    assert.equal((await verifyToken(await sign(serviceClaims('images', { nbf: t + 60 })), TEST_SECRET, now)).kind, 'service')
  })

  test("expiry not after the issue time (Spring's Jwt refuses it)", async () => {
    const t = Math.floor(Date.now() / 1000)
    await rejects(sign(serviceClaims('images', { iat: t, exp: t - 1 })))
    await rejects(sign(serviceClaims('images', { iat: t + 10, exp: t + 10 })))
    await rejects(sign(serviceClaims('images', { iat: 'now' })))
    assert.equal((await verifyToken(await sign(without(serviceClaims('images'), 'iat')), TEST_SECRET)).kind, 'service')
  })

  test('wrong or missing issuer', async () => {
    await rejects(sign(serviceClaims('images', { iss: 'someone-else' })))
    await rejects(sign(serviceClaims('images', { iss: 'MediCore' })))
    await rejects(sign(without(serviceClaims('images'), 'iss')))
  })

  test('a typ header other than JWT', async () => {
    await rejects(sign(serviceClaims('images'), { header: { typ: 'at+jwt' } }))
    for (const typ of ['JWT', 'jwt']) {
      assert.equal((await verifyToken(await sign(serviceClaims('images'), { header: { typ } }), TEST_SECRET)).kind, 'service')
    }
  })

  test('required claims missing: sub, role, exp, typ', async () => {
    for (const name of ['sub', 'role', 'exp', 'typ']) await rejects(sign(without(serviceClaims('images'), name)))
  })

  test('service claims of the wrong shape', async () => {
    for (const overrides of [{ role: 'DOCTOR' }, { sub: 'Images' }, { sub: '1abc' }, { sub: 'a'.repeat(33) }, { sub: 12 },
      { typ: 'admin' }, { exp: 'tomorrow' }]) {
      await rejects(sign(serviceClaims('images', overrides)))
    }
  })

  test('user tokens of the old login (NIT-1021)', async () => {
    for (const role of ['PATIENT', 'DOCTOR', 'STAFF']) await rejects(oldLoginToken(role))
  })
})
