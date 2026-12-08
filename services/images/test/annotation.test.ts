// POST /api/images/{id}/annotated (NIT-348, NIT-349) with the in-memory repository and a fake Clinical: who may annotate,
// what is accepted, what is rejected (and that nothing is stored then), retries, and that the original never changes.
// The same endpoint against PostgreSQL: db.test.ts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { HttpError } from '../src/errors.ts'
import { annotationId } from '../src/images/imageRoutes.ts'
import { executable, flipByte, jpeg, png, pngOfSize } from './helpers/images.ts'
import { MAX_IMAGE_BYTES, multipart, testApp } from './helpers/fakes.ts'
import type { Part, TestApp } from './helpers/fakes.ts'
import { OTHER_SECRET, serviceClaims, sign, userClaims, userToken } from './helpers/tokens.ts'

const ORIGINAL = '11111111-1111-4111-8111-111111111111' // a JPEG of pat-1, uploaded by STAFF
const PNG_ORIGINAL = '22222222-2222-4222-8222-222222222222' // a PNG of synthetic-patient-1
const COPY = '33333333-3333-4333-8333-333333333333' // an annotated copy of ORIGINAL
const UNKNOWN = '44444444-4444-4444-8444-444444444444'
const KEY = '5b0a3c1e-7d9f-4e2a-9b8c-1d2e3f4a5b6c'
const OTHER_KEY = '6c1b4d2f-8e0a-4f3b-8c9d-2e3f4a5b6c7d'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const ORIGINAL_BYTES = jpeg()
const PNG_ORIGINAL_BYTES = png({ width: 20, height: 10 })

let t: TestApp
let doctor: string
beforeEach(async () => {
  t = await testApp()
  doctor = await userToken('DOCTOR')
  t.images.add({ id: ORIGINAL, patientId: 'pat-1', originalId: null, contentType: 'image/jpeg', data: ORIGINAL_BYTES, createdBy: '102' },
    '2026-05-01T09:00:00.000000Z')
  t.images.add({ id: PNG_ORIGINAL, patientId: 'synthetic-patient-1', originalId: null, contentType: 'image/png', data: PNG_ORIGINAL_BYTES,
    createdBy: '101' }, '2026-05-01T09:00:01.000000Z')
  t.images.add({ id: COPY, patientId: 'pat-1', originalId: ORIGINAL, contentType: 'image/png', data: png(), createdBy: '101' },
    '2026-05-01T09:00:02.000000Z')
})
afterEach(async () => { await t.app.close() })

const SEEDED = 3
const fileForm = (file: Buffer, contentType = 'image/png') => multipart([{ name: 'file', filename: 'annotated.png', contentType, value: file }])

interface Options {
  token?: string | null
  key?: string | string[]
  headers?: Record<string, string>
}

function annotate(id: string, form: { payload: Buffer; headers: Record<string, string> }, options: Options = {}) {
  const headers: Record<string, string | string[]> = { ...form.headers, ...options.headers }
  const token = options.token === undefined ? doctor : options.token
  if (token !== null) headers.cookie = `medicore_token=${token}`
  if (options.key !== undefined) headers['idempotency-key'] = options.key
  return t.app.inject({ method: 'POST', url: `/api/images/${id}/annotated`, payload: form.payload, headers })
}

function assertError(response: Awaited<ReturnType<typeof annotate>>, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  const body = response.json<Record<string, unknown>>()
  assert.equal(body.status, status)
  assert.equal(typeof body.error, 'string')
  assert.equal(typeof body.message, 'string')
  assert.equal(body.code, code)
  assert.deepEqual(Object.keys(body).filter((k) => !['status', 'error', 'message', 'code'].includes(k)), [])
  assert.equal(response.headers['cache-control'], 'private, no-store')
}

