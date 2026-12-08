import { ApiError } from '../../services/apiClient.ts'
import type { Role } from '../auth/types.ts'
import { formatDateTime } from '../journalaccess/journalAccessText.ts'
import type { PatientImage, PatientImagePage } from './types.ts'

/** The largest image MediCore Images accepts (10 MiB). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

const ACCEPTED_TYPES = ['image/png', 'image/jpeg']
const ACCEPTED_EXTENSIONS = /\.(png|jpe?g)$/i
/** For <input type="file" accept>; only a hint to the browser, the server decides from the bytes. */
export const IMAGE_ACCEPT = 'image/png,image/jpeg,.png,.jpg,.jpeg'

/** What the browser knows about a chosen file. */
export interface ChosenFile {
  name: string
  type: string
  size: number
}

/**
 * A quick check before uploading, so an obviously wrong file is not sent: null if the file may be uploaded, otherwise
 * the message to show. MediCore Images checks the content itself; this only saves a pointless upload.
 */
export function checkImageFile(file: ChosenFile | null | undefined): string | null {
  if (!file) return 'Choose a PNG or JPEG image.'
  const typed = ACCEPTED_TYPES.includes(file.type.toLowerCase())
  if (!typed && !(file.type === '' && ACCEPTED_EXTENSIONS.test(file.name))) return 'Only PNG and JPEG images can be uploaded.'
  if (file.size === 0) return 'The file is empty.'
  if (file.size > MAX_IMAGE_BYTES) return 'The image is larger than 10 MB.'
  return null
}

const uploadMessages: Record<string, string> = {
  FILE_TOO_LARGE: 'The image is larger than 10 MB.',
  FILE_REQUIRED: 'Choose a PNG or JPEG image.',
  IMAGE_TYPE_UNSUPPORTED: 'Only PNG and JPEG images can be uploaded. The file content is of another type.',
  IMAGE_INVALID: 'The file is not a complete, valid PNG or JPEG image.',
  IMAGE_DIMENSIONS_TOO_LARGE: 'The image has too many pixels to be stored.',
  PATIENT_NOT_FOUND: 'The patient is not registered in MediCore.',
  PATIENT_ID_REQUIRED: 'The patient could not be identified.',
  PATIENT_ID_INVALID: 'The patient could not be identified.',
  UPLOADS_BUSY: 'Too many images are being uploaded right now. Try again in a moment.',
}

/** The message for a failed upload; never a raw server text. */
export function imageUploadError(error: unknown): string {
  if (error instanceof ApiError) {
    const known = error.code ? uploadMessages[error.code] : undefined
    if (known) return known
    if (error.status === 401) return 'Your session has expired. Please sign in again.'
    if (error.status === 403) return 'You do not have permission to upload images for this patient.'
    if (error.status === 413) return uploadMessages.FILE_TOO_LARGE
    if (error.status === 400 || error.status === 415) return 'The image could not be uploaded. Check the file and try again.'
  }
  return 'The upload could not be confirmed. Check the gallery before trying again.'
}

/** The message for a gallery that could not be loaded. */
export function imageListError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Your session has expired. Please sign in again.'
    if (error.status === 403) return 'You do not have permission to view these images.'
    if (error.status === 400) return 'The images could not be loaded for this patient.'
  }
  return 'The images could not be loaded. Try again later.'
}

/** A size for people: "512 B", "48 KB", "2.4 MB". */
export function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function imageTypeLabel(contentType: string): string {
  return contentType === 'image/png' ? 'PNG' : contentType === 'image/jpeg' ? 'JPEG' : 'Image'
}

/** The text alternative of an image: what it is and when it was uploaded (the content itself is not described). */
export function imageAlt(image: PatientImage): string {
  if (isAnnotatedCopy(image)) return `Annotated copy (${imageTypeLabel(image.contentType)}) saved ${formatDateTime(image.createdAt)}`
  return `${imageTypeLabel(image.contentType)} image uploaded ${formatDateTime(image.createdAt)}`
}

/** An annotated copy made with the editor (US-04.03); everything else is an uploaded original. */
export const isAnnotatedCopy = (image: PatientImage): boolean => image.originalId !== null

/** Only doctors annotate images (MediCore enforces this as well); STAFF and PATIENT only view them. */
export function canAnnotateImages(role: Role | undefined | null): boolean {
  return role === 'DOCTOR'
}

/** Only an uploaded original can be opened in the editor; annotated copies are not annotated again. */
export const canBeAnnotated = (image: PatientImage): boolean => !isAnnotatedCopy(image)

/** The message when the editor cannot open an image. */
export function imageEditorLoadError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Your session has expired. Please sign in again.'
    if (error.status === 403) return 'You do not have permission to open this image.'
    if (error.status === 404) return 'The image no longer exists.'
  }
  if (error instanceof DOMException && error.name === 'AbortError') return ''
  if (error instanceof Error && error.name === 'ImageDecodeError') {
    return 'This image could not be opened for editing in this browser. It may be too large for the browser to decode.'
  }
  return 'The image could not be loaded for editing. Try again later.'
}

/** A further page appended to the images already shown; an image already shown is not repeated. */
export function appendImagePage(shown: PatientImage[], page: PatientImagePage): PatientImage[] {
  const ids = new Set(shown.map((image) => image.id))
  return [...shown, ...page.images.filter((image) => !ids.has(image.id))]
}

/**
 * Uploads a checked file once: a second submit while one is running does nothing (guard), nothing is reported after
 * the form is gone (signal), and `confirmed` runs only after MediCore has stored the image. Returns the error message,
 * or null.
 */
export async function submitImage(file: (ChosenFile & Blob) | null | undefined, guard: { current: boolean }, signal: AbortSignal,
  deps: { send: (file: ChosenFile & Blob) => Promise<PatientImage>; confirmed: (image: PatientImage) => void }): Promise<string | null> {
  if (guard.current || signal.aborted) return null
  const problem = checkImageFile(file)
  if (problem || !file) return problem
  guard.current = true
  try {
    const image = await deps.send(file)
    if (!signal.aborted) deps.confirmed(image)
    return null
  } catch (error: unknown) {
    return signal.aborted ? null : imageUploadError(error)
  } finally {
    guard.current = false
  }
}
