// Checks Keycloak on cbhcloud (NIT-1089) from this computer, over its public address:
//
//   node cloud/verify-keycloak.mjs                   checks addresses, passwords and a full login with a test user
//   node cloud/verify-keycloak.mjs --after-restart   the same user and signing key are still there (run after restarts)
//   node cloud/verify-keycloak.mjs --cleanup         deletes the test user
//
// The test user is cloud-test@example.test with a random password, kept in the gitignored cloud/generated/. No real
// account is touched. Needs cloud/generated/secrets.env (prepare.mjs) and Node.js 20 or newer. Prints no secrets.
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADMIN_USER, GENERATED, KEYCLOAK_URL, PORTAL_URL, readEnv } from './settings.mjs'

// The shared login code reads its addresses when it is loaded.
process.env.MEDICORE_KEYCLOAK_URL = KEYCLOAK_URL
process.env.MEDICORE_PORTAL_URL = PORTAL_URL
const { checker, fatal, keycloakAdmin } = await import('../k8s/tests/common.mjs')
const { renew, signIn, signOut } = await import('../k8s/tests/keycloak-login.mjs')

const mode = process.argv[2] ?? ''
if (!['', '--after-restart', '--cleanup'].includes(mode) || process.argv.length > 3) fatal('usage: node cloud/verify-keycloak.mjs [--after-restart | --cleanup]')
const SECRETS = join(GENERATED, 'secrets.env')
const SAVED = join(GENERATED, 'test-user.json')
if (!existsSync(SECRETS)) fatal('cloud/generated/secrets.env is missing. If Keycloak runs on cbhcloud already, get the file from the person who set it up; otherwise run node cloud/prepare.mjs')
const secrets = readEnv(SECRETS)

const REALM = `${KEYCLOAK_URL}/realms/medicore`
const EMAIL = 'cloud-test@example.test'
const ACCOUNT = '999999999999'
const { check, finish } = checker()
const part = (token, index) => JSON.parse(Buffer.from(token.split('.')[index], 'base64url').toString())

/** Checks the signature with the public keys, like our services do. Returns the id of the key, or null. */
async function signedBy(token) {
  const { alg, kid } = part(token, 0)
  const { keys } = await (await fetch(`${REALM}/protocol/openid-connect/certs`)).json()
  const jwk = keys.find((key) => key.kid === kid)
  const [head, body, signature] = token.split('.')
  const valid = alg === 'RS256' && jwk && verify('RSA-SHA256', Buffer.from(`${head}.${body}`),
    createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))
  return valid ? kid : null
}

const findUser = async (admin) => (await admin('GET', `/users?exact=true&email=${encodeURIComponent(EMAIL)}`))[0]
async function deleteUser(admin) {
  const user = await findUser(admin)
  if (user) await admin('DELETE', `/users/${user.id}`)
  return Boolean(user)
}

/** 'accepted', or Keycloak's reason: a wrong password gives 'invalid_grant'. */
async function administratorLogin(password) {
  const answer = await fetch(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: ADMIN_USER, password }) })
  const body = await answer.json().catch(() => ({}))
  return body.access_token ? 'accepted' : body.error ?? `HTTP ${answer.status}`
}

