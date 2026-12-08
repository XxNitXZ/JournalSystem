// The annotation editor's model (US-04.03, NIT-347): pure functions, no DOM, so every rule here is tested in Node.
//
// Annotations are vectors in ORIGINAL IMAGE PIXELS: a stroke is a list of points with a color and a width, a text has
// a position, a size and a color. The display canvas and the export canvas only draw them at their own scale, so the
// saved PNG is as sharp as the original allows and a line looks as thick as it looked while drawing.

/** A point in original image pixels (0,0 = top left corner). */
export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export interface Stroke {
  kind: 'stroke'
  id: number
  color: string
  /** Line width in image pixels. */
  width: number
  points: readonly Point[]
}

export interface TextAnnotation {
  kind: 'text'
  id: number
  color: string
  /** Font size in image pixels. */
  size: number
  /** Top left corner of the text, in image pixels. */
  x: number
  y: number
  text: string
}

export type Annotation = Stroke | TextAnnotation

// ---------------------------------------------------------------- choices offered in the toolbar

/** Drawing colors, each with a name (the color is never the only label). */
export const COLORS = [
  { name: 'Red', value: '#e53935' },
  { name: 'Yellow', value: '#fdd835' },
  { name: 'Green', value: '#43a047' },
  { name: 'Blue', value: '#1e88e5' },
  { name: 'Black', value: '#000000' },
  { name: 'White', value: '#ffffff' },
] as const

/** Line widths in CSS pixels on screen, converted to image pixels when a stroke starts. */
export const STROKE_WIDTHS = [
  { name: 'Thin', px: 2 },
  { name: 'Medium', px: 4 },
  { name: 'Thick', px: 8 },
  { name: 'Very thick', px: 16 },
] as const

/** Text sizes in CSS pixels on screen, converted to image pixels when the text is placed. */
export const TEXT_SIZES = [
  { name: 'Small', px: 16 },
  { name: 'Medium', px: 24 },
  { name: 'Large', px: 36 },
] as const

// ---------------------------------------------------------------- limits (memory and size)

/** Most annotations in one editing session. */
export const MAX_ANNOTATIONS = 500
/** Most points of one stroke; a longer stroke simply ends there. */
export const MAX_POINTS_PER_STROKE = 5_000
/** Most points of all strokes together. */
export const MAX_TOTAL_POINTS = 100_000
/** Most undo steps kept; the oldest are forgotten first. */
export const MAX_UNDO = 100
/** Longest text annotation (characters). */
export const MAX_TEXT_LENGTH = 200
/** A new point closer than this to the previous one (in CSS pixels on screen) adds nothing visible and is skipped. */
export const MIN_POINT_DISTANCE_CSS = 0.75

// ---------------------------------------------------------------- the editing state and its undo history

export interface EditorState {
  annotations: readonly Annotation[]
  /** Earlier versions of `annotations`, most recent last (each step shares the unchanged annotations). */
  undoStack: readonly (readonly Annotation[])[]
  nextId: number
  /** Increases with every change, also an undo: a save of one revision can be retried, a new revision is new. */
  revision: number
}

export const emptyEditor: EditorState = { annotations: [], undoStack: [], nextId: 1, revision: 0 }

export type EditResult = { state: EditorState; refused?: undefined } | { state: EditorState; refused: string }

function commit(state: EditorState, annotations: readonly Annotation[], nextId = state.nextId): EditorState {
  const undoStack = [...state.undoStack, state.annotations]
  return {
    annotations,
    undoStack: undoStack.length > MAX_UNDO ? undoStack.slice(undoStack.length - MAX_UNDO) : undoStack,
    nextId,
    revision: state.revision + 1,
  }
}

export function totalPoints(annotations: readonly Annotation[]): number {
  return annotations.reduce((sum, item) => sum + (item.kind === 'stroke' ? item.points.length : 0), 0)
}

/** Why another annotation can't be added, or null. */
export function additionRefused(state: EditorState, points = 0): string | null {
  if (state.annotations.length >= MAX_ANNOTATIONS) return `At most ${MAX_ANNOTATIONS} annotations can be added to one image.`
  if (totalPoints(state.annotations) + points > MAX_TOTAL_POINTS) return 'The drawing is too detailed to add more lines. Save it or undo some lines.'
  return null
}

