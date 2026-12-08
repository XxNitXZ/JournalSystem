// Storage of images in PostgreSQL (NIT-342, NIT-344, NIT-348), the counterpart of a Spring Data repository. Only parameterized
// SQL: values always travel separately from the statement ($1, $2, …), so nothing a client sends can change the query.
// node-postgres sends and receives a bytea as a Buffer in binary form, so the bytes are stored and read exactly as
// uploaded.
//
// Reading never selects the whole `data` column: listings select metadata only (the size comes from octet_length,
// which reads the stored length without fetching the bytes), and a download reads the bytes in chunks with substring.
// The column uses STORAGE EXTERNAL (uncompressed TOAST), so PostgreSQL fetches only the TOAST chunks a substring needs.
import type pg from 'pg'
import { HttpError } from '../errors.ts'
import { isDatabaseUnavailable } from '../db/pool.ts'
import type { ImageType } from './imageFormat.ts'

export interface NewImage {
  id: string
  patientId: string
  originalId: string | null
  contentType: ImageType
  data: Buffer
  /** identity.users.id as a decimal string. */
  createdBy: string
}

/** An annotated copy to store (NIT-348): the patient is never part of it, it comes from the original's row. */
export interface NewAnnotation {
  id: string
  originalId: string
  /** A flattened PNG (checked before). */
  data: Buffer
  /** identity.users.id of the DOCTOR, as a decimal string. */
  createdBy: string
}

/**
 * What became of an annotated copy:
 * - created: stored now;
 * - replayed: the same submission was stored before (same id, original, DOCTOR and bytes); nothing new stored;
 * - original-missing / original-annotated: no image with that id, or it is an annotated copy itself;
 * - id-taken: an image with that id exists but is not this submission (an idempotency key reused for other content).
 */
export type AnnotationResult =
  | { kind: 'created' | 'replayed'; image: ImageMetadata }
  | { kind: 'original-missing' | 'original-annotated' | 'id-taken' }

/** What is stored about an image, without its bytes. */
export interface ImageMetadata {
  id: string
  patientId: string
  originalId: string | null
  contentType: ImageType
  size: number
  createdBy: string
  createdAt: Date
}

/**
 * A position in a patient's listing: the created_at of the last image shown, to the microsecond as PostgreSQL keeps
 * it (ISO 8601 UTC with six decimals), and its id. Listings are ordered newest first, then by id.
 */
export interface ListPosition {
  createdAt: string
  id: string
}

export interface ImagePage {
  images: ImageMetadata[]
  /** Where the next page starts, or null when this page holds the last image. */
  next: ListPosition | null
}

export interface ImageRepository {
  insert(image: NewImage): Promise<ImageMetadata>
  /**
   * Stores an annotated copy of an original image in one statement: the patient is taken from the original's row and
   * the original is only read, never changed. An image that is a copy itself is not an original.
   */
  insertAnnotation(annotation: NewAnnotation): Promise<AnnotationResult>
  /** At most `limit` images of a patient, newest first, after `after` (exclusive) when given. Metadata only. */
  listByPatient(patientId: string, limit: number, after: ListPosition | null): Promise<ImagePage>
  /** The metadata of one image, or null if there is none with this id. */
  findMetadata(id: string): Promise<ImageMetadata | null>
  /**
   * `length` bytes of an image from byte `offset` (0-based). Fewer bytes at the end of the image; null if the image
   * does not exist (any more).
   */
  readChunk(id: string, offset: number, length: number): Promise<Buffer | null>
}

interface MetadataRow {
  id: string
  patient_id: string
  original_id: string | null
  content_type: ImageType
  size: number
  created_by: string
  created_at: Date
}

interface ListRow extends MetadataRow {
  /** created_at with all six decimals (a JavaScript Date keeps only milliseconds). */
  position: string
}

