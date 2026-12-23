import { createContext, useContext } from 'react'
import type { SignInOptions } from './keycloak.ts'
import type { UserDto } from './types.ts'

export interface AuthState {
  user: UserDto | null
  loading: boolean
  error: string
  /** Opens Keycloak's login page. The browser leaves MediPortal, so the promise only ends with an error. */
  signIn: (options?: SignInOptions) => Promise<void>
  /** Ends the session at Keycloak; leaves the page like signIn. */
  signOut: () => Promise<void>
  /** Opens Keycloak's page for a new password; leaves the page like signIn. */
  changePassword?: () => Promise<void>
  /** Shows the signed-in user's new details, e.g. after an e-mail change. */
  acceptSession: (user: UserDto) => void
  /** Signed in at Keycloak, but the login belongs to no MediCore account: only signing out helps. */
  withoutAccount?: boolean
  /** The user just changed the password on Keycloak's page. */
  passwordChanged?: boolean
  /** The message about it was shown. */
  dismissPasswordChanged?: () => void
}

export const AuthContext = createContext<AuthState | null>(null)

export function useAuth(): AuthState {
  const state = useContext(AuthContext)
  if (!state) throw new Error('useAuth requires AuthProvider')
  return state
}
