// POST /api/images with a signed-in DOCTOR (NIT-341, NIT-343): what is accepted, what is rejected, and that a
// rejected upload stores nothing.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { REQUEST_TIMEOUT_MS } from '../src/app.ts'
import { encodedJpeg, executable, firstScanStart, flipByte, jpeg, largePng, png, pngOfSize } from './helpers/images.ts'
import { MAX_IMAGE_BYTES, multipart, testApp, uploadForm } from './helpers/fakes.ts'
import type { Part, TestApp } from './helpers/fakes.ts'
import { keycloakToken } from './helpers/keycloak.ts'

let t: TestApp
let doctor: string
beforeEach(async () => {
  t = await testApp()
  doctor = await keycloakToken('DOCTOR')
})
afterEach(async () => { await t.app.close() })

async function post(form: { payload: Buffer; headers: Record<string, string> }, token = doctor) {
  return t.app.inject({
    method: 'POST', url: '/api/images', payload: form.payload,
    headers: { ...form.headers, authorization: `Bearer ${token}` },
  })
}
const upload = (file: Buffer | undefined, patientId: string | undefined, filename?: string, type?: string) =>
  post(uploadForm(file, patientId, filename, type))

function assertError(response: Awaited<ReturnType<typeof post>>, status: number, code?: string) {
  assert.equal(response.statusCode, status, response.body)
  const body = response.json<Record<string, unknown>>()
  assert.equal(body.status, status)
  assert.equal(typeof body.error, 'string')
  assert.equal(typeof body.message, 'string')
  assert.equal(body.code, code)
  assert.deepEqual(Object.keys(body).filter((k) => !['status', 'error', 'message', 'code'].includes(k)), [])
}
const assertNothingStored = () => assert.equal(t.images.stored.length, 0)

describe('accepted uploads', () => {
  test('a PNG: 201 with metadata only, bytes stored unchanged', async () => {
    const file = png()
    const response = await upload(file, 'pat-1')
    assert.equal(response.statusCode, 201)
    assert.deepEqual(response.json(), {
      id: '00000000-0000-4000-8000-000000000001',
      patientId: 'pat-1',
      originalId: null,
      contentType: 'image/png',
      size: file.length,
      createdBy: 101,
      createdAt: '2026-06-01T10:00:01.000Z',
    })
    assert.equal(response.headers.location, undefined)
    const stored = t.images.stored[0]
    assert.ok(stored)
    assert.ok(stored.data.equals(file), 'byte-identical')
    assert.deepEqual(Object.keys(stored).sort(), ['contentType', 'createdBy', 'data', 'id', 'originalId', 'patientId'])
  })

  test('a JPEG: 201 with image/jpeg', async () => {
    const file = jpeg()
    const response = await upload(file, 'pat-1', 'photo.jpg', 'image/jpeg')
    assert.equal(response.statusCode, 201)
    assert.equal(response.json<{ contentType: string }>().contentType, 'image/jpeg')
    assert.ok(t.images.stored[0]?.data.equals(file))
  })

  test('a progressive JPEG (decoded completely before it is stored): 201, bytes stored unchanged', async () => {
    const file = await encodedJpeg({ progressive: true, width: 800, height: 600 })
    const response = await upload(file, 'pat-1', 'photo.jpg', 'image/jpeg')
    assert.equal(response.statusCode, 201, response.body)
    assert.ok(t.images.stored[0]?.data.equals(file), 'byte-identical')
  })

  test('the type comes from the bytes, not the file name or declared type', async () => {
    const response = await upload(jpeg(), 'pat-1', 'scan.png', 'image/png')
    assert.equal(response.json<{ contentType: string }>().contentType, 'image/jpeg')
  })

  test('the client file name is never used (path traversal in the name is harmless)', async () => {
    const response = await upload(png(), 'pat-1', '../../../etc/passwd.png')
    assert.equal(response.statusCode, 201)
    assert.doesNotMatch(response.body, /passwd/)
    assert.match(response.json<{ id: string }>().id, /^[0-9a-f-]{36}$/)
  })

  test('the patientId field may come after the file', async () => {
    const response = await post(multipart([
      { name: 'file', filename: 'a.png', contentType: 'image/png', value: png() },
      { name: 'patientId', value: 'pat-1' },
    ]))
    assert.equal(response.statusCode, 201)
  })

  test('exactly 10 MiB is accepted', async () => {
    const file = pngOfSize(MAX_IMAGE_BYTES)
    const response = await upload(file, 'pat-1')
    assert.equal(response.statusCode, 201, response.body)
    assert.equal(response.json<{ size: number }>().size, MAX_IMAGE_BYTES)
    assert.ok(t.images.stored[0]?.data.equals(file))
  })

  test('with the real crypto.randomUUID, ids are UUIDs and unique', async () => {
    await t.app.close()
    t = await testApp({ newId: undefined })
    const a = (await upload(png(), 'pat-1')).json<{ id: string }>().id
    const b = (await upload(png(), 'pat-1')).json<{ id: string }>().id
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(a, b)
  })
})

