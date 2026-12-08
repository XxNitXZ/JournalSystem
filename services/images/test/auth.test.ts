// Who may upload (NIT-341, NIT-343): POST /api/images through app.inject, like MockMvc against the whole app.
// Every rejected request must leave the repository empty and never reach Clinical.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { png } from './helpers/images.ts'
import { testApp, uploadForm } from './helpers/fakes.ts'
import type { TestApp } from './helpers/fakes.ts'
import { OTHER_SECRET, sign, serviceClaims, userClaims, userToken, without } from './helpers/tokens.ts'

let t: TestApp
beforeEach(async () => { t = await testApp() })
afterEach(async () => { await t.app.close() })

async function upload(headers: Record<string, string>) {
  const form = uploadForm(png(), 'pat-1')
  return t.app.inject({ method: 'POST', url: '/api/images', payload: form.payload, headers: { ...form.headers, ...headers } })
}
const cookie = (token: string) => ({ cookie: `medicore_token=${token}` })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

function assertNothingHappened() {
  assert.equal(t.images.stored.length, 0, 'nothing stored')
  assert.equal(t.patients.calls, 0, 'Clinical not called')
}

describe('allowed roles', () => {
  test('DOCTOR and STAFF may upload, with the cookie or a Bearer header', async () => {
    for (const role of ['DOCTOR', 'STAFF']) {
      const token = await userToken(role)
      assert.equal((await upload(cookie(token))).statusCode, 201, `${role} cookie`)
      assert.equal((await upload(bearer(token))).statusCode, 201, `${role} bearer`)
    }
    assert.equal(t.images.stored.length, 4)
  })

  test('PATIENT is forbidden (403)', async () => {
    const response = await upload(cookie(await userToken('PATIENT')))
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
    ['empty cookie', () => Promise.resolve({ cookie: 'medicore_token=' })],
    ['expired', async () => cookie(await sign(userClaims('DOCTOR', { iat: Math.floor(Date.now() / 1000) - 1900, exp: Math.floor(Date.now() / 1000) - 61 })))],
    ['malformed', () => Promise.resolve(cookie('not.a.jwt'))],
    ['forged (other key)', async () => cookie(await sign(userClaims('DOCTOR'), { key: OTHER_SECRET }))],
    ['wrong issuer', async () => cookie(await sign(userClaims('DOCTOR', { iss: 'elsewhere' })))],
    ['no email claim', async () => cookie(await sign(without(userClaims('DOCTOR'), 'email')))],
    ['unknown role', async () => cookie(await sign(userClaims('ADMIN')))],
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

describe('token resolution, as CookieBearerTokenResolver', () => {
  test('the cookie is found like Spring finds it: first non-blank medicore_token, among other cookies', async () => {
    const token = await userToken('DOCTOR')
    assert.equal((await upload({ cookie: `theme=dark; medicore_token=${token}; lang=sv` })).statusCode, 201, 'among others')
    assert.equal((await upload({ cookie: `medicore_token=; medicore_token=${token}` })).statusCode, 201, 'empty one skipped')
    assert.equal((await upload({ cookie: `medicore_token=${token}; medicore_token=forged` })).statusCode, 201, 'first wins')
    assert.equal((await upload({ cookie: `medicore_token=forged; medicore_token=${token}` })).statusCode, 401, 'first wins')
    assert.equal((await upload({ cookie: `xmedicore_token=${token}` })).statusCode, 401, 'other name')
    // Not URL-decoded (Tomcat doesn't decode either): an encoded token is a different, invalid token.
    assert.equal((await upload({ cookie: `medicore_token=${token.replaceAll('.', '%2E')}` })).statusCode, 401, 'encoded')
  })

  test('a Bearer header wins over the cookie', async () => {
    const response = await upload({ ...cookie(await userToken('DOCTOR')), ...bearer(await userToken('PATIENT')) })
    assert.equal(response.statusCode, 403)
  })

  test('a bad Bearer header is 401 even with a valid cookie', async () => {
    const response = await upload({ ...cookie(await userToken('DOCTOR')), ...bearer('forged.token.value') })
    assert.equal(response.statusCode, 401)
  })

  test('other schemes (Basic) are ignored and the cookie is used', async () => {
    const response = await upload({ ...cookie(await userToken('STAFF')), authorization: 'Basic dXNlcjpwYXNz' })
    assert.equal(response.statusCode, 201)
  })

  test('the creator is the account in the token', async () => {
    await upload(cookie(await userToken('STAFF', { sub: '9007199254740993' })))
    assert.equal(t.images.stored[0]?.createdBy, '9007199254740993')
  })
})
