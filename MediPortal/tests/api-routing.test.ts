import assert from 'node:assert/strict'
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { createServer } from 'vite'
import { API_ROUTES, apiProxy, DEFAULT_SERVICE_URLS, serviceFor, type ServiceName } from '../apiProxy.ts'

// Every API call MediPortal makes (NIT-338), with the service that must receive it (docs/architecture.md §2, §8).
const CALLS: ReadonlyArray<[string, ServiceName]> = [
  ['/api/auth/login', 'identity'], ['/api/auth/logout', 'identity'], ['/api/auth/me', 'identity'],
  ['/api/auth/register', 'identity'], ['/api/auth/profile', 'identity'], ['/api/auth/password', 'identity'],
  ['/api/health', 'identity'],
  ['/api/journal-access/me', 'identity'], ['/api/journal-access/me/request', 'identity'],
  ['/api/journal-access-requests', 'identity'], ['/api/journal-access-requests/pending/count', 'identity'],
  ['/api/journal-access-requests/5', 'identity'], ['/api/journal-access-requests/5/approve', 'identity'],
  ['/api/journal-access-requests/5/reject', 'identity'], ['/api/journal-access-requests/5/reopen', 'identity'],
  ['/api/patients', 'clinical'], ['/api/patients/import', 'clinical'],
  ['/api/patients/import/search', 'clinical'], ['/api/patients/me', 'clinical'], ['/api/patients/syn%2Fp%201', 'clinical'],
  ['/api/patients/me/notes', 'clinical'], ['/api/patients/me/conditions', 'clinical'],
  ['/api/patients/me/encounters', 'clinical'], ['/api/patients/me/observations', 'clinical'],
  ['/api/patients/syn-1/notes', 'clinical'], ['/api/patients/syn-1/conditions', 'clinical'],
  ['/api/patients/syn-1/encounters', 'clinical'], ['/api/patients/syn-1/observations', 'clinical'],
  ['/api/practitioners', 'clinical'], ['/api/organizations', 'clinical'],
  ['/api/messages', 'messaging'], ['/api/messages/recipients', 'messaging'], ['/api/messages/conversations', 'messaging'],
  ['/api/messages/conversations/7', 'messaging'], ['/api/messages/inbox', 'messaging'],
  ['/api/messages/inbox/42', 'messaging'], ['/api/messages/inbox/42/reply', 'messaging'],
  ['/api/images', 'images'], ['/api/images/7f6c1e2a-0000-4000-8000-000000000001', 'images'],
  ['/api/search/patients', 'search'], ['/api/search/practitioners?name=an', 'search'],
  ['/api/search/practitioners/pr-1/patients', 'search'], ['/api/search/practitioners/pr-1/encounters?date=2026-12-08', 'search'],
]

test('every MediPortal API call is routed to the service that owns it', () => {
  for (const [path, service] of CALLS) {
    assert.equal(serviceFor(path), service, path)
    assert.equal(serviceFor(`${path}?x=1`), service, `${path} with a query`)
  }
})

test('prefixes match whole segments and nothing internal is forwarded', () => {
  // The two journal access prefixes never capture each other's paths.
  assert.equal(serviceFor('/api/journal-access'), 'identity')
  assert.equal(serviceFor('/api/journal-access-requests'), 'identity')
  const access = API_ROUTES.filter((route) => route.prefix.startsWith('/api/journal-access'))
  assert.equal(access.length, 2)
  for (const [path, expected] of [['/api/journal-access/me', '/api/journal-access'],
    ['/api/journal-access-requests/5', '/api/journal-access-requests']]) {
    const matching = access.filter(({ prefix }) => path === prefix || path.startsWith(`${prefix}/`))
    assert.deepEqual(matching.map((route) => route.prefix), [expected], path)
  }
  for (const path of ['/api/patientsx', '/api/authx/login', '/api/messagesfoo', '/api/journal-accessx', '/api/imagesx', '/api/searchx', '/api/unknown',
    '/internal/users', '/internal/patients/registered', '/actuator/health', '/v3/api-docs', '/', '/api', '/api/']) {
    assert.equal(serviceFor(path), null, path)
  }
})

test('the proxy table uses the local ports, keeps the Host header and allows overrides', () => {
  const table = apiProxy()
  assert.equal(Object.keys(table).length, API_ROUTES.length)
  for (const options of Object.values(table)) {
    assert.ok(Object.values(DEFAULT_SERVICE_URLS).includes(String(options.target)))
    assert.equal(options.changeOrigin, false)
  }
  assert.deepEqual(DEFAULT_SERVICE_URLS,
    { identity: 'http://localhost:8091', clinical: 'http://localhost:8092', messaging: 'http://localhost:8093',
      images: 'http://localhost:3000', search: 'http://localhost:8094' })
  const overridden = apiProxy({ clinical: ' http://clinical.test:9 ', messaging: '  ' })
  const target = (prefix: string) => Object.entries(overridden)
    .find(([key]) => new RegExp(key).test(prefix))?.[1].target
  assert.equal(target('/api/patients'), 'http://clinical.test:9')
  assert.equal(target('/api/messages'), DEFAULT_SERVICE_URLS.messaging)
})

