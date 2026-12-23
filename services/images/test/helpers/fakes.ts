// Test doubles (NIT-343): a multipart body builder, an in-memory repository, a fake Clinical HTTP server and an app
// factory. Like @MockitoBean/WireMock in the Java tests, but written by hand.
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../../src/app.ts'
import type { AppDependencies } from '../../src/app.ts'
import { verifyToken } from '../../src/auth/tokens.ts'
import type { Principal } from '../../src/auth/tokens.ts'
import type { PatientDirectory } from '../../src/clinical/clinicalClient.ts'
import { HttpError } from '../../src/errors.ts'
import type { AnnotationResult, ImageMetadata, ImagePage, ImageRepository, ListPosition, NewAnnotation, NewImage }
  from '../../src/images/imageRepository.ts'
import { tokenVerifier } from '../../src/auth/keycloak.ts'
import { KEYCLOAK, keycloakKeys } from './keycloak.ts'
import { TEST_SECRET } from './tokens.ts'

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

export interface Part {
  name: string
  /** A file part when set. */
  filename?: string
  contentType?: string
  value: Buffer | string
}

/** A multipart/form-data body, as a browser's FormData would send it. */
export function multipart(parts: Part[], boundary = '----medicore-test-boundary-7MA4YWxkTrZu0gW') {
  const chunks: Buffer[] = []
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`
    if (part.filename !== undefined) head += `; filename="${part.filename}"`
    head += '\r\n'
    if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`
    chunks.push(Buffer.from(head + '\r\n', 'utf8'), Buffer.from(part.value), Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  }
}

/** The usual upload form: a file part and a patientId field. */
export function uploadForm(file: Buffer | undefined, patientId: string | undefined,
  filename = 'scan.png', contentType = 'image/png') {
  const parts: Part[] = []
  if (patientId !== undefined) parts.push({ name: 'patientId', value: patientId })
  if (file !== undefined) parts.push({ name: 'file', filename, contentType, value: file })
  return multipart(parts)
}

interface MemoryRow {
  image: NewImage
  /** created_at to the microsecond, as ListPosition.createdAt. */
  position: string
}

/** created_at of a position, as the Date node-postgres would return (milliseconds). */
const positionDate = (position: string) => new Date(`${position.slice(0, 23)}Z`)

/**
 * Keeps images in memory, ordered like PgImageRepository (newest first, then id). `failWith` makes every call fail
 * with that status; `onReadChunk` runs before each chunk read (to change or remove an image during a download).
 */
export class MemoryImageRepository implements ImageRepository {
  readonly stored: NewImage[] = []
  private readonly rows: MemoryRow[] = []
  failWith: number | undefined
  onReadChunk: ((id: string, offset: number, length: number) => void | Promise<void>) | undefined
  readonly chunkReads: { id: string; offset: number; length: number }[] = []
  listCalls = 0
  private clock = Date.parse('2026-06-01T10:00:00Z')

  insert(image: NewImage): Promise<ImageMetadata> {
    if (this.failWith !== undefined) return Promise.reject(new HttpError(this.failWith))
    this.clock += 1000
    return Promise.resolve(this.add(image, `${new Date(this.clock).toISOString().slice(0, 23)}000Z`))
  }

  /** Like PgImageRepository.insertAnnotation: the patient comes from the original, which is never changed. */
  insertAnnotation(annotation: NewAnnotation): Promise<AnnotationResult> {
    if (this.failWith !== undefined) return Promise.reject(new HttpError(this.failWith))
    const existing = this.rows.find((row) => row.image.id === annotation.id)
    if (existing) {
      const same = existing.image.originalId === annotation.originalId && existing.image.createdBy === annotation.createdBy
        && existing.image.contentType === 'image/png' && existing.image.data.equals(annotation.data)
      return Promise.resolve(same ? { kind: 'replayed', image: this.metadata(existing) } : { kind: 'id-taken' })
    }
    const original = this.rows.find((row) => row.image.id === annotation.originalId)
    if (!original) return Promise.resolve({ kind: 'original-missing' })
    if (original.image.originalId !== null) return Promise.resolve({ kind: 'original-annotated' })
    this.clock += 1000
    const image = this.add({ id: annotation.id, patientId: original.image.patientId, originalId: annotation.originalId,
      contentType: 'image/png', data: annotation.data, createdBy: annotation.createdBy },
    `${new Date(this.clock).toISOString().slice(0, 23)}000Z`)
    return Promise.resolve({ kind: 'created', image })
  }

  /** Stores an image directly, created at `position` (e.g. "2026-06-01T10:00:00.000001Z"). */
  add(image: NewImage, position: string): ImageMetadata {
    const copy = { ...image, data: Buffer.from(image.data) }
    this.stored.push(copy)
    this.rows.push({ image: copy, position })
    return this.metadata({ image: copy, position })
  }

  remove(id: string): void {
    const index = this.rows.findIndex((row) => row.image.id === id)
    if (index >= 0) this.rows.splice(index, 1)
  }

