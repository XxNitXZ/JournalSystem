// Shared by verify-images.mjs, verify-search.mjs and MediPortal's browser tests (MediPortal/tests/browser/): the
// cluster helpers, synthetic PNGs, test tokens and the run's own test patient, with a cleanup that deletes what one run
// created and nothing else.
//
// The test patient: an existing KTH FHIR test patient that is neither in the cluster's registry nor linked to an
// account, registered for the run only (directly in PostgreSQL). FHIR is only READ: `GET Patient?_count=50&_elements=id`
// here, and with fhirGet the GETs verify-search.mjs and the browser tests need (never printed). Nothing is ever written
// to FHIR.
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { CONTEXT, NAMESPACE } from './common.mjs'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const FHIR_ID = /^[A-Za-z0-9.-]{1,64}$/
export const ACCOUNT_ID = /^\d{1,19}$/
export const TIMESTAMP = /^[0-9 :.+-]{19,40}$/

// ---------------------------------------------------------------- cluster

export const kubectl = (...args) => execFileSync('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// SQL as the database owner in postgres-0. Callers put values into a statement only after a strict format check.
export const sql = (statement) => execFileSync('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'exec', '-i', 'postgres-0',
  '-c', 'postgres', '--', 'psql', '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'medinexus', '-d', 'medinexus_db'],
{ input: statement, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()

export const imageCount = () => Number(sql('SELECT count(*) FROM images.images;'))

const quoted = (ids) => ids.map((id) => `'${id}'`).join(',')

// ---------------------------------------------------------------- synthetic images

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/**
 * An RGB PNG. Without noise a gradient: red = x mod 256, green = y mod 256, blue = 0x80 everywhere, so no pixel of the
 * picture has a blue value below 0x80. `noise` makes every channel random, so the file is about as large as the raw data.
 */
export function png(width, height, noise = false) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  const row = 1 + width * 3
  const raw = Buffer.alloc(height * row)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * row + 1 + x * 3
    raw[at] = noise ? Math.random() * 256 : x; raw[at + 1] = noise ? Math.random() * 256 : y
    raw[at + 2] = noise ? Math.random() * 256 : 0x80
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** Width, height and color type from a PNG's IHDR; null if the bytes are not a PNG. */
export function pngHeader(bytes) {
  if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25] }
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// ---------------------------------------------------------------- tokens and HTTP

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
/** A test token signed with the cluster's JWT_SECRET (never printed). */
export function signer(secret) {
  return (claims) => {
    const h = b64({ alg: 'HS256' }), p = b64(claims)
    return `${h}.${p}.${createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${h}.${p}`).digest('base64url')}`
  }
}

const parse = (text) => { try { return JSON.parse(text) } catch { return null } }

/** The access token of `user`: a token, or a signed-in client of common.mjs, whose token is renewed in time. */
const tokenOf = (user) => (typeof user === 'string' ? user : user?.fresh())

/** POST multipart/form-data as `user`. `fields` is a list of [name, value, filename?]. */
export async function postForm(base, path, user, fields, headers = {}) {
  const form = new FormData()
  for (const [name, value, filename] of fields) {
    if (filename === undefined) form.append(name, value)
    else form.append(name, value, filename)
  }
  const h = { Accept: 'application/json', ...headers }
  const token = await tokenOf(user)
  if (token) h.Authorization = `Bearer ${token}`
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: h, body: form, redirect: 'manual' })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: parse(text) }
}

export async function upload(base, token, { file, patientId, filename = 'scan.png', type = 'image/png', headers = {} }) {
  const fields = []
  if (patientId !== undefined) fields.push(['patientId', patientId])
  if (file !== undefined) fields.push(['file', new Blob([file], { type }), filename])
  return postForm(base, '/api/images', token, fields, headers)
}

/** POST /api/images/{id}/annotated (NIT-348) with only the `file` part unless `extra` adds more. */
export async function annotate(base, token, originalId, { file, type = 'image/png', filename = 'annotated.png', key, extra = [] }) {
  const fields = [...extra]
  if (file !== undefined) fields.push(['file', new Blob([file], { type }), filename])
  const headers = key ? { 'Idempotency-Key': key } : {}
  return postForm(base, `/api/images/${encodeURIComponent(originalId)}/annotated`, token, fields, headers)
}

/** A GET as `user`; the body as bytes, and as JSON when it is JSON. */
export async function get(base, path, user) {
  const token = await tokenOf(user)
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const res = await fetch(`${base}${path}`, { headers, redirect: 'manual' })
  const body = Buffer.from(await res.arrayBuffer())
  const json = (res.headers.get('content-type') ?? '').startsWith('application/json') ? parse(body.toString('utf8')) : null
  return { status: res.status, headers: res.headers, body, json }
}

/** Every image of a patient, page by page (`limit` per page); null if a page failed. */
export async function listAll(base, token, patientId, limit = 100) {
  const images = []
  let cursor = null
  for (let pages = 0; pages < 100; pages++) {
    const query = new URLSearchParams({ patientId, limit: String(limit) })
    if (cursor) query.set('cursor', cursor)
    const r = await get(base, `/api/images?${query}`, token)
    if (r.status !== 200 || !Array.isArray(r.json?.images)) return null
    images.push(...r.json.images)
    cursor = r.json.nextCursor
    if (cursor === null) return images
  }
  return null
}

// ---------------------------------------------------------------- the run's test patient

/** The FHIR server the cluster uses (FHIR_BASE_URL of Clinical's ConfigMap), without a trailing slash. */
export function fhirBaseUrl() {
  const configName = kubectl('get', 'deployment/clinical', '-o', 'jsonpath={.spec.template.spec.containers[0].envFrom[0].configMapRef.name}')
  return kubectl('get', `configmap/${configName}`, '-o', 'jsonpath={.data.FHIR_BASE_URL}').replace(/\/+$/, '')
}

/** A read-only FHIR request (GET only; nothing is ever written to FHIR). `path` is relative, e.g. `Patient/123`. */
export async function fhirGet(path, base = fhirBaseUrl()) {
  const res = await fetch(`${base}/${path}`, { method: 'GET', headers: { Accept: 'application/fhir+json' },
    signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`FHIR GET answered ${res.status}`)
  return res.json()
}

/** The given FHIR patient ids that are already registered in the cluster or linked to an account. */
export function takenPatientIds(ids) {
  const valid = ids.filter((id) => FHIR_ID.test(id ?? ''))
  if (valid.length === 0) return new Set()
  return new Set(sql(`SELECT fhir_patient_id FROM clinical.registered_patients WHERE fhir_patient_id IN (${quoted(valid)})
    UNION SELECT fhir_patient_id FROM identity.users WHERE fhir_patient_id IN (${quoted(valid)});`).split('\n').filter(Boolean))
}

/** The id of an existing KTH FHIR test patient that is not registered and not linked to an account (GET only). */
export async function freeFhirPatient() {
  const bundle = await fhirGet('Patient?_count=50&_elements=id')
  const ids = [...new Set((bundle?.entry ?? []).map((e) => e?.resource?.id).filter((id) => FHIR_ID.test(id ?? '')))]
  if (ids.length === 0) throw new Error('no patient id could be read from the FHIR server (read-only GET)')
  const taken = takenPatientIds(ids)
  const free = ids.find((id) => !taken.has(id))
  if (!free) throw new Error('every FHIR test patient read is already registered or linked; none is free for an isolated run')
  return free
}

/**
 * Registers a free FHIR test patient for this run (registered_by = `accountId`): `patientId` if given (it must be
 * free), otherwise freeFhirPatient(). Returns the registry row's identity and the database time before it, from which
 * on the run's images are counted.
 */
export async function registerRunPatient(accountId, patientId = null) {
  if (!ACCOUNT_ID.test(String(accountId))) throw new Error('the registering account id is missing')
  if (patientId !== null && (!FHIR_ID.test(patientId) || takenPatientIds([patientId]).size > 0)) {
    throw new Error('the chosen test patient is not a free FHIR patient id')
  }
  patientId ??= await freeFhirPatient()
  const since = sql('SELECT clock_timestamp()::text;')
  if (!TIMESTAMP.test(since)) throw new Error('unexpected database time format')
  const at = sql(`INSERT INTO clinical.registered_patients (fhir_patient_id, registered_by, registered_at)
    VALUES ('${patientId}', ${accountId}, clock_timestamp())
    ON CONFLICT (fhir_patient_id) DO NOTHING RETURNING registered_at::text;`)
  if (!TIMESTAMP.test(at)) throw new Error('the test patient was registered by someone else meanwhile; nothing changed')
  return { patientId, by: accountId, at, since }
}

/**
 * Deletes the run's images and its registry row. Annotated copies go first, then the originals (images.original_id is
 * ON DELETE RESTRICT, so an original with a copy left can never be deleted by accident). Deleted: the given ids, and
 * every image of the run's patient created by one of `creators` since the run started (also uploads whose answer
 * the run could not read). The registry row only if it is still the one the run inserted.
 * Returns { copies, originals, registryRemoved, left }.
 */
export function deleteRunImages(registration, { ids = [], creators = [] }) {
  kubectl('wait', '--for=condition=Ready', 'pod/postgres-0', '--timeout=180s')
  const known = ids.filter((id) => UUID.test(id))
  const accounts = creators.map(String).filter((id) => ACCOUNT_ID.test(id))
  const scope = [known.length ? `id IN (${quoted(known)})` : null,
    registration && accounts.length ? `(patient_id = '${registration.patientId}' AND created_by IN (${accounts.join(',')})
      AND created_at >= '${registration.since}'::timestamptz)` : null].filter(Boolean)
  const result = { copies: 0, originals: 0, registryRemoved: null, left: null }
  if (scope.length) {
    const where = scope.join(' OR ')
    result.copies = Number(sql(`WITH d AS (DELETE FROM images.images WHERE original_id IS NOT NULL AND (${where})
      RETURNING 1) SELECT count(*) FROM d;`))
    result.originals = Number(sql(`WITH d AS (DELETE FROM images.images WHERE original_id IS NULL AND (${where})
      RETURNING 1) SELECT count(*) FROM d;`))
  }
  if (registration) {
    result.left = Number(sql(`SELECT count(*) FROM images.images WHERE patient_id = '${registration.patientId}'
      AND created_at >= '${registration.since}'::timestamptz;`))
    result.registryRemoved = Number(sql(`WITH d AS (DELETE FROM clinical.registered_patients
      WHERE fhir_patient_id = '${registration.patientId}' AND registered_by = ${registration.by}
      AND registered_at = '${registration.at}'::timestamptz RETURNING 1) SELECT count(*) FROM d;`))
  }
  return result
}
