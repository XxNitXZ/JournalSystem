// NIT-868, NIT-310, NIT-348/NIT-349: end-to-end check of the Images service (US-04.01, US-04.02, US-04.03) in the local
// cluster, through Contour/Envoy at http://localhost and directly on the Service (kubectl port-forward), with the byte
// identity checked in PostgreSQL and in what the API sends back.
//
//   node k8s/tests/verify-images.mjs                    upload, listing, retrieval, annotated copies, authorization,
//                                                       validation, bytes
//   node k8s/tests/verify-images.mjs --recreate-pods    also deletes the Images pod and postgres-0 (not the disk) and
//                                                       checks that the stored bytes (originals and copies) are still
//                                                       identical afterwards
//   node k8s/tests/verify-images.mjs --keep             keep the test images and the registry entry afterwards
//
// Needs the synthetic accounts kept by verify-platform.mjs --keep (DOCTOR, STAFF, PATIENT) and k8s/secrets.env (JWT_SECRET, only
// to sign test tokens: a service token and an expired token for the negative tests, and PATIENT tokens with and
// without the run's patient as `fhirPatientId` for the read authorization; no account is linked to a patient).
//
// Data and isolation:
// - Uploads synthetic images only: generated PNGs and two small synthetic JPEGs (services/images/test/fixtures).
// - The upload needs a patient that Clinical knows (registry) and that exists in FHIR (C6). The KTH HAPI FHIR server
//   is only READ: one `GET Patient?_count=50&_elements=id` (ids only, never printed). The run picks a test patient
//   that is NOT in the cluster's registry and not linked to an account, and registers it itself, directly in
//   PostgreSQL, for this run only (images-fixture.mjs). Existing registrations are never used, changed or deleted, so
//   no image is ever attached to a patient someone registered. Clinical's import API (POST /api/patients/import) is
//   deliberately not used: its answer holds the patient's personal data, and it may match a waiting journal access
//   request in Identity. Nothing is written to FHIR.
// - Cleanup (unless --keep) runs at the end even when a check or the run fails, and on Ctrl+C: it deletes the run's
//   annotated copies first and then its originals (the images of the run's own patient created by the synthetic
//   DOCTOR/STAFF since the run started), and the registry row only if it is still the one this run inserted (same id,
//   registered_by and registered_at).
// Prints PASS/FAIL, never tokens, passwords, patient ids or secret values. Exit code 0 if every check passed.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONTEXT, K8S_DIR, NAMESPACE, checker, client, jwtSecret, loadState, localBase } from './common.mjs'
import { ACCOUNT_ID, UUID, annotate, deleteRunImages, get, imageCount, kubectl, listAll, png, pngHeader,
  registerRunPatient, sha256, signer, sql, upload } from './images-fixture.mjs'

const BASE = localBase('http://localhost')
const RECREATE = process.argv.includes('--recreate-pods')
const KEEP = process.argv.includes('--keep')
const { password, accounts } = loadState()
const sign = signer(jwtSecret())
const { check, finish } = checker()
const heading = (title) => console.log(`\n=== ${title}`)

function portForward(target, remotePort) {
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'port-forward', target, `:${remotePort}`],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { child.kill(); reject(new Error(`port-forward to ${target} did not start`)) }, 20000)
    child.stdout.on('data', (data) => {
      const port = String(data).match(/127\.0\.0\.1:(\d+)/)?.[1]
      if (port) { clearTimeout(timer); resolve({ port, child }) }
    })
    child.on('exit', () => { clearTimeout(timer); reject(new Error(`port-forward to ${target} stopped`)) })
  })
}

const fixture = (name) => readFileSync(join(K8S_DIR, '..', 'services', 'images', 'test', 'fixtures', name))
const JPEG = fixture('synthetic-16x16.jpg')
const PROGRESSIVE_JPEG = fixture('synthetic-progressive-64x48.jpg')
/** The baseline JPEG with the second half of its compressed image data overwritten with zeros (end marker kept). */
function jpegWithZeroedScan(bytes) {
  let pos = 2
  while (bytes[pos + 1] !== 0xda) pos += 2 + bytes.readUInt16BE(pos + 2)
  const start = pos + 2 + bytes.readUInt16BE(pos + 2)
  const cut = start + Math.floor((bytes.length - 2 - start) / 2)
  return Buffer.concat([bytes.subarray(0, cut), Buffer.alloc(bytes.length - 2 - cut), bytes.subarray(-2)])
}