type Seen = { method: string; url: string; cookie?: string; body: string }

async function fakeService(name: ServiceName, seen: Seen[]): Promise<Server> {
  const server = createHttpServer(async (request: IncomingMessage, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    seen.push({ method: String(request.method), url: `${name} ${request.url}`, cookie: request.headers.cookie, body })
    const headers: Record<string, string | string[]> = { 'Content-Type': 'application/json' }
    if (name === 'identity' && request.url === '/api/auth/login') {
      headers['Set-Cookie'] = 'medicore_token=fresh-token; Path=/; HttpOnly; SameSite=Strict'
    }
    response.writeHead(200, headers).end(JSON.stringify({ service: name }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server
}

test('through a real Vite dev server: routing, cookies both ways, and no forwarding of unknown paths', async () => {
  const seen: Seen[] = []
  const services = {
    identity: await fakeService('identity', seen),
    clinical: await fakeService('clinical', seen),
    messaging: await fakeService('messaging', seen),
    images: await fakeService('images', seen),
    search: await fakeService('search', seen),
  }
  const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const vite = await createServer({
    configFile: false, logLevel: 'silent', appType: 'custom',
    server: {
      host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
      proxy: apiProxy({ identity: url(services.identity), clinical: url(services.clinical), messaging: url(services.messaging),
        images: url(services.images), search: url(services.search) }),
    },
  })
  try {
    await vite.listen()
    const base = `http://127.0.0.1:${(vite.httpServer?.address() as AddressInfo).port}`

    // Login through the proxy: the body reaches Identity and Identity's token cookie comes back unchanged.
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"a@example.test"}',
    })
    assert.equal(login.status, 200)
    assert.deepEqual(await login.json(), { service: 'identity' })
    const cookie = login.headers.get('set-cookie') ?? ''
    assert.match(cookie, /^medicore_token=fresh-token; Path=\/; HttpOnly; SameSite=Strict$/)

    // The browser then sends the cookie to every service on the same origin.
    for (const [path, service] of [['/api/patients/me', 'clinical'], ['/api/messages/inbox', 'messaging'],
      ['/api/journal-access-requests/5', 'identity'], ['/api/journal-access/me', 'identity']] as const) {
      const response = await fetch(`${base}${path}`, { headers: { Cookie: 'medicore_token=fresh-token' } })
      assert.deepEqual(await response.json(), { service }, path)
    }

    // An image upload (multipart) reaches Images with its body and the cookie unchanged.
    const form = new FormData()
    form.append('patientId', 'syn-1')
    form.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'scan.png')
    const upload = await fetch(`${base}/api/images`, { method: 'POST', body: form, headers: { Cookie: 'medicore_token=fresh-token' } })
    assert.deepEqual(await upload.json(), { service: 'images' })
    const images = await fetch(`${base}/api/images?patientId=syn-1`, { headers: { Cookie: 'medicore_token=fresh-token' } })
    assert.deepEqual(await images.json(), { service: 'images' })

    // A patient search (POST, criteria in the body) and a practitioner search reach Search, with the cookie.
    const search = await fetch(`${base}/api/search/patients`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'medicore_token=fresh-token' }, body: '{"name":"syn"}' })
    assert.deepEqual(await search.json(), { service: 'search' })
    const practitioners = await fetch(`${base}/api/search/practitioners?name=an`, { headers: { Cookie: 'medicore_token=fresh-token' } })
    assert.deepEqual(await practitioners.json(), { service: 'search' })

    // Paths that no rule matches never reach a service.
    const before = seen.length
    for (const path of ['/internal/users', '/actuator/health', '/api/patientsx', '/api/searchx', '/q/health']) {
      const response = await fetch(`${base}${path}`)
      assert.notEqual(response.status, 200, path)
    }
    assert.equal(seen.length, before)

    assert.deepEqual(seen.map(({ method, url }) => `${method} ${url}`), [
      'POST identity /api/auth/login',
      'GET clinical /api/patients/me',
      'GET messaging /api/messages/inbox',
      'GET identity /api/journal-access-requests/5',
      'GET identity /api/journal-access/me',
      'POST images /api/images',
      'GET images /api/images?patientId=syn-1',
      'POST search /api/search/patients',
      'GET search /api/search/practitioners?name=an',
    ])
    assert.equal(seen[7].body, '{"name":"syn"}')
    assert.equal(seen[0].body, '{"email":"a@example.test"}')
    assert.match(seen[5].body, /name="patientId"\r\n\r\nsyn-1\r\n/)
    assert.match(seen[5].body, /name="file"; filename="scan.png"\r\nContent-Type: image\/png/)
    assert.ok(seen.slice(1).every((request) => request.cookie === 'medicore_token=fresh-token'))
  } finally {
    await vite.close()
    for (const server of Object.values(services)) server.close()
  }
})