const METADATA = `id, patient_id, original_id, content_type, octet_length(data)::integer AS size, created_by, created_at`
const POSITION = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position`

// The ORDER BY matches the index images_patient_created_idx (patient_id, created_at DESC, id), so a page is read
// from the index in order and stops after limit + 1 rows, however many images the patient has. The keyset condition
// ("after this position") is exact because created_at is compared at full microsecond precision.
const LIST_FIRST = `SELECT ${METADATA}, ${POSITION} FROM images
  WHERE patient_id = $1
  ORDER BY created_at DESC, id ASC
  LIMIT $2`
const LIST_AFTER = `SELECT ${METADATA}, ${POSITION} FROM images
  WHERE patient_id = $1 AND (created_at < $3::timestamptz OR (created_at = $3::timestamptz AND id > $4::uuid))
  ORDER BY created_at DESC, id ASC
  LIMIT $2`

function toMetadata(row: MetadataRow): ImageMetadata {
  return {
    id: row.id,
    patientId: row.patient_id,
    originalId: row.original_id,
    contentType: row.content_type,
    size: row.size,
    createdBy: String(row.created_by),
    createdAt: row.created_at,
  }
}

// Like Spring: a database that can't be reached is "a service we depend on is unavailable" (503); any other database
// error is an internal error (500). The original error is not passed on (it may contain values).
function databaseError(failure: unknown): HttpError {
  return new HttpError(isDatabaseUnavailable(failure) ? 503 : 500)
}

export class PgImageRepository implements ImageRepository {
  private readonly pool: pg.Pool

  constructor(pool: pg.Pool) {
    this.pool = pool
  }

  async insert(image: NewImage): Promise<ImageMetadata> {
    try {
      const result = await this.pool.query<MetadataRow>(
        `INSERT INTO images (id, patient_id, original_id, content_type, data, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${METADATA}`,
        [image.id, image.patientId, image.originalId, image.contentType, image.data, image.createdBy])
      const row = result.rows[0]
      if (!row) throw new Error('INSERT returned no row')
      return toMetadata(row)
    } catch (failure) {
      throw databaseError(failure)
    }
  }

  async insertAnnotation(annotation: NewAnnotation): Promise<AnnotationResult> {
    try {
      // One atomic statement: the copy gets the original's patient_id and points to it; nothing is inserted if the
      // original does not exist or is a copy itself. ON CONFLICT: a concurrent or repeated request with the same
      // (idempotency-derived) id waits for the first one and then inserts nothing.
      const inserted = await this.pool.query<MetadataRow>(
        `INSERT INTO images (id, patient_id, original_id, content_type, data, created_by)
         SELECT $1, patient_id, id, 'image/png', $3, $4 FROM images WHERE id = $2 AND original_id IS NULL
         ON CONFLICT (id) DO NOTHING
         RETURNING ${METADATA}`,
        [annotation.id, annotation.originalId, annotation.data, annotation.createdBy])
      const created = inserted.rows[0]
      if (created) return { kind: 'created', image: toMetadata(created) }

      // Nothing inserted. Rows are never changed or deleted by this service, so the reason found now is final.
      const existing = await this.pool.query<MetadataRow & { same_bytes: boolean }>(
        `SELECT ${METADATA}, data = $2 AS same_bytes FROM images WHERE id = $1`, [annotation.id, annotation.data])
      const row = existing.rows[0]
      if (row) {
        const same = row.original_id === annotation.originalId && String(row.created_by) === annotation.createdBy
          && row.content_type === 'image/png' && row.same_bytes
        return same ? { kind: 'replayed', image: toMetadata(row) } : { kind: 'id-taken' }
      }
      const original = await this.pool.query<{ original_id: string | null }>(
        'SELECT original_id FROM images WHERE id = $1', [annotation.originalId])
      const found = original.rows[0]
      if (!found) return { kind: 'original-missing' }
      if (found.original_id !== null) return { kind: 'original-annotated' }
      throw new Error('annotation neither inserted nor explained')
    } catch (failure) {
      throw databaseError(failure)
    }
  }

  async listByPatient(patientId: string, limit: number, after: ListPosition | null): Promise<ImagePage> {
    let rows: ListRow[]
    try {
      // One row more than asked for tells whether there is a next page.
      const result = after === null
        ? await this.pool.query<ListRow>(LIST_FIRST, [patientId, limit + 1])
        : await this.pool.query<ListRow>(LIST_AFTER, [patientId, limit + 1, after.createdAt, after.id])
      rows = result.rows
    } catch (failure) {
      throw databaseError(failure)
    }
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      images: page.map(toMetadata),
      next: rows.length > limit && last ? { createdAt: last.position, id: last.id } : null,
    }
  }

  async findMetadata(id: string): Promise<ImageMetadata | null> {
    try {
      const result = await this.pool.query<MetadataRow>(`SELECT ${METADATA} FROM images WHERE id = $1`, [id])
      const row = result.rows[0]
      return row ? toMetadata(row) : null
    } catch (failure) {
      throw databaseError(failure)
    }
  }

  async readChunk(id: string, offset: number, length: number): Promise<Buffer | null> {
    try {
      // substring counts from 1.
      const result = await this.pool.query<{ chunk: Buffer }>(
        'SELECT substring(data FROM $2::integer FOR $3::integer) AS chunk FROM images WHERE id = $1',
        [id, offset + 1, length])
      return result.rows[0]?.chunk ?? null
    } catch (failure) {
      throw databaseError(failure)
    }
  }
}