/** The run's images through the API: the listing holds exactly them, and every one comes back byte for byte. */
async function checkRetrieval(base, label, token) {
  const ours = new Map(stored.map((image) => [image.id, image]))
  const listed = await listAll(base, token, registration.patientId, 2)
  const ids = listed?.map((image) => image.id) ?? []
  const newestFirst = (listed ?? []).every((image, i, all) => i === 0 || Date.parse(all[i - 1].createdAt) >= Date.parse(image.createdAt))
  check(`[${label}] the listing (pages of 2) holds exactly the run's ${stored.length} images, newest first, metadata only`,
    listed !== null && ids.length === ours.size && new Set(ids).size === ids.length && ids.every((id) => ours.has(id))
      && newestFirst && listed.every((image) => !('data' in image) && image.size === ours.get(image.id).size
        && image.contentType === ours.get(image.id).type && image.patientId === registration.patientId
        && image.originalId === ours.get(image.id).originalId),
    listed === null ? 'a page failed' : `listed=${ids.length}`)
  let identical = 0
  for (const image of stored) {
    const r = await get(base, `/api/images/${image.id}`, token)
    if (r.status === 200 && sha256(r.body) === image.sha && r.headers.get('content-type') === image.type
      && r.headers.get('content-length') === String(image.size)) identical += 1
  }
  check(`[${label}] every image downloads with the same SHA-256, type and length`, identical === stored.length,
    `${identical}/${stored.length}`)
}

// ---------------------------------------------------------------- the run

const stored = [] // { id, sha, size, type, patientId, createdBy, originalId }
let registration = null // { patientId, by, at, since }: the registry row this run inserted
let forward = null
let cleanedUp = false

/** Deletes what this run created (unless --keep): copies first, then originals. Safe to call twice. */
function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  forward?.child.kill()
  if (KEEP) {
    console.log(`\n--keep: ${stored.length} test image(s) and the run's registry entry are kept.`)
    return
  }
  if (!registration && stored.length === 0) return
  try {
    // After --recreate-pods, or when the run stopped while Postgres restarted, deleteRunImages waits for it first.
    const removed = deleteRunImages(registration, { ids: stored.map((s) => s.id), creators: [accounts.doctor.id, accounts.staff.id] })
    if (registration) {
      check('cleanup: the run\'s annotated copies, then its originals, and its own registry entry are deleted',
        removed.registryRemoved === 1 && removed.left === 0,
        `copies=${removed.copies}, originals=${removed.originals}, registry rows removed=${removed.registryRemoved}, images left=${removed.left}`)
    }
    console.log(`\nCleanup: ${removed.copies} annotated cop${removed.copies === 1 ? 'y' : 'ies'} and ${removed.originals} original(s) deleted`
      + `${registration ? ', the registry entry of this run removed' : ''}.`)
  } catch (error) {
    check('cleanup', false, error.message.split('\n')[0])
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.log(`\n${signal}: cleaning up before exit`)
    cleanup()
    process.exit(130)
  })
}

function checkStored(label) {
  for (const image of stored) {
    const row = sql(`SELECT octet_length(data) || '|' || encode(sha256(data), 'hex') || '|' || content_type || '|'
      || created_by || '|' || (patient_id = '${image.patientId}') || '|' || coalesce(original_id::text, 'none')
      FROM images.images WHERE id = '${image.id}';`)
    const expected = [String(image.size), image.sha, image.type, String(image.createdBy), 'true', image.originalId ?? 'none']
    const actual = row.split('|')
    const fields = ['length', 'sha256', 'content_type', 'created_by', 'patient_id', 'original_id']
    const differs = fields.filter((_, i) => actual[i] !== expected[i])
    const kind = image.originalId ? 'annotated copy' : image.type
    check(`[${label}] ${kind} ${image.id.slice(0, 8)}…: same length and SHA-256 in PostgreSQL, metadata kept`,
      row !== '' && differs.length === 0, row ? (differs.length ? `differs: ${differs.join(', ')}` : '') : 'row missing')
  }
}