/** Adds a finished stroke (at least one point). */
export function addStroke(state: EditorState, stroke: Omit<Stroke, 'kind' | 'id'>): EditResult {
  if (stroke.points.length === 0) return { state }
  const refused = additionRefused(state, stroke.points.length)
  if (refused) return { state, refused }
  const item: Stroke = { kind: 'stroke', id: state.nextId, color: stroke.color, width: stroke.width, points: stroke.points }
  return { state: commit(state, [...state.annotations, item], state.nextId + 1) }
}

/** Adds a text; blank text adds nothing. The text is trimmed and cut at MAX_TEXT_LENGTH characters. */
export function addText(state: EditorState, text: Omit<TextAnnotation, 'kind' | 'id'>): EditResult & { id?: number } {
  const value = cleanText(text.text)
  if (value === '') return { state }
  const refused = additionRefused(state)
  if (refused) return { state, refused }
  const item: TextAnnotation = { ...text, kind: 'text', id: state.nextId, text: value }
  return { state: commit(state, [...state.annotations, item], state.nextId + 1), id: item.id }
}

/** Moves a text to a new top left corner (kept inside the image); one undo step. Nothing changes for an unknown id. */
export function moveText(state: EditorState, id: number, to: Point, image: Size): EditorState {
  const index = state.annotations.findIndex((item) => item.kind === 'text' && item.id === id)
  const current = state.annotations[index]
  if (!current || current.kind !== 'text') return state
  const x = clamp(to.x, 0, image.width - 1)
  const y = clamp(to.y, 0, image.height - 1)
  if (x === current.x && y === current.y) return state
  const annotations = state.annotations.slice()
  annotations[index] = { ...current, x, y }
  return commit(state, annotations)
}

/** Back to the version before the latest change (a stroke, a text, a move). */
export function undo(state: EditorState): EditorState {
  const previous = state.undoStack.at(-1)
  if (previous === undefined) return state
  return { ...state, annotations: previous, undoStack: state.undoStack.slice(0, -1), revision: state.revision + 1 }
}

export const canUndo = (state: EditorState): boolean => state.undoStack.length > 0
/** True when saving would store something other than the original: there is at least one annotation. */
export const hasChanges = (state: EditorState): boolean => state.annotations.length > 0

/** Single line, trimmed, no control characters, at most MAX_TEXT_LENGTH characters (code points). */
export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return Array.from(flat).slice(0, MAX_TEXT_LENGTH).join('')
}

// ---------------------------------------------------------------- strokes in progress

/**
 * Appends a point to a stroke in progress unless it is too close to the previous one (`minDistance`, image pixels) or
 * the stroke is full. Returns the same array when nothing was added.
 */
export function appendPoint(points: readonly Point[], point: Point, minDistance: number): readonly Point[] {
  if (points.length >= MAX_POINTS_PER_STROKE) return points
  const last = points.at(-1)
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < minDistance) return points
  return [...points, point]
}

// ---------------------------------------------------------------- geometry: screen <-> image

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** The on-screen rectangle of the canvas (getBoundingClientRect). */
export interface ScreenRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * A pointer position (clientX/clientY, CSS pixels) to original image pixels, whatever size the canvas is shown at:
 * the canvas shows the whole image stretched to its rectangle. Clamped to the image.
 */
export function toImagePoint(clientX: number, clientY: number, rect: ScreenRect, image: Size): Point {
  const x = ((clientX - rect.left) / rect.width) * image.width
  const y = ((clientY - rect.top) / rect.height) * image.height
  return { x: clamp(x, 0, image.width), y: clamp(y, 0, image.height) }
}

/** Image pixels per CSS pixel at the current display size (a 4000 px image shown 800 px wide: 5). */
export const imagePixelsPerCssPixel = (rect: ScreenRect, image: Size): number => image.width / rect.width

/** Images smaller than the editor are shown at most this much enlarged. */
export const MAX_DISPLAY_UPSCALE = 4

/** The CSS size that shows the whole image inside `available`, aspect ratio kept. */
export function displaySize(image: Size, available: Size): Size {
  const scale = Math.min(available.width / image.width, available.height / image.height, MAX_DISPLAY_UPSCALE)
  const safe = Number.isFinite(scale) && scale > 0 ? scale : 1
  return { width: Math.max(1, Math.floor(image.width * safe)), height: Math.max(1, Math.floor(image.height * safe)) }
}

