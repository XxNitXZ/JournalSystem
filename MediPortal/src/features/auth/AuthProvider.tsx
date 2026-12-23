import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { setTokenProvider } from '../../services/apiClient.ts'
import { AuthContext } from './AuthContext.ts'
import { getCurrentUser } from './authenticationService.ts'
import { accessToken, endSession, onSessionEnd, openLogin, openPasswordChange, renewToken, startSession } from './keycloak.ts'
import type { UserDto } from './types.ts'

const NO_ACCOUNT = 'You are signed in, but your login is not connected to a MediCore account. Sign out and use another login.'

/**
 * Who is signed in. Keycloak says that someone is (keycloak.ts); Identity's /api/auth/me says which MediCore account
 * and role that is. From then on every API call gets its token from here.
 */
function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [withoutAccount, setWithoutAccount] = useState(false)
  const [passwordChanged, setPasswordChanged] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setTokenProvider(accessToken)
    onSessionEnd(() => setUser(null))
    async function restore() {
      const session = await startSession()
      if (!session.signedIn) return
      const current = await getCurrentUser({ signal: controller.signal })
      if (controller.signal.aborted) return
      setUser(current)
      setPasswordChanged(session.passwordChanged)
      if (!current) {
        setWithoutAccount(true)
        setError(NO_ACCOUNT)
      }
    }
    restore()
      .catch(() => {
        if (!controller.signal.aborted) setError('Unable to check your session. Please try signing in.')
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [])

  const dismissPasswordChanged = useCallback(() => setPasswordChanged(false), [])

  function acceptSession(updated: UserDto) {
    setUser(updated)
    void renewToken()
  }

  return (
    <AuthContext value={{ user, loading, error, withoutAccount, passwordChanged, dismissPasswordChanged,
      acceptSession, signIn: openLogin, signOut: endSession, changePassword: openPasswordChange }}>
      {children}
    </AuthContext>
  )
}

export default AuthProvider
