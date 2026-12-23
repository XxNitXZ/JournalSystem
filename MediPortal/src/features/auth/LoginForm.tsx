import { useState } from 'react'
import { LogIn, LogOut } from 'lucide-react'
import { Link, Navigate, useSearchParams } from 'react-router'
import AuthLayout from '../../components/layout/AuthLayout.tsx'
import Alert from '../../components/ui/Alert.tsx'
import LoadingState from '../../components/ui/LoadingState.tsx'
import AccountOverview from './AccountOverview.tsx'
import { useAuth } from './AuthContext.ts'
import { dashboardPath } from './roleLabels.ts'

/** Sign-in page: the password is entered on Keycloak's page, which this button opens. */
function LoginForm() {
  const { user, loading, error: sessionError, withoutAccount, signIn, signOut } = useAuth()
  const [query] = useSearchParams()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function leave(go: () => Promise<void>) {
    setPending(true)
    setError('')
    try {
      await go()
    } catch {
      setError('Unable to open the sign-in page. Check your connection and try again.')
      setPending(false)
    }
  }

  if (loading) return <LoadingState label="Checking your session…" />
  // Back from Keycloak, continue to the dashboard; otherwise /login shows the account page.
  if (user && query.get('next') === 'dashboard') return <Navigate to={dashboardPath(user.role)} replace />
  if (user) return <AccountOverview user={user} initialPanel={query.get('edit') === 'contact' ? 'contact' : null} />

  return (
    <AuthLayout titleId="login-title">
      <div>
        <h1 id="login-title">Sign in</h1>
        <p className="auth__lead">Welcome back. You enter your email address and password on our secure sign-in page.</p>
      </div>
      {withoutAccount
        ? <button type="button" className="btn btn--primary btn--block" disabled={pending} onClick={() => void leave(signOut)}>
          <LogOut size={18} aria-hidden="true" />{pending ? 'Signing out…' : 'Sign out'}
        </button>
        : <button type="button" className="btn btn--primary btn--block" disabled={pending} onClick={() => void leave(signIn)}>
          <LogIn size={18} aria-hidden="true" />{pending ? 'Opening the sign-in page…' : 'Continue to sign in'}
        </button>}
      <Alert tone="error" role="alert">{error || sessionError}</Alert>
      {!sessionError && (
        <p className="form__footer">New to MediCore? <Link to="/register">Create an account</Link></p>
      )}
    </AuthLayout>
  )
}

export default LoginForm