try {
  heading('0. Preconditions')
  const pods = kubectl('get', 'pods', '-l', 'app=images', '-o',
    'jsonpath={range .items[?(@.status.containerStatuses[0].ready==true)]}{.metadata.name}{" "}{end}').split(/\s+/).filter(Boolean)
  check('Images pod is Ready', pods.length >= 1, `${pods.length} ready`)
  check('images schema provisioned, owned by images_svc',
    sql("SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'images';") === 'images_svc')
  check('migration V1 recorded', sql('SELECT string_agg(version::text, \',\') FROM images.schema_migrations;') === '1')

  // The run's own patient: an existing FHIR test patient that is not registered yet, registered for this run only.
  for (const who of ['doctor', 'staff']) {
    if (!ACCOUNT_ID.test(String(accounts[who]?.id))) throw new Error(`the ${who} account id from verify-platform.mjs is missing`)
  }
  registration = await registerRunPatient(accounts.doctor.id)
  const { patientId } = registration
  check('an unregistered FHIR test patient is registered for this run only (FHIR read with GET only)', true)

  heading('1. JWT from Identity, upload through Envoy (http://localhost)')
  const sessions = {}
  for (const who of ['doctor', 'staff', 'patient']) {
    const session = client(BASE)
    const r = await session.call('POST', '/api/auth/login', { email: accounts[who].email, password })
    check(`${accounts[who].role} logs in at Identity (JWT cookie)`, r.status === 200 && session.token, `status=${r.status}`)
    sessions[who] = session.token
  }

  const rowsBefore = imageCount()
  const pngFile = png(64, 48)
  let r = await upload(BASE, sessions.doctor, { file: pngFile, patientId })
  const pngOk = r.status === 201 && UUID.test(r.json?.id ?? '') && r.json.contentType === 'image/png'
    && r.json.size === pngFile.length && r.json.patientId === patientId && r.json.originalId === null
    && String(r.json.createdBy) === String(accounts.doctor.id) && !('data' in r.json)
  check('DOCTOR uploads a PNG -> 201, metadata only, creator = the DOCTOR', pngOk, `status=${r.status}`)
  if (pngOk) stored.push({ id: r.json.id, sha: sha256(pngFile), size: pngFile.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: null })

  for (const [name, file] of [['a baseline JPEG', JPEG], ['a progressive JPEG', PROGRESSIVE_JPEG]]) {
    r = await upload(BASE, sessions.staff, { file, patientId, filename: 'photo.jpg', type: 'image/jpeg' })
    const jpegOk = r.status === 201 && r.json?.contentType === 'image/jpeg' && r.json.size === file.length
      && String(r.json.createdBy) === String(accounts.staff.id)
    check(`STAFF uploads ${name} -> 201, creator = the STAFF account`, jpegOk, `status=${r.status}`)
    if (jpegOk) stored.push({ id: r.json.id, sha: sha256(file), size: file.length, type: 'image/jpeg', patientId, createdBy: accounts.staff.id, originalId: null })
  }

  const large = png(1024, 1000, true) // about 3 MB of random pixels
  r = await upload(BASE, sessions.doctor, { file: large, patientId })
  check('a ~3 MB PNG -> 201', r.status === 201, `status=${r.status} size=${large.length}`)
  if (r.status === 201) stored.push({ id: r.json.id, sha: sha256(large), size: large.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: null })

  heading('2. Authorization and validation through Envoy (nothing may be stored)')
  const countBefore = imageCount()
  const now = Math.floor(Date.now() / 1000)
  const doctorClaims = { iss: 'medicore', sub: String(accounts.doctor.id), typ: 'user', role: 'DOCTOR', email: accounts.doctor.email }
  const doctorToken = sessions.doctor ?? 'x.y.z'
  const cases = [
    ['no token -> 401', undefined, { file: png(8, 8), patientId }, 401],
    ['PATIENT -> 403', sessions.patient, { file: png(8, 8), patientId }, 403],
    ['service token -> 403', sign({ iss: 'medicore', sub: 'clinical', typ: 'service', role: 'SERVICE', iat: now, exp: now + 60 }), { file: png(8, 8), patientId }, 403],
    ['expired token -> 401', sign({ ...doctorClaims, iat: now - 7200, exp: now - 3600 }), { file: png(8, 8), patientId }, 401],
    ['forged token (signature changed) -> 401', doctorToken.slice(0, -3) + (doctorToken.endsWith('AAA') ? 'BBB' : 'AAA'), { file: png(8, 8), patientId }, 401],
    ['wrong issuer -> 401', sign({ ...doctorClaims, iss: 'elsewhere', iat: now, exp: now + 600 }), { file: png(8, 8), patientId }, 401],
    ['executable renamed .png -> 400 IMAGE_TYPE_UNSUPPORTED', sessions.doctor, { file: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]), patientId }, 400, 'IMAGE_TYPE_UNSUPPORTED'],
    ['corrupted PNG -> 400 IMAGE_INVALID', sessions.doctor, { file: pngFile.subarray(0, pngFile.length - 10), patientId }, 400, 'IMAGE_INVALID'],
    ['JPEG with zeroed compressed data -> 400 IMAGE_INVALID', sessions.doctor, { file: jpegWithZeroedScan(JPEG), patientId, filename: 'a.jpg', type: 'image/jpeg' }, 400, 'IMAGE_INVALID'],
    ['progressive JPEG with extra scan bytes (found by the decoder) -> 400 IMAGE_INVALID', sessions.doctor,
      { file: Buffer.concat([PROGRESSIVE_JPEG.subarray(0, -2), Buffer.alloc(32, 0x55), PROGRESSIVE_JPEG.subarray(-2)]), patientId, filename: 'a.jpg', type: 'image/jpeg' }, 400, 'IMAGE_INVALID'],
    ['11 MB -> 413 FILE_TOO_LARGE', sessions.doctor, { file: Buffer.concat([pngFile, Buffer.alloc(11 * 1024 * 1024)]), patientId }, 413, 'FILE_TOO_LARGE'],
    ['missing file -> 400 FILE_REQUIRED', sessions.doctor, { patientId }, 400, 'FILE_REQUIRED'],
    ['missing patientId -> 400 PATIENT_ID_REQUIRED', sessions.doctor, { file: png(8, 8) }, 400, 'PATIENT_ID_REQUIRED'],
    ['invalid patientId -> 400 PATIENT_ID_INVALID', sessions.doctor, { file: png(8, 8), patientId: '../etc' }, 400, 'PATIENT_ID_INVALID'],
    ['unknown patient -> 404 PATIENT_NOT_FOUND', sessions.doctor, { file: png(8, 8), patientId: 'nit868-no-such-patient' }, 404, 'PATIENT_NOT_FOUND'],
  ]
  for (const [name, token, form, status, code] of cases) {
    r = await upload(BASE, token, form)
    const apiError = r.json && r.json.status === status && typeof r.json.message === 'string'
    check(name, r.status === status && apiError && (code === undefined || r.json.code === code), `status=${r.status} code=${r.json?.code ?? '-'}`)
  }
  check('no rejected upload was stored', imageCount() === countBefore, `rows before=${countBefore} after=${imageCount()}`)
  check('rows added by this run = accepted uploads only', imageCount() - rowsBefore === stored.length)

  heading('3. Directly on the Service (port-forward to svc/images:3000)')
  forward = await portForward('svc/images', 3000)
  const direct = `http://127.0.0.1:${forward.port}`
  for (const path of ['/health/live', '/health/ready', '/health']) {
    const res = await fetch(direct + path)
    check(`GET ${path} -> 200 UP`, res.status === 200 && (await res.json()).status === 'UP')
  }
  const openapi = await fetch(`${direct}/openapi.json`)
  const paths = openapi.status === 200 ? (await openapi.json()).paths ?? {} : {}
  check('GET /openapi.json documents POST /api/images and POST /api/images/{id}/annotated',
    Boolean(paths['/api/images']?.post) && Boolean(paths['/api/images/{id}/annotated']?.post))
  const directPng = png(20, 20)
  r = await upload(direct, sessions.staff, { file: directPng, patientId })
  check('STAFF uploads directly on the Service -> 201', r.status === 201, `status=${r.status}`)
  if (r.status === 201) stored.push({ id: r.json.id, sha: sha256(directPng), size: directPng.length, type: 'image/png', patientId, createdBy: accounts.staff.id, originalId: null })
  const health = await fetch(`${BASE}/health/ready`)
  check('the health endpoints are not routed by the Ingress', !(await health.text()).includes('"UP"'))

  heading('4. Stored bytes in PostgreSQL')
  checkStored('after upload')

  heading('5. Listing and retrieval through Envoy (NIT-310)')
  const rowsBeforeReads = imageCount()
  await checkRetrieval(BASE, 'DOCTOR', sessions.doctor)
  const staffList = await get(BASE, `/api/images?patientId=${patientId}`, sessions.staff)
  check('STAFF lists the patient\'s images -> 200', staffList.status === 200 && staffList.json?.images?.length === stored.length,
    `status=${staffList.status}`)
  const sample = stored.find((image) => image.size > 1024 * 1024) ?? stored[0]
  const bytes = await get(BASE, `/api/images/${sample.id}`, sessions.staff)
  check(`STAFF downloads a ${(sample.size / 1048576).toFixed(1)} MB image (read in 1 MiB chunks) byte for byte`,
    bytes.status === 200 && sha256(bytes.body) === sample.sha, `status=${bytes.status}`)
  const h = (name) => bytes.headers.get(name)
  check('image response headers survive Envoy: no-store, nosniff, CSP sandbox, same-origin, inline',
    h('cache-control') === 'private, no-store' && h('x-content-type-options') === 'nosniff'
      && h('content-security-policy') === "default-src 'none'; sandbox" && h('cross-origin-resource-policy') === 'same-origin'
      && h('content-disposition') === 'inline' && !h('set-cookie'),
    `cache-control=${h('cache-control')}`)
  check('a listing is not cacheable either', staffList.headers.get('cache-control') === 'private, no-store')

  // PATIENT: only with the run's patient as the linked record (fhirPatientId in a test token signed with JWT_SECRET).
  const patientClaims = (extra) => ({ iss: 'medicore', sub: String(accounts.patient.id), typ: 'user', role: 'PATIENT',
    email: accounts.patient.email, iat: now, exp: now + 600, ...extra })
  const linked = sign(patientClaims({ fhirPatientId: patientId }))
  const elsewhere = sign(patientClaims({ fhirPatientId: 'nit310-another-patient' }))
  const unlinked = sign(patientClaims({}))
  const ownList = await get(BASE, `/api/images?patientId=${patientId}`, linked)
  check('PATIENT linked to the patient lists the images -> 200', ownList.status === 200 && ownList.json?.images?.length === stored.length,
    `status=${ownList.status}`)
  const ownBytes = await get(BASE, `/api/images/${stored[0].id}`, linked)
  check('PATIENT linked to the patient downloads an image byte for byte -> 200', ownBytes.status === 200 && sha256(ownBytes.body) === stored[0].sha,
    `status=${ownBytes.status}`)
  const serviceToken = sign({ iss: 'medicore', sub: 'clinical', typ: 'service', role: 'SERVICE', iat: now, exp: now + 60 })
  const readCases = [
    ['PATIENT linked to another patient: list -> 403', `/api/images?patientId=${patientId}`, elsewhere, 403],
    ['PATIENT linked to another patient: image by id (IDOR) -> 403', `/api/images/${stored[0].id}`, elsewhere, 403],
    ['PATIENT without a linked record: list -> 403', `/api/images?patientId=${patientId}`, unlinked, 403],
    ['PATIENT without a linked record: image -> 403', `/api/images/${stored[0].id}`, unlinked, 403],
    ['PATIENT session from Identity (not linked to the run\'s patient): list -> 403', `/api/images?patientId=${patientId}`, sessions.patient, 403],
    ['PATIENT session from Identity: image -> 403', `/api/images/${stored[0].id}`, sessions.patient, 403],
    ['no token: list -> 401', `/api/images?patientId=${patientId}`, undefined, 401],
    ['no token: image -> 401', `/api/images/${stored[0].id}`, undefined, 401],
    ['service token: image -> 403', `/api/images/${stored[0].id}`, serviceToken, 403],
    ['image id not a UUID -> 400 IMAGE_ID_INVALID', '/api/images/not-a-uuid', sessions.doctor, 400, 'IMAGE_ID_INVALID'],
    ['unknown image -> 404 IMAGE_NOT_FOUND', '/api/images/00000000-0000-4000-8000-000000000000', sessions.doctor, 404, 'IMAGE_NOT_FOUND'],
    ['invalid cursor -> 400 CURSOR_INVALID', `/api/images?patientId=${patientId}&cursor=not-a-cursor`, sessions.doctor, 400, 'CURSOR_INVALID'],
    ['limit 101 -> 400 LIMIT_INVALID', `/api/images?patientId=${patientId}&limit=101`, sessions.doctor, 400, 'LIMIT_INVALID'],
    ['missing patientId -> 400 PATIENT_ID_REQUIRED', '/api/images', sessions.doctor, 400, 'PATIENT_ID_REQUIRED'],
  ]
  for (const [name, path, token, status, code] of readCases) {
    const res = await get(BASE, path, token)
    const apiError = res.json && res.json.status === status && typeof res.json.message === 'string'
    check(name, res.status === status && apiError && (code === undefined || res.json.code === code) && !res.headers.get('content-type')?.startsWith('image/'),
      `status=${res.status} code=${res.json?.code ?? '-'}`)
  }
  const unknownPatient = await get(BASE, '/api/images?patientId=nit310-no-such-patient', sessions.doctor)
  check('DOCTOR asking for an unknown patient -> 200, empty list',
    unknownPatient.status === 200 && unknownPatient.json?.images?.length === 0 && unknownPatient.json.nextCursor === null,
    `status=${unknownPatient.status}`)
  const head = await fetch(`${BASE}/api/images/${stored[0].id}`, { method: 'HEAD', headers: { Cookie: `medicore_token=${sessions.doctor}` } })
  check('HEAD on an image is not offered -> 404', head.status === 404, `status=${head.status}`)
  check('reading changed nothing in the database', imageCount() === rowsBeforeReads)

  heading('6. Annotated copies through Envoy (NIT-348, POST /api/images/{id}/annotated)')
  const original = stored.find((image) => image.type === 'image/png' && image.createdBy === accounts.doctor.id)
  const originalRow = () => sql(`SELECT encode(sha256(data), 'hex') || '|' || octet_length(data) || '|' || content_type || '|'
    || created_by || '|' || created_at::text || '|' || coalesce(original_id::text, 'none') FROM images.images WHERE id = '${original.id}';`)
  const originalBefore = originalRow()
  const rowsBeforeCopies = imageCount()
  const copyFile = png(80, 60) // other dimensions than the original's 64 × 48: identical dimensions are not required
  const key = randomUUID()
  r = await annotate(BASE, sessions.doctor, original.id, { file: copyFile, key })
  const copyOk = r.status === 201 && UUID.test(r.json?.id ?? '') && r.json.id !== original.id && r.json.originalId === original.id
    && r.json.patientId === patientId && r.json.contentType === 'image/png' && r.json.size === copyFile.length
    && String(r.json.createdBy) === String(accounts.doctor.id) && !('data' in r.json)
  check('DOCTOR annotates an original -> 201, a new id, originalId = the original, patient inherited, creator = the DOCTOR',
    copyOk, `status=${r.status} code=${r.json?.code ?? '-'}`)
  const copy = copyOk ? { id: r.json.id, sha: sha256(copyFile), size: copyFile.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: original.id } : null
  if (copy) stored.push(copy)

  r = await annotate(BASE, sessions.doctor, original.id, { file: copyFile, key })
  check('the same submission again (same Idempotency-Key, same bytes) -> 200, the same copy, nothing new stored',
    r.status === 200 && r.json?.id === copy?.id && r.headers.get('idempotency-replayed') === 'true' && imageCount() === rowsBeforeCopies + 1,
    `status=${r.status}`)
  r = await annotate(BASE, sessions.doctor, original.id, { file: png(81, 60), key })
  check('the same Idempotency-Key with other bytes -> 409 IDEMPOTENCY_KEY_REUSED', r.status === 409 && r.json?.code === 'IDEMPOTENCY_KEY_REUSED',
    `status=${r.status} code=${r.json?.code ?? '-'}`)
  const secondFile = png(32, 24)
  r = await annotate(BASE, sessions.doctor, original.id, { file: secondFile })
  const secondOk = r.status === 201 && r.json?.originalId === original.id && r.json.id !== copy?.id
  check('a separate, intentional annotation of the same original (no key) -> 201, a second copy', secondOk, `status=${r.status}`)
  if (secondOk) stored.push({ id: r.json.id, sha: sha256(secondFile), size: secondFile.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: original.id })

  const rowsBeforeRejects = imageCount()
  const annotateCases = [
    ['no token -> 401', undefined, original.id, { file: png(8, 8) }, 401],
    ['expired DOCTOR token -> 401', sign({ ...doctorClaims, iat: now - 7200, exp: now - 3600 }), original.id, { file: png(8, 8) }, 401],
    ['STAFF -> 403', sessions.staff, original.id, { file: png(8, 8) }, 403],
    ['PATIENT session -> 403', sessions.patient, original.id, { file: png(8, 8) }, 403],
    ['PATIENT linked to the patient -> 403', linked, original.id, { file: png(8, 8) }, 403],
    ['service token -> 403', serviceToken, original.id, { file: png(8, 8) }, 403],
    ['image id not a UUID -> 400 IMAGE_ID_INVALID', sessions.doctor, 'not-a-uuid', { file: png(8, 8) }, 400, 'IMAGE_ID_INVALID'],
    ['unknown original -> 404 IMAGE_NOT_FOUND', sessions.doctor, '00000000-0000-4000-8000-000000000000', { file: png(8, 8) }, 404, 'IMAGE_NOT_FOUND'],
    ['annotating an annotated copy -> 409 IMAGE_ALREADY_ANNOTATED', sessions.doctor, copy?.id ?? original.id, { file: png(8, 8) }, 409, 'IMAGE_ALREADY_ANNOTATED'],
    ['a JPEG -> 400 IMAGE_TYPE_UNSUPPORTED (PNG only)', sessions.doctor, original.id, { file: JPEG, type: 'image/jpeg', filename: 'a.jpg' }, 400, 'IMAGE_TYPE_UNSUPPORTED'],
    ['an executable renamed .png -> 400 IMAGE_TYPE_UNSUPPORTED', sessions.doctor, original.id, { file: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]) }, 400, 'IMAGE_TYPE_UNSUPPORTED'],
    ['a corrupted PNG -> 400 IMAGE_INVALID', sessions.doctor, original.id, { file: copyFile.subarray(0, copyFile.length - 10) }, 400, 'IMAGE_INVALID'],
    ['a patientId field next to the file -> 400 MULTIPART_INVALID', sessions.doctor, original.id, { file: png(8, 8), extra: [['patientId', patientId]] }, 400, 'MULTIPART_INVALID'],
    ['no file -> 400 FILE_REQUIRED', sessions.doctor, original.id, {}, 400, 'FILE_REQUIRED'],
    ['11 MB -> 413 FILE_TOO_LARGE', sessions.doctor, original.id, { file: Buffer.concat([copyFile, Buffer.alloc(11 * 1024 * 1024)]) }, 413, 'FILE_TOO_LARGE'],
    ['an invalid Idempotency-Key -> 400 IDEMPOTENCY_KEY_INVALID', sessions.doctor, original.id, { file: png(8, 8), key: 'not-a-uuid' }, 400, 'IDEMPOTENCY_KEY_INVALID'],
  ]
  for (const [name, token, id, form, status, code] of annotateCases) {
    r = await annotate(BASE, token, id, form)
    const apiError = r.json && r.json.status === status && typeof r.json.message === 'string'
    check(`annotate: ${name}`, r.status === status && apiError && (code === undefined || r.json.code === code),
      `status=${r.status} code=${r.json?.code ?? '-'}`)
  }
  const json = await fetch(`${BASE}/api/images/${original.id}/annotated`, { method: 'POST',
    headers: { Cookie: `medicore_token=${sessions.doctor}`, 'Content-Type': 'application/json' }, body: '{}' })
  check('annotate: not multipart -> 415', json.status === 415, `status=${json.status}`)
  check('no rejected annotation was stored', imageCount() === rowsBeforeRejects, `rows before=${rowsBeforeRejects} after=${imageCount()}`)
  check('the original is unchanged in PostgreSQL (SHA-256, length, type, creator, time, original_id)',
    originalBefore !== '' && originalRow() === originalBefore)

  if (copy) {
    const asStaff = await get(BASE, `/api/images/${copy.id}`, sessions.staff)
    check('STAFF downloads the annotated copy byte for byte (a PNG of 80 × 60)', asStaff.status === 200
      && sha256(asStaff.body) === copy.sha && asStaff.headers.get('content-type') === 'image/png'
      && pngHeader(asStaff.body)?.width === 80 && pngHeader(asStaff.body)?.height === 60, `status=${asStaff.status}`)
    const asPatient = await get(BASE, `/api/images/${copy.id}`, linked)
    check('PATIENT linked to the patient downloads the annotated copy -> 200', asPatient.status === 200 && sha256(asPatient.body) === copy.sha,
      `status=${asPatient.status}`)
    const asOther = await get(BASE, `/api/images/${copy.id}`, elsewhere)
    check('PATIENT linked to another patient: annotated copy (IDOR) -> 403', asOther.status === 403, `status=${asOther.status}`)
  }
  checkStored('after annotation')
  await checkRetrieval(BASE, 'DOCTOR, with copies', sessions.doctor)
  const forOriginal = (await listAll(BASE, linked, patientId) ?? []).filter((image) => image.originalId === original.id)
  check('the PATIENT\'s listing shows both copies with originalId = the original', forOriginal.length === stored.filter((s) => s.originalId === original.id).length)

  heading('7. MediPortal through Envoy')
  const portal = await fetch(`${BASE}/`)
  const html = await portal.text()
  const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1]
  const bundle = script ? await (await fetch(`${BASE}${script}`)).text() : ''
  check('the deployed MediPortal bundle contains the image gallery (calls /api/images)',
    portal.status === 200 && bundle.includes('/api/images') && bundle.includes('Load more images'), `script=${script ? 'found' : 'missing'}`)
  check('the deployed MediPortal bundle contains the annotation editor (calls /annotated, "Save annotated copy")',
    bundle.includes('/annotated') && bundle.includes('Save annotated copy') && bundle.includes('Idempotency-Key'))

  const logs = kubectl('logs', 'deployment/images', '--tail=500')
  check('the Images log holds no token or cookie value',
    ![...Object.values(sessions), linked, elsewhere, unlinked].some((t) => t && logs.includes(t)) && !logs.includes('medicore_token='))

  if (RECREATE) {
    heading('8. Recreate the Images pod and postgres-0 (the disk is kept)')
    kubectl('delete', 'pod', '-l', 'app=images', '--wait=true')
    kubectl('delete', 'pod', 'postgres-0', '--wait=true')
    kubectl('rollout', 'status', 'statefulset/postgres', '--timeout=300s')
    kubectl('rollout', 'status', 'deployment/images', '--timeout=300s')
    // Readiness of the new Images pod includes a database ping; wait until it is Ready again.
    kubectl('wait', '--for=condition=Ready', 'pod', '-l', 'app=images', '--timeout=300s')
    check('Images and Postgres are Ready again', true)
    checkStored('after recreating the pods')
    check('the original is still unchanged after recreating the pods', originalRow() === originalBefore)
    const relogin = client(BASE)
    r = await relogin.call('POST', '/api/auth/login', { email: accounts.doctor.email, password })
    const afterPng = png(10, 10)
    const again = await upload(BASE, relogin.token, { file: afterPng, patientId })
    check('upload works again after the restart -> 201', again.status === 201, `status=${again.status}`)
    if (again.status === 201) stored.push({ id: again.json.id, sha: sha256(afterPng), size: afterPng.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: null })
    if (copy) {
      const replay = await annotate(BASE, relogin.token, original.id, { file: copyFile, key })
      check('the first submission repeated after the restart -> 200, the same copy (idempotency is stored, not in memory)',
        replay.status === 200 && replay.json?.id === copy.id, `status=${replay.status}`)
    }
    const afterCopy = png(12, 12)
    const annotatedAgain = await annotate(BASE, relogin.token, original.id, { file: afterCopy })
    check('annotation works again after the restart -> 201', annotatedAgain.status === 201, `status=${annotatedAgain.status}`)
    if (annotatedAgain.status === 201) stored.push({ id: annotatedAgain.json.id, sha: sha256(afterCopy), size: afterCopy.length, type: 'image/png', patientId, createdBy: accounts.doctor.id, originalId: original.id })
    checkStored('final')
    await checkRetrieval(BASE, 'after recreating the pods', relogin.token)
  }
} catch (error) {
  check('image verification ran', false, error.message.split('\n')[0])
} finally {
  cleanup()
}
finish()
