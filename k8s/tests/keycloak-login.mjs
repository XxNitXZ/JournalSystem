// Signs in at Keycloak the way MediPortal does (NIT-1021): the real login page and the authorization code flow with
// PKCE, as MediPortal's own client "mediportal". So the tests need no extra, less secure way in. Used by the scripts in
// this folder and by the Hurl tests. Node.js 20 or newer. Never prints passwords or tokens.
import { createHash, randomBytes } from 'node:crypto'

/** Keycloak as the browser sees it. MEDICORE_KEYCLOAK_URL overrides it. */
export const KEYCLOAK = (process.env.MEDICORE_KEYCLOAK_URL || 'http://localhost/auth').replace(/\/+$/, '')
const OPENID = `${KEYCLOAK}/realms/medicore/protocol/openid-connect`
const CLIENT = 'mediportal'
/** A page Keycloak may send the user back to. MEDICORE_PORTAL_URL overrides MediPortal's address. */
const REDIRECT = `${(process.env.MEDICORE_PORTAL_URL || 'http://localhost').replace(/\/+$/, '')}/login`

const post = (url, fields, headers = {}) => fetch(url, { method: 'POST', redirect: 'manual', headers,
  body: new URLSearchParams(fields) })

async function tokens(fields) {
  const answer = await post(`${OPENID}/token`, { client_id: CLIENT, ...fields })
  if (answer.status === 400) return null
  if (!answer.ok) throw new Error(`Keycloak gave no token (HTTP ${answer.status})`)
  const body = await answer.json()
  return { access: body.access_token, refresh: body.refresh_token }
}

/** The user's `{ access, refresh }` tokens; null if Keycloak refuses the e-mail address or password. */
export async function signIn(email, password) {
  const verifier = randomBytes(32).toString('base64url')
  const page = await fetch(`${OPENID}/auth?${new URLSearchParams({ client_id: CLIENT, redirect_uri: REDIRECT, response_type: 'code',
    scope: 'openid', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })}`,
  { redirect: 'manual' })
  const form = (await page.text()).match(/<form[^>]*id="kc-form-login"[^>]*>/)?.[0]
  const action = form?.match(/action="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
  if (!action) throw new Error(`Keycloak showed no login page (HTTP ${page.status})`)
  const cookie = page.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
  const answer = await post(action, { username: email, password }, { Cookie: cookie })
  const code = new URL(answer.headers.get('location') ?? REDIRECT, KEYCLOAK).searchParams.get('code')
  // 200: the login page again, with an error message.
  if (answer.status === 200) return null
  if (!code) throw new Error(`Keycloak did not finish the login (HTTP ${answer.status}): does the user have to do something first?`)
  const result = await tokens({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier })
  if (!result) throw new Error('Keycloak refused its own login code')
  return result
}

/** New tokens for the same session, with the account's current role and links; null if the session has ended. */
export const renew = (refresh) => tokens({ grant_type: 'refresh_token', refresh_token: refresh })

/** Ends the session at Keycloak. */
export async function signOut(refresh) {
  const answer = await post(`${OPENID}/logout`, { client_id: CLIENT, refresh_token: refresh })
  if (!answer.ok) throw new Error(`Keycloak did not end the session (HTTP ${answer.status})`)
}

/** Whether a JWT ends within `seconds`. */
export function endsWithin(token, seconds) {
  const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
  return exp * 1000 < Date.now() + seconds * 1000
}
