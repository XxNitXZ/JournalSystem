import { useEffect, useRef, useState } from 'react'
import { ImageOff, Images, PenLine } from 'lucide-react'
import Alert from '../../components/ui/Alert.tsx'
import Badge from '../../components/ui/Badge.tsx'
import Card from '../../components/ui/Card.tsx'
import LoadingState from '../../components/ui/LoadingState.tsx'
import { formatDateTime } from '../journalaccess/journalAccessText.ts'
import ImageEditor from './editor/ImageEditor.tsx'
import { appendImagePage, canBeAnnotated, formatImageSize, imageAlt, imageListError, imageTypeLabel, isAnnotatedCopy } from './imageForm.ts'
import { listPatientImages } from './imageService.ts'
import StoredImage from './StoredImage.tsx'
import type { PatientImage } from './types.ts'
import UploadImageForm from './UploadImageForm.tsx'

/** Moves the keyboard focus after a dialog closed, once React has rendered the page behind it. */
function focusLater(find: () => HTMLElement | null) {
  requestAnimationFrame(() => {
    const target = find()
    if (!target) return
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
    target.focus()
  })
}

export type ImageListState = { status: 'loading' } | { status: 'failed'; message: string }
  | { status: 'loaded'; images: PatientImage[]; nextCursor: string | null }

export interface MoreImages {
  loading: boolean
  error: string
  onMore: () => void
}

/**
 * The gallery: thumbnails newest first, each the stored image scaled down by CSS and loaded only when it comes into
 * view. Opening one shows it full size. Exported for tests.
 */
export function ImageGalleryView({ state, onOpen, more }: {
  state: ImageListState; onOpen?: (image: PatientImage) => void; more?: MoreImages
}) {
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set())
  if (state.status === 'loading') return <LoadingState label="Loading images…" />
  if (state.status === 'failed') return <Alert tone="error" role="alert">{state.message}</Alert>
  if (state.images.length === 0) return <p className="muted">No images have been uploaded yet.</p>
  return <>
    <ul className="image-gallery" aria-label="Images, most recent first">
      {state.images.map((image) => <li key={image.id} className="image-gallery__item">
        {broken.has(image.id)
          ? <p className="image-gallery__thumb image-gallery__thumb--broken" role="img" aria-label="The image could not be loaded">
            <ImageOff size={24} aria-hidden="true" />
          </p>
          : <button type="button" className="image-gallery__thumb" onClick={() => onOpen?.(image)}
            aria-label={`View ${imageAlt(image)}`} data-image-id={image.id}>
            <StoredImage id={image.id} alt={imageAlt(image)} lazy
              onError={() => setBroken((current) => new Set(current).add(image.id))} />
          </button>}
        <p className="image-gallery__meta">
          {isAnnotatedCopy(image) && <span><Badge tone="primary">Annotated</Badge></span>}
          <span>{formatDateTime(image.createdAt)}</span>
          <span>{imageTypeLabel(image.contentType)} · {formatImageSize(image.size)}</span>
        </p>
      </li>)}
    </ul>
    {state.nextCursor && more && <button type="button" className="btn btn--ghost btn--sm" disabled={more.loading}
      onClick={more.onMore}>{more.loading ? 'Loading more images…' : 'Load more images'}</button>}
    {more && <Alert tone="error" role="alert">{more.error}</Alert>}
  </>
}

/**
 * One image at full size in a modal dialog; Escape or Close closes it. `onAnnotate` (a DOCTOR, an original image)
 * adds the Annotate button that opens the editor instead. Exported for tests.
 */
export function ImagePreview({ image, onClose, onAnnotate }: { image: PatientImage; onClose: () => void; onAnnotate?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])
  return <dialog ref={dialog} className="image-preview" aria-labelledby="image-preview-title" onClose={onClose}>
    <div className="image-preview__header">
      <h3 id="image-preview-title">{imageAlt(image)}</h3>
      <div className="image-preview__actions">
        {onAnnotate && <button type="button" className="btn btn--secondary btn--sm" onClick={onAnnotate}>
          <PenLine size={16} aria-hidden="true" /> Annotate</button>}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => dialog.current?.close()}>Close</button>
      </div>
    </div>
    {failed ? <Alert tone="error" role="alert">The image could not be loaded.</Alert>
      : <StoredImage className="image-preview__image" id={image.id} alt={imageAlt(image)} onError={() => setFailed(true)} />}
    <p className="muted">
      {isAnnotatedCopy(image) && <><Badge tone="primary">Annotated</Badge>{' '}</>}
      {imageTypeLabel(image.contentType)} · {formatImageSize(image.size)}
      {isAnnotatedCopy(image) && ' · an annotated copy; the original image is unchanged in the gallery'}
    </p>
  </dialog>
}

