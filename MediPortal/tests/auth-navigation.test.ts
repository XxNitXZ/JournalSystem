import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'


/** Only the doctor and staff dashboards render this card (the side menu's link has another class). */
const DASHBOARD_CARD = /class="action-card" href="\/patients\/search"/

test('shared authentication drives patient navigation and routes', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  try {
    const { renderRoute, renderInitialSession } = await server.ssrLoadModule('/tests/auth-navigation-render.tsx')
    const state = {
      user: null,
      loading: false,
      error: '',
      signIn: async () => {},
      signOut: async () => {},
    }
    const patient = { id: 42, email: 'patient@example.com', role: 'PATIENT' }

    await context.test('anonymous users can navigate to registration and render its form', () => {
      const html = renderRoute(state, '/register')
      assert.match(html, /href="\/register"/)
      assert.match(html, /Registration details/)
      assert.match(html, /Create an account/)
      // Every new account needs a personnummer.
      assert.match(html, /<label[^>]*for="register-personnummer"[^>]*>Personnummer<\/label>/)
      assert.ok(html.includes('name="personnummer"'))
      assert.match(html, /Used to find your medical record/)
      // Only patients register themselves (NIT-1002).
      assert.doesNotMatch(html, /name="role"|Account type/)
    })

    await context.test('authenticated users cannot see Register or render its form', () => {
      for (const role of ['PATIENT', 'DOCTOR', 'STAFF']) {
        const html = renderRoute({ ...state, user: { ...patient, role } }, '/register')
        assert.doesNotMatch(html, /href="\/register"/)
        assert.doesNotMatch(html, /Registration details|Create an account/)
        assert.ok(html.includes(`href="/${role.toLowerCase()}"`))
      }
    })

    await context.test('registration waits for session restoration and blocks session errors', () => {
      for (const user of [null, patient]) {
        const loading = renderRoute({ ...state, user, loading: true }, '/register')
        assert.match(loading, /Checking your session/)
        assert.doesNotMatch(loading, /href="\/register"|Registration details/)
        const failed = renderRoute({ ...state, user, error: 'Session unavailable.' }, '/register')
        assert.match(failed, /role="alert"/)
        assert.match(failed, /Session unavailable/)
        assert.doesNotMatch(failed, /href="\/register"|Registration details/)
      }
    })

    for (const role of ['PATIENT', 'DOCTOR', 'STAFF']) {
      const page = role.toLowerCase()
      const title = page[0].toUpperCase() + page.slice(1) + ' dashboard'
      await context.test(`${role} sees only its own navigation and landing content`, () => {
        const html = renderRoute({ ...state, user: { ...patient, role } }, `/${page}`)
        assert.ok(html.includes(`href="/${page}"`))
        assert.ok(html.includes(`>${title}</h1>`))
        assert.match(html, /patient@example.com/)
        assert.match(html, page === 'patient' ? /Send a message to a doctor or staff member/ : DASHBOARD_CARD)
        for (const other of ['patient', 'doctor', 'staff'].filter((value) => value !== page)) {
          assert.ok(!html.includes(`href="/${other}"`))
          const denied = renderRoute({ ...state, user: { ...patient, role } }, `/${other}`)
          assert.ok(denied.includes(`available to ${other} accounts only`))
          assert.doesNotMatch(denied, DASHBOARD_CARD)
          assert.doesNotMatch(denied, /Welcome,/)
        }
      })
    }

    for (const page of ['patient', 'doctor', 'staff']) {
      await context.test(`${page} handles loading, anonymous, and session error states`, () => {
        const user = { ...patient, role: page.toUpperCase() }
        const loading = renderRoute({ ...state, user, loading: true }, `/${page}`)
        assert.match(loading, /Checking your session/)
        assert.ok(!loading.includes(`href="/${page}"`))
        assert.doesNotMatch(loading, DASHBOARD_CARD)
        const anonymous = renderRoute(state, `/${page}`)
        // Navigate redirects after mounting; server rendering must already hide the child.
        assert.doesNotMatch(anonymous, /Welcome,|accounts only|Checking your session/)
        assert.ok(!anonymous.includes(`href="/${page}"`))
        assert.doesNotMatch(anonymous, DASHBOARD_CARD)
        const failed = renderRoute({ ...state, user, error: 'Session unavailable.' }, `/${page}`)
        assert.match(failed, /role="alert"/)
        assert.match(failed, /Session unavailable/)
        assert.ok(!failed.includes(`href="/${page}"`))
        assert.doesNotMatch(failed, DASHBOARD_CARD)
      })
    }

    await context.test('waits for session restoration before displaying patient content', () => {
      const html = renderInitialSession()
      assert.match(html, /Checking your session/)
      assert.doesNotMatch(html, /href="\/patient"/)
      assert.doesNotMatch(html, /patient-journal-access|Secure messaging/)
    })

    await context.test('patients see navigation and the message composer link', () => {
      const html = renderRoute({ ...state, user: patient })
      assert.match(html, /href="\/patient"/)
      assert.match(html, /patient@example.com/)
      assert.match(html, /href="\/patient\/messages\/new"/)
      // The journal access card is shown and loads the status after mounting.
      assert.match(html, /<h2 id="patient-journal-access">Medical record<\/h2>/)
      assert.match(html, /Checking your medical record access/)
    })

    await context.test('anonymous users cannot render patient content before redirecting', () => {
      const html = renderRoute(state)
      assert.doesNotMatch(html, /Welcome,|accounts only/)
      assert.doesNotMatch(html, /href="\/patient"/)
      assert.doesNotMatch(html, /patient-journal-access|Secure messaging/)
    })

    await context.test('doctors and staff cannot display the patient landing page', () => {
      for (const role of ['DOCTOR', 'STAFF']) {
        const html = renderRoute({ ...state, user: { ...patient, role } })
        assert.match(html, /available to patient accounts only/)
        assert.doesNotMatch(html, /href="\/patient"/)
        assert.doesNotMatch(html, /patient-journal-access|Secure messaging/)
      }
    })

    await context.test('session failures show feedback without exposing patient content', () => {
      const html = renderRoute({ ...state, error: 'Unable to check your session.' })
      assert.match(html, /role="alert"/)
      assert.match(html, /Unable to check your session/)
      assert.doesNotMatch(html, /patient-journal-access|Secure messaging/)
    })

    await context.test('login and logout state is shared by account view and navigation', () => {
      const signedIn = renderRoute({ ...state, user: patient }, '/login')
      assert.match(signedIn, /href="\/patient"/)
      assert.match(signedIn, /patient@example.com/)
      assert.match(signedIn, /<dd>Patient<\/dd>/)
      assert.match(signedIn, /Sign out/)
      const signedOut = renderRoute(state, '/login')
      assert.doesNotMatch(signedOut, /href="\/patient"/)
      assert.match(signedOut, /Continue to sign in/)
      // The password is only ever typed on Keycloak's page.
      assert.doesNotMatch(signedOut, /<input/)
      assert.doesNotMatch(signedOut, /patient@example.com/)
    })
    await context.test('a login without a MediCore account can only sign out', () => {
      const html = renderRoute({ ...state, error: 'Not connected.', withoutAccount: true }, '/login')
      assert.match(html, /Not connected\./)
      assert.match(html, /<\/svg>Sign out<\/button>/)
      assert.doesNotMatch(html, /Continue to sign in|Create an account/)
    })
  } finally {
    await server.close()
  }
})
