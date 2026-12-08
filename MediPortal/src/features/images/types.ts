/** The image types MediCore Images accepts and returns (decided from the bytes on upload). */
export type ImageContentType = 'image/png' | 'image/jpeg'

/** Metadata of one stored image (GET /api/images, POST /api/images); never the bytes. */
export interface PatientImage {
  id: string
  patientId: string
  /** Set only for annotated copies (NIT-311); null for an upload. */
  originalId: string | null
  contentType: ImageContentType
  /** Bytes. */
  size: number
  /** Account id of the uploader. */
  createdBy: number | string
  /** ISO 8601 instant. */
  createdAt: string
}

/** One page of a patient's images, newest first; `nextCursor` fetches the next page, null on the last. */
export interface PatientImagePage {
  images: PatientImage[]
  nextCursor: string | null
}