/**
 * A patient's images (US-04.02). Everyone who can open the record sees the gallery, annotated copies included (with an
 * "Annotated" badge); `uploadFor` (DOCTOR and STAFF) adds the upload; `annotate` (DOCTOR only, US-04.03) adds the
 * Annotate button to the preview of an original image, which opens the editor.
 */
export default function ImagesSection({ patientId, uploadFor, annotate = false, initialState, initiallyUploading = false }: {
  patientId: string; uploadFor?: string; annotate?: boolean
  initialState?: ImageListState; initiallyUploading?: boolean
}) {
  const [state, setState] = useState<ImageListState>(initialState ?? { status: 'loading' })
  const [reload, setReload] = useState(0)
  const [uploading, setUploading] = useState(initiallyUploading)
  const [success, setSuccess] = useState('')
  const [more, setMore] = useState({ loading: false, error: '' })
  const [selected, setSelected] = useState<PatientImage | null>(null)
  const [editing, setEditing] = useState<PatientImage | null>(null)
  const moreRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    if (initialState && reload === 0) return
    const controller = new AbortController()
    listPatientImages(patientId, { signal: controller.signal })
      .then((page) => { if (!controller.signal.aborted) setState({ status: 'loaded', ...page }) })
      .catch((error: unknown) => { if (!controller.signal.aborted) setState({ status: 'failed', message: imageListError(error) }) })
    return () => { controller.abort(); moreRequest.current?.abort() }
  }, [patientId, reload, initialState])

  function refresh() {
    moreRequest.current?.abort()
    setMore({ loading: false, error: '' })
    setState({ status: 'loading' })
    setReload((value) => value + 1)
  }
  function loadMore() {
    if (state.status !== 'loaded' || !state.nextCursor || more.loading) return
    const controller = new AbortController()
    moreRequest.current = controller
    setMore({ loading: true, error: '' })
    listPatientImages(patientId, { cursor: state.nextCursor, signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return
        setState((current) => current.status === 'loaded'
          ? { status: 'loaded', images: appendImagePage(current.images, page), nextCursor: page.nextCursor }
          : current)
        setMore({ loading: false, error: '' })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setMore({ loading: false, error: imageListError(error) })
      })
  }

  return <Card title="Images" titleId="images-title" icon={Images} className="card--wide">
    {uploadFor && <div className="card__actions card__actions--top">
      {!uploading && <button type="button" className="btn btn--secondary btn--sm"
        onClick={() => { setSuccess(''); setUploading(true) }}>Upload Image</button>}
      <button type="button" className="btn btn--ghost btn--sm" disabled={state.status === 'loading'} onClick={refresh}>Refresh</button>
    </div>}
    {uploadFor && uploading && <UploadImageForm key={uploadFor} patientId={uploadFor} onCancel={() => setUploading(false)}
      onUploaded={() => { setUploading(false); setSuccess('The image was uploaded.'); refresh() }} />}
    <Alert tone="success" role="status">{success}</Alert>
    {success && state.status === 'failed' && <Alert tone="info" role="status">The image was saved, but the gallery could not be refreshed. Do not upload it again.</Alert>}
    <ImageGalleryView key={reload} state={state} onOpen={setSelected} more={{ ...more, onMore: loadMore }} />
    {selected && <ImagePreview key={selected.id} image={selected}
      onClose={() => {
        const id = selected.id
        setSelected(null)
        focusLater(() => document.querySelector<HTMLElement>(`[data-image-id="${CSS.escape(id)}"]`))
      }}
      onAnnotate={annotate && canBeAnnotated(selected) ? () => { setSelected(null); setSuccess(''); setEditing(selected) } : undefined} />}
    {editing && <ImageEditor key={editing.id} image={editing}
      onClose={() => {
        const id = editing.id
        setEditing(null)
        focusLater(() => document.querySelector<HTMLElement>(`[data-image-id="${CSS.escape(id)}"]`))
      }}
      onSaved={() => {
        setEditing(null)
        setSuccess('The annotated copy was saved. The original image is unchanged.')
        refresh()
        focusLater(() => document.getElementById('images-title'))
      }} />}
  </Card>
}
