// The content check of uploads (NIT-341, NIT-343): inspectImage decides the type from the bytes and rejects
// anything that is not a complete PNG or JPEG.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { ImageRejectedError, inspectImage } from '../src/images/imageFormat.ts'
import { MAX_SCANS } from '../src/images/jpeg.ts'
import { PNG_SIGNATURE, chunk, encodedJpeg, executable, firstScanStart, jpeg, png, tinyJpeg } from './helpers/images.ts'

async function rejected(bytes: Buffer, problem: string) {
  await assert.rejects(inspectImage(bytes), (failure) => failure instanceof ImageRejectedError && failure.problem === problem)
}

interface Header { width: number; height: number; depth: number; colorType: number; interlace?: number }

function ihdr(h: Header): Buffer {
  const body = Buffer.alloc(13)
  body.writeUInt32BE(h.width, 0)
  body.writeUInt32BE(h.height, 4)
  body[8] = h.depth
  body[9] = h.colorType
  body[12] = h.interlace ?? 0
  return chunk('IHDR', body)
}

const pngOf = (...chunks: Buffer[]) => Buffer.concat([PNG_SIGNATURE, ...chunks, chunk('IEND', Buffer.alloc(0))])
const idat = (raw: Buffer) => chunk('IDAT', deflateSync(raw))

