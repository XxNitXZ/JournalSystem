import { ApiError, apiGet, type ApiRequestOptions } from '../../services/apiClient.ts'
import type { PatientSearchHit } from '../patientsearch/patientSearchApi.ts'

/**
 * A doctor's day (NIT-358) on the Search service (NIT-356/357): find a practitioner, then their registered patients
 * and their encounters on one Stockholm day. Only practitioner ids, names and dates go in URLs, never patient data.
 */

export interface PractitionerHit {
  id: string
  name: string | null
}

export interface PractitionerPage {
  items: PractitionerHit[]
  hasMore: boolean
}

export interface DoctorPatients {
  practitionerId: string
  items: PatientSearchHit[]
}

export interface DayEncounter {
  id: string
  /** ISO 8601 in Stockholm time, e.g. 2026-11-12T17:41+01:00. */
  start: string
  end: string | null
  type: string | null
  status: string | null
  patient: PatientSearchHit
}

export interface DoctorDay {
  practitionerId: string
  date: string
  items: DayEncounter[]
}

/**
 * "me" or a FHIR Practitioner id. The first character must be a letter or digit, so "." and ".." (which a browser
 * would treat as path segments, turning /practitioners/../patients into another URL) are never used.
 */
export const PRACTITIONER = /^(me|[A-Za-z0-9][A-Za-z0-9.-]{0,63})$/
const DATE = /^(19|[2-9][0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}$/
const NAME = /^[\p{L}\p{M}][\p{L}\p{M}'’ -]{0,98}[\p{L}\p{M}]$/u

export function searchPractitioners(name: string, options?: ApiRequestOptions): Promise<PractitionerPage> {
  return apiGet<PractitionerPage>(`/api/search/practitioners?name=${encodeURIComponent(name)}&limit=10`, options)
}

export function doctorPatients(practitioner: string, options?: ApiRequestOptions): Promise<DoctorPatients> {
  return apiGet<DoctorPatients>(`/api/search/practitioners/${encodeURIComponent(practitioner)}/patients`, options)
}

export function doctorDay(practitioner: string, date: string, options?: ApiRequestOptions): Promise<DoctorDay> {
  return apiGet<DoctorDay>(
    `/api/search/practitioners/${encodeURIComponent(practitioner)}/encounters?date=${encodeURIComponent(date)}`, options)
}

/** A name to search doctors with, or a message saying what to fix (never repeating the input). */
export function practitionerNameError(name: string): string | null {
  return NAME.test(name.trim().replace(/\s+/g, ' '))
    ? null
    : 'Enter at least two letters of the doctor\'s name (letters, spaces, hyphens and apostrophes).'
}

// ---------- Dates: plain YYYY-MM-DD strings, so the browser's own time zone never shifts the day ----------

/** True for YYYY-MM-DD with a year 1900-9999 that is a real date. */
export function isDay(value: string | null | undefined): value is string {
  if (!value || !DATE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Today's date in Stockholm, whatever time zone the browser is in. */
export function todayInStockholm(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now)
}

export const FIRST_DAY = '1900-01-01'
export const LAST_DAY = '9999-12-31'

/** The day before (-1) or after (+1); calendar arithmetic in UTC, so 23- and 25-hour days don't matter. */
export function shiftDay(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10)
}

/** "Thursday 12 November 2026". */
export function longDay(day: string): string {
  const [year, month, date] = day.split('-').map(Number)
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    .format(new Date(Date.UTC(year, month - 1, date)))
}

/** "17:41" from "2026-11-12T17:41+01:00" (the server already sends Stockholm time). */
export function timeOf(start: string): string {
  return /T(\d{2}:\d{2})/.exec(start)?.[1] ?? '–'
}

/** User feedback for a failed request; never repeats what was typed. `me` explains the unlinked-account case. */
export function doctorDayErrorMessage(error: unknown, practitioner: string): string {
  if (!(error instanceof ApiError)) return 'Unable to reach MediCore. Check your connection and try again.'
  switch (error.status) {
    case 400:
      return practitioner === 'me'
        ? 'Your account isn\'t linked to a practitioner. Search for a doctor by name instead.'
        : 'This doctor or date could not be used. Choose another and try again.'
    case 401:
      return 'Your session has ended. Sign in again.'
    case 403:
      return 'Only doctor and staff accounts can see a doctor\'s day.'
    case 502:
      return 'The patient records service gave an unexpected answer. Please try again.'
    case 503:
      return 'The patient records service is temporarily unavailable. Please try again later.'
    case 504:
      return 'The patient records service did not answer in time. Please try again.'
    default:
      return 'This could not be loaded. Please try again later.'
  }
}
