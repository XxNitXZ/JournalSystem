// Content checks for uploaded images (NIT-341). The type is decided by the bytes, never by the file name or the
// MIME type the browser declared. Only PNG and JPEG are accepted, and only files whose structure is complete and
// consistent; anything else (another format, a renamed executable, a truncated or corrupted image) is rejected.
//
// PNG: signature, every chunk's length and CRC-32, the IHDR fields, chunk order (PLTE, consecutive IDATs, IEND last)
//      and the compressed pixel data: it is inflated as a stream (never held in memory) and must produce exactly the
//      number of bytes the header promises, with a valid filter type at the start of every row.
// JPEG: structure, entropy-coded data and a complete decode with libjpeg-turbo; see jpeg.ts.
// Both: no bytes after the end of the image, and at most MAX_PIXELS pixels. The bytes are only read, never changed:
//      what is stored is exactly what was uploaded.
import { crc32, createInflate } from 'node:zlib'
import { checkDimensions, ImageRejectedError, invalid } from './imageErrors.ts'
import { inspectJpeg } from './jpeg.ts'

export { ImageRejectedError, MAX_PIXELS, MAX_SIDE, type ImageProblem } from './imageErrors.ts'

export type ImageType = 'image/png' | 'image/jpeg'

export interface ImageInfo {
  contentType: ImageType
  width: number
  height: number
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Checks the bytes and returns the real type and size; throws ImageRejectedError otherwise. */
export async function inspectImage(data: Buffer): Promise<ImageInfo> {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(data)
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { contentType: 'image/jpeg', ...(await inspectJpeg(data)) }
  }
  throw new ImageRejectedError('IMAGE_TYPE_UNSUPPORTED', 'neither PNG nor JPEG')
}

// ---------------------------------------------------------------- PNG

// Allowed bit depths per color type (PNG specification, table 11.1).
const PNG_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16], // grayscale
  2: [8, 16], // RGB
  3: [1, 2, 4, 8], // palette
  4: [8, 16], // grayscale + alpha
  6: [8, 16], // RGBA
}
const PNG_CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])

// Adam7 interlacing: start column/row and step per pass.
const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const

/** Byte length of every scanline (without its filter byte), in the order they appear in the decompressed data. */
function rowLengths(width: number, height: number, bitsPerPixel: number, interlaced: boolean): Array<[number, number]> {
  const bytes = (pixels: number) => Math.ceil((pixels * bitsPerPixel) / 8)
  if (!interlaced) return [[height, bytes(width)]]
  const passes: Array<[number, number]> = []
  for (const [x0, y0, dx, dy] of ADAM7) {
    const passWidth = Math.ceil((width - x0) / dx)
    const passHeight = Math.ceil((height - y0) / dy)
    if (passWidth > 0 && passHeight > 0) passes.push([passHeight, bytes(passWidth)])
  }
  return passes
}

async function inspectPng(data: Buffer): Promise<ImageInfo> {
  let pos = 8
  let width = 0, height = 0, colorType = 0, bitDepth = 0, interlaced = false
  let sawHeader = false, sawPalette = false, sawEnd = false, idatState: 'none' | 'open' | 'closed' = 'none'
  const idat: Buffer[] = []
  while (pos < data.length) {
    if (pos + 12 > data.length) throw invalid('truncated chunk')
    const length = data.readUInt32BE(pos)
    if (length > 0x7fffffff || pos + 12 + length > data.length) throw invalid('chunk length')
    const typeBytes = data.subarray(pos + 4, pos + 8)
    const type = typeBytes.toString('latin1')
    if (!/^[A-Za-z]{4}$/.test(type)) throw invalid('chunk type')
    const body = data.subarray(pos + 8, pos + 8 + length)
    if (crc32(body, crc32(typeBytes)) !== data.readUInt32BE(pos + 8 + length)) throw invalid('chunk CRC')
    pos += 12 + length

    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13) throw invalid('IHDR must come first')
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      bitDepth = body[8]!
      colorType = body[9]!
      const [compression, filter, interlace] = [body[10], body[11], body[12]]
      if (!PNG_DEPTHS[colorType]?.includes(bitDepth)) throw invalid('bit depth / color type')
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) throw invalid('IHDR methods')
      interlaced = interlace === 1
      checkDimensions(width, height)
      sawHeader = true
      continue
    }
    if (idatState === 'open' && type !== 'IDAT') idatState = 'closed'
    switch (type) {
      case 'IHDR': throw invalid('second IHDR')
      case 'PLTE':
        if (sawPalette || idatState !== 'none' || length === 0 || length % 3 !== 0 || length > 768) throw invalid('PLTE')
        sawPalette = true
        break
      case 'IDAT':
        if (idatState === 'closed') throw invalid('IDAT chunks not consecutive')
        idatState = 'open'
        idat.push(body)
        break
      case 'IEND':
        if (length !== 0) throw invalid('IEND')
        sawEnd = true
        break
      default:
        // Unknown ancillary chunks (lowercase first letter) may be skipped; unknown critical ones may not.
        if (!CRITICAL.has(type) && (typeBytes[0]! & 0x20) === 0) throw invalid('unknown critical chunk')
    }
    if (sawEnd) break
  }
  if (!sawEnd) throw invalid('no IEND')
  if (pos !== data.length) throw invalid('data after IEND')
  if (idat.length === 0) throw invalid('no image data')
  if (colorType === 3 && !sawPalette) throw invalid('palette image without PLTE')

  const bitsPerPixel = PNG_CHANNELS[colorType]! * bitDepth
  await checkPngPixels(idat, rowLengths(width, height, bitsPerPixel, interlaced))
  return { contentType: 'image/png', width, height }
}

/**
 * Inflates the IDAT stream and checks it without keeping it: exactly the expected number of bytes, and a filter type
 * (0-4) at the start of every scanline. Bytes beyond the expected total stop the check at once (zip bomb guard).
 */
function checkPngPixels(idat: Buffer[], rows: Array<[number, number]>): Promise<void> {
  return new Promise((resolve, reject) => {
    const inflate = createInflate()
    let passIndex = 0, rowsLeft = rows[0]![0], rowBytes = rows[0]![1], untilFilterByte = 0
    let done = false
    const fail = (detail: string) => {
      if (done) return
      done = true
      inflate.destroy()
      reject(invalid(detail))
    }
    inflate.on('data', (chunk: Buffer) => {
      let offset = 0
      while (offset < chunk.length && !done) {
        if (passIndex >= rows.length) return fail('more pixel data than the header allows')
        if (untilFilterByte === 0) {
          if (chunk[offset]! > 4) return fail('scanline filter type')
          offset += 1
          untilFilterByte = rowBytes + 1
        }
        const take = Math.min(untilFilterByte - 1, chunk.length - offset)
        offset += take
        untilFilterByte -= take
        if (untilFilterByte === 1) {
          untilFilterByte = 0
          rowsLeft -= 1
          if (rowsLeft === 0) {
            passIndex += 1
            if (passIndex < rows.length) [rowsLeft, rowBytes] = rows[passIndex]!
          }
        }
      }
    })
    inflate.on('error', () => fail('compressed data'))
    inflate.on('end', () => {
      if (done) return
      done = true
      if (passIndex === rows.length && untilFilterByte === 0) resolve()
      else reject(invalid('less pixel data than the header promises'))
    })
    for (const part of idat) inflate.write(part)
    inflate.end()
  })
}
