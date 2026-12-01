/**
 * Minimal reusable client for the MediCore REST API, built on the native
 * fetch API.
 *
 * - Relative paths (`/api/...`) on MediPortal's own origin. The Vite dev server
 *   and `vite preview` forward them to Identity, Clinical or Messaging
 *   (apiProxy.ts); in Kubernetes the Ingress does the same
 *   (docs/architecture.md §8). With one origin the JWT cookie (HttpOnly,
 *   SameSite=Strict) goes with every call and no CORS is involved.
 * - No CSRF token: the services don't use one; the SameSite=Strict cookie
 *   protects state-changing requests (docs/architecture.md §9).
 * - Non-2xx responses are rejected with an ApiError.
 * - Network failures (backend down, abort) are not caught: the original error
 *   from fetch is propagated to the caller.
 */

/** Requests are relative to MediPortal's origin, so the base is empty; kept so callers and tests can build full URLs. */
export const API_BASE_URL = ''

/** Thrown when the backend answers with a non-successful HTTP status. */
export class ApiError extends Error {
  readonly status: number
  readonly url: string
  /** Machine-readable reason from a {"code": "..."} error body, if MediCore sent one. */
  readonly code?: string

  constructor(status: number, statusText: string, url: string, code?: string) {
    super(`Request to ${url} failed with HTTP ${status}${statusText ? ` ${statusText}` : ''}`)
    this.name = 'ApiError'
    this.status = status
    this.url = url
    this.code = code
  }
}

/** An ApiError for a failed response, with the error code from a JSON body when there is a valid one. */
async function apiError(response: Response, url: string): Promise<ApiError> {
  let code: string | undefined
  try {
    const body: unknown = await response.json()
    const value = (body as { code?: unknown } | null)?.code
    if (typeof value === 'string' && /^[A-Z_]{1,64}$/.test(value)) code = value
  } catch {
    // Empty or non-JSON error bodies carry no code.
  }
  return new ApiError(response.status, response.statusText, url, code)
}

export interface ApiRequestOptions {
  /** Lets the caller cancel the request, e.g. when a component unmounts. */
  signal?: AbortSignal
  /** Extra request headers for POST and PATCH, e.g. If-Match; they never replace Accept or Content-Type. */
  headers?: Record<string, string>
}


export async function apiGet<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const url = `${API_BASE_URL}${path}`

  const response = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  })

  if (!response.ok) {
    throw await apiError(response, url)
  }

  return (await response.json()) as T
}

/** Sends JSON and preserves the same HTTP and network errors as apiGet. */
export function apiPost<T>(path: string, body: unknown, options: ApiRequestOptions = {}): Promise<T> {
  return sendJson<T>('POST', path, body, options)
}

/** Partially updates a resource with JSON; same errors as apiPost. */
export function apiPatch<T>(path: string, body: unknown, options: ApiRequestOptions = {}): Promise<T> {
  return sendJson<T>('PATCH', path, body, options)
}

async function sendJson<T>(method: 'POST' | 'PATCH', path: string, body: unknown, options: ApiRequestOptions): Promise<T> {
  const url = `${API_BASE_URL}${path}`
  const response = await fetch(url, {
    method,
    credentials: 'include',
    headers: { ...options.headers, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: options.signal,
  })
  if (!response.ok) {
    throw await apiError(response, url)
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
