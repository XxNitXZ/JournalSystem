// Keycloak tokens in Images (NIT-984, NIT-1019): the same cases as KeycloakTokenTest in services/common.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { SignJWT, UnsecuredJWT } from 'jose'
import { KeysUnavailableError, remoteKeys, tokenVerifier } from '../src/auth/keycloak.ts'
import { InvalidTokenError } from '../src/auth/tokens.ts'
import { testApp, uploadForm } from './helpers/fakes.ts'
import { png } from './helpers/images.ts'
import { KEY, KEYCLOAK, keycloakClaims, keycloakKeys, keycloakToken, newKey } from './helpers/keycloak.ts'
import { oldLoginToken, serviceClaims, sign, TEST_SECRET } from './helpers/tokens.ts'
import type { Claims } from './helpers/tokens.ts'

const verify = tokenVerifier(TEST_SECRET, KEYCLOAK, keycloakKeys)
const seconds = () => Math.floor(Date.now() / 1000)

test('a valid token gives the account from account_id, its role and FHIR ids', async () => {
  assert.deepEqual(await verify(await keycloakToken('PATIENT', { fhirPatientId: 'pat-1' })), {
    kind: 'user', accountId: '103', email: 'patient@example.test', role: 'PATIENT', fhirPatientId: 'pat-1',
    fhirPractitionerId: null,
  })
  assert.equal((await verify(await keycloakToken('DOCTOR', { aud: ['account', 'medicore-api'] }))).kind, 'user')
})

test('of MediCore\'s own tokens only service tokens are accepted, not the old login\'s user tokens (NIT-1021)', async () => {
  assert.deepEqual(await verify(await sign(serviceClaims('clinical'))), { kind: 'service', name: 'clinical' })
  await assert.rejects(verify(await oldLoginToken('DOCTOR')), InvalidTokenError)
})

describe('correctly signed tokens with wrong claims are rejected', () => {
  const cases: Array<[string, Claims]> = [
    ['another realm', { iss: 'http://localhost/auth/realms/master' }],
    ['another audience', { aud: 'account' }],
    ['no audience', { aud: undefined }],
    ['expired beyond the 60 s skew', { iat: seconds() - 400, exp: seconds() - 90 }],
    ['no expiry', { exp: undefined }],
    ['an ID token', { typ: 'ID' }],
    ['no account_id', { account_id: undefined }],
    ['no account_id but a numeric sub', { account_id: undefined, sub: '101' }],
    ['account_id is empty', { account_id: '' }],
    ['account_id is text', { account_id: '42x' }],
    ['account_id is zero', { account_id: '0' }],
    ['account_id is negative', { account_id: '-42' }],
    ['account_id is too large', { account_id: '9223372036854775808' }],
    ['account_id is a list', { account_id: ['42', '43'] }],
    ['no roles', { realm_access: undefined }],
    ['only an unknown role', { realm_access: { roles: ['offline_access'] } }],
    ['a role outside realm_access', { realm_access: undefined, role: 'DOCTOR' }],
    ['two MediCore roles', { realm_access: { roles: ['DOCTOR', 'PATIENT'] } }],
    ['a blank email', { email: ' ' }],
    ['no email', { email: undefined }],
  ]
  for (const [name, overrides] of cases) {
    test(name, async () => {
      await assert.rejects(verify(await keycloakToken('DOCTOR', overrides)), InvalidTokenError)
    })
  }
})

test('forged signatures are rejected', async () => {
  const claims = keycloakClaims('DOCTOR')
  const forged = [
    await keycloakToken('DOCTOR', {}, await newKey(KEY.publicJwk.kid!)),
    await sign(claims),
    await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(JSON.stringify(KEY.publicJwk))),
    new UnsecuredJWT(claims).encode(),
    // Signed by Keycloak, but claiming to come from MediCore itself.
    await keycloakToken('DOCTOR', { iss: 'medicore', sub: '101', typ: 'user', role: 'DOCTOR' }),
    'abc.def.ghi',
    '',
  ]
  for (const token of forged) await assert.rejects(verify(token), InvalidTokenError)
})

test('over HTTP: the role rules are the same, and the uploader is the account', async () => {
  const t = await testApp()
  try {
    const upload = async (token: string) => {
      const form = uploadForm(png(), 'pat-1')
      return t.app.inject({ method: 'POST', url: '/api/images', payload: form.payload,
        headers: { ...form.headers, authorization: `Bearer ${token}` } })
    }
    assert.equal((await upload(await keycloakToken('PATIENT'))).statusCode, 403)
    assert.equal((await upload(await keycloakToken('DOCTOR', { account_id: undefined }))).statusCode, 401)
    assert.equal(t.images.stored.length, 0)
    assert.equal((await upload(await keycloakToken('DOCTOR'))).statusCode, 201)
    assert.equal(String(t.images.stored[0]?.createdBy), '101')
  } finally {
    await t.app.close()
  }
})

test('the keys are fetched once, again after a rotation, and survive an outage', async (t) => {
  let keys = [KEY.publicJwk]
  let requests = 0
  let down = true
  const server = createServer((_request, response) => {
    requests += 1
    response.writeHead(down ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const remote = tokenVerifier(TEST_SECRET, KEYCLOAK,
    remoteKeys(`http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`))

  await assert.rejects(remote(await keycloakToken('DOCTOR')), KeysUnavailableError)
  down = false
  for (let i = 0; i < 3; i++) assert.equal((await remote(await keycloakToken('DOCTOR'))).kind, 'user')
  assert.equal(requests, 2)

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 })
  const second = await newKey('key-2')
  keys = [second.publicJwk]
  assert.equal((await remote(await keycloakToken('DOCTOR', {}, second))).kind, 'user')
  assert.equal(requests, 3)

  down = true
  t.mock.timers.tick(10 * 60_000)
  for (let i = 0; i < 3; i++) assert.equal((await remote(await keycloakToken('DOCTOR', {}, second))).kind, 'user')
  assert.equal(requests, 4, 'one attempt, then the last keys for 30 s')
  t.mock.timers.tick(5 * 60 * 60_000)
  await assert.rejects(remote(await keycloakToken('DOCTOR', {}, second)), KeysUnavailableError)
})
