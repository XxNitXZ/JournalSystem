import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import Alert from '../../components/ui/Alert.tsx'
import FormField from '../../components/ui/FormField.tsx'
import { checkImageFile, formatImageSize, IMAGE_ACCEPT, submitImage } from './imageForm.ts'
import { uploadImage } from './imageService.ts'
import type { PatientImage } from './types.ts'

/**
 * Upload of one PNG or JPEG for a patient (DOCTOR, STAFF). fetch reports no upload progress, so the form shows a
 * pending state, and is disabled, until MediCore has answered.
 */
export default function UploadImageForm({ patientId, onUploaded, onCancel, initiallyPending = false }: {
  patientId: string; onUploaded: (image: PatientImage) => void; onCancel: () => void
  /** For rendering tests only. */
  initiallyPending?: boolean
}) {
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(initiallyPending)
  const guard = useRef(false)
  const lifecycle = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    return () => controller.abort()
  }, [patientId])
  function choose(chosen: File | null) {
    setFile(chosen)
    setError(chosen ? checkImageFile(chosen) ?? '' : '')
  }
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = lifecycle.current?.signal
    if (!signal || signal.aborted || guard.current) return
    setError(''); setPending(true)
    const failure = await submitImage(file, guard, signal, {
      send: (chosen) => uploadImage(patientId, chosen, chosen.name, { signal }), confirmed: onUploaded,
    })
    if (!signal.aborted) { setPending(false); if (failure) setError(failure) }
  }
  return <form className="form encounter-form" onSubmit={submit} aria-busy={pending} noValidate>
    <h3>Upload Image</h3>
    <fieldset disabled={pending}>
      <legend className="visually-hidden">Image file</legend>
      <FormField htmlFor="image-file" label="Image file" hintId="image-file-help" hint="PNG or JPEG, at most 10 MB.">
        <input id="image-file" type="file" accept={IMAGE_ACCEPT} required aria-describedby="image-file-help"
          onChange={(event) => choose(event.target.files?.[0] ?? null)} />
      </FormField>
      {file && <p className="muted">Selected: {file.name} ({formatImageSize(file.size)})</p>}
      <div className="page-actions">
        <button type="submit" className="btn btn--primary">{pending ? 'Uploading…' : 'Upload image'}</button>
        <button type="button" className="btn btn--secondary" onClick={onCancel}>Cancel</button>
      </div>
    </fieldset>
    <Alert tone="error" role="alert">{error}</Alert>
    <Alert tone="info" role="status">{pending ? 'Uploading image…' : ''}</Alert>
  </form>
}
