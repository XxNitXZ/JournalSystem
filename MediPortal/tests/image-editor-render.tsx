import { renderToStaticMarkup } from 'react-dom/server'
import ImagesSection, { ImageGalleryView, ImagePreview, type ImageListState } from '../src/features/images/ImagesSection.tsx'
import ImageEditor, { type EditorLoad, type EditorSave } from '../src/features/images/editor/ImageEditor.tsx'
import type { EditorState } from '../src/features/images/editor/annotationModel.ts'
import type { PatientImage } from '../src/features/images/types.ts'

export function renderPreview(image: PatientImage, annotate: boolean) {
  return renderToStaticMarkup(<ImagePreview image={image} onClose={() => {}} onAnnotate={annotate ? () => {} : undefined} />)
}
export function renderGallery(state: ImageListState) {
  return renderToStaticMarkup(<ImageGalleryView state={state} />)
}
export function renderSection(state: ImageListState, options: { uploadFor?: string; annotate?: boolean }) {
  return renderToStaticMarkup(<ImagesSection patientId="syn-p1" initialState={state} uploadFor={options.uploadFor} annotate={options.annotate} />)
}
export function renderEditor(image: PatientImage, state: { load?: EditorLoad; save?: EditorSave; editor?: EditorState } = {}) {
  return renderToStaticMarkup(<ImageEditor image={image} onSaved={() => {}} onClose={() => {}}
    initialLoad={state.load} initialSave={state.save} initialEditor={state.editor} />)
}
