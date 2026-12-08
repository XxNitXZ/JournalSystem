// Drawing the annotations (US-04.03, NIT-347) with the native Canvas 2D API. The same functions draw on the display
// canvas (scaled to the screen) and on the export canvas (the original resolution, or a lower one the user chose), so
// what is saved is what was shown. They only use `Surface`, a part of CanvasRenderingContext2D, so the tests can
// record the calls in Node.
import type { Annotation, Point, Size, Stroke, TextAnnotation } from './annotationModel.ts'
import { exportable, scaledSize } from './annotationModel.ts'

export type Surface = Pick<CanvasRenderingContext2D,
  'save' | 'restore' | 'setTransform' | 'clearRect' | 'drawImage' | 'beginPath' | 'moveTo' | 'lineTo' | 'stroke' | 'arc'
  | 'fill' | 'fillText' | 'strokeText' | 'measureText' | 'strokeRect' | 'setLineDash'
  | 'lineCap' | 'lineJoin' | 'lineWidth' | 'strokeStyle' | 'fillStyle' | 'font' | 'textBaseline'
  | 'imageSmoothingEnabled' | 'imageSmoothingQuality'>

/** The font of text annotations; the size is in the units of the current transform (image pixels). */
export function textFont(size: number): string {
  return `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`
}

const LIGHT = new Set(['#ffffff', '#fdd835'])
/** Text gets a thin outline in a contrasting color, so it stays readable on any part of an image. */
export const outlineFor = (color: string): string => (LIGHT.has(color.toLowerCase()) ? '#000000' : '#ffffff')

/** The width of a text annotation in image pixels. */
export function measureText(surface: Surface, item: TextAnnotation): number {
  surface.save()
  surface.font = textFont(item.size)
  const width = surface.measureText(item.text).width
  surface.restore()
  return width
}

/** Draws a stroke, or only its segments from point `from` on (to extend a stroke in progress). */
export function drawStroke(surface: Surface, stroke: Pick<Stroke, 'color' | 'width' | 'points'>, from = 0): void {
  const points = stroke.points
  if (points.length === 0) return
  surface.save()
  surface.strokeStyle = stroke.color
  surface.fillStyle = stroke.color
  surface.lineWidth = stroke.width
  surface.lineCap = 'round'
  surface.lineJoin = 'round'
  const first = points[0]!
  if (points.length === 1) {
    // A tap: a dot as wide as the line.
    surface.beginPath()
    surface.arc(first.x, first.y, stroke.width / 2, 0, Math.PI * 2)
    surface.fill()
  } else {
    const start = Math.max(0, Math.min(from, points.length - 2))
    surface.beginPath()
    surface.moveTo(points[start]!.x, points[start]!.y)
    for (let i = start + 1; i < points.length; i++) surface.lineTo(points[i]!.x, points[i]!.y)
    surface.stroke()
  }
  surface.restore()
}

export function drawText(surface: Surface, item: TextAnnotation): void {
  surface.save()
  surface.font = textFont(item.size)
  surface.textBaseline = 'top'
  surface.lineJoin = 'round'
  surface.lineWidth = Math.max(1, item.size / 8)
  surface.strokeStyle = outlineFor(item.color)
  surface.strokeText(item.text, item.x, item.y)
  surface.fillStyle = item.color
  surface.fillText(item.text, item.x, item.y)
  surface.restore()
}

export function drawAnnotations(surface: Surface, annotations: readonly Annotation[]): void {
  for (const item of annotations) {
    if (item.kind === 'stroke') drawStroke(surface, item)
    else drawText(surface, item)
  }
}

/** Replaces the position of one text (a text being dragged) without changing the model. */
export function withTextAt(annotations: readonly Annotation[], id: number, at: Point): readonly Annotation[] {
  return annotations.map((item) => (item.kind === 'text' && item.id === id ? { ...item, x: at.x, y: at.y } : item))
}

/**
 * The display canvas: the image (already scaled to the backing size in `base`), the annotations in image pixels
 * scaled to the canvas, and a dashed frame around the selected text (only on screen, never exported).
 */
export function renderScene(surface: Surface, base: CanvasImageSource | null, backing: Size, image: Size,
  annotations: readonly Annotation[], selected: number | null = null): void {
  surface.setTransform(1, 0, 0, 1, 0, 0)
  surface.clearRect(0, 0, backing.width, backing.height)
  if (base) surface.drawImage(base, 0, 0, backing.width, backing.height)
  const scale = backing.width / image.width
  surface.setTransform(scale, 0, 0, scale, 0, 0)
  drawAnnotations(surface, annotations)
  const chosen = annotations.find((item) => item.kind === 'text' && item.id === selected)
  if (chosen?.kind === 'text') {
    const pad = 4 / scale
    surface.save()
    surface.setLineDash([6 / scale, 4 / scale])
    surface.lineWidth = 1.5 / scale
    surface.strokeStyle = '#1e88e5'
    surface.strokeRect(chosen.x - pad, chosen.y - pad, measureText(surface, chosen) + 2 * pad, chosen.size * 1.25 + 2 * pad)
    surface.restore()
  }
}

/** Sets the transform for drawing a stroke in progress straight onto the display canvas (image pixels). */
export function setImageUnits(surface: Surface, backing: Size, image: Size): void {
  const scale = backing.width / image.width
  surface.setTransform(scale, 0, 0, scale, 0, 0)
}

// ---------------------------------------------------------------- export

/** Why an export did not produce a PNG. */
export class ExportError extends Error {
  readonly reason: 'canvas' | 'encode' | 'limits'
  readonly size: Size

  constructor(reason: 'canvas' | 'encode' | 'limits', size: Size) {
    super(`export failed: ${reason} at ${size.width}x${size.height}`)
    this.name = 'ExportError'
    this.reason = reason
    this.size = size
  }
}

/** How the export gets a canvas and a PNG from it: the browser's in ImageEditor, a recording fake in the tests. */
export interface ExportCanvases<C> {
  /** A canvas of exactly this size that really works (null if the browser cannot provide one). */
  create(size: Size): { canvas: C; surface: Surface } | null
  /** The canvas as PNG (null if the browser failed to encode it). */
  toPng(canvas: C): Promise<Blob | null>
  /** Frees the canvas' memory at once. */
  release(canvas: C): void
}

/**
 * The flattened PNG: the original image and the annotations drawn into one canvas of the original size times
 * `factor` (1 = original resolution; the user must have chosen a lower one explicitly). The canvas exists only
 * during the export and is released afterwards, also when it fails. Throws ExportError.
 */
export async function exportAnnotatedPng<C>(source: CanvasImageSource, image: Size, annotations: readonly Annotation[],
  factor: number, canvases: ExportCanvases<C>): Promise<Blob> {
  const size = scaledSize(image, factor)
  if (!exportable(size)) throw new ExportError('limits', size)
  const created = canvases.create(size)
  if (!created) throw new ExportError('canvas', size)
  try {
    const { canvas, surface } = created
    surface.setTransform(1, 0, 0, 1, 0, 0)
    surface.clearRect(0, 0, size.width, size.height)
    surface.imageSmoothingEnabled = true
    surface.imageSmoothingQuality = 'high'
    surface.drawImage(source, 0, 0, size.width, size.height)
    surface.setTransform(size.width / image.width, 0, 0, size.height / image.height, 0, 0)
    drawAnnotations(surface, annotations)
    const png = await canvases.toPng(canvas)
    if (!png || png.size === 0) throw new ExportError('encode', size)
    return png
  } finally {
    canvases.release(created.canvas)
  }
}