/** Nothing was added, and the seeded images (the originals above all) are byte for byte as before. */
function assertNothingStored() {
  assert.equal(t.images.stored.length, SEEDED)
  assertOriginalsUnchanged()
}
function assertOriginalsUnchanged() {
  const byId = (id: string) => t.images.stored.find((image) => image.id === id)
  assert.equal(sha256(byId(ORIGINAL)?.data ?? Buffer.alloc(0)), sha256(ORIGINAL_BYTES))
  assert.equal(byId(ORIGINAL)?.data.length, ORIGINAL_BYTES.length)
  assert.equal(sha256(byId(PNG_ORIGINAL)?.data ?? Buffer.alloc(0)), sha256(PNG_ORIGINAL_BYTES))
  assert.deepEqual([byId(ORIGINAL)?.patientId, byId(ORIGINAL)?.originalId, byId(ORIGINAL)?.contentType, byId(ORIGINAL)?.createdBy],
    ['pat-1', null, 'image/jpeg', '102'])
}

describe('a DOCTOR annotates an original image', () => {
  test('201: a new image with its own id, the original\'s patient, original_id and the DOCTOR as creator', async () => {
    const file = png({ width: 16, height: 12 })
    const response = await annotate(ORIGINAL, fileForm(file))
    assert.equal(response.statusCode, 201, response.body)
    assert.deepEqual(response.json(), {
      id: '00000000-0000-4000-8000-000000000001',
      patientId: 'pat-1',
      originalId: ORIGINAL,
      contentType: 'image/png',
      size: file.length,
      createdBy: 101,
      createdAt: '2026-06-01T10:00:01.000Z',
    })
    assert.equal(response.headers['cache-control'], 'private, no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['idempotency-replayed'], undefined)
    const copy = t.images.stored.at(-1)
    assert.ok(copy?.data.equals(file), 'the PNG is stored byte for byte')
    assert.equal(t.images.stored.length, SEEDED + 1)
    assert.equal(t.patients.calls, 1, 'Clinical C5 checked the original\'s patient')
    assertOriginalsUnchanged()
  })

  test('the patient always comes from the original (a PNG original of another patient)', async () => {
    const response = await annotate(PNG_ORIGINAL, fileForm(png()))
    assert.equal(response.statusCode, 201)
    assert.equal(response.json<{ patientId: string }>().patientId, 'synthetic-patient-1')
  })

  test('the copy is listed with the originals (cursor pages) and read back byte for byte', async () => {
    const file = png({ width: 9, height: 7 })
    const created = (await annotate(ORIGINAL, fileForm(file))).json<{ id: string }>()
    const seen: { id: string; originalId: string | null }[] = []
    let cursor: string | null = null
    do {
      const query: string = `/api/images?patientId=pat-1&limit=1${cursor ? `&cursor=${cursor}` : ''}`
      const page = await t.app.inject({ url: query, headers: { cookie: `medicore_token=${doctor}` } })
      assert.equal(page.statusCode, 200)
      const body = page.json<{ images: { id: string; originalId: string | null }[]; nextCursor: string | null }>()
      seen.push(...body.images)
      cursor = body.nextCursor
    } while (cursor !== null)
    assert.deepEqual(seen.map((image) => [image.id, image.originalId]),
      [[created.id, ORIGINAL], [COPY, ORIGINAL], [ORIGINAL, null]], 'newest first, copies beside the original')
    const bytes = await t.app.inject({ url: `/api/images/${created.id}`, headers: { cookie: `medicore_token=${doctor}` } })
    assert.equal(bytes.statusCode, 200)
    assert.equal(bytes.headers['content-type'], 'image/png')
    assert.equal(sha256(bytes.rawPayload), sha256(file))
  })

  test('STAFF and the PATIENT of the record may read the copy; a PATIENT of another record may not', async () => {
    const created = (await annotate(ORIGINAL, fileForm(png()))).json<{ id: string }>()
    const read = async (token: string) => (await t.app.inject({ url: `/api/images/${created.id}`, headers: { cookie: `medicore_token=${token}` } })).statusCode
    assert.equal(await read(await userToken('STAFF')), 200)
    assert.equal(await read(await userToken('PATIENT', { fhirPatientId: 'pat-1' })), 200)
    assert.equal(await read(await userToken('PATIENT', { fhirPatientId: 'synthetic-patient-1' })), 403)
    assert.equal(await read(await userToken('PATIENT')), 403)
  })

  test('one original may be annotated many times: separate submissions are separate copies', async () => {
    const a = await annotate(ORIGINAL, fileForm(png()), { key: KEY })
    const b = await annotate(ORIGINAL, fileForm(png()), { key: OTHER_KEY })
    const c = await annotate(ORIGINAL, fileForm(png()))
    const d = await annotate(ORIGINAL, fileForm(png()))
    assert.deepEqual([a, b, c, d].map((r) => r.statusCode), [201, 201, 201, 201])
    assert.equal(new Set([a, b, c, d].map((r) => r.json<{ id: string }>().id)).size, 4)
    assert.equal(t.images.stored.length, SEEDED + 4)
    assertOriginalsUnchanged()
  })

  test('an upper-case id in the path is the same image', async () => {
    const response = await annotate(ORIGINAL.toUpperCase(), fileForm(png()))
    assert.equal(response.statusCode, 201)
    assert.equal(response.json<{ originalId: string }>().originalId, ORIGINAL)
  })

  test('exactly 10 MiB is accepted', async () => {
    const response = await annotate(ORIGINAL, fileForm(pngOfSize(MAX_IMAGE_BYTES)))
    assert.equal(response.statusCode, 201)
    assert.equal(response.json<{ size: number }>().size, MAX_IMAGE_BYTES)
  })
})

describe('retries (Idempotency-Key)', () => {
  test('the same submission again: 200 with the first copy, nothing new stored', async () => {
    const file = png({ width: 12, height: 12 })
    const first = await annotate(ORIGINAL, fileForm(file), { key: KEY })
    const again = await annotate(ORIGINAL, fileForm(file), { key: KEY.toUpperCase() })
    assert.equal(first.statusCode, 201)
    assert.equal(again.statusCode, 200)
    assert.equal(again.headers['idempotency-replayed'], 'true')
    assert.deepEqual(again.json(), first.json())
    assert.equal(first.json<{ id: string }>().id, annotationId('101', ORIGINAL, KEY))
    assert.equal(t.images.stored.length, SEEDED + 1)
    assert.equal(t.patients.calls, 2, 'a retry is checked like any request')
  })

  test('the same key with other bytes: 409 IDEMPOTENCY_KEY_REUSED, nothing new', async () => {
    assert.equal((await annotate(ORIGINAL, fileForm(png({ width: 12, height: 12 })), { key: KEY })).statusCode, 201)
    assertError(await annotate(ORIGINAL, fileForm(png({ width: 13, height: 12 })), { key: KEY }), 409, 'IDEMPOTENCY_KEY_REUSED')
    assert.equal(t.images.stored.length, SEEDED + 1)
  })

  test('a key is scoped to the DOCTOR and the original: elsewhere it is a new copy', async () => {
    const file = png()
    const otherDoctor = await userToken('DOCTOR', { sub: '777' })
    const results = [
      await annotate(ORIGINAL, fileForm(file), { key: KEY }),
      await annotate(PNG_ORIGINAL, fileForm(file), { key: KEY }),
      await annotate(ORIGINAL, fileForm(file), { key: KEY, token: otherDoctor }),
    ]
    assert.deepEqual(results.map((r) => r.statusCode), [201, 201, 201])
    assert.equal(new Set(results.map((r) => r.json<{ id: string }>().id)).size, 3)
    assert.equal(results[2]?.json<{ createdBy: number }>().createdBy, 777)
  })

  test('concurrent identical submissions: one copy, one 201, the others 200', async () => {
    const file = png({ width: 30, height: 30 })
    const responses = await Promise.all(Array.from({ length: 4 }, () => annotate(ORIGINAL, fileForm(file), { key: KEY })))
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 200, 200, 201])
    assert.equal(new Set(responses.map((r) => r.json<{ id: string }>().id)).size, 1)
    assert.equal(t.images.stored.length, SEEDED + 1)
  })

  test('an invalid key: 400 IDEMPOTENCY_KEY_INVALID before anything is read', async () => {
    for (const key of ['', 'not-a-uuid', `${KEY}x`, [KEY, OTHER_KEY]]) {
      assertError(await annotate(ORIGINAL, fileForm(png()), { key }), 400, 'IDEMPOTENCY_KEY_INVALID')
    }
    assert.equal(t.patients.calls, 0)
    assertNothingStored()
  })

  test('annotationId: a version 8 UUID, stable, different per account, original and key', () => {
    const id = annotationId('101', ORIGINAL, KEY)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(annotationId('101', ORIGINAL.toUpperCase(), KEY.toUpperCase()), id)
    const others = [annotationId('102', ORIGINAL, KEY), annotationId('101', PNG_ORIGINAL, KEY), annotationId('101', ORIGINAL, OTHER_KEY)]
    assert.equal(new Set([id, ...others]).size, 4)
  })
})

