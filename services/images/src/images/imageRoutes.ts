// The Images API.
//
// POST /api/images (NIT-341, NIT-342): a DOCTOR or STAFF account uploads a PNG or JPEG for a patient.
// POST /api/images/{id}/annotated (NIT-348): a DOCTOR stores an annotated copy of an original image (see below).
// GET /api/images?patientId= (NIT-344): one page of a patient's images, metadata only, newest first.
// GET /api/images/{id} (NIT-344): the bytes of one image.
//
// Reading is allowed by imageAccess.ts: DOCTOR and STAFF see every patient, a PATIENT only their linked record. The
// reads never call Clinical: an unknown patient simply has no images (an empty list), and what the database holds was
// checked against Clinical when it was uploaded.
//
// The order of the upload checks, cheapest and safest first; nothing is stored unless every one passes:
//   1. onRequest hook: signed in (401) as DOCTOR or STAFF (403), before any of the body is read;
//   2. multipart form within its limits (400, 413);
//   3. patientId in the FHIR logical id format (400) and a file present (400);
//   4. the bytes are a complete PNG or JPEG (400);
//   5. Clinical C6: the patient is registered in MediCore and exists in FHIR (404; 503/502 if Clinical can't say);
//   6. one INSERT with a server-generated UUID (503/500 if the database fails), then 201 with the metadata only.
//
// POST /api/images/{id}/annotated (NIT-348): a DOCTOR stores a flattened PNG as an annotated copy of an original image.
// The original is only read; the copy is a new row with its own id, the original's patient and original_id = {id}.
// Order of the checks, cheapest first; nothing is stored unless every one passes:
//   1. onRequest hook: signed in (401) as DOCTOR (403; STAFF, PATIENT and service tokens), before the body is read;
//   2. {id} is a UUID (400 IMAGE_ID_INVALID); an Idempotency-Key header, if sent, is a UUID (400 IDEMPOTENCY_KEY_INVALID);
//   3. multipart (415); the original exists (404 IMAGE_NOT_FOUND) and is not a copy itself (409 IMAGE_ALREADY_ANNOTATED);
//      these database reads come before the body is read and decoded, the expensive part;
//   4. an upload slot (503 UPLOADS_BUSY, shared with uploads); exactly one file part `file` (400, 413);
//   5. the bytes are a complete PNG (400 IMAGE_INVALID, IMAGE_DIMENSIONS_TOO_LARGE; a JPEG or anything else is
//      IMAGE_TYPE_UNSUPPORTED);
//   6. Clinical C6 for the original's patient (404 PATIENT_NOT_FOUND; 503/502);
//   7. one atomic INSERT ... SELECT (imageRepository.ts), then 201 with the metadata.
// Retries: with an Idempotency-Key the copy's id is derived from (DOCTOR, original, key), so sending the same submission
// again (e.g. after a lost answer) stores nothing new and answers 200 with the first copy's metadata; the same key with
// other bytes is 409 IDEMPOTENCY_KEY_REUSED. A new key (a new save in MediPortal) is a new copy: a doctor may annotate
// one original as often as needed. Without the header every request is a new copy.
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireUser, signedInUser } from '../auth/authenticate.ts'
import type { TokenVerifier } from '../auth/keycloak.ts'
import type { PatientDirectory } from '../clinical/clinicalClient.ts'
import { HttpError } from '../errors.ts'
import { DownloadSlots, ImageStream } from './downloads.ts'
import { ANNOTATING_ROLES, mayViewAnyImages, mayViewPatientImages } from './imageAccess.ts'
import { inspectImage } from './imageFormat.ts'
import type { ImageMetadata, ImageRepository } from './imageRepository.ts'
import { decodeCursor, encodeCursor, UUID } from './listCursor.ts'
import { readAnnotationForm, readUploadForm } from './uploadForm.ts'

/** The FHIR logical id format used everywhere in MediCore (PatientAccessService, ClinicalInternalController). */
export const PATIENT_ID = /^[A-Za-z0-9.-]{1,64}$/

/** Page size of GET /api/images: DEFAULT_PAGE_SIZE unless `limit` asks for 1 to MAX_PAGE_SIZE. */
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

export interface ImageRoutesOptions {
  verifyToken: TokenVerifier
  maxConcurrentUploads: number
  maxConcurrentDownloads: number
  images: ImageRepository
  patients: PatientDirectory
  newId?: () => string
  /** For tests: smaller chunks, a shorter download time limit. */
  downloadChunkBytes?: number
  downloadTimeoutMs?: number
}

/** The metadata of an image as the API returns it (201 of an upload, the items of a listing); never the bytes. */
export interface ImageResponse {
  id: string
  patientId: string
  originalId: string | null
  contentType: string
  size: number
  createdBy: number | string
  createdAt: string
}