  listByPatient(patientId: string, limit: number, after: ListPosition | null): Promise<ImagePage> {
    this.listCalls += 1
    if (this.failWith !== undefined) return Promise.reject(new HttpError(this.failWith))
    const sorted = this.rows
      .filter((row) => row.image.patientId === patientId)
      .sort((a, b) => b.position.localeCompare(a.position) || a.image.id.localeCompare(b.image.id))
      .filter((row) => after === null || row.position < after.createdAt
        || (row.position === after.createdAt && row.image.id > after.id))
    const page = sorted.slice(0, limit)
    const last = page.at(-1)
    return Promise.resolve({
      images: page.map((row) => this.metadata(row)),
      next: sorted.length > limit && last ? { createdAt: last.position, id: last.image.id } : null,
    })
  }

  findMetadata(id: string): Promise<ImageMetadata | null> {
    if (this.failWith !== undefined) return Promise.reject(new HttpError(this.failWith))
    const row = this.rows.find((candidate) => candidate.image.id === id)
    return Promise.resolve(row ? this.metadata(row) : null)
  }

  async readChunk(id: string, offset: number, length: number): Promise<Buffer | null> {
    this.chunkReads.push({ id, offset, length })
    await this.onReadChunk?.(id, offset, length)
    if (this.failWith !== undefined) throw new HttpError(this.failWith)
    const row = this.rows.find((candidate) => candidate.image.id === id)
    return row ? Buffer.from(row.image.data.subarray(offset, offset + length)) : null
  }

  private metadata(row: MemoryRow): ImageMetadata {
    return {
      id: row.image.id,
      patientId: row.image.patientId,
      originalId: row.image.originalId,
      contentType: row.image.contentType,
      size: row.image.data.length,
      createdBy: row.image.createdBy,
      createdAt: positionDate(row.position),
    }
  }
}

/** A patient directory answering from a set, counting calls; `failWith` throws that HttpError instead. */
export class FakePatients implements PatientDirectory {
  readonly known: Set<string>
  calls = 0
  failWith: number | undefined

  constructor(...known: string[]) {
    this.known = new Set(known)
  }

  patientExists(patientId: string): Promise<boolean> {
    this.calls += 1
    if (this.failWith !== undefined) return Promise.reject(new HttpError(this.failWith))
    return Promise.resolve(this.known.has(patientId))
  }
}

export type ClinicalBehaviour =
  | { kind: 'directory'; known: string[] }
  | { kind: 'status'; status: number; body?: string }
  | { kind: 'delay'; ms: number; status: number }
  | { kind: 'hang' }
  | { kind: 'reset' }

export interface ClinicalRequest {
  method: string
  path: string
  principal: Principal | null
}

/** A real HTTP server on 127.0.0.1 standing in for Clinical; records each request and who signed it. */
export class FakeClinical {
  behaviour: ClinicalBehaviour = { kind: 'directory', known: [] }
  readonly requests: ClinicalRequest[] = []
  private readonly server: Server
  private readonly pending = new Set<ServerResponse>()

  private constructor() {
    this.server = createServer((req, res) => void this.handle(req, res))
  }

  static async start(): Promise<FakeClinical> {
    const fake = new FakeClinical()
    fake.server.listen(0, '127.0.0.1')
    await once(fake.server, 'listening')
    return fake
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const header = req.headers.authorization ?? ''
    const principal: Principal | null = header.startsWith('Bearer ')
      ? await verifyToken(header.slice(7), TEST_SECRET).catch(() => null)
      : null
    this.requests.push({ method: req.method ?? '', path: req.url ?? '', principal })
    const b = this.behaviour
    switch (b.kind) {
      case 'directory': {
        const match = /^\/internal\/patients\/([^/]+)\/exists$/.exec(req.url ?? '')
        const id = match?.[1] === undefined ? undefined : decodeURIComponent(match[1])
        res.statusCode = id !== undefined && b.known.includes(id) ? 204 : 404
        res.end()
        return
      }
      case 'status':
        res.statusCode = b.status
        res.end(b.body)
        return
      case 'delay':
        this.pending.add(res)
        setTimeout(() => {
          this.pending.delete(res)
          res.statusCode = b.status
          res.end()
        }, b.ms)
        return
      case 'hang':
        this.pending.add(res)
        return
      case 'reset':
        req.socket.destroy()
        return
    }
  }

  async stop(): Promise<void> {
    for (const res of this.pending) res.destroy()
    this.server.closeAllConnections()
    this.server.close()
    await once(this.server, 'close')
  }
}

export interface TestApp {
  app: FastifyInstance
  images: MemoryImageRepository
  patients: FakePatients
}

/** The app with fakes: patient "pat-1" exists, uploads are stored in memory, the database is ready. */
export async function testApp(overrides: Partial<AppDependencies> = {}): Promise<TestApp> {
  const images = new MemoryImageRepository()
  const patients = new FakePatients('pat-1', 'synthetic-patient-1')
  let n = 0
  const app = await buildApp({
    verifyToken: tokenVerifier(TEST_SECRET, KEYCLOAK, keycloakKeys),
    maxImageBytes: MAX_IMAGE_BYTES,
    maxConcurrentUploads: 4,
    maxConcurrentDownloads: 8,
    images,
    patients,
    isReady: () => Promise.resolve(true),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    ...overrides,
  })
  return { app, images, patients }
}
