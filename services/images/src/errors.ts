// The one error body every MediCore endpoint returns (docs/architecture.md §10, NIT-328), copied from
// services/common/.../common/exception/ApiError.java so that MediPortal reads Images errors exactly like the others:
//
//   {"status":409,"error":"Conflict","message":"The request conflicts with the current state.","code":"EMAIL_TAKEN"}
//
// `message` is a fixed text chosen by status, never an exception message or user input, so an error can't leak
// personal data. `code` is an optional machine-readable reason in UPPER_SNAKE_CASE.

export interface ApiErrorBody {
  status: number
  error: string
  message: string
  code?: string
}

// Reason phrases as Spring Framework 7 resolves them (HttpStatus.resolve(status).getReasonPhrase()).
const REASONS: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  428: 'Precondition Required',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

function messageFor(status: number): string {
  switch (status) {
    case 400: return 'The request is invalid.'
    case 401: return 'Sign in to continue.'
    case 403: return 'You do not have access to this.'
    case 404: return 'The requested resource was not found.'
    case 405: return 'This method is not allowed here.'
    case 409: return 'The request conflicts with the current state.'
    case 413: return 'The request is too large.'
    case 415: return 'This content type is not supported.'
    case 422: return 'The request could not be processed.'
    case 428: return 'A version is required for this change.'
    case 502: return 'A service MediCore depends on gave an invalid response.'
    case 503: return 'A service MediCore depends on is unavailable or did not answer in time.'
    case 504: return 'A service MediCore depends on did not answer in time.'
    default: return status >= 500 ? 'Something went wrong. Please try again later.' : 'The request failed.'
  }
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/

export function apiError(status: number, code?: string): ApiErrorBody {
  if (code !== undefined && !CODE.test(code)) throw new Error('Error codes are UPPER_SNAKE_CASE')
  const body: ApiErrorBody = { status, error: REASONS[status] ?? 'Error', message: messageFor(status) }
  if (code !== undefined) body.code = code
  return body
}

/**
 * Thrown anywhere in a request to answer with an ApiError (the error handler in app.ts writes it). Like a Spring
 * exception mapped by an @ExceptionHandler: the status and code are chosen where the problem is found.
 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, code?: string) {
    super(`HTTP ${status}${code ? ` ${code}` : ''}`)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}
