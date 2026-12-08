import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Pencil, Type, Undo2 } from 'lucide-react'
import Alert from '../../../components/ui/Alert.tsx'
import LoadingState from '../../../components/ui/LoadingState.tsx'
import { imageAlt, imageEditorLoadError } from '../imageForm.ts'
import { fetchImageBytes, saveAnnotatedImage } from '../imageService.ts'
import type { PatientImage } from '../types.ts'
import {
  addStroke, addText, appendPoint, backingSize, canUndo, clamp, COLORS, displaySize, emptyEditor, hasChanges, hitText,
  imagePixelsPerCssPixel, MAX_TEXT_LENGTH, MIN_POINT_DISTANCE_CSS, moveText, newSubmissionKey, STROKE_WIDTHS, TEXT_SIZES,
  toImagePoint, undo, type Annotation, type EditorState, type Point, type Reduction, type Size,
} from './annotationModel.ts'
import {
  drawStroke, exportAnnotatedPng, measureText, renderScene, setImageUnits, withTextAt, type ExportCanvases,
} from './annotationRenderer.ts'
import { AnnotationSaver } from './annotationSave.ts'

type Tool = 'draw' | 'text'

export type EditorLoad = { status: 'loading' } | { status: 'failed'; message: string }
  | { status: 'ready'; source: ImageBitmap; size: Size }

export type EditorSave = { status: 'idle' } | { status: 'saving'; label: string }
  | { status: 'needs-reduction'; reason: 'bytes' | 'canvas'; bytes: number | null; tried: Size; reduction: Reduction | null }
  | { status: 'failed'; message: string; canRetry: boolean; factor: number }

/** A drawing or dragging gesture of one pointer (mouse, pen or finger), from pointerdown to pointerup. */
type Gesture =
  | { kind: 'stroke'; pointerId: number; points: readonly Point[]; color: string; width: number; minDistance: number }
  | { kind: 'move'; pointerId: number; id: number; grab: Point; at: Point }

/** A text being typed: where it goes (image pixels) and its size in image pixels. */
interface Draft {
  x: number
  y: number
  size: number
  color: string
}

class ImageDecodeError extends Error {
  constructor() {
    super('the image could not be decoded')
    this.name = 'ImageDecodeError'
  }
}

/** The browser's canvases for the export: one canvas of exactly the size asked for, checked to really work. */
const browserCanvases: ExportCanvases<HTMLCanvasElement> = {
  create(size) {
    const canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const surface = canvas.getContext('2d')
    if (!surface || canvas.width !== size.width || canvas.height !== size.height) return null
    // A canvas beyond the browser's limits may exist but draw nothing: probe its last pixel.
    surface.fillStyle = '#010203'
    surface.fillRect(size.width - 1, size.height - 1, 1, 1)
    const probe = surface.getImageData(size.width - 1, size.height - 1, 1, 1).data
    if (probe[0] !== 1 || probe[1] !== 2 || probe[2] !== 3 || probe[3] !== 255) {
      canvas.width = 0
      canvas.height = 0
      return null
    }
    return { canvas, surface }
  },
  toPng: (canvas) => new Promise((resolve) => canvas.toBlob(resolve, 'image/png')),
  release(canvas) {
    canvas.width = 0
    canvas.height = 0
  },
}

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

const formatBytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`
const formatSize = (size: Size) => `${size.width} × ${size.height} pixels`

/**
 * The annotation editor (US-04.03): a modal dialog in which a DOCTOR draws and writes on an original image and saves
 * the result as a NEW image (a flattened PNG). The original is never changed; Cancel discards everything.
 *
 * Exported state props are for rendering tests only.
 */
export default function ImageEditor({ image, onSaved, onClose, initialLoad, initialSave, initialEditor }: {
  image: PatientImage
  onSaved: (copy: PatientImage) => void
  onClose: () => void
  initialLoad?: EditorLoad
  initialSave?: EditorSave
  initialEditor?: EditorState
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const base = useRef<HTMLCanvasElement | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const draftInput = useRef<HTMLInputElement>(null)
  const draftRef = useRef<Draft | null>(null)
  const keepEditing = useRef<HTMLButtonElement>(null)
  const saver = useRef<AnnotationSaver | null>(null)
  const lifecycle = useRef<AbortController | null>(null)

  const [load, setLoad] = useState<EditorLoad>(initialLoad ?? { status: 'loading' })
  const [editor, setEditor] = useState<EditorState>(initialEditor ?? emptyEditor)
  const [tool, setTool] = useState<Tool>('draw')
  const [color, setColor] = useState<string>(COLORS[0].value)
  const [lineWidth, setLineWidth] = useState<number>(STROKE_WIDTHS[1].px)
  const [textSize, setTextSize] = useState<number>(TEXT_SIZES[1].px)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [save, setSave] = useState<EditorSave>(initialSave ?? { status: 'idle' })
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [notice, setNotice] = useState('')
  const [display, setDisplay] = useState<{ css: Size; backing: Size } | null>(null)

  const ready = load.status === 'ready' ? load : null
  const saving = save.status === 'saving'
  const dirty = hasChanges(editor)

  // The dialog is modal from the start; requests to close it (Escape, a back gesture) go through requestClose.
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
    const controller = new AbortController()
    lifecycle.current = controller
    return () => {
      controller.abort()
      gesture.current = null
      if (element?.open) element.close()
    }
  }, [])

  // Loads and decodes the original once; the decoded bitmap is released when the editor closes.
  useEffect(() => {
    if (initialLoad) return
    const controller = new AbortController()
    let bitmap: ImageBitmap | null = null
    fetchImageBytes(image.id, { signal: controller.signal })
      .then((blob) => createImageBitmap(blob).catch(() => { throw new ImageDecodeError() }))
      .then((decoded) => {
        if (controller.signal.aborted) { decoded.close(); return }
        bitmap = decoded
        setLoad({ status: 'ready', source: decoded, size: { width: decoded.width, height: decoded.height } })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoad({ status: 'failed', message: imageEditorLoadError(error) })
      })
    return () => {
      controller.abort()
      bitmap?.close()
    }
  }, [image.id, initialLoad])

  // Fits the canvas to the space available (aspect ratio kept) and to the screen's devicePixelRatio.
  useEffect(() => {
    const element = stage.current
    if (!ready || !element) return
    const measure = () => {
      const available = { width: element.clientWidth, height: Math.max(160, Math.floor(window.innerHeight * 0.62)) }
      const css = displaySize(ready.size, available)
      const backing = backingSize(css, window.devicePixelRatio, ready.size)
      setDisplay((current) => (current && current.css.width === css.width && current.css.height === css.height
        && current.backing.width === backing.width && current.backing.height === backing.height ? current : { css, backing }))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [ready])

  // Redraws the display canvas whenever the annotations, the selection or the size change. The image itself is scaled
  // once per display size into `base`, so redrawing stays fast also for very large images.
  useEffect(() => {
    const surface = canvas.current?.getContext('2d')
    if (!ready || !display || !surface) return
    let scaled = base.current
    if (!scaled || scaled.width !== display.backing.width || scaled.height !== display.backing.height) {
      if (scaled) { scaled.width = 0; scaled.height = 0 }
      scaled = document.createElement('canvas')
      scaled.width = display.backing.width
      scaled.height = display.backing.height
      const context = scaled.getContext('2d')
      if (context) {
        context.imageSmoothingQuality = 'high'
        context.drawImage(ready.source, 0, 0, scaled.width, scaled.height)
      }
      base.current = scaled
    }
    renderScene(surface, scaled, display.backing, ready.size, editor.annotations, selected)
  }, [ready, display, editor.annotations, selected])

  // Frees the scaled copy of the image when the editor closes.
  useEffect(() => () => {
    const scaled = base.current
    base.current = null
    if (scaled) { scaled.width = 0; scaled.height = 0 }
  }, [])

  // Leaving the page (reload, closing the tab, another address) asks first while there is something unsaved.
  useEffect(() => {
    if (!dirty && !saving) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, saving])

  useEffect(() => {
    if (draft) draftInput.current?.focus()
  }, [draft])

  useEffect(() => {
    if (confirmDiscard) keepEditing.current?.focus()
  }, [confirmDiscard])

  // ------------------------------------------------------------ helpers used by the event handlers

  function redraw(annotations: readonly Annotation[] = editor.annotations) {
    const surface = canvas.current?.getContext('2d')
    if (ready && display && surface) renderScene(surface, base.current, display.backing, ready.size, annotations, selected)
  }

  function change(next: EditorState, refused?: string) {
    setEditor(next)
    setNotice(refused ?? '')
    if (save.status === 'failed' || save.status === 'needs-reduction') setSave({ status: 'idle' })
  }

  function measurer() {
    const surface = canvas.current?.getContext('2d')
    return (item: Parameters<typeof measureText>[1]) => (surface ? measureText(surface, item) : item.text.length * item.size * 0.6)
  }

  function requestClose() {
    if (saving) return
    if (draftRef.current) { cancelDraft(); return }
    if (confirmDiscard) { setConfirmDiscard(false); return }
    if (dirty) { setConfirmDiscard(true); return }
    onClose()
  }

  function doUndo() {
    if (!canUndo(editor) || saving) return
    const next = undo(editor)
    if (selected !== null && !next.annotations.some((item) => item.id === selected)) setSelected(null)
    change(next)
  }

  // ------------------------------------------------------------ text

  function openDraft(at: Point, scale: number) {
    const value: Draft = { x: at.x, y: at.y, size: textSize * scale, color }
    draftRef.current = value
    setDraft(value)
  }

  function commitDraft() {
    const current = draftRef.current
    const input = draftInput.current
    if (!current) return
    draftRef.current = null
    setDraft(null)
    const result = addText(editor, { x: current.x, y: current.y, size: current.size, color: current.color, text: input?.value ?? '' })
    if (result.state !== editor) {
      change(result.state)
      if ('id' in result && result.id !== undefined) setSelected(result.id)
    } else if (result.refused) {
      setNotice(result.refused)
    }
  }

  function cancelDraft() {
    draftRef.current = null
    setDraft(null)
  }

  // ------------------------------------------------------------ pointer input (mouse, pen, touch)

  function onPointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (!ready || saving || confirmDiscard || gesture.current) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (draftRef.current) { commitDraft(); return }
    const element = event.currentTarget
    const rect = element.getBoundingClientRect()
    const point = toImagePoint(event.clientX, event.clientY, rect, ready.size)
    const scale = imagePixelsPerCssPixel(rect, ready.size)
    if (tool === 'text') {
      const hit = hitText(editor.annotations, point, measurer(), 4 * scale)
      if (!hit) {
        // Without this the pointer's default action (mousedown) would move the focus to the canvas right after the new
        // text field got it, and the blur would close the empty field again.
        event.preventDefault()
        setSelected(null)
        openDraft(point, scale)
        return
      }
      setSelected(hit.id)
      gesture.current = { kind: 'move', pointerId: event.pointerId, id: hit.id, grab: { x: point.x - hit.x, y: point.y - hit.y }, at: { x: hit.x, y: hit.y } }
    } else {
      gesture.current = {
        kind: 'stroke', pointerId: event.pointerId, points: [point], color, width: lineWidth * scale,
        minDistance: MIN_POINT_DISTANCE_CSS * scale,
      }
      const surface = element.getContext('2d')
      if (surface && display) {
        setImageUnits(surface, display.backing, ready.size)
        drawStroke(surface, gesture.current)
      }
    }
    event.preventDefault()
    try { element.setPointerCapture(event.pointerId) } catch { /* the pointer is already gone */ }
  }

  function onPointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId || !ready) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (current.kind === 'move') {
      const point = toImagePoint(event.clientX, event.clientY, rect, ready.size)
      current.at = { x: clamp(point.x - current.grab.x, 0, ready.size.width - 1), y: clamp(point.y - current.grab.y, 0, ready.size.height - 1) }
      redraw(withTextAt(editor.annotations, current.id, current.at))
      return
    }
    // Coalesced events: every position the pointer passed since the last frame, for smooth lines.
    const native = event.nativeEvent
    const events = typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : []
    const before = current.points.length
    let points = current.points
    for (const each of events.length ? events : [native]) {
      points = appendPoint(points, toImagePoint(each.clientX, each.clientY, rect, ready.size), current.minDistance)
    }
    if (points === current.points) return
    current.points = points
    const surface = event.currentTarget.getContext('2d')
    if (surface && display) {
      setImageUnits(surface, display.backing, ready.size)
      drawStroke(surface, current, before - 1)
    }
  }

  /** Ends the gesture: keeps it (pointerup, lost capture) or throws it away (pointercancel: the browser took over). */
  function endGesture(event: PointerEvent<HTMLCanvasElement>, keep: boolean) {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId || !ready) return
    gesture.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    } catch { /* already released */ }
    if (!keep) { redraw(); return }
    if (current.kind === 'move') {
      const next = moveText(editor, current.id, current.at, ready.size)
      if (next !== editor) change(next)
      else redraw()
      return
    }
    const result = addStroke(editor, { color: current.color, width: current.width, points: current.points })
    if (result.refused) { redraw(); setNotice(result.refused); return }
    change(result.state)
  }

  // ------------------------------------------------------------ keyboard

  function onDialogKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key === 'Escape') {
      // Handled here, so the browser never closes the dialog by itself and nothing is lost by accident.
      event.preventDefault()
      requestClose()
      return
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z' && !isTyping(event.target)) {
      event.preventDefault()
      doUndo()
    }
  }

  /** On the focused canvas: Enter places a text (Text tool), arrow keys move the selected text. */
  function onCanvasKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    if (!ready || saving) return
    if ((event.key === 'Enter' || event.key === ' ') && tool === 'text') {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      openDraft({ x: ready.size.width / 4, y: ready.size.height / 2 }, imagePixelsPerCssPixel(rect, ready.size))
      return
    }
    const steps: Record<string, Point> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } }
    const step = steps[event.key]
    const item = editor.annotations.find((annotation) => annotation.kind === 'text' && annotation.id === selected)
    if (!step || item?.kind !== 'text') return
    event.preventDefault()
    const distance = Math.max(1, Math.round(Math.max(ready.size.width, ready.size.height) * (event.shiftKey ? 0.05 : 0.01)))
    change(moveText(editor, item.id, { x: item.x + step.x * distance, y: item.y + step.y * distance }, ready.size))
  }

  // ------------------------------------------------------------ saving

  async function saveAt(factor: number) {
    if (!ready || saving) return
    if (draftRef.current) commitDraft()
    const signal = lifecycle.current?.signal
    if (!signal) return
    saver.current ??= new AnnotationSaver(ready.size, {
      exportPng: (annotations, scale) => exportAnnotatedPng(ready.source, ready.size, annotations, scale, browserCanvases),
      upload: (png, key, abort) => saveAnnotatedImage(image.id, png, key, { signal: abort }),
      newKey: () => newSubmissionKey(),
    })
    const size = { width: Math.round(ready.size.width * factor), height: Math.round(ready.size.height * factor) }
    setSave({ status: 'saving', label: factor < 1 ? `Saving the annotated image at ${formatSize(size)}…` : 'Saving the annotated image…' })
    const outcome = await saver.current.save(editor.annotations, editor.revision, factor, signal)
    if (signal.aborted) return
    switch (outcome.kind) {
      case 'saved':
        setSave({ status: 'idle' })
        onSaved(outcome.image)
        return
      case 'needs-reduction':
        setSave({ status: 'needs-reduction', reason: outcome.reason, bytes: outcome.bytes, tried: outcome.tried, reduction: outcome.reduction })
        return
      case 'failed':
        setSave({ status: 'failed', message: outcome.message, canRetry: outcome.canRetry, factor })
        return
      case 'ignored':
        return
    }
  }

  // ------------------------------------------------------------ view

  const draftStyle = draft && ready && display ? {
    left: `${(draft.x / ready.size.width) * display.css.width}px`,
    top: `${(draft.y / ready.size.height) * display.css.height}px`,
    fontSize: `${textSize}px`,
    color: draft.color,
  } : undefined
  const busy = saving || load.status !== 'ready'

  return <dialog ref={dialog} className="image-editor" aria-labelledby="image-editor-title" aria-describedby="image-editor-help"
    data-state={load.status === 'ready' ? (saving ? 'saving' : 'ready') : load.status}
    onKeyDown={onDialogKeyDown}
    onCancel={(event) => { event.preventDefault(); requestClose() }}
    // Closed by the browser itself (not by this component, which reopens it at once in React's development re-mount).
    onClose={() => { if (!dialog.current?.open) onClose() }}>
    <div className="image-editor__header">
      <h3 id="image-editor-title">Annotate image</h3>
      <p id="image-editor-help" className="muted">
        {imageAlt(image)}. Your drawing and text are saved as a new annotated copy; the original image is not changed.
      </p>
    </div>

    <div className="image-editor__toolbar" role="toolbar" aria-label="Annotation tools" aria-controls="image-editor-canvas">
      <div className="image-editor__group" role="group" aria-label="Tool">
        <button type="button" className="btn btn--ghost btn--sm" aria-pressed={tool === 'draw'} disabled={busy}
          onClick={() => setTool('draw')} autoFocus><Pencil size={16} aria-hidden="true" /> Draw</button>
        <button type="button" className="btn btn--ghost btn--sm" aria-pressed={tool === 'text'} disabled={busy}
          onClick={() => setTool('text')}><Type size={16} aria-hidden="true" /> Text</button>
      </div>
      <fieldset className="image-editor__colors" disabled={busy}>
        <legend>Color</legend>
        {COLORS.map((option) => <label key={option.value} className="image-editor__color">
          <input type="radio" name="annotation-color" value={option.value} checked={color === option.value}
            onChange={() => setColor(option.value)} />
          <span className="image-editor__swatch" style={{ background: option.value }} aria-hidden="true" />
          {option.name}
        </label>)}
      </fieldset>
      <label className="image-editor__select">Line width
        <select value={lineWidth} disabled={busy} onChange={(event) => setLineWidth(Number(event.target.value))}>
          {STROKE_WIDTHS.map((option) => <option key={option.px} value={option.px}>{option.name} ({option.px} px)</option>)}
        </select>
      </label>
      <label className="image-editor__select">Text size
        <select value={textSize} disabled={busy} onChange={(event) => setTextSize(Number(event.target.value))}>
          {TEXT_SIZES.map((option) => <option key={option.px} value={option.px}>{option.name}</option>)}
        </select>
      </label>
      <button type="button" className="btn btn--ghost btn--sm" disabled={busy || !canUndo(editor)} onClick={doUndo}
        aria-keyshortcuts="Control+Z" title="Undo (Ctrl+Z)"><Undo2 size={16} aria-hidden="true" /> Undo</button>
    </div>

    <div ref={stage} className="image-editor__stage">
      {load.status === 'loading' && <LoadingState label="Loading the image…" />}
      {load.status === 'failed' && <Alert tone="error" role="alert">{load.message}</Alert>}
      {ready && <div className="image-editor__canvas-wrap" style={display ? { width: display.css.width, height: display.css.height } : undefined}>
        <canvas ref={canvas} id="image-editor-canvas" className={`image-editor__canvas image-editor__canvas--${tool}`}
          width={display?.backing.width ?? 1} height={display?.backing.height ?? 1}
          style={display ? { width: display.css.width, height: display.css.height } : undefined}
          tabIndex={0} role="img"
          aria-label={`Image being annotated. ${tool === 'draw'
            ? 'Draw with a mouse, pen or finger.'
            : 'Click to place a text, drag a text to move it; or press Enter to add a text and use the arrow keys to move the selected text.'}`}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={(event) => endGesture(event, true)} onPointerCancel={(event) => endGesture(event, false)}
          onLostPointerCapture={(event) => endGesture(event, true)} onKeyDown={onCanvasKeyDown} />
        {draft && <input ref={draftInput} className="image-editor__text-input" style={draftStyle} maxLength={MAX_TEXT_LENGTH}
          aria-label="Annotation text. Enter adds it, Escape cancels." placeholder="Type text"
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); commitDraft() }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelDraft() }
          }}
          onBlur={commitDraft} />}
      </div>}
    </div>

    <Alert tone="info" role="status">{notice}</Alert>
    {save.status === 'needs-reduction' && <div className="image-editor__reduce" role="group" aria-labelledby="image-editor-reduce-title">
      <p id="image-editor-reduce-title"><strong>
        {save.reason === 'bytes' && save.bytes !== null
          ? `At ${formatSize(save.tried)} the annotated image is ${formatBytes(save.bytes)}, more than the 10 MB MediCore stores.`
          : `This browser could not create the annotated image at ${formatSize(save.tried)}.`}
      </strong> Nothing has been saved.</p>
      {save.reduction
        ? <>
          <p>You can save it at a lower resolution instead: {formatSize(save.reduction)} ({Math.round(save.reduction.factor * 100)} % of the original width and height). The original image keeps its full resolution.</p>
          <div className="page-actions">
            <button type="button" className="btn btn--primary btn--sm" onClick={() => { void saveAt(save.reduction!.factor) }}>
              Save at {save.reduction.width} × {save.reduction.height} pixels</button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setSave({ status: 'idle' })}>Keep editing</button>
          </div>
        </>
        : <p>It cannot be saved at a resolution that still shows the image usefully.</p>}
    </div>}
    <Alert tone="error" role="alert">{save.status === 'failed' ? save.message : ''}</Alert>
    <Alert tone="info" role="status">{save.status === 'saving' ? save.label : ''}</Alert>

    {confirmDiscard && <div className="image-editor__confirm" role="alertdialog" aria-labelledby="image-editor-discard-title" aria-modal="false">
      <p id="image-editor-discard-title"><strong>Discard your annotations?</strong> They have not been saved. The original image is not changed.</p>
      <div className="page-actions">
        <button type="button" className="btn btn--danger btn--sm" onClick={onClose}>Discard annotations</button>
        <button ref={keepEditing} type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirmDiscard(false)}>Keep editing</button>
      </div>
    </div>}

    <div className="page-actions image-editor__actions">
      <button type="button" className="btn btn--primary" disabled={busy || !dirty || confirmDiscard}
        onClick={() => { void saveAt(save.status === 'failed' && save.canRetry ? save.factor : 1) }}>
        {saving ? 'Saving…' : save.status === 'failed' && save.canRetry ? 'Try saving again' : 'Save annotated copy'}</button>
      <button type="button" className="btn btn--secondary" disabled={saving} onClick={requestClose}>Cancel</button>
    </div>
  </dialog>
}
