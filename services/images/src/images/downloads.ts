// Sending stored images (NIT-344) without holding whole images in memory.
//
// - DownloadSlots bounds how many downloads run at once (MAX_CONCURRENT_DOWNLOADS). A request that finds every slot
//   taken waits in a short queue; when the queue is full, or it has waited too long, it gets 503 DOWNLOADS_BUSY.
// - ImageStream reads an image from the database in chunks of CHUNK_BYTES, one chunk at a time, and only when the
//   client has taken the previous one (stream backpressure). A download therefore holds about two chunks in memory,
//   whatever the size of the image, and a database connection only while a chunk is read.
// - A download that takes longer than DOWNLOAD_TIMEOUT_MS (a client that reads very slowly or not at all) is cut off,
//   so slow clients cannot hold all slots.
import { Readable } from 'node:stream'
import { HttpError } from '../errors.ts'
import type { ImageRepository } from './imageRepository.ts'

export const CHUNK_BYTES = 1024 * 1024
export const DOWNLOAD_TIMEOUT_MS = 120_000
export const MAX_WAITING_DOWNLOADS = 32
export const DOWNLOAD_WAIT_MS = 10_000

export type Release = () => void

interface Waiter {
  grant: (release: Release) => void
  timer: NodeJS.Timeout
}

export class DownloadSlots {
  private readonly max: number
  private readonly maxWaiting: number
  private readonly waitMs: number
  private inUse = 0
  private readonly waiting: Waiter[] = []

  constructor(max: number, maxWaiting = MAX_WAITING_DOWNLOADS, waitMs = DOWNLOAD_WAIT_MS) {
    this.max = max
    this.maxWaiting = maxWaiting
    this.waitMs = waitMs
  }

  get active(): number {
    return this.inUse
  }

  /** A slot; call the returned function once the download has ended (a second call does nothing). */
  acquire(): Promise<Release> {
    if (this.inUse < this.max) {
      this.inUse += 1
      return Promise.resolve(this.releaser())
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.reject(new HttpError(503, 'DOWNLOADS_BUSY'))
    return new Promise<Release>((resolve, reject) => {
      const waiter: Waiter = {
        grant: resolve,
        timer: setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(waiter), 1)
          reject(new HttpError(503, 'DOWNLOADS_BUSY'))
        }, this.waitMs),
      }
      this.waiting.push(waiter)
    })
  }

  private releaser(): Release {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiting.shift()
      if (next === undefined) {
        this.inUse -= 1
        return
      }
      // The slot passes straight to the next waiter.
      clearTimeout(next.timer)
      next.grant(this.releaser())
    }
  }
}

export interface ImageStreamOptions {
  images: ImageRepository
  id: string
  /** The size from the metadata; the stream ends with an error if the stored bytes turn out different. */
  size: number
  release: Release
  chunkBytes?: number
  timeoutMs?: number
}

/** The bytes of one stored image as a stream; the slot is released when the stream ends, fails or is destroyed. */
export class ImageStream extends Readable {
  private readonly images: ImageRepository
  private readonly id: string
  private readonly size: number
  private readonly chunkBytes: number
  private readonly release: Release
  private readonly timer: NodeJS.Timeout
  private offset = 0

  constructor(options: ImageStreamOptions) {
    const chunkBytes = options.chunkBytes ?? CHUNK_BYTES
    // At most one chunk waits in the stream's buffer.
    super({ highWaterMark: chunkBytes })
    this.images = options.images
    this.id = options.id
    this.size = options.size
    this.chunkBytes = chunkBytes
    this.release = options.release
    this.timer = setTimeout(() => this.destroy(new Error('download timed out')), options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
    this.timer.unref()
  }

  override _read(): void {
    void this.readNext()
  }

  private async readNext(): Promise<void> {
    if (this.offset >= this.size) {
      this.push(null)
      return
    }
    const length = Math.min(this.chunkBytes, this.size - this.offset)
    let chunk: Buffer | null
    try {
      chunk = await this.images.readChunk(this.id, this.offset, length)
    } catch (failure) {
      this.destroy(failure instanceof Error ? failure : new Error('chunk read failed'))
      return
    }
    if (this.destroyed) return
    // Gone or changed while it was being sent: stop rather than send bytes that don't match Content-Length.
    if (chunk?.length !== length) {
      this.destroy(new Error('the image changed while it was read'))
      return
    }
    this.offset += length
    this.push(chunk)
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.timer)
    this.release()
    callback(error)
  }
}
