// Who may upload (NIT-341, NIT-343): POST /api/images through app.inject, like MockMvc against the whole app.
// Every rejected request must leave the repository empty and never reach Clinical.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { png } from './helpers/images.ts'
import { testApp, uploadForm } from './helpers/fakes.ts'
import type { TestApp } from './helpers/fakes.ts'
import { expiredToken, forgedToken, keycloakToken } from './helpers/keycloak.ts'
import { oldLoginToken, sign, serviceClaims } from './helpers/tokens.ts'

let t: TestApp
beforeEach(async () => { t = await testApp() })
afterEach(async () => { await t.app.close() })

async function upload(headers: Record<string, string>) {
  const form = uploadForm(png(), 'pat-1')
  return t.app.inject({ method: 'POST', url: '/api/images', payload: form.payload, headers: { ...form.headers, ...headers } })
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

function assertNothingHappened() {
  assert.equal(t.images.stored.length, 0, 'nothing stored')
  assert.equal(t.patients.calls, 0, 'Clinical not called')
}

describe('allowed roles', () => {
  test('DOCTOR and STAFF may upload', async () => {
    for (const role of ['DOCTOR', 'STAFF']) {
      assert.equal((await upload(bearer(await keycloakToken(role)))).statusCode, 201, role)
    }
    assert.equal(t.images.stored.length, 2)
  })

  test('PATIENT is forbidden (403)', async () => {
    const response = await upload(bearer(await keycloakToken('PATIENT')))
    assert.equal(response.statusCode, 403)
    assert.deepEqual(response.json(), { status: 403, error: 'Forbidden', message: 'You do not have access to this.' })
    assertNothingHappened()
  })

  test('a service token is forbidden (403) on user endpoints', async () => {
    const response = await upload(bearer(await sign(serviceClaims('clinical'))))
    assert.equal(response.statusCode, 403)
    assertNothingHappened()
  })
})

describe('401 for every unusable token', () => {
  const cases: Array<[string, () => Promise<Record<string, string>>]> = [
    ['no token', () => Promise.resolve({})],
    ['a valid token in a cookie', async () => ({ cookie: `medicore_token=${await keycloakToken('DOCTOR')}` })],
    ['the old login\'s cookie', async () => ({ cookie: `medicore_token=${await oldLoginToken('DOCTOR')}` })],
    ['the old login\'s token as Bearer', async () => bearer(await oldLoginToken('DOCTOR'))],
    ['expired', async () => bearer(await expiredToken('DOCTOR', 90))],
    ['malformed', () => Promise.resolve(bearer('not.a.jwt'))],
    ['forged (other key)', async () => bearer(await forgedToken('DOCTOR'))],
    ['wrong issuer', async () => bearer(await keycloakToken('DOCTOR', { iss: 'elsewhere' }))],
    ['no email claim', async () => bearer(await keycloakToken('DOCTOR', { email: undefined }))],
    ['unknown role', async () => bearer(await keycloakToken('ADMIN'))],
    ['another scheme (Basic)', () => Promise.resolve({ authorization: 'Basic dXNlcjpwYXNz' })],
    ['malformed Bearer header', () => Promise.resolve({ authorization: 'Bearer not a token' })],
    ['Bearer without token', () => Promise.resolve({ authorization: 'Bearer ' })],
  ]
  for (const [name, headers] of cases) {
    test(name, async () => {
      const response = await upload(await headers())
      assert.equal(response.statusCode, 401)
      assert.deepEqual(response.json(), { status: 401, error: 'Unauthorized', message: 'Sign in to continue.' })
      assertNothingHappened()
    })
  }
})

test('the creator is the account in the token', async () => {
  await upload(bearer(await keycloakToken('STAFF', { account_id: '9007199254740993' })))
  assert.equal(t.images.stored[0]?.createdBy, '9007199254740993')
})
