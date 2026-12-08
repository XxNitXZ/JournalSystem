import { ApiError, apiPost, type ApiRequestOptions } from '../../services/apiClient.ts'

/**
 * The Search service's patient search (EPIC-05, NIT-353/354/355): `POST /api/search/patients`. A POST with a JSON body
 * so that a personnummer never appears in a URL, browser history or access log. Only patients registered in MediCore
 * are returned.
 */

/** What the user typed or chose; every field may be empty. Dates as `<input type="date">` gives them (YYYY-MM-DD). */
export interface PatientSearchForm {
  name: string
  identifier: string
  condition: string
  gender: string
  birthdateFrom: string
  birthdateTo: string
}

export const EMPTY_FORM: PatientSearchForm = { name: '', identifier: '', condition: '', gender: '', birthdateFrom: '', birthdateTo: '' }

/** The request body: only the criteria that were given. */
export interface PatientSearchRequest {
  name?: string
  identifier?: string
  condition?: string
  gender?: string
  birthdateFrom?: string
  birthdateTo?: string
  limit: number
  offset: number
}

export interface PatientSearchHit {
  id: string
  name: string | null
  birthDate: string | null
  gender: string | null
  personnummer: string | null
}

export interface PatientSearchPage {
  items: PatientSearchHit[]
  limit: number
  offset: number
  hasMore: boolean
}

/** The most the server returns per page (NIT-354); "Show more" asks for the next page. */
export const PAGE_SIZE = 50
/** The server's largest offset; "Show more" stops before it. */
export const MAX_OFFSET = 10_000

/** More pages can be asked for while the server has them and the next offset is within its limit. */
export function canPageOn(serverHasMore: boolean, nextOffset: number): boolean {
  return serverHasMore && nextOffset <= MAX_OFFSET
}

export const GENDERS = [['female', 'Female'], ['male', 'Male'], ['other', 'Other'], ['unknown', 'Unknown']] as const

// The server's rules (services/search PatientSearchRequest), checked here first so most mistakes need no request.
const NAME = /^[\p{L}\p{M}][\p{L}\p{M}'’ -]{0,98}[\p{L}\p{M}]$/u
const IDENTIFIER = /^[0-9]{8}-?[0-9]{4}$/
const CONDITION = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}'’ -]{0,98}[\p{L}\p{M}\p{N}]$/u
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/

/** True for YYYY-MM-DD that is a real calendar date. */
function isRealDate(value: string): boolean {
  if (!DATE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  // setUTCFullYear, because Date.UTC reads the years 0-99 as 1900-1999.
  const date = new Date(Date.UTC(2000, 0, 1))
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/**
 * The request for a form, or a message saying what to fix. Messages never repeat what was typed. Gender and birth
 * dates only narrow a search: at least one of name, personnummer and condition is required.
 */
export function searchRequest(form: PatientSearchForm, offset = 0):
  { request: PatientSearchRequest; error?: never } | { error: string; request?: never } {
  const name = form.name.trim().replace(/\s+/g, ' ')
  const identifier = form.identifier.trim()
  const condition = form.condition.trim().replace(/\s+/g, ' ')
  if (!name && !identifier && !condition) {
    return { error: 'Enter a name, a personnummer or a condition. Gender and birth date only narrow a search.' }
  }
  if (name && !NAME.test(name)) {
    return { error: 'A name needs at least two letters, and may only contain letters, spaces, hyphens and apostrophes.' }
  }
  if (identifier && (!IDENTIFIER.test(identifier) || !isRealDate(`${identifier.slice(0, 4)}-${identifier.slice(4, 6)}-${identifier.slice(6, 8)}`))) {
    return { error: 'Enter a complete personnummer: YYYYMMDDXXXX or YYYYMMDD-XXXX.' }
  }
  if (condition && !CONDITION.test(condition)) {
    return { error: 'A condition needs at least two letters or digits, and may only contain letters, digits, spaces, hyphens and apostrophes.' }
  }
  if (form.gender && !GENDERS.some(([value]) => value === form.gender)) {
    return { error: 'Choose a gender from the list.' }
  }
  for (const date of [form.birthdateFrom, form.birthdateTo]) {
    if (date && !isRealDate(date)) return { error: 'Enter birth dates as real dates (YYYY-MM-DD).' }
  }
  if (form.birthdateFrom && form.birthdateTo && form.birthdateFrom > form.birthdateTo) {
    return { error: 'The "born to" date must be on or after the "born from" date.' }
  }
  const request: PatientSearchRequest = { limit: PAGE_SIZE, offset }
  if (name) request.name = name
  if (identifier) request.identifier = identifier
  if (condition) request.condition = condition
  if (form.gender) request.gender = form.gender
  if (form.birthdateFrom) request.birthdateFrom = form.birthdateFrom
  if (form.birthdateTo) request.birthdateTo = form.birthdateTo
  return { request }
}

export function searchPatients(request: PatientSearchRequest, options?: ApiRequestOptions): Promise<PatientSearchPage> {
  return apiPost<PatientSearchPage>('/api/search/patients', request, options)
}

/** User feedback for a failed search; never repeats what was searched for. */
export function searchErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Unable to reach MediCore. Check your connection and try again.'
  switch (error.status) {
    case 400:
      return 'The search could not be run. Check the fields and try again.'
    case 401:
      return 'Your session has ended. Sign in again to search for patients.'
    case 403:
      return 'Only doctor and staff accounts can search for patients.'
    case 502:
      return 'The patient records service gave an unexpected answer. Please try again, or narrow the condition.'
    case 503:
      return 'The patient records service is temporarily unavailable. Please try again later.'
    case 504:
      return 'The patient records service did not answer in time. Please try again.'
    default:
      return 'The search could not be completed. Please try again later.'
  }
}

/** 12 digits as YYYYMMDD-XXXX, or a dash if unknown. */
export function formatPersonnummer(value: string | null): string {
  return value && /^[0-9]{12}$/.test(value) ? `${value.slice(0, 8)}-${value.slice(8)}` : '–'
}

export function formatGender(value: string | null): string {
  return GENDERS.find(([key]) => key === value)?.[1] ?? '–'
}
