import { ApiError, type ApiRequestOptions } from '../../services/apiClient.ts'
import { renewToken } from '../auth/keycloak.ts'
import { getMyJournalAccessStatus } from './journalAccessService.ts'
import type { PatientJournalStatus } from './types.ts'

/** True for the 404 that Clinical answers when the access token carries no approved record link. */
export function isRecordNotLinked(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'RECORD_NOT_LINKED'
}

/**
 * Loads something from the signed-in PATIENT's own record (NIT-338, NIT-1020). Clinical reads the record link from the
 * access token, not from a database, so right after a doctor approves the request the browser may still hold a token
 * from before and get 404 RECORD_NOT_LINKED. If Identity says that access is now APPROVED, a new token is fetched from
 * Keycloak, without a new login, and the load is retried exactly once. In every other case the original error is
 * returned.
 */
export async function withRenewedRecordLink<T>(
  load: (options?: ApiRequestOptions) => Promise<T>,
  options?: ApiRequestOptions,
  renew: () => Promise<void> = renewToken,
): Promise<T> {
  try {
    return await load(options)
  } catch (failure) {
    if (!isRecordNotLinked(failure)) throw failure
    let status: PatientJournalStatus
    try {
      status = await getMyJournalAccessStatus(options)
    } catch {
      throw failure
    }
    if (status !== 'APPROVED') throw failure
    await renew()
    return load(options)
  }
}
