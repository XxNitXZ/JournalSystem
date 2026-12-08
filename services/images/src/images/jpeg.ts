// JPEG checks (NIT-341; tightened in the NIT-309 review). An image is accepted only if all three layers accept it:
//
// 1. Structure: start and end markers, every segment's length, exactly one supported frame header (baseline, extended
//    sequential or progressive, 8-bit, Huffman-coded: what browsers display), well-formed quantization and Huffman
//    tables, scan headers that refer to the frame's components, entropy-coded data up to the end marker, and nothing
//    after it.
// 2. Entropy-coded data of sequential JPEGs (baseline and extended): every scan is walked code by code with its
//    Huffman tables, without computing a single pixel. Every code must exist in its table, coefficient sizes and
//    positions must be legal, restart markers must come in order at the declared interval, and each interval's data
//    must end where its last block ends (apart from the padding bits of the last byte). libjpeg does not report the
//    last case for sequential files (it stops reading after the last block), so without this a scan whose second half
//    is overwritten with zeros would pass.
// 3. A complete decode with libjpeg-turbo (jpegDecoder.ts), for every JPEG: any error or warning rejects the image.
//    For progressive JPEGs this is the check of the entropy-coded data (libjpeg reads all of their scans).
//
// Limits: at most MAX_PIXELS pixels and MAX_SIDE per side, at most MAX_SCANS scans, and, for JPEGs libjpeg must hold
// as a whole (progressive or several scans), at most MAX_COEFFICIENT_BYTES of coefficients. The walk yields to the
// event loop regularly, and its work is bounded by the file size (every block costs at least two bits).
//
// JPEG has no checksum. Damaged bytes that still form valid codes, in the right number, decode to other pixels; no
// decoder can tell them from an intact image.
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { checkDimensions, ImageRejectedError, invalid } from './imageErrors.ts'
import { decodeJpeg } from './jpegDecoder.ts'

/** More scans than any encoder writes (a progressive JPEG has about ten); each one costs libjpeg a pass over the image. */
export const MAX_SCANS = 100
/** Memory libjpeg needs for a progressive or multi-scan JPEG (2 bytes per DCT coefficient of the whole image). */
export const MAX_COEFFICIENT_BYTES = 128 * 1024 * 1024

// Frame types browsers decode: baseline (C0), extended sequential (C1), progressive (C2), all Huffman-coded.
const SEQUENTIAL_FRAMES = new Set([0xc0, 0xc1])
const PROGRESSIVE_FRAME = 0xc2
// Every other start-of-frame marker (lossless, hierarchical, arithmetic coding): valid JPEG, but not accepted.
const OTHER_FRAMES = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

interface Component { id: number; h: number; v: number }

interface Frame {
  marker: number
  width: number
  height: number
  components: Component[]
  hMax: number
  vMax: number
}

interface Scan {
  components: Array<{ component: Component; dc: HuffmanSpec | undefined; ac: HuffmanSpec | undefined }>
  spectralStart: number
  spectralEnd: number
  approximation: number
  restartInterval: number
  /** The entropy-coded bytes after the scan header, as in the file (stuffed bytes, restart markers). */
  data: Buffer
}

/** A Huffman table as defined in a DHT segment: code counts per length 1-16 and the symbols. */
interface HuffmanSpec { counts: Buffer; symbols: Buffer }

/** Checks a JPEG (structure, entropy-coded data, a complete decode) and returns its size. */
export async function inspectJpeg(data: Buffer): Promise<{ width: number; height: number }> {
  const { frame, scans } = parseJpeg(data)
  if (frame.marker === PROGRESSIVE_FRAME || scans.length > 1) {
    if (coefficientBytes(frame) > MAX_COEFFICIENT_BYTES) {
      throw new ImageRejectedError('IMAGE_DIMENSIONS_TOO_LARGE', 'too large for a progressive or multi-scan JPEG')
    }
  }
  if (SEQUENTIAL_FRAMES.has(frame.marker)) {
    const counter = { blocks: 0 }
    for (const scan of scans) await walkSequentialScan(frame, scan, counter)
  }
  await decodeJpeg(data)
  return { width: frame.width, height: frame.height }
}

// ---------------------------------------------------------------- structure

