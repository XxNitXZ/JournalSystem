// GET /api/images?patientId= and GET /api/images/{id} (NIT-344): who may read which patient's images, listing with
// cursor pagination, the bytes and their headers, chunked streaming and the download limits. Through app.inject with
// the in-memory repository; db.test.ts runs the same queries against PostgreSQL.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { DownloadSlots, ImageStream } from '../src/images/downloads.ts'
import type { NewImage } from '../src/images/imageRepository.ts'
import { DEFAULT_PAGE_SIZE } from '../src/images/imageRoutes.ts'
import { decodeCursor, encodeCursor } from '../src/images/listCursor.ts'
import { MemoryImageRepository, testApp } from './helpers/fakes.ts'
import type { TestApp } from './helpers/fakes.ts'
import { jpeg, png } from './helpers/images.ts'
import { OTHER_SECRET, sign, serviceClaims, userToken } from './helpers/tokens.ts'

const ID_A = '00000000-0000-4000-8000-0000000000a1'
const ID_B = '00000000-0000-4000-8000-0000000000b2'
const ID_OTHER = '00000000-0000-4000-8000-0000000000c3'
const UNKNOWN = '00000000-0000-4000-8000-00000000ffff'

let t: TestApp
let doctor: string
let staff: string
let patient: string
let unlinkedPatient: string
const pngBytes = png()
const jpegBytes = jpeg()

function image(id: string, patientId: string, data: Buffer, contentType: NewImage['contentType'] = 'image/png'): NewImage {
  return { id, patientId, originalId: null, contentType, data, createdBy: '101' }
}

beforeEach(async () => {
  t = await testApp()
  doctor = await userToken('DOCTOR')
  staff = await userToken('STAFF')
  patient = await userToken('PATIENT', { fhirPatientId: 'pat-1' })
  unlinkedPatient = await userToken('PATIENT')
  t.images.add(image(ID_A, 'pat-1', pngBytes), '2026-06-01T10:00:00.000001Z')
  t.images.add(image(ID_B, 'pat-1', jpegBytes, 'image/jpeg'), '2026-06-01T10:00:00.000002Z')
  t.images.add(image(ID_OTHER, 'pat-2', pngBytes), '2026-06-01T10:00:00.000003Z')
})
afterEach(async () => { await t.app.close() })

const get = (url: string, token?: string, headers: Record<string, string> = {}) => t.app.inject({
  method: 'GET', url, headers: token === undefined ? headers : { ...headers, cookie: `medicore_token=${token}` },
})

interface ListBody {
  images: Record<string, unknown>[]
  nextCursor: string | null
}
const ids = (response: Awaited<ReturnType<typeof get>>) => response.json<ListBody>().images.map((item) => item.id)

function assertError(response: Awaited<ReturnType<typeof get>>, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  const body = response.json<Record<string, unknown>>()
  assert.equal(body.status, status)
  assert.equal(body.code, code)
  assert.deepEqual(Object.keys(body).filter((k) => !['status', 'error', 'message', 'code'].includes(k)), [])
}

