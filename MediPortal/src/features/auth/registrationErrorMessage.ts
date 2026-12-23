import { ApiError } from '../../services/apiClient.ts'

export function registrationErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'PERSONNUMMER_TAKEN') {
      return 'An account with this personnummer already exists.'
    }
    if (error.status === 409) {
      return 'This email address is already registered.'
    }
    if (error.status === 400) {
      return 'Registration data was rejected. Check your name, personnummer, email, phone number and password.'
    }
    if (error.status === 502 || error.status === 503) {
      return 'Your account was not created because the sign-in service did not answer. Please try again later.'
    }
    return 'Registration failed. Please try again later.'
  }
  return 'Unable to reach the server. Check your connection and try again.'
}
