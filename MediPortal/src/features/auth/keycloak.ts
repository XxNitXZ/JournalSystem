import Keycloak, { type KeycloakLoginOptions } from 'keycloak-js'

/**
 * MediPortal's login at Keycloak (NIT-1001): authorization code with PKCE, done by keycloak-js. The user types the
 * password on Keycloak's page, never here.
 *
 * The tokens are only in this module's memory, never in localStorage or a cookie. After a reload they are gone; a
 * hidden frame then asks Keycloak for new ones, which works as long as Keycloak's own login session lasts.
 */

/** Where the browser finds Keycloak: behind the same Ingress as MediPortal. In the cloud it has its own address (docs/cloud.md). */
const KEYCLOAK_URL: string = import.meta.env.VITE_KEYCLOAK_URL || 'http://localhost/auth'

/** Renew the token when it is valid for less than this. */
const MIN_VALIDITY_SECONDS = 30

export interface SignInOptions {
  /** Fills in the e-mail address on Keycloak's page. */
  loginHint?: string
  /** Asks for the password even if the user is already signed in, and then opens the contact form again. */
  confirmForContact?: boolean
}

export interface SessionStart {
  signedIn: boolean
  /** The user comes back from Keycloak's page after changing the password. */
  passwordChanged: boolean
}

let keycloak: Keycloak | null = null
let started: Promise<SessionStart> | null = null

/** One instance, made on first use: tests that render on the server never need a browser. */
function client(): Keycloak {
  keycloak ??= new Keycloak({ url: KEYCLOAK_URL, realm: 'medicore', clientId: 'mediportal' })
  return keycloak
}

/**
 * Finishes a login that just came back from Keycloak, or checks silently whether the user is still signed in there.
 * Runs once per page load, however often it is called: a login code can only be exchanged once, and React's StrictMode
 * mounts twice.
 */
export function startSession(): Promise<SessionStart> {
  started ??= start()
  return started
}

async function start(): Promise<SessionStart> {
  const kc = client()
  let passwordChanged = false
  kc.onActionUpdate = (status, action) => {
    passwordChanged = status === 'success' && action === 'UPDATE_PASSWORD'
  }
  const signedIn = await kc.init({
    onLoad: 'check-sso',
    silentCheckSsoRedirectUri: `${window.location.origin}/silent-check-sso.html`,
    pkceMethod: 'S256',
    checkLoginIframe: false,
    messageReceiveTimeout: 5000,
  })
  return { signedIn, passwordChanged }
}

/** Calls back when Keycloak no longer renews the token: the session ended or was ended somewhere else. */
export function onSessionEnd(callback: () => void): void {
  client().onAuthLogout = callback
}

/** The access token for an API call, renewed first if it is about to expire; null when nobody is signed in. */
export function accessToken(): Promise<string | null> {
  return validToken(client())
}

/** Exported for tests. */
export async function validToken(kc: Pick<Keycloak, 'token' | 'updateToken' | 'isTokenExpired'>): Promise<string | null> {
  if (!kc.token) return null
  try {
    await kc.updateToken(MIN_VALIDITY_SECONDS)
  } catch {
    // Keycloak ended the session (the token is cleared), or it can't be reached: then the current token still works
    // until it expires.
    if (!kc.token || kc.isTokenExpired()) return null
  }
  return kc.token ?? null
}

/** Gets a token with the account's new details, e.g. after an e-mail change. The old one stays valid if this fails. */
export async function renewToken(): Promise<void> {
  await client().updateToken(-1).catch(() => {})
}

/** The options for Keycloak's login page. Exported for tests. */
export function loginOptions(origin: string, { loginHint, confirmForContact }: SignInOptions = {}): KeycloakLoginOptions {
  if (confirmForContact) return { redirectUri: `${origin}/login?edit=contact`, prompt: 'login' }
  return { redirectUri: `${origin}/login?next=dashboard`, ...(loginHint ? { loginHint } : {}) }
}

/** Leaves MediPortal for Keycloak's login page. */
export function openLogin(options?: SignInOptions): Promise<void> {
  return leave((kc) => kc.login(loginOptions(window.location.origin, options)))
}

/** Leaves MediPortal for Keycloak's page for a new password. */
export function openPasswordChange(): Promise<void> {
  return leave((kc) => kc.login({ action: 'UPDATE_PASSWORD', redirectUri: `${window.location.origin}/login` }))
}

/** Ends the session at Keycloak, not only here, and comes back to the sign-in page. */
export function endSession(): Promise<void> {
  return leave((kc) => kc.logout({ redirectUri: `${window.location.origin}/login` }))
}

/** The browser is on its way to another page: the promise stays pending, or is rejected if it could not leave. */
async function leave(go: (kc: Keycloak) => Promise<void>): Promise<void> {
  await startSession().catch(() => {}) // a failed check must not block a new attempt
  // The browser's Back button can bring this page back exactly as it was left, with its waiting button: start afresh.
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload() })
  await go(client())
  await new Promise<never>(() => {})
}