async function firstRun() {
  const discovery = await fetch(`${REALM}/.well-known/openid-configuration`)
  if (!discovery.ok) fatal(`${REALM} answered HTTP ${discovery.status}: see the logs of the Deployment`)
  const addresses = await discovery.json()
  check('Keycloak answers over HTTPS and names its public address as issuer', addresses.issuer === REALM, addresses.issuer)
  check('every address it gives the browser is https', ['authorization_endpoint', 'token_endpoint', 'end_session_endpoint', 'jwks_uri']
    .every((name) => addresses[name]?.startsWith(`${REALM}/`)))

  check('the administrator\'s generated password works', await administratorLogin(secrets.KEYCLOAK_ADMIN_PASSWORD) === 'accepted')
  check('the default password admin/admin is refused', await administratorLogin('admin') === 'invalid_grant')

  const loginFrom = (address) => fetch(`${addresses.authorization_endpoint}?${new URLSearchParams({ client_id: 'mediportal',
    redirect_uri: address, response_type: 'code', scope: 'openid', code_challenge_method: 'S256',
    code_challenge: randomBytes(32).toString('base64url') })}`, { redirect: 'manual' })
  const page = await loginFrom(`${PORTAL_URL}/login`)
  check('MediPortal\'s cloud address gets the login page', page.status === 200, `status=${page.status}`)
  check('the login page\'s cookies are only sent over HTTPS', page.headers.getSetCookie().length > 0
    && page.headers.getSetCookie().every((cookie) => /;\s*secure/i.test(cookie)))
  for (const address of ['http://localhost/login', 'https://example.test/login']) {
    const refused = await loginFrom(address)
    check(`a login from ${address} is refused`, refused.status === 400, `status=${refused.status}`)
  }
  const allowedFor = async (origin) => (await fetch(addresses.token_endpoint, { method: 'POST', headers: { Origin: origin },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: 'mediportal', refresh_token: 'x' }) }))
    .headers.get('access-control-allow-origin')
  check('only MediPortal\'s page may read tokens in the browser (CORS)', await allowedFor(PORTAL_URL) === PORTAL_URL
    && await allowedFor('https://example.test') === null)

  const admin = await keycloakAdmin(secrets.KEYCLOAK_IDENTITY_SECRET)
  await deleteUser(admin)
  const password = randomBytes(18).toString('base64url')
  await admin('POST', '/users', { username: EMAIL, email: EMAIL, emailVerified: true, firstName: 'Cloud', lastName: 'Test', enabled: true,
    attributes: { account_id: [ACCOUNT] }, credentials: [{ type: 'password', value: password, temporary: false }] })
  const { id } = await findUser(admin)
  const roles = `/users/${id}/role-mappings/realm`
  await admin('POST', roles, (await admin('GET', `${roles}/available`)).filter((role) => role.name === 'PATIENT'))
  check('the client "identity" can create users', true)

  check('a wrong password is refused', await signIn(EMAIL, 'wrong-password') === null)
  const tokens = await signIn(EMAIL, password)
  check('the test user logs in on the public login page (PKCE)', tokens !== null)
  if (!tokens) return
  const key = await signedBy(tokens.access)
  check('the token\'s signature matches the public keys (RS256)', key !== null)
  const claims = part(tokens.access, 1)
  check('the token has the right issuer, audience, account id and role', claims.iss === REALM && [claims.aud].flat().includes('medicore-api')
    && claims.account_id === ACCOUNT && claims.realm_access?.roles.join() === 'PATIENT')
  const renewed = await renew(tokens.refresh)
  check('the token can be renewed', renewed !== null)
  if (renewed) {
    await signOut(renewed.refresh)
    check('after logout Keycloak gives no new token', await renew(renewed.refresh) === null)
  }
  writeFileSync(SAVED, JSON.stringify({ id, password, key }), { mode: 0o600 })
}

async function afterRestart() {
  if (!existsSync(SAVED)) fatal('run node cloud/verify-keycloak.mjs without options first')
  const saved = JSON.parse(readFileSync(SAVED, 'utf8'))
  const tokens = await signIn(EMAIL, saved.password)
  check('the test user from before the restart can still log in', tokens !== null)
  if (!tokens) return
  const user = await findUser(await keycloakAdmin(secrets.KEYCLOAK_IDENTITY_SECRET))
  check('it is the same user, not a new one', user?.id === saved.id)
  check('Keycloak still signs with the same key', saved.key !== null && await signedBy(tokens.access) === saved.key)
  await signOut(tokens.refresh)
}

try {
  if (mode === '--cleanup') {
    const deleted = await deleteUser(await keycloakAdmin(secrets.KEYCLOAK_IDENTITY_SECRET))
    if (existsSync(SAVED)) unlinkSync(SAVED)
    console.log(deleted ? `Deleted ${EMAIL} from Keycloak.` : 'There was no test user to delete.')
  } else {
    console.log(`Keycloak: ${KEYCLOAK_URL}\n`)
    await (mode === '--after-restart' ? afterRestart() : firstRun())
    finish()
  }
} catch (failure) {
  fatal(failure.cause ? `${failure.message}: ${failure.cause.message}` : failure.message)
}