function parseJpeg(data: Buffer): { frame: Frame; scans: Scan[] } {
  let pos = 2
  let frame: Frame | undefined
  const quantization = new Set<number>()
  const dcTables: Array<HuffmanSpec | undefined> = []
  const acTables: Array<HuffmanSpec | undefined> = []
  let restartInterval = 0
  const scans: Scan[] = []
  for (;;) {
    if (pos >= data.length || data[pos] !== 0xff) throw invalid('marker expected')
    while (pos < data.length && data[pos] === 0xff) pos += 1 // fill bytes
    if (pos >= data.length) throw invalid('truncated')
    const marker = data[pos]!
    pos += 1
    if (marker === 0xd9) { // EOI
      if (!frame || scans.length === 0) throw invalid('end before image data')
      if (pos !== data.length) throw invalid('data after end of image')
      return { frame, scans }
    }
    if (marker === 0xd8 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) throw invalid('misplaced marker')
    if (marker === 0x01) continue // TEM: no length
    if (pos + 2 > data.length) throw invalid('truncated segment')
    const length = data.readUInt16BE(pos)
    if (length < 2 || pos + length > data.length) throw invalid('segment length')
    const segment = data.subarray(pos + 2, pos + length)
    pos += length

    if (SEQUENTIAL_FRAMES.has(marker) || marker === PROGRESSIVE_FRAME) {
      if (frame) throw invalid('second frame header')
      frame = parseFrame(marker, segment)
    } else if (OTHER_FRAMES.has(marker)) {
      throw new ImageRejectedError('IMAGE_TYPE_UNSUPPORTED', 'JPEG coding process')
    } else if (marker === 0xdb) {
      parseQuantization(segment, quantization)
    } else if (marker === 0xc4) {
      parseHuffman(segment, dcTables, acTables)
    } else if (marker === 0xdd) { // DRI
      if (segment.length !== 2) throw invalid('restart interval')
      restartInterval = segment.readUInt16BE(0)
    } else if (marker === 0xda) { // SOS, followed by entropy-coded data
      if (!frame || quantization.size === 0) throw invalid('scan before frame or tables')
      if (scans.length >= MAX_SCANS) throw invalid('too many scans')
      const start = pos
      pos = endOfEntropyData(data, pos)
      if (pos === start) throw invalid('empty scan')
      scans.push(parseScan(frame, segment, dcTables, acTables, restartInterval, data.subarray(start, pos)))
    }
    // Every other segment (APPn, COM, DNL, …) is skipped by its length.
  }
}

function parseFrame(marker: number, segment: Buffer): Frame {
  if (segment.length < 6) throw invalid('frame header')
  const precision = segment[0]!
  const height = segment.readUInt16BE(1)
  const width = segment.readUInt16BE(3)
  const count = segment[5]!
  if (precision === 12) throw new ImageRejectedError('IMAGE_TYPE_UNSUPPORTED', '12-bit JPEG')
  if (precision !== 8 || count < 1 || count > 4 || segment.length !== 6 + 3 * count) throw invalid('frame header')
  checkDimensions(width, height)
  const components: Component[] = []
  for (let i = 0; i < count; i++) {
    const id = segment[6 + 3 * i]!
    const sampling = segment[7 + 3 * i]!
    const h = sampling >> 4, v = sampling & 15
    if (h < 1 || h > 4 || v < 1 || v > 4 || segment[8 + 3 * i]! > 3) throw invalid('frame component')
    if (components.some((c) => c.id === id)) throw invalid('duplicate component')
    components.push({ id, h, v })
  }
  return {
    marker, width, height, components,
    hMax: Math.max(...components.map((c) => c.h)),
    vMax: Math.max(...components.map((c) => c.v)),
  }
}

function parseQuantization(segment: Buffer, defined: Set<number>): void {
  if (segment.length === 0) throw invalid('quantization table')
  for (let pos = 0; pos < segment.length;) {
    const precision = segment[pos]! >> 4, id = segment[pos]! & 15
    if (precision > 1 || id > 3) throw invalid('quantization table')
    pos += 1 + 64 * (precision + 1)
    if (pos > segment.length) throw invalid('quantization table')
    defined.add(id)
  }
}

function parseHuffman(segment: Buffer, dc: Array<HuffmanSpec | undefined>, ac: Array<HuffmanSpec | undefined>): void {
  if (segment.length === 0) throw invalid('Huffman table')
  for (let pos = 0; pos < segment.length;) {
    if (pos + 17 > segment.length) throw invalid('Huffman table')
    const tableClass = segment[pos]! >> 4, id = segment[pos]! & 15
    if (tableClass > 1 || id > 3) throw invalid('Huffman table')
    const counts = segment.subarray(pos + 1, pos + 17)
    const total = counts.reduce((sum, n) => sum + n, 0)
    if (total === 0 || total > 256 || pos + 17 + total > segment.length) throw invalid('Huffman table')
    const spec = { counts, symbols: segment.subarray(pos + 17, pos + 17 + total) }
    if (tableClass === 0) dc[id] = spec
    else ac[id] = spec
    pos += 17 + total
  }
}

