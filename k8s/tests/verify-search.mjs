// EPIC-05 Search in the local cluster, and Search together with Images (EPIC-04), through Contour/Envoy at
// http://localhost:
//
//   node k8s/tests/verify-search.mjs
//
// 1. Before registration: a FHIR patient that MediCore does not know is NOT returned by any Search endpoint (name,
//    condition, a practitioner's patients, a practitioner's encounters on a day): Search filters with Clinical C5.
// 2. After registering it for this run: all four find it, for DOCTOR and STAFF; the narrowing filters still apply.
// 3. Validation (400), authorization (401 without login, 403 for PATIENT) and that /internal/** (C5, C6) and Quarkus'
//    /q/* are not reachable through the Ingress.
// 4. Search + Images: the DOCTOR uploads an image for the patient Search returned (Images checks it with Clinical C6),
//    annotates it, and both the original (unchanged bytes) and the annotated copy are listed and downloadable.
//
// Needs the synthetic accounts kept by `node k8s/tests/verify-platform.mjs --keep` (DOCTOR, STAFF, PATIENT). The six
// migrated accounts are never used. What a run creates, all deleted at the end (also after a failure and on Ctrl+C):
// one registry row for an existing KTH FHIR test patient that is neither registered nor linked (one with an Encounter
// with a Practitioner and a Condition), and synthetic PNGs as images of that patient. The KTH FHIR server is only READ
// (GET Encounter, Condition and Patient); nothing is written to it. Prints PASS/FAIL, never names, ids, tokens or
// passwords. Exit code 0 if every check passed.
import { checker, client, loadState, localBase } from './common.mjs'
import { ACCOUNT_ID, annotate, deleteRunImages, FHIR_ID, fhirBaseUrl, fhirGet, get, listAll, png, registerRunPatient,
  takenPatientIds, upload } from './images-fixture.mjs'

const BASE = localBase('http://localhost')
const { tag, password, accounts } = loadState()
const { check, finish } = checker()
const heading = (title) => console.log(`\n=== ${title}`)

for (const who of ['doctor', 'staff', 'patient']) {
  const account = accounts[who]
  if (!ACCOUNT_ID.test(String(account?.id)) || !/^k8s-[a-z]{6}-[a-z]+@example\.test$/.test(account.email ?? '')
    || (tag && !account.email.startsWith(`k8s-${tag}-`))) {
    console.error(`The ${who} account in the test state is not a synthetic verify-platform account; nothing was done.`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------- run state and cleanup

let registration = null
const created = []
let cleanedUp = false

function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  if (!registration && created.length === 0) return
  try {
    const removed = deleteRunImages(registration, { ids: created, creators: [accounts.doctor.id, accounts.staff.id] })
    check('cleanup: the run\'s annotated copies, then its originals, and its registry entry are deleted',
      removed.left === 0 && (registration === null || removed.registryRemoved === 1),
      `copies=${removed.copies}, originals=${removed.originals}, registry rows removed=${removed.registryRemoved}, images left=${removed.left}`)
  } catch (error) {
    check('cleanup', false, error.message.split('\n')[0])
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.log(`\n${signal}: cleaning up before exit`)
    cleanup()
    process.exit(130)
  })
}

// ---------------------------------------------------------------- the run's test patient (FHIR: GET only)

const NAME = /^[\p{L}\p{M}][\p{L}\p{M}'’ -]{0,98}[\p{L}\p{M}]$/u
const reference = (value, type) => (typeof value === 'string' && value.startsWith(`${type}/`) ? value.slice(type.length + 1) : null)
const stockholmDay = (iso) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm', year: 'numeric',
  month: '2-digit', day: '2-digit' }).format(new Date(iso))
/** The leading letters of a name (test data may append digits, which Search's name rule does not accept). */
const searchableWord = (text) => {
  const word = typeof text === 'string' ? text.match(/^[\p{L}\p{M}]+/u)?.[0] : null
  return word && word.length >= 2 && NAME.test(word) ? word : null
}

/**
 * A free FHIR patient with an Encounter that has a Practitioner participant and a start, a Condition with a text, and a
 * name Search can search for. Returns ids and search words only; nothing of it is printed.
 */