describe('only a DOCTOR: checked before the body is read, nothing stored', () => {
  test('no token, expired, forged or malformed: 401', async () => {
    const now = new Date()
    const expired = await sign(userClaims('DOCTOR', {}, new Date(now.getTime() - 2 * 3600_000)))
    const forged = await userToken('DOCTOR', {}, { key: OTHER_SECRET })
    for (const options of [{ token: null }, { token: expired }, { token: forged }, { token: 'not.a.jwt' },
      { token: null, headers: { authorization: 'Bearer not a token' } }] as Options[]) {
      assertError(await annotate(ORIGINAL, fileForm(png()), options), 401)
    }
    assert.equal(t.patients.calls, 0)
    assertNothingStored()
  })

  test('STAFF, PATIENT (even of this record) and a service token: 403', async () => {
    const tokens = [await userToken('STAFF'), await userToken('PATIENT', { fhirPatientId: 'pat-1' }), await userToken('PATIENT'),
      await sign(serviceClaims('clinical'))]
    for (const token of tokens) assertError(await annotate(ORIGINAL, fileForm(png()), { token }), 403)
    assertError(await annotate(ORIGINAL, fileForm(png()), { token: null, headers: { authorization: `Bearer ${await sign(serviceClaims('images'))}` } }), 403)
    assert.equal(t.patients.calls, 0)
    assertNothingStored()
  })
})