/** Raw scanlines (filter 0, zero pixels) for an image, Adam7 passes included when interlaced. */
function rawFor(h: Header, bitsPerPixel: number): Buffer {
  const line = (pixels: number) => 1 + Math.ceil((pixels * bitsPerPixel) / 8)
  if (!h.interlace) return Buffer.alloc(h.height * line(h.width))
  let total = 0
  for (const [x0, y0, dx, dy] of [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const) {
    const w = Math.ceil((h.width - x0) / dx), rows = Math.ceil((h.height - y0) / dy)
    if (w > 0 && rows > 0) total += rows * line(w)
  }
  return Buffer.alloc(total)
}

describe('PNG', () => {
  test('the generated RGB PNG gives type and size', async () => {
    assert.deepEqual(await inspectImage(png({ width: 20, height: 7 })), { contentType: 'image/png', width: 20, height: 7 })
  })

  test('other valid kinds: grayscale 1-bit, 16-bit RGBA, palette with PLTE, interlaced', async () => {
    const gray: Header = { width: 13, height: 5, depth: 1, colorType: 0 }
    await inspectImage(pngOf(ihdr(gray), idat(rawFor(gray, 1))))
    const rgba: Header = { width: 3, height: 3, depth: 16, colorType: 6 }
    await inspectImage(pngOf(ihdr(rgba), idat(rawFor(rgba, 64))))
    const palette: Header = { width: 4, height: 4, depth: 4, colorType: 3 }
    await inspectImage(pngOf(ihdr(palette), chunk('PLTE', Buffer.alloc(6)), idat(rawFor(palette, 4))))
    for (const [width, height] of [[1, 1], [9, 9], [16, 3], [37, 21]] as const) {
      const interlaced: Header = { width, height, depth: 8, colorType: 2, interlace: 1 }
      assert.equal((await inspectImage(pngOf(ihdr(interlaced), idat(rawFor(interlaced, 24))))).width, width)
    }
  })

  test('the image data may be split over several IDAT chunks', async () => {
    const h: Header = { width: 8, height: 8, depth: 8, colorType: 2 }
    const compressed = deflateSync(rawFor(h, 24))
    const half = compressed.length >> 1
    await inspectImage(pngOf(ihdr(h), chunk('IDAT', compressed.subarray(0, half)), chunk('IDAT', compressed.subarray(half))))
  })

  test('structural errors are IMAGE_INVALID', async () => {
    const h: Header = { width: 8, height: 8, depth: 8, colorType: 2 }
    const data = idat(rawFor(h, 24))
    const cases: Record<string, Buffer> = {
      'no IHDR first': pngOf(data, ihdr(h)),
      'bad bit depth': pngOf(ihdr({ ...h, depth: 4 }), data),
      'unknown colour type': pngOf(ihdr({ ...h, colorType: 5 }), data),
      'interlace method 2': pngOf(ihdr({ ...h, interlace: 2 }), data),
      'zero width': pngOf(ihdr({ ...h, width: 0 }), data),
      'palette without PLTE': pngOf(ihdr({ ...h, colorType: 3 }), idat(rawFor(h, 8))),
      'no IDAT': pngOf(ihdr(h)),
      'no IEND': Buffer.concat([PNG_SIGNATURE, ihdr(h), data]),
      'IDAT chunks not consecutive': pngOf(ihdr(h), data, chunk('tEXt', Buffer.from('a\0b')), data),
      'unknown critical chunk': pngOf(ihdr(h), chunk('ABCD', Buffer.alloc(1)), data),
      'not zlib data': pngOf(ihdr(h), chunk('IDAT', Buffer.from('not compressed'))),
      'too much pixel data': pngOf(ihdr(h), idat(Buffer.alloc(rawFor(h, 24).length + 1))),
      'filter type 5': pngOf(ihdr(h), idat(Buffer.concat([Buffer.from([5]), rawFor(h, 24).subarray(1)]))),
    }
    for (const [name, bytes] of Object.entries(cases)) {
      await assert.rejects(inspectImage(bytes), (f) => f instanceof ImageRejectedError && f.problem === 'IMAGE_INVALID', name)
    }
  })

  test('a decompression bomb is stopped: huge declared size is refused before inflating', async () => {
    await rejected(pngOf(ihdr({ width: 30_001, height: 1, depth: 8, colorType: 2 }), idat(Buffer.alloc(10))), 'IMAGE_DIMENSIONS_TOO_LARGE')
    await rejected(pngOf(ihdr({ width: 10_000, height: 10_000, depth: 8, colorType: 2 }), idat(Buffer.alloc(10))), 'IMAGE_DIMENSIONS_TOO_LARGE')
  })

  test('a small image whose data inflates far beyond its header is stopped', async () => {
    const h: Header = { width: 2, height: 2, depth: 8, colorType: 2 }
    await rejected(pngOf(ihdr(h), idat(Buffer.alloc(50 * 1024 * 1024))), 'IMAGE_INVALID')
  })
})

describe('JPEG', () => {
  const base = jpeg()

  test('the baseline fixture gives type and size', async () => {
    assert.deepEqual(await inspectImage(base), { contentType: 'image/jpeg', width: 16, height: 16 })
  })

  /** The fixture with its frame marker (SOF0) changed. */
  function withFrameMarker(marker: number): Buffer {
    const copy = Buffer.from(base)
    const at = copy.indexOf(Buffer.from([0xff, 0xc0]))
    assert.ok(at > 0)
    copy[at + 1] = marker
    return copy
  }

  test('JPEGs as encoders write them are accepted: baseline, progressive, subsampled, grayscale, optimised', async () => {
    const samples: Record<string, Buffer> = {
      'baseline 4:2:0': await encodedJpeg(),
      'baseline 4:4:4': await encodedJpeg({ chromaSubsampling: '4:4:4', quality: 95 }),
      'optimised Huffman tables': await encodedJpeg({ optimiseCoding: true, quality: 70 }),
      'progressive': await encodedJpeg({ progressive: true }),
      'mozjpeg (progressive, trellis)': await encodedJpeg({ mozjpeg: true }),
      'grayscale, odd size': await encodedJpeg({ channels: 1, width: 333, height: 211 }),
      '1x1': await encodedJpeg({ width: 1, height: 1 }),
      'extended sequential (SOF1)': withFrameMarker(0xc1),
      'restart markers': tinyJpeg({ restartInterval: 1, scans: [Buffer.from([0x3f, 0xff, 0xd0, 0x3f])] }),
      'non-interleaved, two scans': tinyJpeg({ scans: [Buffer.from([0x0f]), Buffer.from([0x0f])] }),
    }
    for (const [name, bytes] of Object.entries(samples)) {
      await assert.doesNotReject(inspectImage(bytes), name)
    }
  })

  test('the bytes are only read, never changed', async () => {
    const bytes = await encodedJpeg({ progressive: true })
    const before = createHash('sha256').update(bytes).digest('hex')
    await inspectImage(bytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), before)
  })

  test('12-bit JPEG is unsupported', async () => {
    await rejected(tinyJpeg({ precision: 12 }), 'IMAGE_TYPE_UNSUPPORTED')
  })

  /** The JPEG with its entropy-coded data from `fraction` on replaced by `fill` (or removed), the end marker kept. */
  function damagedScan(bytes: Buffer, fraction: number, fill: 'zeros' | 'removed'): Buffer {
    const start = firstScanStart(bytes)
    const cut = start + Math.floor((bytes.length - 2 - start) * fraction)
    const tail = fill === 'zeros' ? Buffer.alloc(bytes.length - 2 - cut) : Buffer.alloc(0)
    return Buffer.concat([bytes.subarray(0, cut), tail, bytes.subarray(-2)])
  }

  test('damaged compressed image data is IMAGE_INVALID, in sequential and progressive JPEGs', async () => {
    for (const [kind, image] of [
      ['baseline', await encodedJpeg()],
      ['baseline, optimised tables', await encodedJpeg({ optimiseCoding: true })],
      ['grayscale', await encodedJpeg({ channels: 1 })],
      ['progressive', await encodedJpeg({ progressive: true })],
    ] as const) {
      const start = firstScanStart(image)
      const cases: Record<string, Buffer> = {
        'second half of the scan zeroed': damagedScan(image, 0.5, 'zeros'),
        'last tenth of the scan zeroed': damagedScan(image, 0.9, 'zeros'),
        'scan cut in half': damagedScan(image, 0.5, 'removed'),
        'scan cut short by a few bytes': Buffer.concat([image.subarray(0, -10), image.subarray(-2)]),
        'extra bytes before the end marker': Buffer.concat([image.subarray(0, -2), Buffer.alloc(64, 0x55), image.subarray(-2)]),
        'scan replaced by noise': Buffer.concat([image.subarray(0, start), Buffer.alloc(image.length - 2 - start, 0x5a), image.subarray(-2)]),
      }
      for (const [name, bytes] of Object.entries(cases)) {
        await assert.rejects(inspectImage(bytes), (f) => f instanceof ImageRejectedError && f.problem === 'IMAGE_INVALID', `${kind}: ${name}`)
      }
    }
  })

  test('entropy-coded data is checked code by code (sequential JPEG)', async () => {
    const cases: Record<string, [Buffer, string]> = {
      'no such Huffman code': [tinyJpeg({ scans: [Buffer.from([0x80])] }), 'Huffman code'],
      'AC coefficients past the 64th': [tinyJpeg({ scans: [Buffer.from([0x55, 0x7f])] }), 'AC position'],
      'data left after the last block': [tinyJpeg({ scans: [Buffer.from([0x0f, 0x00])] }), 'data after the last block'],
      'data ends before the last block': [tinyJpeg({ width: 64, scans: [Buffer.from([0x00])] }), 'scan data ends too early'],
      'restart marker missing': [tinyJpeg({ restartInterval: 1, scans: [Buffer.from([0x0f])] }), 'restart markers'],
      'restart marker out of order': [
        tinyJpeg({ restartInterval: 1, scans: [Buffer.from([0x3f, 0xff, 0xd1, 0x3f])] }), 'restart marker order'],
      'restart marker not expected': [tinyJpeg({ scans: [Buffer.from([0x3f, 0xff, 0xd0, 0x3f])] }), 'restart markers'],
      'data left before a restart marker': [
        tinyJpeg({ restartInterval: 1, scans: [Buffer.from([0x3f, 0x3f, 0xff, 0xd0, 0x3f])] }), 'data after the last block'],
    }
    for (const [name, [bytes, detail]] of Object.entries(cases)) {
      await assert.rejects(inspectImage(bytes), { name: 'ImageRejectedError', message: `IMAGE_INVALID: ${detail}` }, name)
    }
  })

  test('the decoder rejects what only it can see: a progressive JPEG with extra or missing scan data', async () => {
    const image = await encodedJpeg({ progressive: true })
    const extra = Buffer.concat([image.subarray(0, -2), Buffer.alloc(64, 0x55), image.subarray(-2)])
    await assert.rejects(inspectImage(extra), /IMAGE_INVALID: decoder: .*extraneous bytes/)
    await assert.rejects(inspectImage(Buffer.concat([image.subarray(0, -10), image.subarray(-2)])), /IMAGE_INVALID: decoder: .*premature end/)
  })

  test('limits: progressive JPEGs too large to hold in memory, and too many scans', async () => {
    // 7000x7000, three full-resolution components: 294 MB of coefficients, above MAX_COEFFICIENT_BYTES.
    await rejected(tinyJpeg({ frameMarker: 0xc2, width: 7000, height: 7000, components: 3 }), 'IMAGE_DIMENSIONS_TOO_LARGE')
    const scans = Array.from({ length: MAX_SCANS + 1 }, () => Buffer.from([0x0f]))
    await rejected(tinyJpeg({ scans }), 'IMAGE_INVALID')
  })

  test('lossless, hierarchical and arithmetic-coded JPEG are unsupported', async () => {
    for (const marker of [0xc3, 0xc5, 0xc9, 0xcb]) await rejected(withFrameMarker(marker), 'IMAGE_TYPE_UNSUPPORTED')
  })

  /** The fixture without every segment of one marker type before the scan. */
  function withoutSegments(bytes: Buffer, marker: number): Buffer {
    const kept: Buffer[] = [bytes.subarray(0, 2)]
    let pos = 2
    while (bytes[pos + 1] !== 0xda) {
      const end = pos + 2 + bytes.readUInt16BE(pos + 2)
      if (bytes[pos + 1] !== marker) kept.push(bytes.subarray(pos, end))
      pos = end
    }
    kept.push(bytes.subarray(pos))
    const result = Buffer.concat(kept)
    assert.ok(result.length < bytes.length)
    return result
  }

  test('structural errors are IMAGE_INVALID', async () => {
    const sos = base.indexOf(Buffer.from([0xff, 0xda]))
    const cases: Record<string, Buffer> = {
      'only SOI': base.subarray(0, 3),
      'no EOI': base.subarray(0, base.length - 2),
      'data after EOI': Buffer.concat([base, Buffer.from([0, 0])]),
      'no scan': Buffer.concat([base.subarray(0, sos), Buffer.from([0xff, 0xd9])]),
      'no quantization table': withoutSegments(base, 0xdb),
      'segment longer than the file': Buffer.concat([base.subarray(0, 4), Buffer.from([0xff, 0xff])]),
    }
    for (const [name, bytes] of Object.entries(cases)) {
      await assert.rejects(inspectImage(bytes), (f) => f instanceof ImageRejectedError && f.problem === 'IMAGE_INVALID', name)
    }
  })
})

describe('other content', () => {
  test('executables, PDFs, GIF, WebP, SVG and text are unsupported', async () => {
    const samples = [
      executable(), Buffer.from('%PDF-1.7\n'), Buffer.from('GIF89a'), Buffer.from('RIFF\0\0\0\0WEBPVP8 '),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('#!/bin/sh\necho hi\n'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xd8]),
    ]
    for (const bytes of samples) await rejected(bytes, 'IMAGE_TYPE_UNSUPPORTED')
  })
})