async function pickCandidate() {
  const base = fhirBaseUrl()
  let looked = 0
  for (let offset = 0; offset < 500 && looked < 40; offset += 100) {
    const bundle = await fhirGet(`Encounter?_count=100&_getpagesoffset=${offset}`, base)
    const encounters = (bundle?.entry ?? []).map((e) => e?.resource).filter(Boolean)
    const taken = takenPatientIds(encounters.map((e) => reference(e.subject?.reference, 'Patient')).filter(Boolean))
    for (const encounter of encounters) {
      const patientId = reference(encounter.subject?.reference, 'Patient')
      const practitionerId = (encounter.participant ?? []).map((p) => reference(p?.individual?.reference, 'Practitioner')).find(Boolean)
      if (!FHIR_ID.test(patientId ?? '') || !FHIR_ID.test(practitionerId ?? '') || !FHIR_ID.test(encounter.id ?? '')
        || !encounter.period?.start || taken.has(patientId)) continue
      if (++looked > 40) break
      const conditions = await fhirGet(`Condition?subject=Patient/${patientId}&_count=20`, base)
      const text = (conditions?.entry ?? []).map((c) => c?.resource?.code?.text ?? c?.resource?.code?.coding?.[0]?.display)
        .find((t) => typeof t === 'string' && /^[\p{L}\p{N}]{3}/u.test(t))
      if (!text) continue
      const name = (await fhirGet(`Patient/${patientId}`, base))?.name?.[0]
      const word = searchableWord(name?.family ?? name?.given?.[0] ?? name?.text)
      if (!word) continue
      return { patientId, practitionerId, encounterId: encounter.id, day: stockholmDay(encounter.period.start), word,
        condition: text.match(/^[\p{L}\p{N}]+/u)[0].slice(0, 6) }
    }
  }
  return null
}

// ---------------------------------------------------------------- checks

const sessions = {}
async function patientFound(who, body, id) {
  for (let offset = 0; offset <= 450; offset += 50) {
    const r = await sessions[who].call('POST', '/api/search/patients', { ...body, limit: 50, offset })
    if (r.status !== 200 || !Array.isArray(r.json?.items)) return { status: r.status, found: false }
    if (r.json.items.some((p) => p.id === id)) return { status: 200, found: true }
    if (!r.json.hasMore) return { status: 200, found: false }
  }
  return { status: 200, found: false }
}
const practitionerPatients = (who, c) => sessions[who].call('GET', `/api/search/practitioners/${c.practitionerId}/patients`)
const dayEncounters = (who, c) => sessions[who].call('GET', `/api/search/practitioners/${c.practitionerId}/encounters?date=${c.day}`)

