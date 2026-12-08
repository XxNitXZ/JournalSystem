// Synthetic image bytes for the tests (NIT-343): generated PNGs, generated JPEGs and a small JPEG made for this
// purpose. No real images, no patient data.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'
import sharp, { type JpegOptions } from 'sharp'

export function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData))
  return Buffer.concat([length, typeAndData, crc])
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export interface PngOptions {
  width?: number
  height?: number
  /** Extra bytes after IEND. */
  trailing?: Buffer
  /** Replace the image data (the raw, uncompressed scanlines). */
  raw?: Buffer
}

/** An 8-bit RGB PNG with a gradient, filter type 0 on every row. */
export function png(options: PngOptions = {}): Buffer {
  const width = options.width ?? 16
  const height = options.height ?? 16
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type RGB
  let raw = options.raw
  if (!raw) {
    raw = Buffer.alloc(height * (1 + width * 3))
    for (let y = 0; y < height; y++) {
      const row = y * (1 + width * 3)
      for (let x = 0; x < width; x++) {
        raw[row + 1 + x * 3] = (x * 16) & 0xff
        raw[row + 2 + x * 3] = (y * 16) & 0xff
        raw[row + 3 + x * 3] = 0x80
      }
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
    options.trailing ?? Buffer.alloc(0),
  ])
}

/** A PNG of about `bytes` bytes: random pixels compress badly, so the file is roughly the raw size. */
export function largePng(bytes: number): Buffer {
  const width = 1024
  const height = Math.ceil(bytes / (1 + width * 3))
  const raw = randomBytes(height * (1 + width * 3))
  for (let row = 0; row < raw.length; row += 1 + width * 3) raw[row] = 0 // filter type None
  return png({ width, height, raw })
}

/** A valid PNG of exactly `bytes` bytes, padded with a private ancillary chunk (decoders skip it). */
export function pngOfSize(bytes: number): Buffer {
  const base = png()
  const padding = bytes - base.length - 12
  if (padding < 0) throw new Error('too small')
  const ihdrEnd = PNG_SIGNATURE.length + 12 + 13
  return Buffer.concat([base.subarray(0, ihdrEnd), chunk('prVt', Buffer.alloc(padding, 0x2a)), base.subarray(ihdrEnd)])
}

/** A 16x16 synthetic JPEG (baseline, made with System.Drawing from a gradient). */
export const jpeg = (): Buffer => readFileSync(new URL('../fixtures/synthetic-16x16.jpg', import.meta.url))

/** A synthetic JPEG encoded by libjpeg (through sharp) from a generated pattern with deterministic noise. */
export async function encodedJpeg(options: JpegOptions & { width?: number; height?: number; channels?: 1 | 3 } = {}): Promise<Buffer> {
  const { width = 320, height = 240, channels = 3, ...jpegOptions } = options
  const pixels = Buffer.alloc(width * height * channels)
  let seed = 7
  for (let i = 0; i < pixels.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0
    pixels[i] = ((i % (width * channels)) * 3 + Math.floor(i / (width * channels)) * 2 + (seed >>> 27)) & 0xff
  }
  return sharp(pixels, { raw: { width, height, channels } }).jpeg({ quality: 85, ...jpegOptions }).toBuffer()
}

/** Where the entropy-coded data of a JPEG's first scan starts (after the SOS segment). */
export function firstScanStart(bytes: Buffer): number {
  for (let pos = 2; pos + 4 <= bytes.length;) {
    const end = pos + 2 + bytes.readUInt16BE(pos + 2)
    if (bytes[pos + 1] === 0xda) return end
    pos = end
  }
  throw new Error('no scan')
}

function segment(marker: number, body: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0])
  head.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([head, body])
}

export interface TinyJpegOptions {
  width?: number
  height?: number
  components?: 1 | 3
  frameMarker?: number
  precision?: number
  restartInterval?: number
  /** Entropy-coded bytes of each scan, as written in the file (stuffing and RST markers included). */
  scans?: Buffer[]
}

/**
 * A minimal JPEG built byte by byte, for exact tests of the entropy-coded data. Its Huffman tables are tiny:
 * DC: `0` = size 0; AC: `0` = end of block, `10` = sixteen zeros. A block of zeros is therefore the bits `00`, and
 * the default 16x8 grayscale image (two blocks) is `0000` plus four padding bits: 0x0F.
 */
export function tinyJpeg(options: TinyJpegOptions = {}): Buffer {
  const { width = 16, height = 8, components = 1, frameMarker = 0xc0, precision = 8 } = options
  const ids = components === 1 ? [1] : [1, 2, 3]
  const frame = Buffer.alloc(6 + 3 * ids.length)
  frame[0] = precision
  frame.writeUInt16BE(height, 1)
  frame.writeUInt16BE(width, 3)
  frame[5] = ids.length
  ids.forEach((id, i) => frame.set([id, 0x11, 0], 6 + 3 * i))
  const counts = (...n: number[]) => Buffer.from([...n, ...new Array<number>(16 - n.length).fill(0)])
  const sos = Buffer.from([ids.length, ...ids.flatMap((id) => [id, 0x00]), 0, 63, 0])
  const scans = options.scans ?? [Buffer.from([0x0f])]
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    segment(frameMarker, frame),
    segment(0xc4, Buffer.concat([Buffer.from([0x00]), counts(1), Buffer.from([0x00])])),
    segment(0xc4, Buffer.concat([Buffer.from([0x10]), counts(1, 1), Buffer.from([0x00, 0xf0])])),
    options.restartInterval === undefined ? Buffer.alloc(0) : segment(0xdd, Buffer.from([0, options.restartInterval])),
    ...scans.flatMap((data) => [segment(0xda, sos), data]),
    Buffer.from([0xff, 0xd9]),
  ])
}

/** A Windows executable header (MZ, PE) with a .png name in the upload: not an image. */
export function executable(): Buffer {
  const bytes = Buffer.alloc(256)
  bytes.write('MZ', 0, 'latin1')
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.write('PE\0\0', 0x80, 'latin1')
  bytes.write('This program cannot be run in DOS mode.', 0x4e, 'latin1')
  return bytes
}

/** The bytes with one byte inverted at `index` (negative counts from the end). */
export function flipByte(bytes: Buffer, index: number): Buffer {
  const copy = Buffer.from(bytes)
  const at = index < 0 ? copy.length + index : index
  copy[at] = (copy[at] ?? 0) ^ 0xff
  return copy
}
