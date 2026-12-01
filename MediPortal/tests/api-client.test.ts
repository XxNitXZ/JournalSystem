import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

test('API client: relative same-origin requests, cookies, no CSRF round trip (NIT-338)', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const originalFetch = globalThis.fetch
  try {
    const { apiGet, apiPost, apiPatch, ApiError, API_BASE_URL } = await server.ssrLoadModule('/src/services/apiClient.ts')
    type Call = { url: string; init: RequestInit }
    function record(response: () => Response): Call[] {
      const calls: Call[] = []
      globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init: init ?? {} }); return response() }
      return calls
    }

    await context.test('there is no base URL: every request goes to a relative /api path', () => {
      assert.equal(API_BASE_URL, '')
    })

    await context.test('GET is relative, includes cookies and asks for JSON', async () => {
      const calls = record(() => Response.json({ ok: true }))
      assert.deepEqual(await apiGet('/api/patients/me'), { ok: true })
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, '/api/patients/me')
      assert.equal(calls[0].init.method, 'GET')
      assert.equal(calls[0].init.credentials, 'include')
      assert.deepEqual(calls[0].init.headers, { Accept: 'application/json' })
    })

    for (const [name, send, method] of [['POST', apiPost, 'POST'], ['PATCH', apiPatch, 'PATCH']] as const) {
      await context.test(`${name} is one request with JSON and cookies, and no CSRF token`, async () => {
        const calls = record(() => Response.json({ saved: true }, { status: 201 }))
        const result = await send('/api/messages', { content: 'Hej' }, { headers: { 'If-Match': '"3"' } })
        assert.deepEqual(result, { saved: true })
        assert.equal(calls.length, 1, 'no /api/auth/csrf request before the write')
        assert.equal(calls[0].url, '/api/messages')
        assert.equal(calls[0].init.method, method)
        assert.equal(calls[0].init.credentials, 'include')
        assert.deepEqual(calls[0].init.headers,
          { 'If-Match': '"3"', Accept: 'application/json', 'Content-Type': 'application/json' })
        assert.equal(calls[0].init.body, '{"content":"Hej"}')
      })
    }

    await context.test('caller headers never replace Accept or Content-Type', async () => {
      const calls = record(() => Response.json({}))
      await apiPost('/api/patients/search', { query: 'x' }, { headers: { 'Content-Type': 'text/plain', Accept: '*/*' } })
      assert.deepEqual(calls[0].init.headers, { Accept: 'application/json', 'Content-Type': 'application/json' })
    })

    await context.test('204 resolves to undefined and a body-less logout sends no body', async () => {
      const calls = record(() => new Response(null, { status: 204 }))
      assert.equal(await apiPost('/api/auth/logout', undefined), undefined)
      assert.equal(calls[0].init.body, undefined)
    })

    await context.test('HTTP errors become ApiError with the status and a valid code only', async () => {
      record(() => Response.json({ code: 'RECORD_NOT_LINKED' }, { status: 404 }))
      await assert.rejects(apiGet('/api/patients/me'), (error: unknown) =>
        error instanceof ApiError && error.status === 404 && error.code === 'RECORD_NOT_LINKED'
        && error.url === '/api/patients/me')
      record(() => new Response('{"code":"<b>"}', { status: 400 }))
      await assert.rejects(apiPost('/api/patients', {}), (error: unknown) =>
        error instanceof ApiError && error.status === 400 && error.code === undefined)
      record(() => new Response(null, { status: 401 }))
      await assert.rejects(apiPatch('/api/auth/profile', {}), (error: unknown) =>
        error instanceof ApiError && error.status === 401)
    })

    await context.test('network failures are passed on unchanged', async () => {
      globalThis.fetch = async () => { throw new TypeError('fetch failed') }
      await assert.rejects(apiGet('/api/health'), (error: unknown) => error instanceof TypeError)
    })
  } finally {
    globalThis.fetch = originalFetch
    await server.close()
  }
})