describe('who may list and read images', () => {
  test('DOCTOR and STAFF: any patient, with the cookie or a Bearer header', async () => {
    for (const token of [doctor, staff]) {
      assert.deepEqual(ids(await get('/api/images?patientId=pat-1', token)), [ID_B, ID_A])
      assert.deepEqual(ids(await get('/api/images?patientId=pat-2', undefined, { authorization: `Bearer ${token}` })), [ID_OTHER])
      for (const id of [ID_A, ID_OTHER]) assert.equal((await get(`/api/images/${id}`, token)).statusCode, 200)
    }
  })

  test('PATIENT: the linked record only', async () => {
    assert.deepEqual(ids(await get('/api/images?patientId=pat-1', patient)), [ID_B, ID_A])
    assert.equal((await get(`/api/images/${ID_A}`, patient)).statusCode, 200)
  })

  test("PATIENT asking for another patient's list: 403 before the database", async () => {
    for (const other of ['pat-2', 'PAT-1', 'pat-10', 'unknown-patient']) {
      assertError(await get(`/api/images?patientId=${other}`, patient), 403)
    }
    assert.equal(t.images.listCalls, 0)
  })

  test("PATIENT asking for another patient's image by id (IDOR): 403, no bytes read", async () => {
    const response = await get(`/api/images/${ID_OTHER}`, patient)
    assertError(response, 403)
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(t.images.chunkReads.length, 0)
  })

  test('PATIENT without a linked record: 403 for every list and image, without asking the database', async () => {
    t.images.failWith = 500
    for (const url of ['/api/images?patientId=pat-1', `/api/images/${ID_A}`, `/api/images/${UNKNOWN}`]) {
      assertError(await get(url, unlinkedPatient), 403)
    }
    const blank = await userToken('PATIENT', { fhirPatientId: '' })
    assertError(await get('/api/images?patientId=pat-1', blank), 403)
  })

  test('not signed in, a forged or expired token: 401; a service token: 403', async () => {
    const forged = await userToken('DOCTOR', {}, { key: OTHER_SECRET })
    const expired = await userToken('DOCTOR', {}, { now: new Date(Date.now() - 2 * 60 * 60 * 1000) })
    const service = await sign(serviceClaims('clinical'))
    for (const url of ['/api/images?patientId=pat-1', `/api/images/${ID_A}`]) {
      assertError(await get(url), 401)
      assertError(await get(url, forged), 401)
      assertError(await get(url, expired), 401)
      assertError(await get(url, undefined, { authorization: 'Bearer not-a-jwt' }), 401)
      assertError(await get(url, service), 403)
    }
    assert.equal(t.images.listCalls, 0)
    assert.equal(t.images.chunkReads.length, 0)
  })

  test('reading never asks Clinical', async () => {
    await get('/api/images?patientId=pat-1', doctor)
    await get(`/api/images/${ID_A}`, doctor)
    assert.equal(t.patients.calls, 0)
  })
})

