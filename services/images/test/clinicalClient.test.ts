// The Clinical C5 client (NIT-341, NIT-343) against a fake Clinical over real HTTP: answers, timeouts and the
// service token it sends.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { ClinicalClient } from '../src/clinical/clinicalClient.ts'
import { HttpError } from '../src/errors.ts'
import { FakeClinical } from './helpers/fakes.ts'
import { TEST_SECRET } from './helpers/tokens.ts'

let clinical: FakeClinical
before(async () => { clinical = await FakeClinical.start() })
after(async () => { await clinical.stop() })

const client = (baseUrl = clinical.url, connectTimeoutMs = 3000, responseTimeoutMs = 300) =>
  new ClinicalClient({ baseUrl, serviceName: 'images', jwtSecret: TEST_SECRET, connectTimeoutMs, responseTimeoutMs })

async function failsWith(promise: Promise<unknown>, status: number) {
  await assert.rejects(promise, (failure) => failure instanceof HttpError && failure.status === status)
}

describe('C5 GET /internal/patients/{id}/exists', () => {
  test('204 means the patient exists, 404 that it does not', async () => {
    clinical.behaviour = { kind: 'directory', known: ['pat-1', 'a.b-C9'] }
    assert.equal(await client().patientExists('pat-1'), true)
    assert.equal(await client().patientExists('a.b-C9'), true)
    assert.equal(await client().patientExists('other'), false)
  })

  test('sends a fresh service token for "images", which the Java rules accept', async () => {
    clinical.requests.length = 0
    clinical.behaviour = { kind: 'directory', known: ['pat-1'] }
    await client().patientExists('pat-1')
    const [request] = clinical.requests
    assert.equal(request?.method, 'GET')
    assert.equal(request?.path, '/internal/patients/pat-1/exists')
    assert.deepEqual(request?.principal, { kind: 'service', name: 'images' })
  })

  test('the id is URL-encoded (defence in depth; the route validates it first)', async () => {
    clinical.requests.length = 0
    clinical.behaviour = { kind: 'status', status: 404 }
    await client().patientExists('../x')
    assert.equal(clinical.requests[0]?.path, '/internal/patients/..%2Fx/exists')
  })

  test('any other answer is 502: 200, 400, 401, 403, 500, 502', async () => {
    for (const status of [200, 400, 401, 403, 500, 502]) {
      clinical.behaviour = { kind: 'status', status, body: '{"status":500}' }
      await failsWith(client().patientExists('pat-1'), 502)
    }
  })

  test('Clinical 503 is passed on as 502 (an answer, but not a usable one)', async () => {
    clinical.behaviour = { kind: 'status', status: 503 }
    await failsWith(client().patientExists('pat-1'), 502)
  })

  test('too slow: 503 after the response timeout, without waiting for the answer', async () => {
    clinical.behaviour = { kind: 'delay', ms: 2000, status: 204 }
    const started = Date.now()
    await failsWith(client(clinical.url, 3000, 200).patientExists('pat-1'), 503)
    assert.ok(Date.now() - started < 1500, 'gave up at the response timeout')
  })

  test('no answer at all: 503', async () => {
    clinical.behaviour = { kind: 'hang' }
    await failsWith(client(clinical.url, 3000, 200).patientExists('pat-1'), 503)
  })

  test('connection reset: 503', async () => {
    clinical.behaviour = { kind: 'reset' }
    await failsWith(client().patientExists('pat-1'), 503)
  })

  test('nothing listening: 503', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await failsWith(client(`http://127.0.0.1:${port}`).patientExists('pat-1'), 503)
  })

  test('cannot connect in time: 503 at the connect timeout', async () => {
    // 10.255.255.1 is a non-routable address: the TCP handshake never completes.
    const started = Date.now()
    await failsWith(client('http://10.255.255.1:8092', 300, 5000).patientExists('pat-1'), 503)
    assert.ok(Date.now() - started < 3000)
  })
})
