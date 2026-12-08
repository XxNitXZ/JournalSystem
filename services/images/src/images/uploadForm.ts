// Reads the multipart form of POST /api/images (NIT-341) with hard limits, so a request can never make the service
// hold more than one image (maxImageBytes) in memory:
//
//   file      one file part, at most maxImageBytes (bigger: 413 FILE_TOO_LARGE, read no further)
//   patientId one text field
//
// Anything else (another field, a second file or patientId, an over-long field) is 400. The client's file name and
// declared MIME type are never used: the name is not stored, and the type is decided from the bytes later.
import type { FastifyRequest } from 'fastify'
import { HttpError } from '../errors.ts'

export interface UploadForm {
  patientId: string | undefined
  file: Buffer | undefined
}

/** @fastify/multipart limits for the upload form (busboy enforces them while streaming). */
export function uploadLimits(maxImageBytes: number) {
  return {
    fileSize: maxImageBytes,
    files: 1,
    fields: 1,
    parts: 2,
    fieldNameSize: 32,
    fieldSize: 128,
    headerPairs: 20,
  }
}

/**
 * Every failure while reading the form is the client's input: the file limit is 413, a request that isn't multipart
 * 415, everything else (limits on parts, malformed or truncated multipart data from busboy) 400.
 */
function inputError(failure: unknown): HttpError {
  if (failure instanceof HttpError) return failure
  const code = (failure as { code?: unknown } | null)?.code
  if (code === 'FST_REQ_FILE_TOO_LARGE') return new HttpError(413, 'FILE_TOO_LARGE')
  if (code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') return new HttpError(415)
  return new HttpError(400, 'MULTIPART_INVALID')
}

export async function readUploadForm(request: FastifyRequest): Promise<UploadForm> {
  try {
    return await readParts(request)
  } catch (failure) {
    throw inputError(failure)
  }
}

/**
 * The form of POST /api/images/{id}/annotated (NIT-348): exactly one file part named `file` and nothing else, under the
 * same limits as an upload. Any text field, `patientId` included, is 400 MULTIPART_INVALID: an annotated copy always
 * belongs to the patient of its original image, never to one the client names.
 */
export async function readAnnotationForm(request: FastifyRequest): Promise<Buffer | undefined> {
  try {
    return await readAnnotationParts(request)
  } catch (failure) {
    throw inputError(failure)
  }
}

async function readAnnotationParts(request: FastifyRequest): Promise<Buffer | undefined> {
  let file: Buffer | undefined
  for await (const part of request.parts()) {
    if (part.type !== 'file') throw new HttpError(400, 'MULTIPART_INVALID')
    if (part.fieldname !== 'file' || file !== undefined) {
      part.file.resume()
      throw new HttpError(400, 'MULTIPART_INVALID')
    }
    // Throws RequestFileTooLargeError (-> 413) as soon as the limit is passed.
    file = await part.toBuffer()
  }
  return file
}

async function readParts(request: FastifyRequest): Promise<UploadForm> {
  let patientId: string | undefined
  let file: Buffer | undefined
  let sawPatientId = false
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      if (part.fieldname !== 'file' || file !== undefined) {
        part.file.resume()
        throw new HttpError(400, 'MULTIPART_INVALID')
      }
      // Throws RequestFileTooLargeError (-> 413) as soon as the limit is passed.
      file = await part.toBuffer()
    } else {
      if (part.fieldname !== 'patientId' || sawPatientId) throw new HttpError(400, 'MULTIPART_INVALID')
      sawPatientId = true
      if (part.valueTruncated || typeof part.value !== 'string') throw new HttpError(400, 'PATIENT_ID_INVALID')
      patientId = part.value
    }
  }
  return { patientId, file }
}
