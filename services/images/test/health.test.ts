// Health endpoints, OpenAPI and log redaction (NIT-341, NIT-343).
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { describe, test } from 'node:test'
import { loggerOptions } from '../src/app.ts'
import { testApp } from './helpers/fakes.ts'
import { keycloakToken } from './helpers/keycloak.ts'

describe('health', () => {
  test('live, ready and overall are UP when the database is ready', async () => {
    const { app } = await testApp()
    for (const url of ['/health/live', '/health/ready', '/health']) {
      const response = await app.inject(url)
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json(), { status: 'UP' })
    }
    await app.close()
  })

  test('not ready (or the check fails): ready and overall are 503 DOWN, live stays UP', async () => {
    for (const isReady of [() => Promise.resolve(false), () => Promise.reject(new Error('db'))]) {
      const { app } = await testApp({ isReady })
      assert.equal((await app.inject('/health/live')).statusCode, 200)
      for (const url of ['/health/ready', '/health']) {
        const response = await app.inject(url)
        assert.equal(response.statusCode, 503)
        assert.deepEqual(response.json(), { status: 'DOWN' })
      }
      await app.close()
    }
  })

  test('liveness never asks the readiness check', async () => {
    let asked = 0
    const { app } = await testApp({ isReady: () => { asked += 1; return Promise.resolve(true) } })
    await app.inject('/health/live')
    assert.equal(asked, 0)
    await app.close()
  })
})

describe('OpenAPI', () => {
  test('/openapi.json documents upload, listing, retrieval, annotation, their errors and the health endpoints', async () => {
    const { app } = await testApp()
    const response = await app.inject('/openapi.json')
    assert.equal(response.statusCode, 200)
    const doc = response.json<{ openapi: string; paths: Record<string, Record<string, { responses: Record<string, unknown> }>> }>()
    assert.match(doc.openapi, /^3\./)
    const upload = doc.paths['/api/images']?.post
    assert.ok(upload)
    assert.deepEqual(Object.keys(upload.responses).sort(), ['201', '400', '401', '403', '404', '413', '415', '500', '502', '503'])
    const list = doc.paths['/api/images']?.get
    assert.ok(list)
    assert.deepEqual(Object.keys(list.responses).sort(), ['200', '400', '401', '403', '500', '503'])
    const bytes = doc.paths['/api/images/{id}']?.get
    assert.ok(bytes)
    assert.deepEqual(Object.keys(bytes.responses).sort(), ['200', '400', '401', '403', '404', '500', '503'])
    const annotate = doc.paths['/api/images/{id}/annotated']?.post
    assert.ok(annotate)
    assert.deepEqual(Object.keys(annotate.responses).sort(),
      ['200', '201', '400', '401', '403', '404', '409', '413', '415', '500', '502', '503'])
    assert.deepEqual(Object.keys(doc.paths['/api/images/{id}/annotated'] ?? {}), ['post'], 'annotations are only created, never changed')
    assert.ok(doc.paths['/health/ready'] && doc.paths['/health/live'])
    assert.deepEqual(Object.keys(doc.paths).filter((path) => path.startsWith('/api/')).sort(),
      ['/api/images', '/api/images/{id}', '/api/images/{id}/annotated'], 'no other API endpoints (no update or delete)')
    const ui = await app.inject('/docs/')
    assert.equal(ui.statusCode, 200)
    await app.close()
  })
})

describe('logging', () => {
  test('cookie and Authorization values never reach the log', async () => {
    const lines: string[] = []
    const stream = new Writable({ write(chunk: Buffer, _encoding, done) { lines.push(chunk.toString()); done() } })
    const options = loggerOptions('trace')
    const { app } = await testApp({ logger: { ...(options as object), stream } as typeof options })
    const token = await keycloakToken('DOCTOR')
    await app.inject({ method: 'POST', url: '/api/images', headers: { cookie: `session=${token}` } })
    await app.inject({ method: 'GET', url: '/health', headers: { authorization: `Bearer ${token}` } })
    await app.close()
    const log = lines.join('')
    assert.ok(log.length > 0)
    assert.equal(log.includes(token), false)
    assert.equal(log.includes(token.split('.')[2] ?? '-'), false)
  })
})
