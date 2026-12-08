// JWT compatibility with the Java services (NIT-341, NIT-343). verifyToken must accept and reject exactly what
// services/common's JwtDecoder (Spring Security's default validators with issuer + MediCoreClaimsValidator) does.
//
// fixtures/java-tokens.json was signed by the real JwtTokenService (test/java-contract/JavaTokenContract.java), so
// the first tests prove that tokens Identity issues are read correctly here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { decodeProtectedHeader, decodeJwt } from 'jose'
import { InvalidTokenError, signServiceToken, verifyToken } from '../src/auth/tokens.ts'
import { OTHER_SECRET, TEST_SECRET, sign, serviceClaims, userClaims, without } from './helpers/tokens.ts'

interface JavaTokens {
  issuedAt: string
  ttlSeconds: number
  serviceTtlSeconds: number
  tokens: Record<'doctor' | 'staff' | 'patient' | 'service', string>
}
const java = JSON.parse(readFileSync(new URL('./fixtures/java-tokens.json', import.meta.url), 'utf8')) as JavaTokens
const issuedAt = new Date(java.issuedAt)
const after = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000)

const rejects = (token: string | Promise<string>, now?: Date) =>
  assert.rejects(async () => verifyToken(await token, TEST_SECRET, now), InvalidTokenError)

describe('tokens signed by the Java JwtTokenService', () => {
  test('user tokens give the account id, role, email and FHIR links', async () => {
    const doctor = await verifyToken(java.tokens.doctor, TEST_SECRET, after(60))
    assert.deepEqual(doctor, {
      kind: 'user', accountId: '101', email: 'doctor@example.test', role: 'DOCTOR',
      fhirPatientId: null, fhirPractitionerId: 'synthetic-practitioner-1',
    })
    const staff = await verifyToken(java.tokens.staff, TEST_SECRET, after(60))
    assert.equal(staff.kind === 'user' && staff.role, 'STAFF')
    const patient = await verifyToken(java.tokens.patient, TEST_SECRET, after(60))
    assert.deepEqual(patient.kind === 'user' && [patient.role, patient.fhirPatientId], ['PATIENT', 'synthetic-patient-1'])
  })

  test('a service token gives the service name', async () => {
    assert.deepEqual(await verifyToken(java.tokens.service, TEST_SECRET, after(1)), { kind: 'service', name: 'clinical' })
  })

  test('expiry has the same 60 s clock skew as Spring (JwtTimestampValidator)', async () => {
    const lastValid = java.ttlSeconds + 60
    assert.equal((await verifyToken(java.tokens.doctor, TEST_SECRET, after(lastValid))).kind, 'user')
    await rejects(java.tokens.doctor, new Date(after(lastValid).getTime() + 1))
    assert.equal((await verifyToken(java.tokens.service, TEST_SECRET, after(java.serviceTtlSeconds + 60))).kind, 'service')
    await rejects(java.tokens.service, after(java.serviceTtlSeconds + 61))
  })

  test('the same tokens fail with another key', async () => {
    await assert.rejects(verifyToken(java.tokens.doctor, OTHER_SECRET, after(60)), InvalidTokenError)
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
    await rejects(sign(userClaims('DOCTOR'), { key: OTHER_SECRET }))
    const token = await sign(userClaims('DOCTOR'))
    const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA')
    await rejects(tampered)
  })

  test('payload changed after signing (role raised)', async () => {
    const [header, , signature] = (await sign(userClaims('PATIENT'))).split('.')
    const payload = Buffer.from(JSON.stringify(userClaims('DOCTOR'))).toString('base64url')
    await rejects(`${header}.${payload}.${signature}`)
  })

  test('another algorithm: none, HS384, HS512', async () => {
    const claims = Buffer.from(JSON.stringify(userClaims('DOCTOR'))).toString('base64url')
    const none = Buffer.from('{"alg":"none"}').toString('base64url')
    await rejects(`${none}.${claims}.`)
    for (const alg of ['HS384', 'HS512']) await rejects(sign(userClaims('DOCTOR'), { header: { alg } }))
  })

  test('malformed: not a JWT, empty, two parts, garbage', async () => {
    for (const token of ['', 'abc', 'a.b', 'a.b.c', 'eyJhbGciOiJIUzI1NiJ9.e30.', '...']) await rejects(token)
  })

  test('expired, and not before (nbf) in the future', async () => {
    const now = new Date('2026-05-01T00:00:00Z')
    const t = now.getTime() / 1000
    await rejects(sign(userClaims('DOCTOR', { iat: t - 1800, exp: t - 61 })), now)
    assert.equal((await verifyToken(await sign(userClaims('DOCTOR', { iat: t - 1800, exp: t - 60 })), TEST_SECRET, now)).kind, 'user')
    await rejects(sign(userClaims('DOCTOR', { nbf: t + 61 })), now)
    assert.equal((await verifyToken(await sign(userClaims('DOCTOR', { nbf: t + 60 })), TEST_SECRET, now)).kind, 'user')
  })

  test("expiry not after the issue time (Spring's Jwt refuses it)", async () => {
    const t = Math.floor(Date.now() / 1000)
    await rejects(sign(userClaims('DOCTOR', { iat: t, exp: t - 1 })))
    await rejects(sign(userClaims('DOCTOR', { iat: t + 10, exp: t + 10 })))
    await rejects(sign(userClaims('DOCTOR', { iat: 'now' })))
    assert.equal((await verifyToken(await sign(without(userClaims('DOCTOR'), 'iat')), TEST_SECRET)).kind, 'user')
  })

  test('wrong or missing issuer', async () => {
    await rejects(sign(userClaims('DOCTOR', { iss: 'someone-else' })))
    await rejects(sign(userClaims('DOCTOR', { iss: 'MediCore' })))
    await rejects(sign(without(userClaims('DOCTOR'), 'iss')))
  })

  test('a typ header other than JWT', async () => {
    await rejects(sign(userClaims('DOCTOR'), { header: { typ: 'at+jwt' } }))
    for (const typ of ['JWT', 'jwt']) {
      assert.equal((await verifyToken(await sign(userClaims('DOCTOR'), { header: { typ } }), TEST_SECRET)).kind, 'user')
    }
  })

  test('required claims missing: sub, role, exp, typ, email', async () => {
    for (const name of ['sub', 'role', 'exp', 'typ', 'email']) await rejects(sign(without(userClaims('DOCTOR'), name)))
  })

  test('user claims of the wrong shape', async () => {
    const bad = [
      { sub: '0' }, { sub: '-5' }, { sub: 'abc' }, { sub: '9223372036854775808' }, { sub: '1.5' }, { sub: 12 },
      { role: 'ADMIN' }, { role: 'SERVICE' }, { role: 'doctor' }, { typ: 'admin' }, { exp: 'tomorrow' },
    ]
    for (const overrides of bad) await rejects(sign(userClaims('DOCTOR', overrides)))
  })

  test('account ids as Long.parseLong reads them', async () => {
    const id = async (sub: string) => {
      const principal = await verifyToken(await sign(userClaims('DOCTOR', { sub })), TEST_SECRET)
      return principal.kind === 'user' ? principal.accountId : null
    }
    assert.equal(await id('9223372036854775807'), '9223372036854775807')
    assert.equal(await id('+42'), '42')
    assert.equal(await id('007'), '7')
  })

  test('service claims of the wrong shape', async () => {
    for (const overrides of [{ role: 'DOCTOR' }, { sub: 'Images' }, { sub: '1abc' }, { sub: 'a'.repeat(33) }]) {
      await rejects(sign(serviceClaims('images', overrides)))
    }
  })
})