describe('GET /api/images?patientId=', () => {
  test('metadata only, newest first, in the shape of the upload answer', async () => {
    const response = await get('/api/images?patientId=pat-1', doctor)
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), {
      images: [
        {
          id: ID_B, patientId: 'pat-1', originalId: null, contentType: 'image/jpeg', size: jpegBytes.length,
          createdBy: 101, createdAt: '2026-06-01T10:00:00.000Z',
        },
        {
          id: ID_A, patientId: 'pat-1', originalId: null, contentType: 'image/png', size: pngBytes.length,
          createdBy: 101, createdAt: '2026-06-01T10:00:00.000Z',
        },
      ],
      nextCursor: null,
    })
    assert.equal(t.images.chunkReads.length, 0, 'no bytes read for a listing')
  })

  test('a patient without images, or unknown to MediCore: 200 with an empty list (DOCTOR, STAFF)', async () => {
    for (const token of [doctor, staff]) {
      for (const patientId of ['pat-3', 'never-registered']) {
        const response = await get(`/api/images?patientId=${patientId}`, token)
        assert.equal(response.statusCode, 200)
        assert.deepEqual(response.json(), { images: [], nextCursor: null })
      }
    }
  })

  test('patientId is required and must be a FHIR logical id', async () => {
    assertError(await get('/api/images', doctor), 400, 'PATIENT_ID_REQUIRED')
    assertError(await get('/api/images?patientId=', doctor), 400, 'PATIENT_ID_REQUIRED')
    for (const bad of ['a%20b', 'pat%2F1', '%C3%A5', 'x'.repeat(65), 'pat_1']) {
      assertError(await get(`/api/images?patientId=${bad}`, doctor), 400, 'PATIENT_ID_INVALID')
    }
    assertError(await get('/api/images?patientId=pat-1&patientId=pat-2', doctor), 400, 'PATIENT_ID_INVALID')
    assert.equal(t.images.listCalls, 0)
  })

  test('limit: 1 to 100, 50 when not given', async () => {
    for (const bad of ['0', '101', '-1', '1.5', 'abc', '', '1000', '1e2']) {
      assertError(await get(`/api/images?patientId=pat-1&limit=${bad}`, doctor), 400, 'LIMIT_INVALID')
    }
    assertError(await get('/api/images?patientId=pat-1&limit=1&limit=2', doctor), 400, 'LIMIT_INVALID')
    assert.equal(ids(await get('/api/images?patientId=pat-1&limit=1', doctor)).length, 1)
    assert.equal(ids(await get('/api/images?patientId=pat-1&limit=100', doctor)).length, 2)
  })

  test('pages follow each other without gaps or repeats, also with equal created_at', async () => {
    // Seven more images: three created in the same microsecond, two a microsecond apart, two a second later.
    const positions: [string, string][] = [
      ['00000000-0000-4000-8000-000000000003', '2026-06-02T08:00:00.000000Z'],
      ['00000000-0000-4000-8000-000000000001', '2026-06-02T08:00:00.000000Z'],
      ['00000000-0000-4000-8000-000000000002', '2026-06-02T08:00:00.000000Z'],
      ['00000000-0000-4000-8000-000000000004', '2026-06-02T08:00:00.000001Z'],
      ['00000000-0000-4000-8000-000000000005', '2026-06-02T07:59:59.999999Z'],
      ['00000000-0000-4000-8000-000000000006', '2026-06-02T08:00:01.000000Z'],
      ['00000000-0000-4000-8000-000000000007', '2026-06-02T08:00:01.000000Z'],
    ]
    for (const [id, position] of positions) t.images.add(image(id, 'pat-1', pngBytes), position)
    const expected = [
      '00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000007',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000005',
      ID_B, ID_A,
    ]
    for (const limit of [1, 2, 3, 4, 9, 10]) {
      const seen: string[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const query: string = cursor === null ? '' : `&cursor=${cursor}`
        const response = await get(`/api/images?patientId=pat-1&limit=${limit}${query}`, doctor)
        assert.equal(response.statusCode, 200)
        const body = response.json<ListBody>()
        assert.ok(body.images.length <= limit)
        seen.push(...body.images.map((item) => String(item.id)))
        cursor = body.nextCursor
        pages += 1
      } while (cursor !== null)
      assert.deepEqual(seen, expected, `limit ${limit}`)
      assert.equal(pages, Math.ceil(expected.length / limit), `limit ${limit}: no empty last page`)
    }
  })

  test('an image uploaded while paging does not shift the following pages', async () => {
    const first = await get('/api/images?patientId=pat-1&limit=1', doctor)
    assert.deepEqual(ids(first), [ID_B])
    t.images.add(image('00000000-0000-4000-8000-0000000000d4', 'pat-1', pngBytes), '2026-06-03T00:00:00.000000Z')
    const second = await get(`/api/images?patientId=pat-1&limit=1&cursor=${first.json<ListBody>().nextCursor}`, doctor)
    assert.deepEqual(ids(second), [ID_A])
    assert.equal(second.json<ListBody>().nextCursor, null)
  })

  test(`at most ${DEFAULT_PAGE_SIZE} images per page by default`, async () => {
    for (let i = 0; i < DEFAULT_PAGE_SIZE; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      t.images.add(image(id, 'pat-9', pngBytes), `2026-06-02T08:00:${String(i).padStart(2, '0')}.000000Z`)
    }
    t.images.add(image('00000000-0000-4000-8000-100000000000', 'pat-9', pngBytes), '2026-06-01T00:00:00.000000Z')
    const page = await get('/api/images?patientId=pat-9', doctor)
    assert.equal(ids(page).length, DEFAULT_PAGE_SIZE)
    const rest = await get(`/api/images?patientId=pat-9&cursor=${page.json<ListBody>().nextCursor}`, doctor)
    assert.deepEqual(ids(rest), ['00000000-0000-4000-8000-100000000000'])
  })

  test('a cursor that this service did not issue: 400 CURSOR_INVALID, before the database', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const t0 = '2026-06-01T10:00:00.000001Z'
    const bad = [
      '', 'x!', 'not base64 at all', 'A'.repeat(257),
      Buffer.from('{not json').toString('base64url'),
      encode([t0, ID_A]), encode(null), encode('text'),
      encode({ t: t0 }), encode({ id: ID_A }), encode({ t: t0, id: ID_A, extra: 1 }),
      encode({ t: t0, id: 'not-a-uuid' }), encode({ t: t0, id: `${ID_A}'--` }),
      encode({ t: '2026-02-30T10:00:00.000000Z', id: ID_A }), encode({ t: '2026-06-01T25:00:00.000000Z', id: ID_A }),
      encode({ t: '2026-06-01T10:00:00Z', id: ID_A }), encode({ t: '2026-06-01T10:00:00.000000+02:00', id: ID_A }),
      encode({ t: 1717236000, id: ID_A }), encode({ t: "2026-06-01T10:00:00.000000Z' OR '1'='1", id: ID_A }),
    ]
    for (const cursor of bad) {
      assertError(await get(`/api/images?patientId=pat-1&cursor=${encodeURIComponent(cursor)}`, doctor), 400, 'CURSOR_INVALID')
    }
    assert.equal(t.images.listCalls, 0)
  })

  test('the cursor carries the exact position, to the microsecond', () => {
    const position = { createdAt: '2026-06-01T10:00:00.123456Z', id: ID_A }
    const cursor = encodeCursor(position)
    assert.match(cursor, /^[A-Za-z0-9_-]+$/)
    assert.deepEqual(decodeCursor(cursor), position)
    assert.deepEqual(decodeCursor(encodeCursor({ createdAt: position.createdAt, id: ID_A.toUpperCase() })), position)
  })

  test('database unavailable: 503; another database error: 500', async () => {
    t.images.failWith = 503
    assertError(await get('/api/images?patientId=pat-1', doctor), 503)
    t.images.failWith = 500
    assertError(await get('/api/images?patientId=pat-1', doctor), 500)
  })
})

