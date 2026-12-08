import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { ArrowRight, CalendarDays, ChevronLeft, ChevronRight, Search, UserRound } from 'lucide-react'
import { Link, useLocation, useSearchParams } from 'react-router'
import Alert from '../../components/ui/Alert.tsx'
import Card from '../../components/ui/Card.tsx'
import FormField from '../../components/ui/FormField.tsx'
import LoadingState from '../../components/ui/LoadingState.tsx'
import PageHeader from '../../components/ui/PageHeader.tsx'
import { useAuth } from '../auth/AuthContext.ts'
import { formatPersonnummer } from '../patientsearch/patientSearchApi.ts'
import {
  doctorDay,
  doctorDayErrorMessage,
  doctorPatients,
  FIRST_DAY,
  isDay,
  LAST_DAY,
  longDay,
  PRACTITIONER,
  practitionerNameError,
  searchPractitioners,
  shiftDay,
  timeOf,
  todayInStockholm,
  type DoctorDay,
  type DoctorPatients,
  type PractitionerHit,
} from './doctorDayApi.ts'

type Load<T> = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'done'; data: T }

/** The day's encounters as a table: time, patient (linked to the profile) and type. Exported for render tests. */
export function DayEncountersView({ state, date }: { state: Load<DoctorDay>; date: string }) {
  if (state.status === 'loading') return <LoadingState label="Loading the day's encounters…" />
  if (state.status === 'failed') return <Alert tone="error" role="alert">{state.message}</Alert>
  const items = state.data.items
  if (items.length === 0) return <p className="muted" role="status">No encounters on {longDay(date)}.</p>
  return (
    <div className="table-scroll">
      <table className="data-table">
        <caption className="visually-hidden">Encounters on {longDay(date)}</caption>
        <thead>
          <tr><th scope="col">Time</th><th scope="col">Patient</th><th scope="col">Type</th></tr>
        </thead>
        <tbody>
          {items.map((encounter) => (
            <tr key={encounter.id}>
              <td className="data-table__date">{timeOf(encounter.start)}{encounter.end ? `–${timeOf(encounter.end)}` : ''}</td>
              <th scope="row">
                <Link to={`/patients/${encodeURIComponent(encounter.patient.id)}`}>
                  {encounter.patient.name ?? 'Name not recorded'}
                </Link>
              </th>
              <td>{encounter.type ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The doctor's registered patients, each linked to the profile. Exported for render tests. */
export function DoctorPatientsView({ state }: { state: Load<DoctorPatients> }) {
  if (state.status === 'loading') return <LoadingState label="Loading the doctor's patients…" />
  if (state.status === 'failed') return <Alert tone="error" role="alert">{state.message}</Alert>
  const items = state.data.items
  if (items.length === 0) return <p className="muted" role="status">No registered patients have encounters with this doctor.</p>
  return (
    <ul className="doctor-day__patients" aria-label="The doctor's patients">
      {items.map((patient) => (
        <li key={patient.id}>
          <Link to={`/patients/${encodeURIComponent(patient.id)}`}>{patient.name ?? 'Name not recorded'}</Link>
          <span className="muted"> · {formatPersonnummer(patient.personnummer)} · born {patient.birthDate ?? '–'}</span>
        </li>
      ))}
    </ul>
  )
}

/** Loads one doctor's encounters on one day. Keyed on both, so a new choice always starts from "loading". */
function DayEncounters({ practitioner, date }: { practitioner: string; date: string }) {
  const [state, setState] = useState<Load<DoctorDay>>({ status: 'loading' })
  useEffect(() => {
    const controller = new AbortController()
    doctorDay(practitioner, date, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setState({ status: 'done', data }) })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'failed', message: doctorDayErrorMessage(failure, practitioner) })
      })
    return () => controller.abort()
  }, [practitioner, date])
  return <DayEncountersView state={state} date={date} />
}

/** Loads one doctor's patients. Keyed on the doctor only: changing the day doesn't reload it. */
function Patients({ practitioner }: { practitioner: string }) {
  const [state, setState] = useState<Load<DoctorPatients>>({ status: 'loading' })
  useEffect(() => {
    const controller = new AbortController()
    doctorPatients(practitioner, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setState({ status: 'done', data }) })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'failed', message: doctorDayErrorMessage(failure, practitioner) })
      })
    return () => controller.abort()
  }, [practitioner])
  return <DoctorPatientsView state={state} />
}

export type FinderState = { status: 'idle' } | { status: 'loading' } | { status: 'failed'; message: string }
  | { status: 'done'; doctors: PractitionerHit[]; hasMore: boolean }

