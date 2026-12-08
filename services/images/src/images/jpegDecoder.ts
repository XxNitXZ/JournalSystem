// A complete decode of every uploaded JPEG with libjpeg-turbo (through sharp and libvips, NIT-309 review): the last of
// the three JPEG checks (jpeg.ts). Any error or warning from the decoder rejects the image ("Corrupt JPEG data: …",
// a bad Huffman code, scan data that ends too early, extraneous bytes in a progressive JPEG, …).
//
// Bounds:
// - Pixels: limitInputPixels = MAX_PIXELS (the structural check has already refused larger images).
// - Memory: the image is decoded at 1/8 scale (libjpeg's DCT scaling still reads and decodes every coefficient), so
//   the output is a few kilobytes; a progressive JPEG also needs its coefficients in memory, which jpeg.ts limits to
//   MAX_COEFFICIENT_BYTES. One decode runs at a time, with one libvips thread and no libvips cache.
// - Time: DECODE_TIMEOUT_SECONDS per image.
// The uploaded bytes are only read; the decoded pixels are thrown away.
import sharp from 'sharp'
import { ImageRejectedError, MAX_PIXELS } from './imageErrors.ts'

export const DECODE_TIMEOUT_SECONDS = 20

sharp.cache(false)
sharp.concurrency(1)

let queue: Promise<unknown> = Promise.resolve()

/** Decodes the JPEG completely and throws IMAGE_INVALID if libjpeg finds anything wrong. One decode at a time. */
export function decodeJpeg(data: Buffer): Promise<void> {
  const run = queue.then(() => decode(data))
  queue = run.catch(() => undefined)
  return run
}

async function decode(data: Buffer): Promise<void> {
  try {
    await sharp(data, { failOn: 'warning', limitInputPixels: MAX_PIXELS, sequentialRead: true })
      .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
      .resize({ width: 64, height: 64, fit: 'inside', fastShrinkOnLoad: true })
      .raw()
      .toBuffer()
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message.split('\n')[0] : 'unknown'
    throw new ImageRejectedError('IMAGE_INVALID', `decoder: ${reason}`)
  }
}
