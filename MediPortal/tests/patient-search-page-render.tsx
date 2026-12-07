import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { PatientSearchResults, type SearchState } from '../src/features/patientsearch/PatientSearchPage.tsx'

export function renderSearchResults(state: SearchState) {
  return renderToStaticMarkup(<MemoryRouter><PatientSearchResults state={state} onMore={() => {}} /></MemoryRouter>)
}