describe('rejected uploads store nothing', () => {
  test('an executable named .png: 400 IMAGE_TYPE_UNSUPPORTED', async () => {
    assertError(await upload(executable(), 'pat-1', 'scan.png', 'image/png'), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assertNothingStored()
    assert.equal(t.patients.calls, 0, 'Clinical is not asked about a file that will be rejected anyway')
  })

  test('other formats (GIF, text) are unsupported', async () => {
    assertError(await upload(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'), 'pat-1'), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assertError(await upload(Buffer.from('hello'), 'pat-1'), 400, 'IMAGE_TYPE_UNSUPPORTED')
    assertNothingStored()
  })

  test('corrupted images: 400 IMAGE_INVALID', async () => {
    const good = png()
    const corrupted: Record<string, Buffer> = {
      'truncated PNG': good.subarray(0, good.length - 20),
      'PNG with a broken CRC': flipByte(good, 40),
      'PNG with data after IEND': png({ trailing: Buffer.from('extra') }),
      'PNG with too little image data': png({ raw: Buffer.alloc(10) }),
      'truncated JPEG': jpeg().subarray(0, jpeg().length - 2),
      'JPEG without its middle': Buffer.concat([jpeg().subarray(0, 20), jpeg().subarray(-2)]),
      'only a PNG signature': good.subarray(0, 8),
    }
    for (const options of [{}, { progressive: true }]) {
      const image = await encodedJpeg(options)
      const start = firstScanStart(image)
      const middle = start + Math.floor((image.length - 2 - start) / 2)
      const kind = options.progressive ? 'progressive' : 'baseline'
      corrupted[`${kind} JPEG with the second half of its image data zeroed`] =
        Buffer.concat([image.subarray(0, middle), Buffer.alloc(image.length - 2 - middle), image.subarray(-2)])
      corrupted[`${kind} JPEG with extra image data`] =
        Buffer.concat([image.subarray(0, -2), Buffer.alloc(40, 0x33), image.subarray(-2)])
    }
    for (const [name, file] of Object.entries(corrupted)) {
      assertError(await upload(file, 'pat-1'), 400, 'IMAGE_INVALID')
      assert.equal(t.images.stored.length, 0, name)
    }
  })

  test('an empty file: 400 IMAGE_INVALID', async () => {
    assertError(await upload(Buffer.alloc(0), 'pat-1'), 400, 'IMAGE_INVALID')
  })

  test('11 MB: 413 FILE_TOO_LARGE', async () => {
    const response = await upload(largePng(11 * 1024 * 1024), 'pat-1')
    assertError(response, 413, 'FILE_TOO_LARGE')
    assert.equal(response.json<{ message: string }>().message, 'The request is too large.')
    assertNothingStored()
    assert.equal(t.patients.calls, 0)
  })

  test('one byte over 10 MiB: 413', async () => {
    assertError(await upload(pngOfSize(MAX_IMAGE_BYTES + 1), 'pat-1'), 413, 'FILE_TOO_LARGE')
    assertNothingStored()
  })

  test('no file: 400 FILE_REQUIRED', async () => {
    assertError(await upload(undefined, 'pat-1'), 400, 'FILE_REQUIRED')
    assertNothingStored()
  })

  test('no patientId: 400 PATIENT_ID_REQUIRED', async () => {
    assertError(await upload(png(), undefined), 400, 'PATIENT_ID_REQUIRED')
    assertError(await upload(png(), ''), 400, 'PATIENT_ID_REQUIRED')
    assertNothingStored()
  })

  test('an invalid patientId: 400 PATIENT_ID_INVALID', async () => {
    for (const id of ['bad_id', 'a b', '../x', 'x/y', 'ä', 'a'.repeat(65), "1' OR '1'='1"]) {
      assertError(await upload(png(), id), 400, 'PATIENT_ID_INVALID')
    }
    assertError(await upload(png(), 'a'.repeat(200)), 400, 'PATIENT_ID_INVALID')
    assertNothingStored()
    assert.equal(t.patients.calls, 0)
  })

  test('an unknown patient: 404 PATIENT_NOT_FOUND', async () => {
    assertError(await upload(png(), 'no-such-patient'), 404, 'PATIENT_NOT_FOUND')
    assert.equal(t.patients.calls, 1)
    assertNothingStored()
  })

  test('unexpected form parts: 400 MULTIPART_INVALID', async () => {
    const file: Part = { name: 'file', filename: 'a.png', contentType: 'image/png', value: png() }
    const id: Part = { name: 'patientId', value: 'pat-1' }
    const forms: Part[][] = [
      [id, file, { ...file }],
      [id, id, file],
      [id, { ...file, name: 'image' }],
      [id, file, { name: 'comment', value: 'x' }],
    ]
    for (const parts of forms) assertError(await post(multipart(parts)), 400, 'MULTIPART_INVALID')
    assertNothingStored()
  })

  test('a broken multipart body: 400', async () => {
    const form = uploadForm(png(), 'pat-1')
    const response = await post({ ...form, payload: form.payload.subarray(0, form.payload.length - 30) })
    assert.equal(response.statusCode, 400)
    assertNothingStored()
  })

  test('not multipart: 415', async () => {
    for (const [type, body] of [['application/json', '{"patientId":"pat-1"}'], ['image/png', png()]] as const) {
      const response = await t.app.inject({
        method: 'POST', url: '/api/images', payload: body,
        headers: { 'content-type': type, authorization: `Bearer ${doctor}` },
      })
      assertError(response, 415)
    }
    assertNothingStored()
  })
})

describe('slow clients', () => {
  test('a request must arrive within REQUEST_TIMEOUT_MS, so slow uploads cannot hold the upload slots forever', () => {
    assert.equal(REQUEST_TIMEOUT_MS, 120_000)
    assert.equal(t.app.server.requestTimeout, REQUEST_TIMEOUT_MS)
  })
})

describe('when a dependency fails', () => {
  test('Clinical unavailable 503, invalid answer 502: nothing stored', async () => {
    for (const status of [503, 502]) {
      t.patients.failWith = status
      assertError(await upload(png(), 'pat-1'), status)
    }
    assertNothingStored()
  })

  test('database unavailable 503, database error 500', async () => {
    t.images.failWith = 503
    assertError(await upload(png(), 'pat-1'), 503)
    t.images.failWith = 500
    const response = await upload(png(), 'pat-1')
    assertError(response, 500)
    assert.equal(response.json<{ message: string }>().message, 'Something went wrong. Please try again later.')
    assertNothingStored()
  })

  test('too many uploads at once: 503 UPLOADS_BUSY', async () => {
    await t.app.close()
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    t = await testApp({
      maxConcurrentUploads: 1,
      patients: { patientExists: async () => { await gate; return true } },
    })
    const first = upload(png(), 'pat-1')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assertError(await upload(png(), 'pat-1'), 503, 'UPLOADS_BUSY')
    release()
    assert.equal((await first).statusCode, 201)
    assert.equal((await upload(png(), 'pat-1')).statusCode, 201, 'the slot is free again')
  })
})

describe('other routes', () => {
  test('an uploaded image can be listed and read back byte for byte (NIT-344)', async () => {
    const file = png()
    const created = await upload(file, 'pat-1')
    assert.equal(created.statusCode, 201)
    const id = created.json<{ id: string }>().id
    const headers = { authorization: `Bearer ${doctor}` }
    const list = await t.app.inject({ method: 'GET', url: '/api/images?patientId=pat-1', headers })
    assert.equal(list.statusCode, 200)
    assert.deepEqual(list.json<{ images: unknown[] }>().images, [created.json()])
    const bytes = await t.app.inject({ method: 'GET', url: `/api/images/${id}`, headers })
    assert.equal(bytes.statusCode, 200)
    assert.ok(bytes.rawPayload.equals(file))
  })

  test('there is no way to change or delete an image (an annotation is a new image): 404 ApiError', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      const response = await t.app.inject({
        method, url: '/api/images/00000000-0000-4000-8000-000000000001', headers: { authorization: `Bearer ${doctor}` },
      })
      assertError(response, 404)
    }
  })
})
