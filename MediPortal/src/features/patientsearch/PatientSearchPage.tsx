import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { ArrowRight, FolderSearch, Search } from 'lucide-react'
import { Link } from 'react-router'
import Alert from '../../components/ui/Alert.tsx'
import Card from '../../components/ui/Card.tsx'
import FormField from '../../components/ui/FormField.tsx'
import LoadingState from '../../components/ui/LoadingState.tsx'
import PageHeader from '../../components/ui/PageHeader.tsx'
import {
  EMPTY_FORM,
  formatGender,
  formatPersonnummer,
  canPageOn,
  GENDERS,
  searchErrorMessage,
  searchPatients,
  searchRequest,
  type PatientSearchForm,
  type PatientSearchHit,
} from './patientSearchApi.ts'

export type SearchState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'done'; patients: PatientSearchHit[]; hasMore: boolean; loadingMore: boolean; moreError: string
      /** Where the server's next page starts: rows already paged past, even if some were dropped as duplicates. */
      nextOffset: number }

/**
 * Results: a table with name, personnummer, birth date and gender per patient, and an "Open profile" link. Several
 * patients with the same name stay separate rows; FHIR ids are only in the link targets. Exported for render tests.
 */
export function PatientSearchResults({ state, onMore }: { state: SearchState; onMore: () => void }) {
  if (state.status === 'idle') return null
  if (state.status === 'loading') return <LoadingState label="Searching for patients…" />
  if (state.status === 'failed') return <Alert tone="error" role="alert">{state.message}</Alert>
  const count = state.patients.length
  if (count === 0) {
    return <p className="search-results__summary" role="status">No registered patients match your search.</p>
  }
  return (
    <div className="patient-search__results">
      <p className="search-results__summary" role="status">
        {state.hasMore
          ? `Showing the first ${count} matching patients. There are more: show more, or narrow the search.`
          : `${count} ${count === 1 ? 'patient' : 'patients'} found.`}
      </p>
      <div className="table-scroll">
        <table className="data-table">
          <caption className="visually-hidden">Registered patients matching the search</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Personnummer</th>
              <th scope="col">Born</th>
              <th scope="col">Gender</th>
              <th scope="col"><span className="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {state.patients.map((patient) => {
              const name = patient.name ?? 'Name not recorded'
              const personnummer = formatPersonnummer(patient.personnummer)
              return (
                <tr key={patient.id}>
                  <th scope="row">{name}</th>
                  <td>{personnummer}</td>
                  <td>{patient.birthDate ?? '–'}</td>
                  <td>{formatGender(patient.gender)}</td>
                  <td>
                    <Link to={`/patients/${encodeURIComponent(patient.id)}`} className="btn btn--secondary btn--sm"
                      aria-label={`Open profile for ${name}, ${personnummer}`}>
                      Open profile<ArrowRight size={16} aria-hidden="true" />
                    </Link>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {state.moreError && <Alert tone="error" role="alert">{state.moreError}</Alert>}
      {state.hasMore && (
        <button type="button" className="btn btn--secondary" onClick={onMore} disabled={state.loadingMore}>
          {state.loadingMore ? 'Loading…' : 'Show more'}
        </button>
      )}
    </div>
  )
}

/**
 * Patient search for doctors and staff (NIT-355): name, personnummer, condition, gender and birth-date range, among
 * the patients registered in MediCore. Served by the Search service; the route is only for DOCTOR and STAFF.
 */
function PatientSearchPage() {
  const [state, setState] = useState<SearchState>({ status: 'idle' })
  // The criteria of the search on screen, so "Show more" asks for the next page of the same search.
  const criteria = useRef<PatientSearchForm>(EMPTY_FORM)
  const current = useRef<AbortController | null>(null)

  useEffect(() => () => current.current?.abort(), [])

  function startRequest() {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    return controller
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const form: PatientSearchForm = {
      name: String(data.get('name') ?? ''),
      identifier: String(data.get('identifier') ?? ''),
      condition: String(data.get('condition') ?? ''),
      gender: String(data.get('gender') ?? ''),
      birthdateFrom: String(data.get('birthdateFrom') ?? ''),
      birthdateTo: String(data.get('birthdateTo') ?? ''),
    }
    const built = searchRequest(form)
    if (built.error) {
      current.current?.abort()
      setState({ status: 'failed', message: built.error })
      return
    }
    criteria.current = form
    // A new search replaces any search that is still running.
    const controller = startRequest()
    setState({ status: 'loading' })
    try {
      const page = await searchPatients(built.request, { signal: controller.signal })
      if (!controller.signal.aborted) {
        setState({ status: 'done', patients: page.items, hasMore: canPageOn(page.hasMore, page.items.length),
          loadingMore: false, moreError: '', nextOffset: page.items.length })
      }
    } catch (failure: unknown) {
      if (!controller.signal.aborted) setState({ status: 'failed', message: searchErrorMessage(failure) })
    }
  }

  async function showMore() {
    if (state.status !== 'done') return
    const shown = state.patients
    const offset = state.nextOffset
    const built = searchRequest(criteria.current, offset)
    if (built.error) return
    const controller = startRequest()
    setState({ ...state, loadingMore: true, moreError: '' })
    try {
      const page = await searchPatients(built.request, { signal: controller.signal })
      if (controller.signal.aborted) return
      // Skip any patient already on screen, in case the registry changed between the pages.
      const known = new Set(shown.map((patient) => patient.id))
      const nextOffset = offset + page.items.length
      setState({ status: 'done', patients: [...shown, ...page.items.filter((p) => !known.has(p.id))],
        hasMore: canPageOn(page.hasMore, nextOffset), loadingMore: false, moreError: '', nextOffset })
    } catch (failure: unknown) {
      if (!controller.signal.aborted) {
        setState({ status: 'done', patients: shown, hasMore: true, loadingMore: false, moreError: searchErrorMessage(failure),
          nextOffset: offset })
      }
    }
  }

  const busy = state.status === 'loading'
  return (
    <section className="page" aria-labelledby="patient-search-title">
      <PageHeader titleId="patient-search-title" title="Find a patient" icon={FolderSearch}
        description="Search the patients registered in MediCore by name, personnummer or condition, and narrow the search by gender and birth date." />
      <Card title="Search" titleId="patient-search-form-title">
        <form className="form patient-search" onSubmit={submit} role="search" autoComplete="off" noValidate
          aria-describedby="patient-search-help">
          <div className="patient-search__grid">
            <FormField htmlFor="patient-search-name" label="Name">
              <input id="patient-search-name" name="name" maxLength={100} placeholder="e.g. Maja Skog" />
            </FormField>
            <FormField htmlFor="patient-search-identifier" label="Personnummer">
              <input id="patient-search-identifier" name="identifier" maxLength={13} inputMode="numeric"
                placeholder="YYYYMMDD-XXXX" />
            </FormField>
            <FormField htmlFor="patient-search-condition" label="Condition" hintId="patient-search-condition-hint"
              hint="The start of the diagnosis text, e.g. “diabetes”.">
              <input id="patient-search-condition" name="condition" maxLength={100}
                aria-describedby="patient-search-condition-hint" placeholder="e.g. diabetes" />
            </FormField>
            <FormField htmlFor="patient-search-gender" label="Gender">
              <select id="patient-search-gender" name="gender" defaultValue="">
                <option value="">Any</option>
                {GENDERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </FormField>
            <FormField htmlFor="patient-search-born-from" label="Born from">
              <input id="patient-search-born-from" name="birthdateFrom" type="date" />
            </FormField>
            <FormField htmlFor="patient-search-born-to" label="Born to">
              <input id="patient-search-born-to" name="birthdateTo" type="date" />
            </FormField>
          </div>
          <p id="patient-search-help" className="field__hint">
            Give a name, a personnummer or a condition; every field you fill in must match. Only patients registered in
            MediCore are shown.
          </p>
          <button className="btn btn--primary" type="submit" disabled={busy}>
            <Search size={18} aria-hidden="true" />{busy ? 'Searching…' : 'Search'}
          </button>
        </form>
      </Card>
      <PatientSearchResults state={state} onMore={showMore} />
    </section>
  )
}

export default PatientSearchPage
