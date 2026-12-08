import { renderToStaticMarkup } from 'react-dom/server'
import ImagesSection, { ImageGalleryView, ImagePreview, type ImageListState } from '../src/features/images/ImagesSection.tsx'
import type { PatientImage } from '../src/features/images/types.ts'
import UploadImageForm from '../src/features/images/UploadImageForm.tsx'

export function renderImagesSection(state: ImageListState, uploadFor?: string, uploading = false) {
  return renderToStaticMarkup(<ImagesSection patientId="syn-p1" initialState={state} uploadFor={uploadFor} initiallyUploading={uploading} />)
}
export function renderGallery(state: ImageListState, more?: { loading: boolean; error: string }) {
  return renderToStaticMarkup(<ImageGalleryView state={state} more={more && { ...more, onMore: () => {} }} />)
}
export function renderPreview(image: PatientImage) {
  return renderToStaticMarkup(<ImagePreview image={image} onClose={() => {}} />)
}
export function renderUploadForm(pending: boolean) {
  return renderToStaticMarkup(<UploadImageForm patientId="syn-p1" onUploaded={() => {}} onCancel={() => {}} initiallyPending={pending} />)
}
