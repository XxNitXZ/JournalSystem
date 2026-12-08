import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { EMPTY_FORM, formatGender, formatPersonnummer, PAGE_SIZE, searchRequest } from '../src/features/patientsearch/patientSearchApi.ts'

// NIT-355: the React patient search page on the Search service. Synthetic data only.
const form = (fields: Partial<typeof EMPTY_FORM>) => ({ ...EMPTY_FORM, ...fields })

test('the form becomes a request with only the given criteria', () => {
  assert.deepEqual(searchRequest(form({ name: '  Maja   Skog ' })).request, { name: 'Maja Skog', limit: PAGE_SIZE, offset: 0 })
  assert.deepEqual(searchRequest(form({
    identifier: '19900101-2385', condition: ' Type 2 diabetes ', gender: 'female',
    birthdateFrom: '1970-01-01', birthdateTo: '1989-12-31',
  }), 50).request, {
    identifier: '19900101-2385', condition: 'Type 2 diabetes', gender: 'female',
    birthdateFrom: '1970-01-01', birthdateTo: '1989-12-31', limit: PAGE_SIZE, offset: 50,
  })
  for (const ok of [form({ condition: 'COVID-19' }), form({ name: "O'Neil" }), form({ name: 'Åke Öberg' }),
    form({ identifier: '199001012385' }), form({ name: 'Anna', birthdateFrom: '0050-01-01' }),
    form({ identifier: '00500101-1234' }), form({ name: 'Anna', birthdateTo: '2000-02-29' }), form({ name: 'Anna', birthdateFrom: '1990-01-01', birthdateTo: '1990-01-01' })]) {
    assert.ok(searchRequest(ok).request, JSON.stringify(ok))
  }
})

test('the form rules match the server, and messages never repeat the input', () => {
  const cases: Array<[Partial<typeof EMPTY_FORM>, RegExp]> = [
    [{}, /name, a personnummer or a condition/],
    [{ gender: 'female' }, /only narrow/],
    [{ birthdateFrom: '1970-01-01' }, /only narrow/],
    [{ name: 'A' }, /at least two letters/],
    [{ name: 'Anna1' }, /letters, spaces/],
    [{ identifier: '19900101238' }, /complete personnummer/],
    [{ identifier: '19901301-2385' }, /complete personnummer/],
    [{ identifier: '1990-01-01' }, /complete personnummer/],
    [{ condition: 'd' }, /condition needs/],
    [{ condition: 'diab;etes' }, /condition needs/],
    [{ name: 'Anna', gender: 'Female' }, /gender from the list/],
    [{ name: 'Anna', birthdateFrom: '1990-02-30' }, /real dates/],
    [{ name: 'Anna', birthdateFrom: '1900-02-29' }, /real dates/],
    [{ name: 'Anna', birthdateFrom: '1990-01-02', birthdateTo: '1990-01-01' }, /on or after/],
  ]
  for (const [fields, message] of cases) {
    const result = searchRequest(form(fields))
    assert.ok(result.error, JSON.stringify(fields))
    assert.match(result.error, message, JSON.stringify(fields))
    assert.doesNotMatch(result.error, /Anna|1990|diab/)
  }
})

test('formatting', () => {
  assert.equal(formatPersonnummer('199001012385'), '19900101-2385')
  assert.equal(formatPersonnummer(null), '–')
  assert.equal(formatGender('female'), 'Female')
  assert.equal(formatGender(null), '–')
})

