// MediCore HTTP regression (NIT-339, kept in the repository by NIT-340): Lab 1 user flows over real HTTP through
// MediPortal's Vite proxy against Identity, Clinical and Messaging, which must run against medinexus_test with the local
// FHIR stub (started by run-http-regression.ps1 via start-services.ps1 -Database test -Fhir local -Detach).
//
// - Refuses to run unless the services were started against medinexus_test with the local FHIR server, and only talks
//   to a localhost MediPortal. The KTH FHIR server is never used.
// - Synthetic accounts only: e2e-<run tag>-*@example.test, with fictional names and personnummer. The runner deletes
//   exactly this run's rows afterwards.
// - Prints check results only, never tokens or passwords. Exit code 1 if any check fails.
// - Needs in the environment: E2E_RUN_TAG (letters), JWT_SECRET (the services' secret, used to sign an expired token
//   and a service token for negative tests), and DB_URL / IDENTITY_DB_PASSWORD / CLINICAL_URL for the operator
//   provisioning command (FhirIdentityProvisioning) that links the synthetic doctor to the synthetic practitioner.
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const fatal = (message) => { console.error(`STOP: ${message}`); process.exit(1) }
const BASE = (process.env.MEDIPORTAL_URL || 'http://localhost:5173').replace(/\/+$/, '')
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(BASE)) fatal(`MediPortal must be a local dev server, not ${BASE}`)
const stateFile = process.env.MEDICORE_STATE_FILE || join(process.env.LOCALAPPDATA ?? '', 'MediCore', 'services.json')
if (!existsSync(stateFile)) fatal('no running services found; start them with start-services.ps1 -Database test -Detach')
const STATE = JSON.parse(readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''))
if (STATE.database !== 'medinexus_test') fatal(`the services run against ${STATE.database}; this test only runs against medinexus_test`)
const fhirUrlFile = STATE.logDir ? join(STATE.logDir, 'fhir.url') : ''
const fhirUrl = STATE.fhirStopFile && existsSync(fhirUrlFile) ? readFileSync(fhirUrlFile, 'utf8').trim() : ''
if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(fhirUrl)) fatal('Clinical is not using the local FHIR server (start-services.ps1 -Fhir local)')
const RUN_TAG = process.env.E2E_RUN_TAG || ''
if (!/^[a-z]{6,12}$/.test(RUN_TAG)) fatal('E2E_RUN_TAG must be 6-12 lowercase letters (set by run-http-regression.ps1)')
if (!process.env.JWT_SECRET) fatal('JWT_SECRET is not set')
console.log(`Database: ${STATE.database}  FHIR: local (${fhirUrl})  MediPortal: ${BASE}  run tag: ${RUN_TAG}`)
const results = []
let section = ''
const heading = (name) => { section = name; console.log(`\n=== ${name}`) }
const check = (name, ok, detail = '') => {
  results.push({ section, name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  [' + detail + ']' : ''}`)
}

function client(label) {
  let token = null
  return {
    label,
    get token() { return token },
    set token(value) { token = value },
    async call(method, path, body, headers = {}) {
      const h = { Accept: 'application/json', ...headers }
      if (body !== undefined) h['Content-Type'] = 'application/json'
      if (token) h.Cookie = `medicore_token=${token}`
      const response = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
      const setCookie = response.headers.get('set-cookie') ?? ''
      const match = setCookie.match(/medicore_token=([^;]*)/)
      if (match) token = match[1] || null
      const text = await response.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
      return { status: response.status, json, setCookie, text }
    },
  }
}

const tag = RUN_TAG // letters only: patient names allow no digits
let serial = 1000 + Math.floor(Math.random() * 8000)
const pnr = (year) => `${year}0${1 + Math.floor(Math.random() * 9)}1${Math.floor(Math.random() * 9)}${serial++}`
const pass1 = randomBytes(18).toString('base64') + 'aA1!'
const pass2 = randomBytes(18).toString('base64') + 'bB2!'

const patientA = client('patientA'), patientB = client('patientB'), doctor = client('doctor'), staff = client('staff')
const anonymous = client('anonymous')
const accounts = {
  patientA: { email: `e2e-${tag}-pa@example.test`, pnr: pnr(1961), given: 'Synt', family: `Alfa${tag}` },
  patientB: { email: `e2e-${tag}-pb@example.test`, pnr: pnr(1962), given: 'Synt', family: `Beta${tag}` },
  doctor: { email: `e2e-${tag}-doc@example.test`, pnr: pnr(1963) },
  staff: { email: `e2e-${tag}-staff@example.test`, pnr: pnr(1964) },
}

try {
  // ---------------------------------------------------------------- 1
  heading('1. Registration, login, logout')
  let r = await patientA.call('POST', '/api/auth/register', { email: accounts.patientA.email, password: pass1, role: 'PATIENT',
    givenName: accounts.patientA.given, familyName: accounts.patientA.family, personnummer: accounts.patientA.pnr, phoneNumber: '0701112233' })
  accounts.patientA.id = r.json?.id
  check('PATIENT registers -> 201 and is signed in (cookie)', r.status === 201 && patientA.token)
  r = await patientA.call('GET', '/api/auth/me')
  check('/api/auth/me shows the new PATIENT', r.status === 200 && r.json?.role === 'PATIENT' && r.json?.email === accounts.patientA.email)
  r = await patientB.call('POST', '/api/auth/register', { email: accounts.patientB.email, password: pass1, role: 'PATIENT',
    givenName: accounts.patientB.given, familyName: accounts.patientB.family, personnummer: accounts.patientB.pnr })
  accounts.patientB.id = r.json?.id
  check('second PATIENT registers -> 201', r.status === 201 && patientB.token)
  for (const [who, c, role] of [['doctor', doctor, 'DOCTOR'], ['staff', staff, 'STAFF']]) {
    r = await anonymous.call('POST', '/api/auth/register', { email: accounts[who].email, password: pass1, role,
      givenName: 'Synt', familyName: role === 'DOCTOR' ? 'Doktor' : 'Personal', personnummer: accounts[who].pnr })
    accounts[who].id = r.json?.id
    check(`${role} registers -> 201 without automatic sign-in`, r.status === 201 && !anonymous.token)
    r = await c.call('POST', '/api/auth/login', { email: accounts[who].email, password: pass1 })
    check(`${role} logs in -> 200 and cookie`, r.status === 200 && c.token && r.json?.role === role)
  }
  r = await anonymous.call('POST', '/api/auth/register', { email: accounts.patientA.email, password: pass1, role: 'PATIENT',
    givenName: 'X', familyName: 'Y', personnummer: pnr(1965) })
  check('duplicate e-mail -> 409', r.status === 409)
  r = await anonymous.call('POST', '/api/auth/register', { email: `e2e-${tag}-dup@example.test`, password: pass1, role: 'PATIENT',
    givenName: 'X', familyName: 'Y', personnummer: accounts.patientA.pnr })
  check('duplicate personnummer -> 409 PERSONNUMMER_TAKEN', r.status === 409 && r.json?.code === 'PERSONNUMMER_TAKEN')
  r = await anonymous.call('POST', '/api/auth/register', { email: 'not-an-email', password: pass1, role: 'PATIENT',
    givenName: 'X', familyName: 'Y', personnummer: '123' })
  check('invalid registration -> 400', r.status === 400)
  r = await anonymous.call('POST', '/api/auth/login', { email: accounts.patientA.email, password: 'wrong password' })
  check('wrong password -> 401 and no cookie', r.status === 401 && !anonymous.token)
  r = await patientA.call('POST', '/api/auth/logout')
  check('logout -> 204, cookie cleared', r.status === 204 && !patientA.token && /Max-Age=0/i.test(r.setCookie))
  r = await patientA.call('GET', '/api/auth/me')
  check('after logout /api/auth/me -> 401', r.status === 401)
  r = await patientA.call('POST', '/api/auth/login', { email: accounts.patientA.email, password: pass1 })
  check('PATIENT logs in again -> 200', r.status === 200 && patientA.token)

  // ---------------------------------------------------------------- 2
  heading('2. Profile and password')
  r = await patientA.call('GET', '/api/auth/profile')
  check('profile shows name, personnummer and phone', r.status === 200 && r.json?.familyName === accounts.patientA.family
    && r.json?.phoneNumber === '0701112233' && String(r.json?.personnummer ?? '').includes(accounts.patientA.pnr.slice(0, 8)), Object.keys(r.json ?? {}).join(','))
  r = await patientA.call('PATCH', '/api/auth/profile', { phoneNumber: '0709998877' })
  check('PATCH phone -> 200 with the new number', r.status === 200 && r.json?.phoneNumber === '0709998877')
  r = await patientA.call('PATCH', '/api/auth/profile', { personnummer: '190001011234' })
  check('PATCH a read-only field (personnummer) -> 400 FIELD_NOT_EDITABLE', r.status === 400 && r.json?.code === 'FIELD_NOT_EDITABLE')
  const newEmailB = `e2e-${tag}-pb2@example.test`
  r = await patientB.call('PATCH', '/api/auth/profile', { email: newEmailB })
  check('e-mail change without current password is refused', r.status >= 400 && r.status < 500, `status=${r.status} code=${r.json?.code}`)
  r = await patientB.call('PATCH', '/api/auth/profile', { email: newEmailB, currentPassword: pass1 })
  check('e-mail change with current password -> 200', r.status === 200 && r.json?.email === newEmailB)
  r = await patientB.call('GET', '/api/auth/me')
  check('/api/auth/me shows the new e-mail at once', r.status === 200 && r.json?.email === newEmailB)
  accounts.patientB.email = newEmailB
  r = await patientA.call('POST', '/api/auth/password', { currentPassword: 'wrong', newPassword: pass2, confirmPassword: pass2 })
  check('password change with wrong current password is refused', r.status >= 400 && r.status < 500, `status=${r.status}`)
  r = await patientA.call('POST', '/api/auth/password', { currentPassword: pass1, newPassword: pass2, confirmPassword: pass2 })
  check('password change -> 204', r.status === 204, `status=${r.status}`)
  r = await anonymous.call('POST', '/api/auth/login', { email: accounts.patientA.email, password: pass1 })
  check('old password no longer works -> 401', r.status === 401)
  r = await patientA.call('POST', '/api/auth/login', { email: accounts.patientA.email, password: pass2 })
  check('new password works -> 200', r.status === 200)

  // ---------------------------------------------------------------- 3
  heading('3. Journal access: request, registration, approve / reject')
  r = await patientA.call('GET', '/api/journal-access/me')
  check('status before asking -> NONE', r.status === 200 && r.json?.status === 'NONE')
  r = await patientA.call('POST', '/api/journal-access/me/request', {})
  check('PATIENT A asks -> AWAITING_RECORD (Identity -> Clinical C1: no record yet)', r.json?.status === 'AWAITING_RECORD')
  r = await patientB.call('POST', '/api/journal-access/me/request', {})
  check('PATIENT B asks -> AWAITING_RECORD', r.json?.status === 'AWAITING_RECORD')
  const patientAToken = patientA.token // kept to show the stale-token case in section 4
  for (const who of ['patientA', 'patientB']) {
    r = await doctor.call('POST', '/api/patients', { personnummer: accounts[who].pnr, family: accounts[who].family,
      given: [accounts[who].given], gender: 'UNKNOWN' })
    accounts[who].fhirId = r.json?.id
    check(`DOCTOR registers ${who}'s record in Clinical -> 201`, r.status === 201 && accounts[who].fhirId, `fhirId=${accounts[who].fhirId}`)
  }
  r = await doctor.call('POST', '/api/patients', { personnummer: accounts.patientA.pnr, family: 'X', given: ['Y'], gender: 'UNKNOWN' })
  check('registering the same personnummer again -> 409', r.status === 409)
  for (const who of ['patientA', 'patientB']) {
    r = await (who === 'patientA' ? patientA : patientB).call('GET', '/api/journal-access/me')
    check(`${who} request is now PENDING (Clinical D3 -> Identity -> C1)`, r.json?.status === 'PENDING')
  }
  r = await doctor.call('GET', '/api/journal-access-requests/pending/count')
  check('DOCTOR pending count >= 2', r.status === 200 && r.json?.pending >= 2, `pending=${r.json?.pending}`)
  r = await doctor.call('GET', '/api/journal-access-requests')
  const requestA = r.json?.find((x) => x.email === accounts.patientA.email)
  const requestB = r.json?.find((x) => x.email === accounts.patientB.email)
  check('DOCTOR list shows both requests as PENDING', requestA?.status === 'PENDING' && requestB?.status === 'PENDING')
  r = await doctor.call('GET', `/api/journal-access-requests/${requestA?.id}`)
  check('DOCTOR opens request details -> 200', r.status === 200)
  r = await patientB.call('POST', `/api/journal-access-requests/${requestA?.id}/approve`)
  check('a PATIENT cannot approve -> 403', r.status === 403)
  r = await staff.call('POST', `/api/journal-access-requests/${requestA?.id}/approve`)
  check('STAFF cannot approve -> 403', r.status === 403)
  r = await doctor.call('POST', `/api/journal-access-requests/${requestA?.id}/approve`)
  check('DOCTOR approves A -> APPROVED', r.status === 200 && r.json?.status === 'APPROVED')
  r = await doctor.call('POST', `/api/journal-access-requests/${requestB?.id}/reject`)
  check('DOCTOR rejects B -> REJECTED', r.status === 200 && r.json?.status === 'REJECTED')
  r = await doctor.call('POST', `/api/journal-access-requests/${requestB?.id}/reopen`)
  const reopenedB = r.json?.id
  check('DOCTOR reopens B -> a new PENDING request (the rejected one stays as history)', r.status === 200
    && r.json?.status === 'PENDING' && reopenedB !== requestB?.id, `new id=${reopenedB}`)
  r = await doctor.call('POST', `/api/journal-access-requests/${requestB?.id}/reject`)
  check('the old, rejected request cannot be decided again -> 409', r.status === 409, `code=${r.json?.code}`)
  r = await doctor.call('POST', `/api/journal-access-requests/${reopenedB}/reject`)
  check('DOCTOR rejects the reopened request -> REJECTED', r.status === 200 && r.json?.status === 'REJECTED')
  r = await doctor.call('POST', '/api/journal-access-requests/99999999/approve')
  check('unknown request -> 404', r.status === 404)

  // ---------------------------------------------------------------- 4
  heading('4. Own record after approval (JWT renewal)')
  const stale = client('patientA-stale'); stale.token = patientAToken
  r = await stale.call('GET', '/api/patients/me')
  check('with the token from before approval -> 404 RECORD_NOT_LINKED', r.status === 404 && r.json?.code === 'RECORD_NOT_LINKED')
  r = await stale.call('GET', '/api/journal-access/me')
  check('renewal through Identity: status APPROVED and a new cookie', r.json?.status === 'APPROVED' && /medicore_token=/.test(r.setCookie))
  r = await stale.call('GET', '/api/patients/me')
  check('retry once with the renewed token -> 200, own record', r.status === 200 && r.json?.id === accounts.patientA.fhirId)
  check('own record shows contact details from Identity (D5)', r.json?.email === accounts.patientA.email && r.json?.phoneNumber === '0709998877')
  patientA.token = stale.token
  r = await patientB.call('GET', '/api/journal-access/me')
  r = await patientB.call('GET', '/api/patients/me')
  check('rejected PATIENT B has no record -> 404 RECORD_NOT_LINKED', r.status === 404 && r.json?.code === 'RECORD_NOT_LINKED')

  // ---------------------------------------------------------------- 5
  // Section 5's search uses the Lab 1 monolith's POST /api/patients/search. In Lab 2 the microservices answer it with
  // 403; the Search service's POST /api/search/patients replaces it (EPIC-05, NIT-869).
  heading('5. Patient search, profile, edit, import')
  r = await doctor.call('POST', '/api/patients/search', { query: accounts.patientA.family })
  check('search by name finds A', r.status === 200 && r.json?.some((p) => p.id === accounts.patientA.fhirId))
  r = await staff.call('POST', '/api/patients/search', { query: accounts.patientA.pnr })
  check('STAFF search by personnummer finds exactly A', r.status === 200 && r.json?.length === 1 && r.json[0].id === accounts.patientA.fhirId)
  r = await patientA.call('POST', '/api/patients/search', { query: accounts.patientA.family })
  check('PATIENT cannot search -> 403', r.status === 403)
  r = await doctor.call('GET', `/api/patients/${accounts.patientA.fhirId}`)
  const version = r.json?.version
  check('DOCTOR opens A profile, contact from Identity', r.status === 200 && r.json?.email === accounts.patientA.email && version)
  r = await doctor.call('PATCH', `/api/patients/${accounts.patientA.fhirId}`, { gender: 'FEMALE' }, { 'If-Match': `"${version}"` })
  check('edit gender with If-Match -> 200, new version', r.status === 200 && r.json?.gender === 'female' && r.json?.version !== version,
    `gender=${r.json?.gender} version=${version}->${r.json?.version}`)
  r = await doctor.call('PATCH', `/api/patients/${accounts.patientA.fhirId}`, { gender: 'MALE' }, { 'If-Match': `"${version}"` })
  check('edit with an old version -> 409 VERSION_CONFLICT', r.status === 409 && r.json?.code === 'VERSION_CONFLICT')
  r = await doctor.call('PATCH', `/api/patients/${accounts.patientA.fhirId}`, { gender: 'MALE' })
  check('edit without If-Match -> 428 VERSION_REQUIRED', r.status === 428 && r.json?.code === 'VERSION_REQUIRED')
  r = await doctor.call('PATCH', `/api/patients/${accounts.patientA.fhirId}`, { family: 'Changed' }, { 'If-Match': '"1"' })
  check('edit of an immutable field -> 400', r.status === 400)
  r = await doctor.call('GET', '/api/patients/syn-does-not-exist')
  check('unknown patient -> 404', r.status === 404)
  r = await doctor.call('POST', '/api/patients/import/search', { mode: 'ID', value: 'syn-local-import' })
  const candidate = r.json?.patients?.[0]
  check('import search by FHIR ID finds the unregistered patient', r.status === 200 && candidate?.id === 'syn-local-import' && candidate?.registered === false)
  r = await doctor.call('POST', '/api/patients/import', { fhirPatientId: 'syn-local-import' })
  check('import -> 201 registered', r.status === 201 && r.json?.registered === true)
  r = await doctor.call('POST', '/api/patients/import', { fhirPatientId: 'syn-local-import' })
  check('importing again is not a second registration', r.status === 409 || (r.status < 300 && r.json?.registered === true), `status=${r.status}`)
  r = await doctor.call('GET', '/api/patients/syn-local-import')
  check('imported patient profile -> 200', r.status === 200 && r.json?.id === 'syn-local-import')

  // ---------------------------------------------------------------- 6/7
  heading('6/7. Practitioners, organizations, Encounter, Condition, Observation, notes')
  r = await doctor.call('GET', '/api/practitioners')
  check('before linking: no selectable practitioners for this doctor (D5)', r.status === 200 && !r.json?.some((p) => p.own))
  const argFile = join(STATE.logDir, 'identity.args')
  const provisioning = spawnSync('java', [`@${argFile}`, 'com.medinexus.provisioning.FhirIdentityProvisioning',
    '--medinexus.fhir.provisioning.enabled=true', `--medinexus.fhir.provisioning.account-id=${accounts.doctor.id}`,
    '--medinexus.fhir.provisioning.fhir-id=syn-local-prac'], { encoding: 'utf8' })
  check('operator links DOCTOR to practitioner (Identity -> Clinical C4)', provisioning.status === 0 && /completed successfully/.test(provisioning.stdout),
    (provisioning.stdout || '').trim())
  r = await doctor.call('GET', '/api/auth/me')
  check('/api/auth/me renews the token (sliding expiry)', r.status === 200 && /medicore_token=/.test(r.setCookie) && /Max-Age=\d+/.test(r.setCookie))
  r = await doctor.call('GET', '/api/practitioners')
  check('practitioner list: own practitioner first', r.status === 200 && r.json?.[0]?.id === 'syn-local-prac' && r.json?.[0]?.own === true, r.json?.[0]?.name)
  r = await doctor.call('GET', '/api/organizations')
  check('organization list includes the synthetic care unit', r.status === 200 && r.json?.some((o) => o.id === 'syn-local-org'), JSON.stringify(r.json))
  r = await patientA.call('GET', '/api/practitioners')
  check('PATIENT cannot list practitioners -> 403', r.status === 403)
  r = await patientA.call('GET', '/api/organizations')
  check('PATIENT cannot list organizations -> 403', r.status === 403)
  const A = accounts.patientA.fhirId
  r = await doctor.call('POST', `/api/patients/${A}/encounters`, { startTime: '2026-11-02T09:30:00+01:00', practitionerId: 'syn-local-prac',
    type: 'CONSULTATION', organizationId: 'syn-local-org' })
  const encounterId = r.json?.id
  check('create Encounter -> 201 with practitioner and organization names', r.status === 201 && r.json?.practitioners?.length === 1
    && r.json?.organization, `organization=${r.json?.organization}`)
  r = await doctor.call('POST', `/api/patients/${A}/encounters`, { startTime: '2026-11-02T09:30:00+01:00', practitionerId: 'syn-other', type: 'CONSULTATION' })
  check('Encounter with an unlinked practitioner -> 400 PRACTITIONER_NOT_AVAILABLE', r.status === 400 && r.json?.code === 'PRACTITIONER_NOT_AVAILABLE')
  r = await doctor.call('POST', `/api/patients/${A}/encounters`, { startTime: '2026-11-02T09:30:00+01:00', practitionerId: 'syn-local-prac', type: 'NOPE' })
  check('Encounter with an invalid type -> 400', r.status === 400)
  r = await doctor.call('POST', `/api/patients/${A}/conditions`, { diagnosis: 'Astma', code: 'J45', codeSystem: 'ICD_10',
    clinicalStatus: 'ACTIVE', verificationStatus: 'CONFIRMED', encounterId })
  check('create Condition -> 201', r.status === 201, `status=${r.status} ${r.text.slice(0, 80)}`)
  r = await staff.call('POST', `/api/patients/${A}/observations`, { status: 'FINAL', code: { text: 'Body weight' },
    effectiveDateTime: '2026-11-02T09:45:00+01:00', valueQuantity: { value: 72.5, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' } })
  check('STAFF creates Observation -> 201', r.status === 201, `status=${r.status} ${r.text.slice(0, 80)}`)
  r = await doctor.call('POST', `/api/patients/${A}/notes`, { encounterId, content: 'Syntetisk anteckning: mår bra.' })
  check('create clinical note -> 201', r.status === 201, `status=${r.status} ${r.text.slice(0, 80)}`)
  r = await doctor.call('GET', `/api/patients/${A}/encounters`)
  check('DOCTOR lists encounters', r.status === 200 && r.json?.encounters?.some((e) => e.id === encounterId))
  r = await doctor.call('GET', `/api/patients/${A}/conditions`)
  check('DOCTOR lists conditions', r.status === 200 && JSON.stringify(r.json).includes('J45'))
  r = await doctor.call('GET', `/api/patients/${A}/observations`)
  check('DOCTOR lists observations', r.status === 200 && JSON.stringify(r.json).includes('Body weight'))
  r = await doctor.call('GET', `/api/patients/${A}/notes`)
  check('DOCTOR lists notes', r.status === 200 && JSON.stringify(r.json).includes('Syntetisk anteckning'))
  for (const [path, needle] of [['/api/patients/me/encounters', encounterId], ['/api/patients/me/conditions', 'J45'],
    ['/api/patients/me/observations', 'Body weight'], ['/api/patients/me/notes', 'Syntetisk anteckning']]) {
    r = await patientA.call('GET', path)
    check(`PATIENT A sees own ${path.split('/').pop()}`, r.status === 200 && JSON.stringify(r.json).includes(needle))
  }
  r = await patientA.call('POST', `/api/patients/${A}/notes`, { encounterId, content: 'x' })
  check('PATIENT cannot write notes -> 403', r.status === 403)
  r = await patientB.call('GET', `/api/patients/${A}/notes`)
  check('PATIENT B cannot read A by URL -> 403', r.status === 403)

  // ---------------------------------------------------------------- 8
  heading('8. Messaging')
  r = await patientA.call('GET', '/api/messages/recipients')
  check('PATIENT recipients include the doctor and staff (Messaging -> Identity)', r.status === 200
    && r.json?.some((x) => x.id === accounts.doctor.id) && r.json?.some((x) => x.id === accounts.staff.id))
  r = await patientA.call('POST', '/api/messages', { recipientId: accounts.doctor.id, content: 'Syntetisk fråga om provsvar.' })
  check('PATIENT sends a message -> 201', r.status === 201)
  r = await patientA.call('POST', '/api/messages', { recipientId: accounts.doctor.id, content: '   ' })
  check('blank message -> 400', r.status === 400)
  r = await patientA.call('POST', '/api/messages', { recipientId: accounts.patientB.id, content: 'hej' })
  check('message to another PATIENT is refused', r.status >= 400 && r.status < 500, `status=${r.status}`)
  r = await doctor.call('GET', '/api/messages/inbox')
  check('DOCTOR inbox shows A', r.status === 200 && JSON.stringify(r.json).includes(String(accounts.patientA.id)))
  r = await doctor.call('GET', `/api/messages/inbox/${accounts.patientA.id}`)
  check('DOCTOR opens the thread with A', r.status === 200 && JSON.stringify(r.json).includes('Syntetisk fråga'))
  r = await doctor.call('POST', `/api/messages/inbox/${accounts.patientA.id}/reply`, { content: 'Syntetiskt svar: allt ser bra ut.' })
  check('DOCTOR replies -> 201', r.status === 201)
  r = await patientA.call('GET', '/api/messages/conversations')
  check('PATIENT conversations list the doctor', r.status === 200 && JSON.stringify(r.json).includes(String(accounts.doctor.id)))
  r = await patientA.call('GET', `/api/messages/conversations/${accounts.doctor.id}`)
  check('PATIENT sees question and reply', r.status === 200 && JSON.stringify(r.json).includes('Syntetiskt svar'))
  r = await doctor.call('POST', '/api/messages', { recipientId: accounts.patientA.id, content: 'x' })
  check('DOCTOR cannot start a new message (PATIENT only) -> 403', r.status === 403)
  r = await patientA.call('GET', '/api/messages/inbox')
  check('PATIENT has no clinician inbox -> 403', r.status === 403)

  // ---------------------------------------------------------------- 10
  heading('10. Sessions, cookies, JWT')
  r = await anonymous.call('POST', '/api/auth/login', { email: accounts.staff.email, password: pass1 })
  check('cookie is HttpOnly, SameSite=Strict, Path=/, no Domain, not Secure in dev', /HttpOnly/i.test(r.setCookie)
    && /SameSite=Strict/i.test(r.setCookie) && /Path=\//.test(r.setCookie) && !/Domain=/i.test(r.setCookie))
  anonymous.token = null
  const secret = process.env.JWT_SECRET
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const sign = (claims) => { const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64(claims)
    return `${h}.${p}.${createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${h}.${p}`).digest('base64url')}` }
  const now = Math.floor(Date.now() / 1000)
  const expired = client('expired')
  expired.token = sign({ iss: 'medicore', sub: String(accounts.doctor.id), typ: 'user', role: 'DOCTOR', email: accounts.doctor.email,
    iat: now - 7200, exp: now - 3600 })
  const tampered = client('tampered')
  tampered.token = doctor.token.slice(0, -3) + (doctor.token.endsWith('AAA') ? 'BBB' : 'AAA')
  for (const path of ['/api/auth/me', '/api/patients/me', '/api/practitioners', '/api/messages/inbox']) {
    check(`expired (correctly signed) token on ${path} -> 401`, (await expired.call('GET', path)).status === 401)
    check(`tampered token on ${path} -> 401`, (await tampered.call('GET', path)).status === 401)
    check(`no cookie on ${path} -> 401`, (await client('none').call('GET', path)).status === 401)
  }
  const serviceToken = client('service')
  serviceToken.token = sign({ iss: 'medicore', sub: 'identity', typ: 'service', role: 'SERVICE', iat: now, exp: now + 60 })
  check('a service token is not a user session -> 403 on user routes', (await serviceToken.call('GET', '/api/patients/me')).status === 403)

  // ---------------------------------------------------------------- 9
  heading('9. Error handling 404 / 502 / 503 (services really stopped)')
  r = await doctor.call('GET', '/api/patients/me')
  check('DOCTOR has no own record -> 403', r.status === 403)
  // Identity down: Clinical and Messaging depend on it for some answers.
  const identity = STATE.processes.find((p) => p.name === 'identity')
  process.kill(identity.pid)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  r = await doctor.call('GET', '/api/practitioners')
  check('Identity down: Clinical practitioner list fails closed -> 503', r.status === 503, `status=${r.status}`)
  r = await doctor.call('POST', `/api/patients/${A}/encounters`, { startTime: '2026-11-03T09:30:00+01:00', practitionerId: 'syn-local-prac', type: 'CONSULTATION' })
  check('Identity down: no Encounter can be created -> 503', r.status === 503, `status=${r.status}`)
  r = await patientA.call('GET', '/api/patients/me')
  check('Identity down: own record still opens (contact from the token)', r.status === 200 && r.json?.email === accounts.patientA.email && r.json?.phoneNumber === null)
  r = await patientA.call('GET', '/api/messages/recipients')
  check('Identity down: Messaging recipients -> 503', r.status === 503, `status=${r.status}`)
  r = await patientA.call('GET', '/api/auth/me')
  check('Identity down: the proxy answers an error for /api/auth/* (no stale data)', r.status >= 500, `status=${r.status}`)
  // FHIR down.
  writeFileSync(STATE.fhirStopFile, '')
  await new Promise((resolve) => setTimeout(resolve, 2500))
  r = await doctor.call('GET', `/api/patients/${A}`)
  check('FHIR down: profile -> 503', r.status === 503, `status=${r.status}`)
  r = await patientA.call('GET', '/api/patients/me')
  check('FHIR down: own record -> 503', r.status === 503, `status=${r.status}`)
} catch (error) {
  check('flow ran to the end', false, error.message)
}

const failed = results.filter((r) => !r.ok)
console.log(`\nSUMMARY: ${results.length} checks, ${results.length - failed.length} passed, ${failed.length} failed`)
for (const f of failed) console.log(`  FAILED [${f.section}] ${f.name}`)
process.exit(failed.length ? 1 : 0)