function parseScan(
  frame: Frame, segment: Buffer, dc: ReadonlyArray<HuffmanSpec | undefined>, ac: ReadonlyArray<HuffmanSpec | undefined>,
  restartInterval: number, data: Buffer,
): Scan {
  const count = segment[0] ?? 0
  if (count < 1 || count > frame.components.length || segment.length !== 4 + 2 * count) throw invalid('scan header')
  const components: Scan['components'] = []
  for (let i = 0; i < count; i++) {
    const component = frame.components.find((c) => c.id === segment[1 + 2 * i])
    if (!component || components.some((c) => c.component === component)) throw invalid('scan component')
    const tables = segment[2 + 2 * i]!
    components.push({ component, dc: dc[tables >> 4], ac: ac[tables & 15] })
  }
  return {
    components,
    spectralStart: segment[1 + 2 * count]!,
    spectralEnd: segment[2 + 2 * count]!,
    approximation: segment[3 + 2 * count]!,
    restartInterval,
    data,
  }
}

/** The position of the marker that ends the entropy-coded data starting at `pos` (stuffed 0xFF00 and RSTn are data). */
function endOfEntropyData(data: Buffer, pos: number): number {
  while (pos < data.length) {
    if (data[pos] !== 0xff) { pos += 1; continue }
    const next = data[pos + 1]
    if (next === undefined) break
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { pos += 2; continue }
    if (next === 0xff) { pos += 1; continue }
    return pos
  }
  throw invalid('truncated scan')
}

/** Bytes libjpeg allocates for the coefficients of the whole image (jdcoefct.c: blocks rounded up to the MCU). */
function coefficientBytes(frame: Frame): number {
  let blocks = 0
  for (const c of frame.components) {
    const across = Math.ceil(Math.ceil((frame.width * c.h) / frame.hMax) / 8)
    const down = Math.ceil(Math.ceil((frame.height * c.v) / frame.vMax) / 8)
    blocks += Math.ceil(across / c.h) * c.h * Math.ceil(down / c.v) * c.v
  }
  return blocks * 64 * 2
}

// ---------------------------------------------------------------- entropy-coded data (sequential)

/** A Huffman decoding table: codes up to 9 bits by direct lookup, longer ones by the canonical code ranges. */
class Huffman {
  private readonly fast = new Uint16Array(512) // (length << 8) | symbol; 0: longer than 9 bits or not a code
  private readonly maxCode = new Int32Array(17).fill(-1)
  private readonly offset = new Int32Array(17)
  private readonly symbols: Buffer

  constructor(spec: HuffmanSpec) {
    this.symbols = spec.symbols
    let code = 0, index = 0
    for (let length = 1; length <= 16; length++) {
      this.offset[length] = index - code
      for (let i = 0; i < spec.counts[length - 1]!; i++) {
        if (code >= 1 << length) throw invalid('Huffman table')
        if (length <= 9) {
          const first = code << (9 - length)
          this.fast.fill((length << 8) | spec.symbols[index]!, first, first + (1 << (9 - length)))
        }
        code += 1
        index += 1
      }
      if (spec.counts[length - 1]! > 0) this.maxCode[length] = code - 1
      code <<= 1
    }
  }

  decode(bits: BitReader): number {
    const peek = bits.peek16()
    const entry = this.fast[peek >>> 7]!
    if (entry !== 0) {
      bits.skip(entry >>> 8)
      return entry & 0xff
    }
    for (let length = 10; length <= 16; length++) {
      const code = peek >>> (16 - length)
      if (code <= this.maxCode[length]!) {
        bits.skip(length)
        return this.symbols[code + this.offset[length]!]!
      }
    }
    throw invalid('Huffman code')
  }
}

/** Reads bits from unstuffed entropy-coded bytes; past the end it reads zeros (the caller checks `overrun`). */
class BitReader {
  private position = 0
  private readonly bytes: Buffer
  private readonly length: number

  constructor(bytes: Buffer) {
    this.bytes = bytes
    this.length = bytes.length * 8
  }

  peek16(): number {
    const i = this.position >>> 3
    const word = ((this.bytes[i] ?? 0) << 16) | ((this.bytes[i + 1] ?? 0) << 8) | (this.bytes[i + 2] ?? 0)
    return (word >>> (8 - (this.position & 7))) & 0xffff
  }