describe('rejected annotations store nothing', () => {
  test('an id that is not a UUID: 400 IMAGE_ID_INVALID', async () => {
    for (const id of ['not-a-uuid', '1', `${ORIGINAL}0`, `${ORIGINAL.slice(0, -1)}g`]) {
      assertError(await annotate(id, fileForm(png())), 400, 'IMAGE_ID_INVALID')
    }
    // A dot segment is resolved before routing: /api/images/../annotated is no route at all.
    assertError(await annotate('%2e%2e', fileForm(png())), 404)
    assertNothingStored()
  })

  test('no such image: 404 IMAGE_NOT_FOUND, before Clinical is asked', async () => {
    assertError(await annotate(UNKNOWN, fileForm(png())), 404, 'IMAGE_NOT_FOUND')
    assert.equal(t.patients.calls, 0)
    assertNothingStored()
  })

  test('an annotated copy cannot be annotated again: 409 IMAGE_ALREADY_ANNOTATED', async () => {
    assertError(await annotate(COPY, fileForm(png())), 409, 'IMAGE_ALREADY_ANNOTATED')
    const created = (await annotate(ORIGINAL, fileForm(png()))).json<{ id: string }>()
    assertError(await annotate(created.id, fileForm(png())), 409, 'IMAGE_ALREADY_ANNOTATED')
    assert.equal(t.images.stored.length, SEEDED + 1)
  })

  test('only PNG: a JPEG, an executable or a GIF is 400 IMAGE_TYPE_UNSUPPORTED', async () => {
    assertError(await annotate(ORIGINAL, fileForm(jpeg(), 'image/jpeg')), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assertError(await annotate(ORIGINAL, fileForm(jpeg())), 400, 'IMAGE_TYPE_UNSUPPORTED') // declared PNG, JPEG bytes
    assertError(await annotate(ORIGINAL, fileForm(executable())), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assertError(await annotate(ORIGINAL, fileForm(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'))), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assert.equal(t.patients.calls, 0)
    assertNothingStored()
  })

  test('corrupted PNGs and an empty file: 400 IMAGE_INVALID', async () => {
    const file = png()
    const broken = [
      file.subarray(0, file.length - 12), // no IEND
      flipByte(file, 30), // CRC of IHDR
      png({ raw: Buffer.alloc(10) }), // less pixel data than the header promises
      png({ trailing: Buffer.from('extra') }),
      Buffer.alloc(0),
    ]
    for (const bytes of broken) assertError(await annotate(ORIGINAL, fileForm(bytes)), 400, 'IMAGE_INVALID')
    assertNothingStored()
  })

  test('too many pixels: 400 IMAGE_DIMENSIONS_TOO_LARGE', async () => {
    assertError(await annotate(ORIGINAL, fileForm(png({ width: 30_001, height: 1 }))), 400, 'IMAGE_DIMENSIONS_TOO_LARGE')
    assertNothingStored()
  })

  test('one byte over 10 MiB: 413 FILE_TOO_LARGE', async () => {
    assertError(await annotate(ORIGINAL, fileForm(pngOfSize(MAX_IMAGE_BYTES + 1))), 413, 'FILE_TOO_LARGE')
    assertNothingStored()
  })

  test('no file: 400 FILE_REQUIRED', async () => {
    assertError(await annotate(ORIGINAL, multipart([])), 400, 'FILE_REQUIRED')
    assertNothingStored()
  })

  test('any part other than one `file` (patientId included): 400 MULTIPART_INVALID', async () => {
    const file: Part = { name: 'file', filename: 'a.png', contentType: 'image/png', value: png() }
    const forms: Part[][] = [
      [{ name: 'patientId', value: 'pat-1' }, file],
      [file, { name: 'patientId', value: 'synthetic-patient-1' }],
      [file, { name: 'originalId', value: PNG_ORIGINAL }],
      [{ ...file, name: 'image' }],
      [file, { ...file }],
    ]
    for (const parts of forms) assertError(await annotate(ORIGINAL, multipart(parts)), 400, 'MULTIPART_INVALID')
    assertNothingStored()
  })

  test('not multipart: 415', async () => {
    const response = await t.app.inject({ method: 'POST', url: `/api/images/${ORIGINAL}/annotated`, payload: png(),
      headers: { 'content-type': 'image/png', cookie: `medicore_token=${doctor}` } })
    assertError(response, 415)
    assertNothingStored()
  })

  test('the original\'s patient is no longer known to Clinical: 404 PATIENT_NOT_FOUND', async () => {
    t.patients.known.delete('pat-1')
    assertError(await annotate(ORIGINAL, fileForm(png())), 404, 'PATIENT_NOT_FOUND')
    assertNothingStored()
  })

  test('there is no way to change or delete an annotation: 404 for other methods', async () => {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = await t.app.inject({ method, url: `/api/images/${ORIGINAL}/annotated`, headers: { cookie: `medicore_token=${doctor}` } })
      assertError(response, 404)
    }
    assertNothingStored()
  })
})

describe('when a dependency fails', () => {
  test('Clinical unavailable 503, invalid answer 502: nothing stored', async () => {
    for (const status of [503, 502]) {
      t.patients.failWith = status
      assertError(await annotate(ORIGINAL, fileForm(png())), status)
    }
    assertNothingStored()
  })

  test('database unavailable 503 or failing 500, when reading the original or when storing', async () => {
    for (const status of [503, 500]) {
      t.images.failWith = status
      assertError(await annotate(ORIGINAL, fileForm(png())), status)
      t.images.failWith = undefined
    }
    t.images.insertAnnotation = () => Promise.reject(new HttpError(503))
    assertError(await annotate(ORIGINAL, fileForm(png())), 503)
    t.images.insertAnnotation = () => Promise.reject(new HttpError(500))
    const response = await annotate(ORIGINAL, fileForm(png()))
    assertError(response, 500)
    assert.equal(response.json<{ message: string }>().message, 'Something went wrong. Please try again later.')
    assertNothingStored()
  })

  test('annotations share the upload slots: 503 UPLOADS_BUSY while they are all in use', async () => {
    await t.app.close()
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    t = await testApp({ maxConcurrentUploads: 1, patients: { patientExists: async () => { await gate; return true } } })
    t.images.add({ id: ORIGINAL, patientId: 'pat-1', originalId: null, contentType: 'image/jpeg', data: ORIGINAL_BYTES, createdBy: '102' },
      '2026-05-01T09:00:00.000000Z')
    const first = annotate(ORIGINAL, fileForm(png()))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assertError(await annotate(ORIGINAL, fileForm(png())), 503, 'UPLOADS_BUSY')
    release()
    assert.equal((await first).statusCode, 201)
    assert.equal((await annotate(ORIGINAL, fileForm(png()))).statusCode, 201, 'the slot is free again')
  })
})
