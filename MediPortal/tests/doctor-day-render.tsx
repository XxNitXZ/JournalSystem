import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { DayEncountersView, DoctorFinderResults, DoctorPatientsView, type FinderState } from '../src/features/doctorday/DoctorDayPage.tsx'

type EncountersState = Parameters<typeof DayEncountersView>[0]['state']
type PatientsState = Parameters<typeof DoctorPatientsView>[0]['state']

export function renderEncounters(state: EncountersState, date = '2026-11-12') {
  return renderToStaticMarkup(<MemoryRouter><DayEncountersView state={state} date={date} /></MemoryRouter>)
}

export function renderPatients(state: PatientsState) {
  return renderToStaticMarkup(<MemoryRouter><DoctorPatientsView state={state} /></MemoryRouter>)
}

export function renderFinder(state: FinderState) {
  return renderToStaticMarkup(<MemoryRouter><DoctorFinderResults state={state} onPick={() => {}} /></MemoryRouter>)
}
