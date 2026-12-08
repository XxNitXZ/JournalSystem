import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { isDay, longDay, practitionerNameError, shiftDay, timeOf, todayInStockholm } from '../src/features/doctorday/doctorDayApi.ts'

// NIT-358: the doctor's day page. Synthetic data only.

test('day arithmetic on plain dates, unaffected by time zones and clock changes', () => {
  assert.equal(shiftDay('2026-11-12', 1), '2026-11-13')
  assert.equal(shiftDay('2026-11-12', -1), '2026-11-11')
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01')
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28')
  assert.equal(shiftDay('2028-03-01', -1), '2028-02-29')
  // The clock-change days are ordinary calendar steps.
  assert.equal(shiftDay('2026-03-28', 1), '2026-03-29')
  assert.equal(shiftDay('2026-03-29', 1), '2026-03-30')
  assert.equal(shiftDay('2026-10-25', 1), '2026-10-26')
  assert.equal(longDay('2026-11-12'), 'Thursday, 12 November 2026')
  assert.equal(timeOf('2026-11-12T17:41+01:00'), '17:41')
  assert.equal(timeOf('2026-11-12T17:41:30+01:00'), '17:41')
  for (const day of ['2026-11-12', '1900-01-01', '9999-12-31', '2028-02-29']) assert.ok(isDay(day), day)
  for (const day of ['2026-02-30', '2026-13-01', '1899-12-31', '12/11/2026', '', null, undefined]) assert.ok(!isDay(day), String(day))
})

test('"today" is the date in Stockholm, not in the browser\'s time zone', () => {
  // 23:30 UTC on 12 November is already 13 November in Stockholm (+01:00).
  assert.equal(todayInStockholm(new Date('2026-11-12T23:30:00Z')), '2026-11-13')
  assert.equal(todayInStockholm(new Date('2026-11-12T22:59:00Z')), '2026-11-12')
  // Summer time (+02:00): 22:30 UTC on 1 July is 00:30 on 2 July.
  assert.equal(todayInStockholm(new Date('2026-07-01T22:30:00Z')), '2026-07-02')
})

test('doctor name rules', () => {
  assert.equal(practitionerNameError('Robert Sjöberg'), null)
  assert.equal(practitionerNameError('  an '), null)
  for (const bad of ['', 'a', 'R2', 'Anna <b>']) assert.match(practitionerNameError(bad) ?? '', /two letters/)
})