/** The doctors found by name: a button each, a note when there are more than shown. Exported for render tests. */
export function DoctorFinderResults({ state, onPick }: { state: FinderState; onPick: (doctor: PractitionerHit) => void }) {
  return (
    <>
      {state.status === 'failed' && <Alert tone="error" role="alert">{state.message}</Alert>}
      {state.status === 'done' && (state.doctors.length === 0
        ? <p className="muted" role="status">No doctors match that name.</p>
        : (
          <ul className="doctor-day__doctors" aria-label="Matching doctors">
            {state.doctors.map((doctor) => (
              <li key={doctor.id}>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => onPick(doctor)}>
                  {doctor.name ?? 'Name not recorded'}<ArrowRight size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ))}
      {state.status === 'done' && state.hasMore && (
        <p className="muted" role="status">More doctors match. Type more of the name.</p>
      )}
    </>
  )
}

/** Search a doctor by name and pick one. */
function DoctorFinder({ onPick }: { onPick: (doctor: PractitionerHit) => void }) {
  const [state, setState] = useState<FinderState>({ status: 'idle' })
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => current.current?.abort(), [])

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = String(new FormData(event.currentTarget).get('doctor') ?? '').trim().replace(/\s+/g, ' ')
    const invalid = practitionerNameError(name)
    if (invalid) {
      setState({ status: 'failed', message: invalid })
      return
    }
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setState({ status: 'loading' })
    try {
      const page = await searchPractitioners(name, { signal: controller.signal })
      if (!controller.signal.aborted) setState({ status: 'done', doctors: page.items, hasMore: page.hasMore })
    } catch (failure: unknown) {
      if (!controller.signal.aborted) setState({ status: 'failed', message: doctorDayErrorMessage(failure, '') })
    }
  }

  return (
    <div className="doctor-day__finder">
      <form className="form__inline" onSubmit={submit} role="search" autoComplete="off" noValidate>
        <FormField htmlFor="doctor-day-name" label="Find a doctor by name">
          <input id="doctor-day-name" name="doctor" maxLength={100} placeholder="e.g. Robert Sjöberg" />
        </FormField>
        <button type="submit" className="btn btn--secondary" disabled={state.status === 'loading'}>
          <Search size={18} aria-hidden="true" />{state.status === 'loading' ? 'Searching…' : 'Search'}
        </button>
      </form>
      <DoctorFinderResults state={state} onPick={onPick} />
    </div>
  )
}

/**
 * A doctor's day for doctors and staff (NIT-358): pick a doctor (or "me") and a day, see the encounters and the
 * doctor's patients. The choice lives in the URL (?practitioner=…&name=…&date=…), so reload and Back keep it.
 */
function DoctorDayPage() {
  const { user } = useAuth()
  const isDoctor = user?.role === 'DOCTOR'
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const requested = params.get('practitioner')
  const practitioner = requested && PRACTITIONER.test(requested) ? requested : (isDoctor ? 'me' : null)
  // The picked doctor's name travels in the browser's history state, never in the URL: a link can't set it, so a
  // crafted link can't show one doctor's name over another doctor's day. Reload and Back keep it.
  const pickedName = (location.state as { doctor?: { id: string; name: string } } | null)?.doctor
  const doctorName = practitioner === 'me' ? 'You'
    : (pickedName && pickedName.id === practitioner && pickedName.name) || 'The doctor you selected'
  const requestedDate = params.get('date')
  const date = isDay(requestedDate) ? requestedDate : todayInStockholm()

  function pickDoctor(id: string, name: string | null) {
    const next = new URLSearchParams(params)
    next.set('practitioner', id)
    next.delete('name')
    setParams(next, { state: id === 'me' ? null : { doctor: { id, name: name ?? '' } } })
  }

  // When the day changes from outside the field (the arrows, Back), show it there. A change typed in the field
  // already equals the date, so the user's typing is never overwritten.
  const dateInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (dateInput.current && dateInput.current.value !== date && document.activeElement !== dateInput.current) {
      dateInput.current.value = date
    }
  }, [date])

  /** A new day replaces the history entry, so Back leaves the page instead of stepping through every day. */
  function pickDate(day: string) {
    if (!isDay(day)) return
    const next = new URLSearchParams(params)
    next.set('date', day)
    setParams(next, { replace: true, state: location.state })
  }

  return (
    <section className="page" aria-labelledby="doctor-day-title">
      <PageHeader titleId="doctor-day-title" title="Doctor's day" icon={CalendarDays}
        description="Pick a doctor and a day to see their encounters with registered patients, and the doctor's patients." />

      <Card title="Doctor" titleId="doctor-day-doctor-title" icon={UserRound}>
        {practitioner && (
          <p className="doctor-day__current" role="status">
            Showing: <strong>{doctorName}</strong>
          </p>
        )}
        <div className="doctor-day__choices">
          {isDoctor && practitioner !== 'me' && (
            <button type="button" className="btn btn--primary btn--sm" onClick={() => pickDoctor('me', null)}>
              Me
            </button>
          )}
        </div>
        <DoctorFinder onPick={(doctor) => pickDoctor(doctor.id, doctor.name)} />
      </Card>

      {practitioner && (
        <>
          <Card title="Encounters" titleId="doctor-day-encounters-title" icon={CalendarDays}>
            <div className="doctor-day__date">
              <button type="button" className="btn btn--secondary btn--sm" disabled={date <= FIRST_DAY}
                onClick={() => pickDate(shiftDay(date, -1))}>
                <ChevronLeft size={16} aria-hidden="true" />Previous day
              </button>
              <FormField htmlFor="doctor-day-date" label="Day">
                {/* Uncontrolled and never re-created, so focus stays while typing; synced from outside by an effect. */}
                <input id="doctor-day-date" ref={dateInput} type="date" defaultValue={date} min={FIRST_DAY} max={LAST_DAY}
                  onChange={(event) => pickDate(event.target.value)} />
              </FormField>
              <button type="button" className="btn btn--secondary btn--sm" disabled={date >= LAST_DAY}
                onClick={() => pickDate(shiftDay(date, 1))}>
                Next day<ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
            <h3 className="doctor-day__heading">{longDay(date)}</h3>
            <DayEncounters key={`${practitioner}|${date}`} practitioner={practitioner} date={date} />
          </Card>

          <Card title="The doctor's patients" titleId="doctor-day-patients-title" icon={UserRound}>
            <Patients key={practitioner} practitioner={practitioner} />
          </Card>
        </>
      )}
      {!practitioner && <p className="muted">Search for a doctor by name to see their day.</p>}
    </section>
  )
}

export default DoctorDayPage
