import { apiGet, apiGetBlob, apiPostForm, type ApiRequestOptions } from '../../services/apiClient.ts'
import type { PatientImage, PatientImagePage } from './types.ts'

/**
 * One page of a patient's images (metadata only), newest first. The same endpoint serves every role: MediCore Images
 * lets DOCTOR and STAFF read any patient and a PATIENT only the record linked to their account.
 */
export function listPatientImages(patientId: string, options: ApiRequestOptions & { cursor?: string } = {}): Promise<PatientImagePage> {
  const query = new URLSearchParams({ patientId })
  if (options.cursor) query.set('cursor', options.cursor)
  return apiGet(`/api/images?${query.toString()}`, { signal: options.signal })
}

/** Uploads a PNG or JPEG for a patient (DOCTOR, STAFF); multipart with exactly the fields MediCore expects. */
export function uploadImage(patientId: string, file: Blob, fileName: string, options?: ApiRequestOptions): Promise<PatientImage> {
  const form = new FormData()
  form.append('patientId', patientId)
  form.append('file', file, fileName)
  return apiPostForm('/api/images', form, options)
}

/**
 * Stores a flattened PNG as an annotated copy of an original image (DOCTOR only, US-04.03). The form holds only the
 * file: MediCore takes the patient from the original. `idempotencyKey` identifies this submission; sending it again
 * with the same key and bytes stores nothing new (MediCore answers 200 with the first copy).
 */
export function saveAnnotatedImage(originalId: string, png: Blob, idempotencyKey: string, options: ApiRequestOptions = {}): Promise<PatientImage> {
  const form = new FormData()
  form.append('file', png, 'annotated.png')
  return apiPostForm(`/api/images/${encodeURIComponent(originalId)}/annotated`, form,
    { ...options, headers: { ...options.headers, 'Idempotency-Key': idempotencyKey } })
}

/** The bytes of an image, for the editor (same origin, so the session cookie is sent and the canvas stays usable). */
export function fetchImageBytes(id: string, options: ApiRequestOptions = {}): Promise<Blob> {
  return apiGetBlob(imageUrl(id), options)
}

/**
 * The address of an image's bytes, for <img src>. Same origin, so the browser sends the session cookie; MediCore
 * checks access on every request and answers with Cache-Control: private, no-store.
 */
export function imageUrl(id: string): string {
  return `/api/images/${encodeURIComponent(id)}`
}
