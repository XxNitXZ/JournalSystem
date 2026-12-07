import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

test('patient registration route and navigation', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  try {
    const { renderRoute } = await server.ssrLoadModule('/tests/auth-navigation-render.tsx')
    const { patientErrorMessage } = await server.ssrLoadModule('/src/features/patientmanagement/patientErrorMessage.ts')
    const { ApiError } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const state = { user: null, loading: false, error: '', signIn: async () => {}, signOut: async () => {} }
    const account = (role: string) => ({ ...state, user: { id: 42, email: 'user@example.com', role } })

    for (const role of ['DOCTOR', 'STAFF']) {
      await context.test(`${role} sees the link and the registration form`, () => {
        const html = renderRoute(account(role), '/patients/new')
        assert.ok(html.includes('href="/patients/new"'))
        assert.match(html, /<h1 id="patient-registration-title">Register patient<\/h1>/)
        for (const field of ['personnummer', 'family', 'given', 'gender']) {
          assert.ok(html.includes(`name="${field}"`), `missing field ${field}`)
        }
        // The date of birth is derived from the personnummer, not entered.
        assert.ok(!html.includes('name="birthDate"'))
        assert.match(html, /date of birth is taken from the personnummer/)
        assert.match(html, /role="alert"/)
        assert.match(html, /role="status"/)
        const home = renderRoute(account(role), `/${role.toLowerCase()}`)
        assert.match(home, /Register a patient/)
      })
    }

    await context.test('PATIENT accounts see neither the link nor the form', () => {
      const html = renderRoute(account('PATIENT'), '/patients/new')
      assert.ok(!html.includes('href="/patients/new"'))
      assert.match(html, /available to doctor or staff accounts only/)
      assert.doesNotMatch(html, /Patient details|name="personnummer"/)
    })

    await context.test('anonymous users, loading and session errors never render the form', () => {
      for (const html of [
        renderRoute(state, '/patients/new'),
        renderRoute({ ...account('STAFF'), loading: true }, '/patients/new'),
        renderRoute({ ...account('DOCTOR'), error: 'Session unavailable.' }, '/patients/new'),
      ]) {
        assert.doesNotMatch(html, /Patient details|name="personnummer"/)
        assert.ok(!html.includes('href="/patients/new"'))
      }
    })

    await context.test('registration asks for fictional identities without an allowlist and reports registry errors', () => {
      const state = { user: { id: 1, email: 'x@example.test', role: 'STAFF' }, loading: false, error: '',
        signIn: async () => {}, signOut: async () => {}, acceptSession: () => {} }
      const html = renderRoute(state, '/patients/new')
      assert.match(html, /Use fictional identities only/)
      assert.match(html, /starting with the date of birth/)
      assert.doesNotMatch(html, /check digit/)
      // No mandatory list of official test numbers any more.
      assert.doesNotMatch(html, /Skatteverket|official test personnummer|test server/)
      // A 422 is the generic rejection by the records server, whatever its body.
      assert.match(patientErrorMessage(new ApiError(422, 'x', '/api/patients', 'SYNTHETIC_IDENTITY_REQUIRED')),
        /could not be saved/)
      assert.match(patientErrorMessage(new ApiError(500, 'x', '/api/patients', 'REGISTRY_FAILED')),
        /Do not register the patient again/)
      // A 422 without the code is still the generic FHIR rejection.
      assert.match(patientErrorMessage(new ApiError(422, 'x', '/api/patients')), /could not be saved/)
    })

  } finally {
    await server.close()
  }
})
