// Saving an annotated image (US-04.03, NIT-347/NIT-348): export, check the size, upload once. Pure orchestration with
// the export and the upload passed in, so every path is tested in Node.
//
// - A second Save while one is running does nothing (guard).
// - The PNG is exported at the resolution asked for (1 = the original). If it is larger than MediCore stores (10 MiB),
//   or the browser cannot create the image at that size, NOTHING is uploaded: the caller is told, with a proposed
//   lower resolution the user has to confirm. The final PNG's size is always checked before it is sent.
// - Every submission has its own Idempotency-Key. When the answer is lost or MediCore was briefly unavailable, Save
//   again sends exactly the same PNG with the same key, so MediCore stores it at most once. A change to the
//   annotations, or another resolution, is a new submission with a new key.
import type { PatientImage } from '../types.ts'
import { ApiError } from '../../../services/apiClient.ts'
import type { Annotation, Reduction, Size } from './annotationModel.ts'
import { MAX_EXPORT_BYTES, proposeReduction, scaledSize } from './annotationModel.ts'
import { ExportError } from './annotationRenderer.ts'

export type SaveOutcome =
  | { kind: 'saved'; image: PatientImage }
  /** Not uploaded: too large for MediCore (`bytes`) or for the browser's canvas; `reduction` is the proposal. */
  | { kind: 'needs-reduction'; reason: 'bytes' | 'canvas'; bytes: number | null; tried: Size; reduction: Reduction | null }
  | { kind: 'failed'; message: string; canRetry: boolean }
  /** A save was already running, or the editor was closed meanwhile. */
  | { kind: 'ignored' }

export interface SaveDependencies {
  exportPng(annotations: readonly Annotation[], factor: number): Promise<Blob>
  upload(png: Blob, idempotencyKey: string, signal: AbortSignal): Promise<PatientImage>
  newKey(): string
}

interface Submission {
  revision: number
  factor: number
  key: string
  png: Blob
}

const saveMessages: Record<string, string> = {
  IMAGE_ALREADY_ANNOTATED: 'This image is already an annotated copy. Annotate the original image instead.',
  IMAGE_NOT_FOUND: 'The original image no longer exists.',
  PATIENT_NOT_FOUND: 'The patient is no longer registered in MediCore, so the annotated image cannot be saved.',
  FILE_TOO_LARGE: 'The annotated image is larger than 10 MB.',
  IMAGE_DIMENSIONS_TOO_LARGE: 'The annotated image has too many pixels to be stored. Save it at a lower resolution.',
  IMAGE_INVALID: 'The annotated image was not created correctly. Try saving again.',
  IMAGE_TYPE_UNSUPPORTED: 'The annotated image was not created correctly. Try saving again.',
  IDEMPOTENCY_KEY_REUSED: 'This save was already sent with other content. Check the gallery before saving again.',
  UPLOADS_BUSY: 'Too many images are being saved right now. Try again in a moment.',
}

/** The message for a failed save; never a raw server text. */
export function annotationSaveError(error: unknown): string {
  if (error instanceof ApiError) {
    const known = error.code ? saveMessages[error.code] : undefined
    if (known) return known
    if (error.status === 401) return 'Your session has expired. Sign in again; your annotations here are not saved.'
    if (error.status === 403) return 'Only doctors can save annotated images.'
    if (error.status === 413) return saveMessages.FILE_TOO_LARGE!
    if (error.status === 400 || error.status === 415) return 'The annotated image could not be saved. Try again.'
  }
  return 'MediCore did not confirm the save. Try again: the same annotated image is never stored twice.'
}

/** Whether Save again should resend the same submission: the outcome is unknown or MediCore was busy. */
export function outcomeUnknown(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true // network error, aborted answer, invalid JSON
  return error.status >= 500 || error.code === 'UPLOADS_BUSY'
}

export class AnnotationSaver {
  private running = false
  private pending: Submission | null = null
  private readonly image: Size
  private readonly deps: SaveDependencies

  constructor(image: Size, deps: SaveDependencies) {
    this.image = image
    this.deps = deps
  }

  get busy(): boolean {
    return this.running
  }

  /** Saves the annotations of `revision` at `factor` (1 = original resolution). */
  async save(annotations: readonly Annotation[], revision: number, factor: number, signal: AbortSignal): Promise<SaveOutcome> {
    if (this.running || signal.aborted) return { kind: 'ignored' }
    this.running = true
    try {
      let submission = this.pending
      if (!submission || submission.revision !== revision || submission.factor !== factor) {
        const tried = scaledSize(this.image, factor)
        let png: Blob
        try {
          png = await this.deps.exportPng(annotations, factor)
        } catch (error) {
          if (signal.aborted) return { kind: 'ignored' }
          if (error instanceof ExportError && error.reason !== 'encode') {
            // The browser (or MediCore's pixel limit) can't take this size: offer about half the pixels.
            const next = Math.floor(factor * 70) / 100
            return { kind: 'needs-reduction', reason: 'canvas', bytes: null, tried,
              reduction: next >= 0.01 ? { factor: next, ...scaledSize(this.image, next) } : null }
          }
          return { kind: 'failed', message: 'The annotated image could not be created in this browser. Try again.', canRetry: true }
        }
        if (signal.aborted) return { kind: 'ignored' }
        if (png.size > MAX_EXPORT_BYTES) {
          return { kind: 'needs-reduction', reason: 'bytes', bytes: png.size, tried, reduction: proposeReduction(this.image, factor, png.size) }
        }
        submission = { revision, factor, key: this.deps.newKey(), png }
        this.pending = submission
      }
      try {
        const image = await this.deps.upload(submission.png, submission.key, signal)
        this.pending = null
        return signal.aborted ? { kind: 'ignored' } : { kind: 'saved', image }
      } catch (error) {
        const unknown = outcomeUnknown(error)
        if (!unknown) this.pending = null
        if (signal.aborted) return { kind: 'ignored' }
        return { kind: 'failed', message: annotationSaveError(error), canRetry: unknown }
      }
    } finally {
      this.running = false
    }
  }
}
