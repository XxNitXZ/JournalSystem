import { ApiError, apiGet, apiPatch, type ApiRequestOptions } from '../../services/apiClient.ts'
import type { Role } from './types.ts'

/**
 * The signed-in user's own account from MediCore. Names and personnummer are read-only after registration; e-mail
 * and phone number can be changed by the account holder.
 */
export interface AccountProfile {
  givenName: string | null
  familyName: string | null
  personnummer: string | null
  email: string
  phoneNumber: string | null
  role: Role
}

/** Body of PATCH /api/auth/profile: only contact fields; a missing field is left unchanged. */
export interface ContactUpdate {
  email?: string
  /** null removes the phone number. */
  phoneNumber?: string | null
}

/** The signed-in account; MediCore identifies it from the session. */
export function getAccountProfile(options?: ApiRequestOptions): Promise<AccountProfile> {
  return apiGet<AccountProfile>('/api/auth/profile', options)
}

/** Changes the e-mail and/or phone number of the signed-in account. */
export function updateAccountContact(update: ContactUpdate, options?: ApiRequestOptions): Promise<AccountProfile> {
  return apiPatch<AccountProfile>('/api/auth/profile', update, options)
}

const codeMessages: Record<string, string> = {
  RECENT_LOGIN_REQUIRED: 'To change your email address, please confirm your password first. Then enter the new address again.',
  EMAIL_TAKEN: 'This email address is already used by another account.',
  EMAIL_INVALID: 'Enter a valid email address of at most 255 characters.',
  PHONE_INVALID: 'Enter a valid phone number with 6 to 15 digits, optionally starting with +.',
  FIELD_NOT_EDITABLE: 'Your name and personnummer cannot be changed.',
}

/** Identity changes the e-mail address only shortly after a login. */
export function needsRecentLogin(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'RECENT_LOGIN_REQUIRED'
}

/** User feedback for a failed account change; never repeats the entered values. */
export function accountErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'Unable to reach MediCore. Check your connection and try again.'
  }
  if (error.code && codeMessages[error.code]) return codeMessages[error.code]
  switch (error.status) {
    case 400:
      return 'Check the entered details and try again.'
    case 401:
      return 'Your session has ended. Sign in again to update your account.'
    case 403:
      return 'Your account could not be updated. Please sign in again.'
    default:
      return 'Your changes could not be saved. Please try again later.'
  }
}
