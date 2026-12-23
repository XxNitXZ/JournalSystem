import { INVALID_PHONE_NUMBER, normalizePhoneNumber } from './phoneNumber.ts'
import { accountErrorMessage, needsRecentLogin, type AccountProfile, type ContactUpdate } from './profileService.ts'
import type { UserDto } from './types.ts'

export interface ContactFields {
  email: string
  phoneNumber: string
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * The request for a contact change, or the first problem. The e-mail is sent only when it changes (case is ignored,
 * as MediCore stores it in lower case); the phone number is always sent
 * (empty removes it). Messages never repeat the entered values.
 */
export function contactUpdate(fields: ContactFields, currentEmail: string):
  { ok: true; update: ContactUpdate } | { ok: false; error: string } {
  const email = fields.email.trim()
  if (email.length > 255 || !EMAIL.test(email)) {
    return { ok: false, error: 'Enter a valid email address of at most 255 characters.' }
  }
  const phone = normalizePhoneNumber(fields.phoneNumber)
  if (!phone.ok) return { ok: false, error: INVALID_PHONE_NUMBER }
  const update: ContactUpdate = { phoneNumber: phone.value }
  if (email.toLowerCase() !== currentEmail.toLowerCase()) {
    update.email = email
  }
  return { ok: true, update }
}

export type SaveContactResult = { ok: true; profile: AccountProfile }
  | { ok: false; error: string; signInAgain?: boolean }

/**
 * Validates and saves a contact change. After a successful save the signed-in user is updated at once with the new
 * e-mail, through {@code accept}. {@code signInAgain}: the login is too old for an e-mail change.
 */
export async function saveContact(fields: ContactFields, user: UserDto, deps: {
  update: (update: ContactUpdate) => Promise<AccountProfile>
  accept: (user: UserDto) => void
}): Promise<SaveContactResult> {
  const checked = contactUpdate(fields, user.email)
  if ('error' in checked) return { ok: false, error: checked.error }
  try {
    const profile = await deps.update(checked.update)
    if (profile.email !== user.email) deps.accept({ ...user, email: profile.email })
    return { ok: true, profile }
  } catch (failure: unknown) {
    return { ok: false, error: accountErrorMessage(failure), ...(needsRecentLogin(failure) ? { signInAgain: true } : {}) }
  }
}