describe('GET /api/images/{id}', () => {
  test('the stored bytes, unchanged, with their type and length', async () => {
    for (const [id, bytes, type] of [[ID_A, pngBytes, 'image/png'], [ID_B, jpegBytes, 'image/jpeg']] as const) {
      const response = await get(`/api/images/${id}`, patient)
      assert.equal(response.statusCode, 200)
      assert.equal(response.headers['content-type'], type)
      assert.equal(response.headers['content-length'], String(bytes.length))
      assert.ok(response.rawPayload.equals(bytes), 'byte-identical')
    }
  })

  test('security headers: no caching, no sniffing, no scripts, same origin only', async () => {
    const response = await get(`/api/images/${ID_A}`, doctor)
    assert.equal(response.headers['cache-control'], 'private, no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['content-security-policy'], "default-src 'none'; sandbox")
    assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin')
    assert.equal(response.headers['content-disposition'], 'inline')
    assert.equal(response.headers['referrer-policy'], 'no-referrer')
    assert.equal(response.headers['set-cookie'], undefined)
  })

  test('lists and errors under /api/ are not cached either', async () => {
    for (const response of [await get('/api/images?patientId=pat-1', doctor), await get(`/api/images/${ID_A}`)]) {
      assert.equal(response.headers['cache-control'], 'private, no-store')
      assert.equal(response.headers['x-content-type-options'], 'nosniff')
    }
  })

  test('an id that is not a UUID: 400 IMAGE_ID_INVALID, before the database', async () => {
    t.images.failWith = 500
    for (const bad of ['abc', '1', `${ID_A}x`, '00000000-0000-4000-8000-00000000000g', '..%2F..%2Fetc', "1'%20OR%20'1'%3D'1"]) {
      assertError(await get(`/api/images/${bad}`, doctor), 400, 'IMAGE_ID_INVALID')
    }
  })

  test('an unknown id: 404 IMAGE_NOT_FOUND; the id is case-insensitive like a PostgreSQL uuid', async () => {
    assertError(await get(`/api/images/${UNKNOWN}`, doctor), 404, 'IMAGE_NOT_FOUND')
    assert.equal((await get(`/api/images/${ID_A.toUpperCase()}`, doctor)).statusCode, 200)
  })

  test('HEAD, PUT, PATCH and DELETE are not offered: 404', async () => {
    for (const method of ['HEAD', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = await t.app.inject({ method, url: `/api/images/${ID_A}`, headers: { cookie: `medicore_token=${doctor}` } })
      assert.equal(response.statusCode, 404, method)
    }
    const head = await t.app.inject({ method: 'HEAD', url: '/api/images?patientId=pat-1', headers: { cookie: `medicore_token=${doctor}` } })
    assert.equal(head.statusCode, 404)
  })

  test('database unavailable: 503', async () => {
    t.images.failWith = 503
    assertError(await get(`/api/images/${ID_A}`, doctor), 503)
  })
})

describe('streaming in chunks', () => {
  const bigId = '00000000-0000-4000-8000-0000000000e5'
  const big = randomBytes(3500)

  test('the bytes are read chunk by chunk and arrive complete and in order', async () => {
    const app = await testApp({ downloadChunkBytes: 1000 })
    app.images.add(image(bigId, 'pat-1', big), '2026-06-01T10:00:00.000000Z')
    const response = await app.app.inject({ method: 'GET', url: `/api/images/${bigId}`, headers: { cookie: `medicore_token=${doctor}` } })
    assert.equal(response.statusCode, 200)
    assert.ok(response.rawPayload.equals(big))
    assert.deepEqual(app.images.chunkReads.map(({ offset, length }) => [offset, length]),
      [[0, 1000], [1000, 1000], [2000, 1000], [3000, 500]])
    await app.app.close()
  })

  test('an image that disappears during the download ends it early instead of sending wrong bytes', async () => {
    const app = await testApp({ downloadChunkBytes: 1000, maxConcurrentDownloads: 1 })
    app.images.add(image(bigId, 'pat-1', big), '2026-06-01T10:00:00.000000Z')
    app.images.add(image(ID_A, 'pat-1', pngBytes), '2026-06-01T10:00:00.000001Z')
    app.images.onReadChunk = (_id, offset) => { if (offset === 2000) app.images.remove(bigId) }
    const headers = { cookie: `medicore_token=${doctor}` }
    const outcome = await app.app.inject({ method: 'GET', url: `/api/images/${bigId}`, headers })
      .then((response) => response.rawPayload.length, () => 'aborted')
    assert.notEqual(outcome, big.length)
    // The slot was given back: the only download slot is free for the next request.
    app.images.onReadChunk = undefined
    const next = await app.app.inject({ method: 'GET', url: `/api/images/${ID_A}`, headers })
    assert.equal(next.statusCode, 200)
    await app.app.close()
  })

  test('downloads beyond the limit wait for a free slot', async () => {
    const app = await testApp({ maxConcurrentDownloads: 1 })
    app.images.add(image(ID_A, 'pat-1', pngBytes), '2026-06-01T10:00:00.000001Z')
    app.images.add(image(ID_B, 'pat-1', jpegBytes, 'image/jpeg'), '2026-06-01T10:00:00.000002Z')
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { open = resolve })
    let firstRead = true
    app.images.onReadChunk = async () => {
      if (!firstRead) return
      firstRead = false
      await gate
    }
    const headers = { cookie: `medicore_token=${doctor}` }
    const first = app.app.inject({ method: 'GET', url: `/api/images/${ID_A}`, headers })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = app.app.inject({ method: 'GET', url: `/api/images/${ID_B}`, headers })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(app.images.chunkReads.length, 1, 'the second download has not started')
    open()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.statusCode, 200)
    assert.equal(b.statusCode, 200)
    assert.ok(b.rawPayload.equals(jpegBytes))
    await app.app.close()
  })
})