  skip(count: number): void {
    this.position += count
  }

  get overrun(): boolean {
    return this.position > this.length
  }

  /** Bits left after the last block; up to 7 are padding to the byte boundary. */
  get remaining(): number {
    return this.length - this.position
  }
}

/** The scan's data split at its restart markers, with the stuffed zero bytes removed, and the markers' numbers. */
function splitAtRestartMarkers(data: Buffer): { intervals: Buffer[]; markers: number[] } {
  const out = Buffer.allocUnsafe(data.length)
  const intervals: Buffer[] = []
  const markers: number[] = []
  let length = 0, intervalStart = 0
  for (let i = 0; i < data.length;) {
    if (data[i] !== 0xff) {
      out[length++] = data[i++]!
      continue
    }
    let j = i + 1
    while (j < data.length && data[j] === 0xff) j += 1 // fill bytes before a marker
    if (j >= data.length) break // fill bytes before the marker that ends the scan
    if (data[j] === 0x00) {
      out[length++] = 0xff
    } else { // RSTn: endOfEntropyData stops at every other marker
      intervals.push(out.subarray(intervalStart, length))
      markers.push(data[j]! & 7)
      intervalStart = length
    }
    i = j + 1
  }
  intervals.push(out.subarray(intervalStart, length))
  return { intervals, markers }
}

/** Walks every block of a sequential scan; throws IMAGE_INVALID at the first inconsistency. */
async function walkSequentialScan(frame: Frame, scan: Scan, counter: { blocks: number }): Promise<void> {
  if (scan.spectralStart !== 0 || scan.spectralEnd !== 63 || scan.approximation !== 0) throw invalid('scan parameters')
  const tables = new Map<HuffmanSpec, Huffman>()
  const table = (spec: HuffmanSpec | undefined) => {
    if (!spec) throw invalid('missing Huffman table')
    let built = tables.get(spec)
    if (!built) tables.set(spec, (built = new Huffman(spec)))
    return built
  }
  // The blocks of one MCU, each with its DC and AC table.
  const units: Array<[Huffman, Huffman]> = []
  let mcus: number
  if (scan.components.length === 1) {
    // Non-interleaved: one block per MCU, over the component's own size.
    const { component: c, dc, ac } = scan.components[0]!
    units.push([table(dc), table(ac)])
    mcus = Math.ceil(Math.ceil((frame.width * c.h) / frame.hMax) / 8)
      * Math.ceil(Math.ceil((frame.height * c.v) / frame.vMax) / 8)
  } else {
    for (const { component: c, dc, ac } of scan.components) {
      for (let i = 0; i < c.h * c.v; i++) units.push([table(dc), table(ac)])
    }
    if (units.length > 10) throw invalid('MCU size')
    mcus = Math.ceil(frame.width / (8 * frame.hMax)) * Math.ceil(frame.height / (8 * frame.vMax))
  }

  const { intervals, markers } = splitAtRestartMarkers(scan.data)
  const perInterval = scan.restartInterval > 0 ? scan.restartInterval : mcus
  if (intervals.length !== Math.ceil(mcus / perInterval)) throw invalid('restart markers')
  if (markers.some((marker, i) => marker !== i % 8)) throw invalid('restart marker order')

  let left = mcus
  for (const interval of intervals) {
    const bits = new BitReader(interval)
    const count = Math.min(perInterval, left)
    for (let m = 0; m < count; m++) {
      for (const [dc, ac] of units) decodeBlock(bits, dc, ac)
      if (bits.overrun) throw invalid('scan data ends too early')
      counter.blocks += units.length
      if (counter.blocks >= 16_384) {
        counter.blocks = 0
        await yieldToEventLoop()
      }
    }
    if (bits.remaining >= 8) throw invalid('data after the last block')
    left -= count
  }
}

/** Skips one 8x8 block: a DC difference and up to 63 AC coefficients (8-bit precision). */
function decodeBlock(bits: BitReader, dc: Huffman, ac: Huffman): void {
  const size = dc.decode(bits)
  if (size > 11) throw invalid('DC coefficient')
  bits.skip(size)
  for (let k = 1; k < 64;) {
    const symbol = ac.decode(bits)
    const run = symbol >> 4, size = symbol & 15
    if (size === 0) {
      if (run === 0) return // end of block
      if (run !== 15) throw invalid('AC symbol')
      k += 16 // sixteen zeros
      if (k > 64) throw invalid('AC position')
      continue
    }
    k += run
    if (k > 63 || size > 10) throw invalid('AC coefficient')
    bits.skip(size)
    k += 1
  }
}
