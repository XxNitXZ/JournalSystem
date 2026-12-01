import { ApiError, type ApiRequestOptions } from '../../services/apiClient.ts'
import { getMyJournalAccessStatus } from './journalAccessService.ts'
import type { PatientJournalStatus } from './types.ts'

/** True for the 404 that Clinical answers when the session token carries no approved record link. */
export function isRecordNotLinked(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'RECORD_NOT_LINKED'
}

/**
 * Loads something from the signed-in PATIENT's own record (NIT-338). The Clinical service reads the record link from
 * the session token, not from a database, so right after a doctor approves the request the browser may still hold the
 * old token and get 404 RECORD_NOT_LINKED. Then the session is renewed once through Identity
 * (GET /api/journal-access/me sets a fresh token cookie) and, only if access is now APPROVED, the load is retried
 * exactly once. In every other case the original error is returned, so there is never more than one retry.
 */
export async function withRenewedRecordLink<T>(
  load: (options?: ApiRequestOptions) => Promise<T>,
  options?: ApiRequestOptions,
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
    return load(options)
  }
}