try {
  heading('0. Preconditions')
  for (const who of ['doctor', 'staff', 'patient']) {
    sessions[who] = client(BASE)
    const r = await sessions[who].call('POST', '/api/auth/login', { email: accounts[who].email, password })
    check(`${who.toUpperCase()} logs in`, r.status === 200, `status=${r.status}`)
  }
  const c = await pickCandidate()
  check('a free FHIR test patient with an encounter, a practitioner and a condition was found (FHIR read-only)', c !== null)
  if (!c) throw new Error('no suitable FHIR test patient; nothing was registered')

  heading('1. Before registration: Search shows only patients registered in MediCore (Clinical C5)')
  let r = await practitionerPatients('doctor', c)
  check('practitioner\'s patients -> 200, without the unregistered patient', r.status === 200 && !r.json.items.some((p) => p.id === c.patientId), `status=${r.status}`)
  r = await dayEncounters('doctor', c)
  check('practitioner\'s encounters on the day -> 200, without the unregistered patient\'s encounter',
    r.status === 200 && !r.json.items.some((i) => i.id === c.encounterId), `status=${r.status}`)
  let f = await patientFound('staff', { name: c.word }, c.patientId)
  check('name search does not find the unregistered patient', f.status === 200 && !f.found, `status=${f.status}`)
  f = await patientFound('staff', { condition: c.condition }, c.patientId)
  check('condition search does not find the unregistered patient', f.status === 200 && !f.found, `status=${f.status}`)

  heading('2. After registering it for this run')
  registration = await registerRunPatient(accounts.doctor.id, c.patientId)
  for (const who of ['staff', 'doctor']) {
    f = await patientFound(who, { name: c.word }, c.patientId)
    check(`${who.toUpperCase()}: name search finds the registered patient`, f.found, `status=${f.status}`)
  }
  f = await patientFound('staff', { condition: c.condition }, c.patientId)
  check('condition search finds the registered patient', f.found, `status=${f.status}`)
  f = await patientFound('staff', { name: c.word, condition: c.condition }, c.patientId)
  check('name and condition together find it (every given criterion must match)', f.found, `status=${f.status}`)
  f = await patientFound('staff', { condition: c.condition, gender: 'unknown', birthdateFrom: '1900-01-01', birthdateTo: '1900-01-02' }, c.patientId)
  check('narrowing filters (gender, birth-date range) still exclude it', f.status === 200 && !f.found, `status=${f.status}`)
  r = await practitionerPatients('doctor', c)
  check('practitioner\'s patients include it now (DOCTOR)', r.status === 200 && r.json.items.some((p) => p.id === c.patientId), `status=${r.status}`)
  r = await dayEncounters('staff', c)
  check('Doctor\'s day: the practitioner\'s encounters on the day include it (STAFF)',
    r.status === 200 && r.json.items.some((i) => i.id === c.encounterId && i.patient?.id === c.patientId), `status=${r.status}`)

  heading('3. Validation, authorization and what the Ingress does not expose')
  const invalid = [
    ['POST', '/api/search/patients', {}], ['POST', '/api/search/patients', { gender: 'female' }],
    ['POST', '/api/search/patients', { name: ' x' }], ['POST', '/api/search/patients', { identifier: '19901301-1234' }],
    ['POST', '/api/search/patients', { name: 'Anna', birthdateFrom: '2000-01-02', birthdateTo: '2000-01-01' }],
    ['POST', '/api/search/patients', { name: 'Anna', limit: 51 }],
    ['GET', '/api/search/practitioners?name=a'],
    ['GET', `/api/search/practitioners/${c.practitionerId}/encounters?date=2026-13-01`],
    ['GET', `/api/search/practitioners/${c.practitionerId}/encounters`],
  ]
  const statuses = []
  for (const [method, path, body] of invalid) statuses.push((await sessions.staff.call(method, path, body)).status)
  check(`invalid input -> 400 (${invalid.length} cases)`, statuses.every((s) => s === 400), statuses.join(','))
  r = await sessions.doctor.call('GET', '/api/search/practitioners/me/patients')
  check('"me" for a DOCTOR without a linked practitioner -> 400 (not 500)', r.status === 400, `status=${r.status}`)
  const denied = []
  for (const [method, path, body] of [['POST', '/api/search/patients', { name: c.word }], ['GET', '/api/search/practitioners?name=an'],
    ['GET', `/api/search/practitioners/${c.practitionerId}/patients`], ['GET', `/api/search/practitioners/${c.practitionerId}/encounters?date=${c.day}`]]) {
    denied.push((await sessions.patient.call(method, path, body)).status)
  }
  check('PATIENT -> 403 on all four Search endpoints', denied.every((s) => s === 403), denied.join(','))
  const anonymous = client(BASE)
  r = await anonymous.call('POST', '/api/search/patients', { name: c.word })
  check('without login -> 401 JSON', r.status === 401 && r.type.startsWith('application/json'), `status=${r.status}`)
  r = await anonymous.call('GET', '/q/health')
  check('Quarkus /q/health is not routed to Search', !/"checks"/.test(r.text), `status=${r.status}`)
  r = await sessions.doctor.call('GET', '/internal/patients/registered-ids')
  check('Clinical C5 /internal/patients/registered-ids is not reachable through the Ingress', !Array.isArray(r.json?.ids), `status=${r.status}`)
  r = await sessions.doctor.call('GET', `/internal/patients/${c.patientId}/exists`)
  check('Clinical C6 /internal/patients/{id}/exists is not reachable through the Ingress', r.status !== 204, `status=${r.status}`)

  heading('4. Search + Images: the patient Search returned gets an image and an annotated copy')
  const original = png(40, 30)
  r = await upload(BASE, sessions.doctor.token, { file: original, patientId: c.patientId })
  check('DOCTOR uploads an image for the patient found by Search -> 201 (Images asks Clinical C6)', r.status === 201, `status=${r.status}`)
  if (r.json?.id) created.push(r.json.id)
  const originalId = r.json?.id
  r = await annotate(BASE, sessions.doctor.token, originalId, { file: png(40, 30, true), key: crypto.randomUUID() })
  check('DOCTOR annotates it -> 201', r.status === 201, `status=${r.status}`)
  if (r.json?.id) created.push(r.json.id)
  const copyId = r.json?.id
  r = await annotate(BASE, sessions.staff.token, originalId, { file: png(40, 30) })
  check('STAFF cannot annotate -> 403', r.status === 403, `status=${r.status}`)
  const listed = await listAll(BASE, sessions.staff.token, c.patientId)
  check('the patient\'s gallery holds exactly the original and the annotated copy',
    listed?.length === 2 && listed.some((i) => i.id === originalId && i.originalId === null)
    && listed.some((i) => i.id === copyId && i.originalId === originalId), `listed=${listed?.length}`)
  const [o, copy] = [await get(BASE, `/api/images/${originalId}`, sessions.doctor.token), await get(BASE, `/api/images/${copyId}`, sessions.doctor.token)]
  check('the original downloads with unchanged bytes, the copy as a different PNG',
    o.status === 200 && o.body.equals(original) && copy.status === 200 && !copy.body.equals(original), `status=${o.status}/${copy.status}`)
  r = await get(BASE, `/api/images?patientId=${encodeURIComponent(c.patientId)}`, sessions.patient.token)
  check('a PATIENT not linked to this patient cannot list its images -> 403', r.status === 403, `status=${r.status}`)
} catch (error) {
  check('the run completed', false, error.message.split('\n')[0])
} finally {
  cleanup()
}
finish()
