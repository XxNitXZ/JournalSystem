import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

test('login at Keycloak: account lookup, token renewal and login addresses (NIT-1001)', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const originalFetch = globalThis.fetch
  try {
    const { getCurrentUser } = await server.ssrLoadModule('/src/features/auth/authenticationService.ts')
    const { loginOptions, validToken } = await server.ssrLoadModule('/src/features/auth/keycloak.ts')
    const { ApiError } = await server.ssrLoadModule('/src/services/apiClient.ts')

    await context.test('me returns the account; only 401 means that there is none', async () => {
      const user = { id: 42, email: 'user@example.com', role: 'STAFF' }
      globalThis.fetch = async (url) => {
        assert.equal(String(url), '/api/auth/me')
        return Response.json(user)
      }
      assert.deepEqual(await getCurrentUser(), user)
      globalThis.fetch = async () => new Response(null, { status: 401 })
      assert.equal(await getCurrentUser(), null)
      globalThis.fetch = async () => new Response(null, { status: 500 })
      await assert.rejects(getCurrentUser(), (error: unknown) => error instanceof ApiError)
    })

    await context.test('me can be cancelled', async () => {
      const controller = new AbortController()
      controller.abort()
      globalThis.fetch = async (_url, options) => {
        assert.equal(options?.signal, controller.signal)
        throw controller.signal.reason
      }
      await assert.rejects(getCurrentUser({ signal: controller.signal }))
    })

    await context.test('the token is renewed when it is valid for less than 30 seconds', async () => {
      const asked: number[] = []
      const keycloak = { token: 'old', isTokenExpired: () => false,
        updateToken: async (seconds: number) => { asked.push(seconds); keycloak.token = 'new'; return true } }
      assert.equal(await validToken(keycloak), 'new')
      assert.deepEqual(asked, [30])
    })

    await context.test('nobody signed in: no token, and Keycloak is not asked', async () => {
      assert.equal(await validToken({ token: undefined, isTokenExpired: () => true, updateToken: () => assert.fail('asked') }), null)
    })

    await context.test('a failed renewal keeps a token that is still valid, never an expired or ended one', async () => {
      const failing = (expired: boolean) => ({ token: 'current', isTokenExpired: () => expired,
        updateToken: async () => { throw new Error('no answer') } })
      assert.equal(await validToken(failing(false)), 'current')
      assert.equal(await validToken(failing(true)), null)
      const ended = { token: 'current' as string | undefined, isTokenExpired: () => false,
        updateToken: async () => { ended.token = undefined; throw new Error('session ended') } }
      assert.equal(await validToken(ended), null)
    })

    await context.test('a login leads to the dashboard, and after registration the e-mail is filled in', () => {
      const origin = 'http://localhost'
      assert.deepEqual(loginOptions(origin), { redirectUri: 'http://localhost/login?next=dashboard' })
      assert.deepEqual(loginOptions(origin, { loginHint: 'new@example.test' }),
        { redirectUri: 'http://localhost/login?next=dashboard', loginHint: 'new@example.test' })
      // Before an e-mail change: always ask for the password, then open the form again.
      assert.deepEqual(loginOptions(origin, { confirmForContact: true }),
        { redirectUri: 'http://localhost/login?edit=contact', prompt: 'login' })
    })
  } finally {
    globalThis.fetch = originalFetch
    await server.close()
  }
})