/** Largest display canvas (backing store) in pixels: enough for a sharp picture on a 4K screen, cheap in memory. */
export const MAX_DISPLAY_PIXELS = 16_000_000

/**
 * The display canvas' backing size for a CSS size: devicePixelRatio times larger, so lines are sharp on high
 * resolution screens, but never more than MAX_DISPLAY_PIXELS (and never more than the image itself needs).
 */
export function backingSize(css: Size, devicePixelRatio: number, image: Size): Size {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  let width = css.width * dpr
  let height = css.height * dpr
  const cap = Math.min(1, Math.sqrt(MAX_DISPLAY_PIXELS / (width * height)), Math.max(1, image.width) / width * MAX_DISPLAY_UPSCALE)
  width *= cap
  height *= cap
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
}

/** The text box of a text annotation: `measure` gives the rendered width of its text in image pixels. */
export function textBox(item: TextAnnotation, measure: (item: TextAnnotation) => number) {
  return { left: item.x, top: item.y, right: item.x + measure(item), bottom: item.y + item.size * 1.25 }
}

/** The topmost text whose box (plus `slop` image pixels) contains the point, or null. */
export function hitText(annotations: readonly Annotation[], point: Point, measure: (item: TextAnnotation) => number,
  slop = 0): TextAnnotation | null {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const item = annotations[i]
    if (item?.kind !== 'text') continue
    const box = textBox(item, measure)
    if (point.x >= box.left - slop && point.x <= box.right + slop && point.y >= box.top - slop && point.y <= box.bottom + slop) return item
  }
  return null
}

// ---------------------------------------------------------------- export size

/** The largest PNG MediCore Images stores (10 MiB), the same limit as an upload. */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024
/** The largest image MediCore Images accepts (pixels and side); a canvas larger than this is never created. */
export const MAX_EXPORT_PIXELS = 50_000_000
export const MAX_EXPORT_SIDE = 30_000

/** The size of the exported image at `factor` (1 = original resolution), aspect ratio kept, at least 1×1. */
export function scaledSize(image: Size, factor: number): Size {
  return { width: Math.max(1, Math.round(image.width * factor)), height: Math.max(1, Math.round(image.height * factor)) }
}

/** True if a size may be exported at all (MediCore's own limits). */
export const exportable = (size: Size): boolean =>
  size.width <= MAX_EXPORT_SIDE && size.height <= MAX_EXPORT_SIDE && size.width * size.height <= MAX_EXPORT_PIXELS

/** A proposed lower resolution: the factor and the resulting size. */
export interface Reduction {
  factor: number
  width: number
  height: number
}

/**
 * A smaller resolution whose PNG should fit in `limit` bytes, after an export at `factor` gave `bytes`. A PNG's size
 * grows roughly with its pixel count, so the factor shrinks with the square root of the ratio, with a 10 % margin; it
 * is always clearly below the current factor (at most 90 % of it) and rounded down to whole percent. Null if even
 * 1 % of the original would be needed (the user is told; nothing is saved).
 */
export function proposeReduction(image: Size, factor: number, bytes: number, limit = MAX_EXPORT_BYTES): Reduction | null {
  const estimate = factor * Math.sqrt((limit * 0.9) / bytes)
  const next = Math.floor(Math.min(estimate, factor * 0.9) * 100) / 100
  if (!(next >= 0.01)) return null
  return { factor: next, ...scaledSize(image, next) }
}

/** A start factor for images the browser or MediCore cannot handle at full size (pixels, side). */
export function largestExportableFactor(image: Size, maxPixels = MAX_EXPORT_PIXELS, maxSide = MAX_EXPORT_SIDE): number {
  const factor = Math.min(1, Math.sqrt(maxPixels / (image.width * image.height)), maxSide / image.width, maxSide / image.height)
  return Math.floor(factor * 100) / 100
}

// ---------------------------------------------------------------- submissions (idempotency)

/** A random UUID (v4) for the Idempotency-Key of one submission. */
export function newSubmissionKey(random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  const bytes = random(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
