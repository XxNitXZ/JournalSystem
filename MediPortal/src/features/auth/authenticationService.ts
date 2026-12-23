import { ApiError, apiGet, type ApiRequestOptions } from '../../services/apiClient.ts'
import type { UserDto } from './types.ts'

/** The MediCore account of the signed-in user; null if there is none (401). */
export async function getCurrentUser(options?: ApiRequestOptions): Promise<UserDto | null> {
  try {
    return await apiGet<UserDto>('/api/auth/me', options)
  } catch (error: unknown) {
    if (error instanceof ApiError && error.status === 401) return null
    throw error
  }
}