test('doctor day: API calls, views and access', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const originalFetch = globalThis.fetch
  try {
    const api = await server.ssrLoadModule('/src/features/doctorday/doctorDayApi.ts')
    const { ApiError, API_BASE_URL } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const { renderEncounters, renderPatients, renderFinder } = await server.ssrLoadModule('/tests/doctor-day-render.tsx')
    const { renderRoute } = await server.ssrLoadModule('/tests/auth-navigation-render.tsx')
    const maja = { id: 'p-1', name: 'Maja Jansson', birthDate: '1980-05-31', gender: 'female', personnummer: '198005312385' }
    const ebba = { id: 'p-2', name: 'Ebba Skoglund', birthDate: '2020-11-20', gender: 'female', personnummer: null }

    await context.test('the three Search calls use GET with ids and dates only', async () => {
      const calls: string[] = []
      globalThis.fetch = async (url, options) => {
        calls.push(`${options?.method ?? 'GET'} ${String(url).slice(API_BASE_URL.length)}`)
        return new Response(JSON.stringify({ items: [], hasMore: false }))
      }
      await api.searchPractitioners('Robert Sjöberg')
      await api.doctorPatients('me')
      await api.doctorDay('pr-7', '2026-11-12')
      assert.deepEqual(calls, [
        'GET /api/search/practitioners?name=Robert%20Sj%C3%B6berg&limit=10',
        'GET /api/search/practitioners/me/patients',
        'GET /api/search/practitioners/pr-7/encounters?date=2026-11-12',
      ])
    })

    await context.test('error messages, including the account without a practitioner', () => {
      assert.match(api.doctorDayErrorMessage(new ApiError(400, 'x', '/x'), 'me'), /isn't linked to a practitioner/)
      assert.match(api.doctorDayErrorMessage(new ApiError(400, 'x', '/x'), 'pr-7'), /could not be used/)
      for (const [status, text] of [[401, /Sign in again/], [403, /Only doctor and staff/], [502, /unexpected answer/],
        [503, /temporarily unavailable/], [504, /did not answer in time/], [500, /could not be loaded/]] as const) {
        assert.match(api.doctorDayErrorMessage(new ApiError(status, 'x', '/x'), 'pr-7'), text)
      }
      assert.match(api.doctorDayErrorMessage(new TypeError('Failed to fetch'), 'me'), /Unable to reach MediCore/)
    })

    await context.test('encounters: a table with time, linked patient and type; loading, empty and error states', () => {
      const html = renderEncounters({ status: 'done', data: { practitionerId: 'pr-7', date: '2026-11-12', items: [
        { id: 'e-1', start: '2026-11-12T15:02+01:00', end: '2026-11-12T15:17+01:00', type: 'Check up', status: 'finished', patient: maja },
        { id: 'e-2', start: '2026-11-12T17:41+01:00', end: null, type: null, status: 'finished', patient: ebba },
      ] } })
      assert.match(html, /<th scope="col">Time<\/th><th scope="col">Patient<\/th><th scope="col">Type<\/th>/)
      assert.match(html, /<td class="data-table__date">15:02–15:17<\/td><th scope="row"><a href="\/patients\/p-1"[^>]*>Maja Jansson<\/a><\/th><td>Check up<\/td>/)
      assert.match(html, /<td class="data-table__date">17:41<\/td><th scope="row"><a href="\/patients\/p-2"[^>]*>Ebba Skoglund<\/a><\/th><td>–<\/td>/)
      assert.match(renderEncounters({ status: 'loading' }), /Loading the day&#x27;s encounters/)
      assert.match(renderEncounters({ status: 'failed', message: 'Oops.' }), /role="alert"[\s\S]*Oops\./)
      assert.match(renderEncounters({ status: 'done', data: { practitionerId: 'x', date: '2026-11-13', items: [] } }, '2026-11-13'),
        /role="status">No encounters on Friday, 13 November 2026\./)
    })

    await context.test('patients: linked list; loading, empty and error states', () => {
      const html = renderPatients({ status: 'done', data: { practitionerId: 'pr-7', items: [maja, ebba] } })
      assert.match(html, /<a href="\/patients\/p-1"[^>]*>Maja Jansson<\/a><span class="muted"> · 19800531-2385 · born 1980-05-31<\/span>/)
      assert.match(html, /<a href="\/patients\/p-2"[^>]*>Ebba Skoglund<\/a><span class="muted"> · – · born 2020-11-20<\/span>/)
      assert.match(renderPatients({ status: 'loading' }), /Loading the doctor&#x27;s patients/)
      assert.match(renderPatients({ status: 'done', data: { practitionerId: 'x', items: [] } }), /No registered patients have encounters/)
    })

    await context.test('the doctor finder lists matches and says when there are more than shown', () => {
      const doctors = [{ id: 'pr-1', name: 'Robert Sjöberg' }, { id: 'pr-2', name: null }]
      const html = renderFinder({ status: 'done', doctors, hasMore: true })
      assert.match(html, /<button type="button" class="btn btn--secondary btn--sm">Robert Sjöberg<svg/)
      assert.match(html, />Name not recorded<svg/)
      assert.match(html, /role="status">More doctors match\. Type more of the name\./)
      assert.doesNotMatch(renderFinder({ status: 'done', doctors, hasMore: false }), /More doctors match/)
      assert.match(renderFinder({ status: 'done', doctors: [], hasMore: false }), /No doctors match that name/)
      assert.equal(renderFinder({ status: 'idle' }), '')
    })

    const state = { user: null, loading: false, error: '', signIn: async () => {}, signOut: async () => {}, acceptSession: () => {} }
    const as = (role: string) => ({ ...state, user: { id: 1, email: 'x@example.test', role } })

    await context.test('a doctor starts with their own day; the URL keeps doctor and date; arrows step a day', () => {
      globalThis.fetch = async () => new Promise<Response>(() => {})   // stays loading
      const html = renderRoute(as('DOCTOR'), '/doctors/day?date=2026-11-12')
      assert.match(html, /<h1 id="doctor-day-title">Doctor&#x27;s day<\/h1>/)
      assert.match(html, /Showing: <strong>You<\/strong>/)
      assert.match(html, /<input id="doctor-day-date" type="date" min="1900-01-01" max="9999-12-31" value="2026-11-12"\/>/)
      // At the limits the arrows are disabled.
      const last = renderRoute(as('DOCTOR'), '/doctors/day?date=9999-12-31')
      assert.match(last, /disabled="">Next day/)
      const first = renderRoute(as('DOCTOR'), '/doctors/day?date=1900-01-01')
      assert.match(first, /disabled=""><svg[^]*?Previous day/)
      assert.match(html, /Thursday, 12 November 2026/)
      assert.match(html, />[^<]*Previous day<\/button>/)
      assert.match(html, />Next day<svg/)
      assert.doesNotMatch(html, />Me<\/button>/)   // already showing "me"
      // A name in the URL is never shown: a link can't label one doctor's day with another doctor's name.
      const other = renderRoute(as('DOCTOR'), '/doctors/day?practitioner=pr-7&name=Dr%20Spoof&date=2022-09-17')
      assert.match(other, /Showing: <strong>The doctor you selected<\/strong>/)
      assert.doesNotMatch(other, /Dr Spoof/)
      assert.match(other, />Me<\/button>/)
      assert.match(other, /Saturday, 17 September 2022/)
    })

    await context.test('staff start without a doctor and get no "Me"; a bad URL value falls back safely', () => {
      const html = renderRoute(as('STAFF'), '/doctors/day')
      assert.match(html, /Search for a doctor by name to see their day/)
      assert.doesNotMatch(html, />Me<\/button>|Showing:/)
      assert.match(html, /id="doctor-day-name"/)
      for (const hostile of ['a%2Cb', '..', '.', '.hidden', '-x', 'x'.repeat(65)]) {
        const bad = renderRoute(as('STAFF'), `/doctors/day?practitioner=${hostile}&date=2026-02-30`)
        assert.match(bad, /Search for a doctor by name/, hostile)
      }
    })

    await context.test('the menu and dashboards offer it to doctors and staff; patients never get it', () => {
      for (const role of ['DOCTOR', 'STAFF']) {
        const home = renderRoute(as(role), `/${role.toLowerCase()}`)
        const nav = home.slice(home.indexOf('<nav class="side-nav"'), home.indexOf('</nav>', home.indexOf('<nav class="side-nav"')))
        assert.match(nav, /href="\/doctors\/day"[^>]*>[\s\S]*?Doctor&#x27;s day<\/a>/)
        assert.match(home, /class="action-card" href="\/doctors\/day"|href="\/doctors\/day"[^>]*class="action-card"/)
      }
      const patientHome = renderRoute(as('PATIENT'), '/patient')
      assert.doesNotMatch(patientHome, /doctors\/day/)
      const patientPage = renderRoute(as('PATIENT'), '/doctors/day')
      assert.doesNotMatch(patientPage, /doctor-day-title/)
    })
  } finally {
    globalThis.fetch = originalFetch
    await server.close()
  }
})