describe('DownloadSlots', () => {
  test('a full queue or a long wait: 503 DOWNLOADS_BUSY; a released slot goes to the next in line', async () => {
    const slots = new DownloadSlots(1, 1, 50)
    const release = await slots.acquire()
    const waiting = slots.acquire()
    await assert.rejects(slots.acquire(), { status: 503, code: 'DOWNLOADS_BUSY' })
    release()
    release() // a second call changes nothing
    const next = await waiting
    assert.equal(slots.active, 1)
    await assert.rejects(slots.acquire(), { status: 503, code: 'DOWNLOADS_BUSY' })
    next()
    assert.equal(slots.active, 0)
  })
})

describe('ImageStream', () => {
  test('a client that does not read in time is cut off and its slot released', async () => {
    const images = new MemoryImageRepository()
    images.add(image(ID_A, 'pat-1', pngBytes), '2026-06-01T10:00:00.000000Z')
    let released = 0
    const stream = new ImageStream({ images, id: ID_A, size: pngBytes.length, release: () => { released += 1 }, timeoutMs: 30 })
    const [failure] = await once(stream, 'error') as [Error]
    assert.match(failure.message, /timed out/)
    assert.equal(released, 1)
  })

  test('a stream that is read to the end releases its slot exactly once', async () => {
    const images = new MemoryImageRepository()
    images.add(image(ID_A, 'pat-1', pngBytes), '2026-06-01T10:00:00.000000Z')
    let released = 0
    const stream = new ImageStream({ images, id: ID_A, size: pngBytes.length, release: () => { released += 1 }, chunkBytes: 7 })
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    assert.ok(Buffer.concat(chunks).equals(pngBytes))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(released, 1)
  })
})