export interface ImageListResponse {
  images: ImageResponse[]
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null
}

function toResponse(image: ImageMetadata): ImageResponse {
  const creator = Number(image.createdBy)
  return {
    id: image.id,
    patientId: image.patientId,
    originalId: image.originalId,
    contentType: image.contentType,
    size: image.size,
    // A JSON number, like the account ids of the Java services (identity.users.id).
    createdBy: Number.isSafeInteger(creator) ? creator : image.createdBy,
    createdAt: image.createdAt.toISOString(),
  }
}

/** One value of a query parameter; a parameter given twice is invalid. */
function queryValue(query: unknown, name: string, code: string): string | undefined {
  const value = (query as Record<string, unknown>)[name]
  if (value === undefined || typeof value === 'string') return value
  throw new HttpError(400, code)
}

/**
 * The id of the annotated copy that one submission creates: derived from the DOCTOR, the original and the client's
 * Idempotency-Key, so a repeated submission maps to the same row. SHA-256, shaped as an RFC 9562 version 8 UUID. Another
 * account or original never gets the same id; a client cannot pick an id of an existing image (it would need a SHA-256
 * preimage).
 */
export function annotationId(accountId: string, originalId: string, key: string): string {
  const hash = createHash('sha256')
    .update(`medicore-images/annotation/v1\n${accountId}\n${originalId.toLowerCase()}\n${key.toLowerCase()}`)
    .digest()
  hash[6] = (hash[6]! & 0x0f) | 0x80
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The Idempotency-Key header: absent, or one UUID (a header sent twice arrives joined and is invalid). */
function idempotencyKey(request: FastifyRequest): string | null {
  const value = request.headers['idempotency-key']
  if (value === undefined) return null
  if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError(400, 'IDEMPOTENCY_KEY_INVALID')
  return value.toLowerCase()
}

function pageSize(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PAGE_SIZE
  if (!/^\d{1,3}$/.test(raw)) throw new HttpError(400, 'LIMIT_INVALID')
  const limit = Number(raw)
  if (limit < 1 || limit > MAX_PAGE_SIZE) throw new HttpError(400, 'LIMIT_INVALID')
  return limit
}

/**
 * Headers of an image download. The stored type is one of two image types (checked on upload) and nosniff stops a
 * browser from guessing another one; the CSP sandbox keeps the response from running anything even if it is opened
 * directly; CORP keeps other sites from embedding it; nothing may be cached, by the browser or anything in between.
 */
function imageHeaders(reply: FastifyReply, image: ImageMetadata): void {
  reply
    .header('content-type', image.contentType)
    .header('content-length', String(image.size))
    .header('content-disposition', 'inline')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('cross-origin-resource-policy', 'same-origin')
    .header('referrer-policy', 'no-referrer')
}

export function imageRoutes(app: FastifyInstance, options: ImageRoutesOptions): void {
  const newId = options.newId ?? randomUUID
  let uploadsInProgress = 0
  const downloads = new DownloadSlots(options.maxConcurrentDownloads)
  const readers = requireUser(options.verifyToken, ['PATIENT', 'DOCTOR', 'STAFF'])

  app.get('/api/images', { onRequest: readers, exposeHeadRoute: false }, async (request) => {
    const user = signedInUser(request)
    const patientId = queryValue(request.query, 'patientId', 'PATIENT_ID_INVALID')
    if (patientId === undefined || patientId === '') throw new HttpError(400, 'PATIENT_ID_REQUIRED')
    if (!PATIENT_ID.test(patientId)) throw new HttpError(400, 'PATIENT_ID_INVALID')
    const limit = pageSize(queryValue(request.query, 'limit', 'LIMIT_INVALID'))
    const cursor = queryValue(request.query, 'cursor', 'CURSOR_INVALID')
    const after = cursor === undefined ? null : decodeCursor(cursor)
    if (cursor !== undefined && after === null) throw new HttpError(400, 'CURSOR_INVALID')
    if (!mayViewPatientImages(user, patientId)) throw new HttpError(403)
    const page = await options.images.listByPatient(patientId, limit, after)
    const body: ImageListResponse = {
      images: page.images.map(toResponse),
      nextCursor: page.next === null ? null : encodeCursor(page.next),
    }
    return body
  })

  app.get('/api/images/:id', { onRequest: readers, exposeHeadRoute: false }, async (request, reply) => {
    const user = signedInUser(request)
    const { id } = request.params as { id: string }
    if (!UUID.test(id)) throw new HttpError(400, 'IMAGE_ID_INVALID')
    // Before the database: a PATIENT without a linked record may not see any image.
    if (!mayViewAnyImages(user)) throw new HttpError(403)
    const image = await options.images.findMetadata(id.toLowerCase())
    if (image === null) throw new HttpError(404, 'IMAGE_NOT_FOUND')
    if (!mayViewPatientImages(user, image.patientId)) throw new HttpError(403)
    const release = await downloads.acquire()
    try {
      const stream = new ImageStream({
        images: options.images,
        id: image.id,
        size: image.size,
        release,
        ...(options.downloadChunkBytes === undefined ? {} : { chunkBytes: options.downloadChunkBytes }),
        ...(options.downloadTimeoutMs === undefined ? {} : { timeoutMs: options.downloadTimeoutMs }),
      })
      imageHeaders(reply, image)
      request.log.info({ imageId: image.id, size: image.size }, 'image sent')
      return reply.send(stream)
    } catch (failure) {
      release()
      throw failure
    }
  })

  /** Runs `work` in one of the upload slots (uploads and annotations): each may hold one image of up to 10 MiB. */
  async function inUploadSlot<T>(work: () => Promise<T>): Promise<T> {
    if (uploadsInProgress >= options.maxConcurrentUploads) throw new HttpError(503, 'UPLOADS_BUSY')
    uploadsInProgress += 1
    try {
      return await work()
    } finally {
      uploadsInProgress -= 1
    }
  }

  app.post('/api/images/:id/annotated', { onRequest: requireUser(options.verifyToken, ANNOTATING_ROLES) }, async (request, reply) => {
    const user = signedInUser(request)
    const { id } = request.params as { id: string }
    if (!UUID.test(id)) throw new HttpError(400, 'IMAGE_ID_INVALID')
    const originalId = id.toLowerCase()
    const key = idempotencyKey(request)
    if (!request.isMultipart()) throw new HttpError(415)
    const original = await options.images.findMetadata(originalId)
    if (original === null) throw new HttpError(404, 'IMAGE_NOT_FOUND')
    if (original.originalId !== null) throw new HttpError(409, 'IMAGE_ALREADY_ANNOTATED')
    return inUploadSlot(async () => {
      const file = await readAnnotationForm(request)
      if (file === undefined) throw new HttpError(400, 'FILE_REQUIRED')
      if (file.length === 0) throw new HttpError(400, 'IMAGE_INVALID')
      const image = await inspectImage(file)
      if (image.contentType !== 'image/png') throw new HttpError(400, 'IMAGE_TYPE_UNSUPPORTED')
      if (!(await options.patients.patientExists(original.patientId))) throw new HttpError(404, 'PATIENT_NOT_FOUND')
      const result = await options.images.insertAnnotation({
        id: key === null ? newId() : annotationId(user.accountId, originalId, key),
        originalId,
        data: file,
        createdBy: user.accountId,
      })
      switch (result.kind) {
        case 'created':
          request.log.info({ imageId: result.image.id, originalId, size: result.image.size }, 'annotated image stored')
          return reply.code(201).send(toResponse(result.image))
        case 'replayed':
          request.log.info({ imageId: result.image.id, originalId }, 'annotated image already stored (repeated submission)')
          return reply.code(200).header('idempotency-replayed', 'true').send(toResponse(result.image))
        case 'original-missing': throw new HttpError(404, 'IMAGE_NOT_FOUND')
        case 'original-annotated': throw new HttpError(409, 'IMAGE_ALREADY_ANNOTATED')
        case 'id-taken': throw new HttpError(409, 'IDEMPOTENCY_KEY_REUSED')
      }
    })
  })

  app.post('/api/images', { onRequest: requireUser(options.verifyToken, ['DOCTOR', 'STAFF']) }, async (request, reply) => {
    const user = signedInUser(request)
    if (!request.isMultipart()) throw new HttpError(415)
    // Bounds memory: each upload in progress may hold one image.
    return inUploadSlot(async () => {
      const form = await readUploadForm(request)
      if (form.patientId === undefined || form.patientId === '') throw new HttpError(400, 'PATIENT_ID_REQUIRED')
      if (!PATIENT_ID.test(form.patientId)) throw new HttpError(400, 'PATIENT_ID_INVALID')
      if (form.file === undefined) throw new HttpError(400, 'FILE_REQUIRED')
      if (form.file.length === 0) throw new HttpError(400, 'IMAGE_INVALID')
      const image = await inspectImage(form.file)
      if (!(await options.patients.patientExists(form.patientId))) throw new HttpError(404, 'PATIENT_NOT_FOUND')
      const stored = await options.images.insert({
        id: newId(),
        patientId: form.patientId,
        originalId: null,
        contentType: image.contentType,
        data: form.file,
        createdBy: user.accountId,
      })
      request.log.info({ imageId: stored.id, size: stored.size, contentType: stored.contentType }, 'image stored')
      return reply.code(201).send(toResponse(stored))
    })
  })
}