test('patient search page: API call, states, results and access', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const originalFetch = globalThis.fetch
  try {
    const { searchPatients, searchErrorMessage } = await server.ssrLoadModule('/src/features/patientsearch/patientSearchApi.ts')
    const { ApiError, API_BASE_URL } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const { renderSearchResults } = await server.ssrLoadModule('/tests/patient-search-page-render.tsx')
    const { renderRoute } = await server.ssrLoadModule('/tests/auth-navigation-render.tsx')
    const hits = [
      { id: 'fhir-a1', name: 'Anna Testsson', birthDate: '1990-01-01', gender: 'female', personnummer: '199001012385' },
      { id: 'fhir-a2', name: 'Anna Testsson', birthDate: '1985-06-15', gender: 'female', personnummer: '198506152381' },
      { id: 'fhir-b', name: null, birthDate: null, gender: null, personnummer: null },
    ]

    await context.test('criteria travel in a POST body to Search, never in the URL', async () => {
      const calls: string[] = []
      globalThis.fetch = async (url, options) => {
        calls.push(`${options?.method} ${String(url).slice(API_BASE_URL.length)}`)
        assert.equal(options?.credentials, 'include')
        assert.deepEqual(JSON.parse(String(options?.body)), { identifier: '19900101-2385', limit: 50, offset: 0 })
        return new Response(JSON.stringify({ items: hits.slice(0, 1), limit: 50, offset: 0, hasMore: false }))
      }
      const page = await searchPatients({ identifier: '19900101-2385', limit: 50, offset: 0 })
      assert.equal(page.items[0].id, 'fhir-a1')
      assert.deepEqual(calls, ['POST /api/search/patients'])
    })

    await context.test('error messages cover every status and never repeat the search', () => {
      for (const [status, message] of [[400, /Check the fields/], [401, /Sign in again/], [403, /Only doctor and staff/],
        [502, /unexpected answer/], [503, /temporarily unavailable/], [504, /did not answer in time/],
        [500, /could not be completed/]] as const) {
        const text = searchErrorMessage(new ApiError(status, 'x', '/api/search/patients'))
        assert.match(text, message)
        assert.doesNotMatch(text, /Anna|1990/)
      }
      assert.match(searchErrorMessage(new TypeError('Failed to fetch')), /Unable to reach MediCore/)
    })

    await context.test('loading, empty and error states', () => {
      assert.equal(renderSearchResults({ status: 'idle' }), '')
      assert.match(renderSearchResults({ status: 'loading' }), /Searching for patients/)
      assert.match(renderSearchResults({ status: 'failed', message: 'Something went wrong.' }), /role="alert"[\s\S]*<span>Something went wrong\.<\/span>/)
      const empty = renderSearchResults({ status: 'done', patients: [], hasMore: false, loadingMore: false, moreError: '', nextOffset: 3 })
      assert.match(empty, /role="status"[^>]*>No registered patients match your search\./)
      assert.doesNotMatch(empty, /<table/)
    })

    await context.test('a table row per patient, linking to the patient page', () => {
      const html = renderSearchResults({ status: 'done', patients: hits, hasMore: false, loadingMore: false, moreError: '', nextOffset: 3 })
      assert.equal(html.split('<tr>').length - 1, 4) // header + 3 patients
      assert.match(html, /<th scope="col">Personnummer<\/th>/)
      assert.match(html, /<th scope="row">Anna Testsson<\/th><td>19900101-2385<\/td><td>1990-01-01<\/td><td>Female<\/td>/)
      assert.match(html, /<th scope="row">Name not recorded<\/th><td>–<\/td><td>–<\/td><td>–<\/td>/)
      assert.match(html, /href="\/patients\/fhir-a1"[^>]*>Open profile/)
      assert.match(html, /href="\/patients\/fhir-a2"[^>]*>Open profile/)
      assert.match(html, /aria-label="Open profile for Anna Testsson, 19850615-2381"/)
      assert.match(html, /3 patients found\./)
      assert.doesNotMatch(html, /Show more/)
      // FHIR ids appear only in link targets, never as visible text.
      const visible = html.replace(/<[^>]*>/g, ' ')
      assert.ok(!visible.includes('fhir-a1') && !visible.includes('fhir-b'))
    })

    await context.test('a note and "Show more" when there are more than one page (NIT-354)', () => {
      const html = renderSearchResults({ status: 'done', patients: hits, hasMore: true, loadingMore: false, moreError: '', nextOffset: 3 })
      assert.match(html, /Showing the first 3 matching patients\. There are more/)
      assert.match(html, /<button type="button" class="btn btn--secondary">Show more<\/button>/)
      const loading = renderSearchResults({ status: 'done', patients: hits, hasMore: true, loadingMore: true, moreError: '', nextOffset: 3 })
      assert.match(loading, /disabled="">Loading…<\/button>/)
    })

    await context.test('"Show more" stops at the server\'s offset limit', async () => {
      const { canPageOn } = await server.ssrLoadModule('/src/features/patientsearch/patientSearchApi.ts')
      assert.equal(canPageOn(true, 50), true)
      assert.equal(canPageOn(true, 10_000), true)
      assert.equal(canPageOn(true, 10_050), false)
      assert.equal(canPageOn(false, 50), false)
    })

    await context.test('the dashboards link to the patient search page (NIT-355); patients do not get it', () => {
      const state = { user: null, loading: false, error: '', signIn: async () => {}, signOut: async () => {}, acceptSession: () => {} }
      for (const role of ['DOCTOR', 'STAFF']) {
        const html = renderRoute({ ...state, user: { id: 1, email: 'x@example.test', role } }, `/${role.toLowerCase()}`)
        assert.match(html, /href="\/patients\/search"[^>]*>[\s\S]*?Find a patient/)
      }
      const patientHome = renderRoute({ ...state, user: { id: 2, email: 'p@example.test', role: 'PATIENT' } }, '/patient')
      assert.doesNotMatch(patientHome, /patients\/search/)
    })

    await context.test('doctors and staff get the page; patients and visitors do not', () => {
      const state = { user: null, loading: false, error: '', signIn: async () => {}, signOut: async () => {}, acceptSession: () => {} }
      for (const role of ['DOCTOR', 'STAFF']) {
        const html = renderRoute({ ...state, user: { id: 1, email: 'x@example.test', role } }, '/patients/search')
        assert.match(html, /<h1 id="patient-search-title">Find a patient<\/h1>/)
        for (const id of ['name', 'identifier', 'condition', 'gender', 'born-from', 'born-to']) {
          assert.match(html, new RegExp(`id="patient-search-${id}"`), id)
        }
        assert.match(html, /<input id="patient-search-born-from" type="date" name="birthdateFrom"\/>/)
      }
      // The left menu offers it right under Dashboard (doctors and staff only).
      for (const role of ['DOCTOR', 'STAFF']) {
        const html = renderRoute({ ...state, user: { id: 1, email: 'x@example.test', role } }, `/${role.toLowerCase()}`)
        const nav = html.slice(html.indexOf('<nav class="side-nav"'), html.indexOf('</nav>', html.indexOf('<nav class="side-nav"')))
        const links = [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1])
        assert.deepEqual(links.slice(0, 2), [`/${role.toLowerCase()}`, '/patients/search'])
        assert.match(nav, /href="\/patients\/search"[^>]*>[\s\S]*?Find a patient<\/a>/)
      }
      const patientNav = renderRoute({ ...state, user: { id: 2, email: 'p@example.test', role: 'PATIENT' } }, '/patient')
      assert.doesNotMatch(patientNav, /patients\/search/)
      for (const user of [{ id: 2, email: 'p@example.test', role: 'PATIENT' }, null]) {
        const html = renderRoute({ ...state, user }, '/patients/search')
        assert.doesNotMatch(html, /patient-search-title|patient-search-name/)
      }
    })
  } finally {
    globalThis.fetch = originalFetch
    await server.close()
  }
})
