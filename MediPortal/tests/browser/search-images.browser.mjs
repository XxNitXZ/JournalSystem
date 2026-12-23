// EPIC-04 + EPIC-05 together in a real browser, against the deployed application in the local cluster (MediPortal and
// the APIs through Contour/Envoy at http://localhost). Uses playwright-core with the Chrome (or Edge) already installed
// on the machine; it never downloads a browser.
//
//   cd MediPortal && npm run test:browser:search              headless
//   cd MediPortal && npm run test:browser:search -- --headed  with a visible browser window
//
// 1. STAFF: "Find a patient" (Search, POST /api/search/patients) lists the run's registered patient; its profile shows
//    the image the DOCTOR uploaded, and the thumbnail loads (Images).
// 2. DOCTOR: "Doctor's day" finds practitioners (Search); then, all in the UI: finds the patient, opens the profile,
//    uploads an image (Images checks the patient with Clinical C6), annotates it in the editor and saves; the original
//    (unchanged bytes) and the annotated copy are both retrievable.
// 3. PATIENT: no "Find a patient" in the navigation, and /patients/search shows no search form.
//
// Needs the synthetic accounts kept by `node k8s/tests/verify-platform.mjs --keep` (DOCTOR, STAFF, PATIENT, all
// k8s-<tag>-…@example.test). The six migrated accounts are never used. What the run creates, all synthetic and deleted
// at the end (also after a failure and on Ctrl+C): one registry row for an existing KTH FHIR test patient that is neither
// registered nor linked (FHIR is only read, with GET), and generated PNGs as that patient's images (annotated copies
// first, then the originals). Prints PASS/FAIL, never names, tokens, passwords or patient ids. Exit code 0 if every
// check passed.
import { chromium } from 'playwright-core'
import { ACCOUNT_ID, deleteRunImages, FHIR_ID, fhirGet, get, listAll, png, registerRunPatient, takenPatientIds, upload }
  from '../../../k8s/tests/images-fixture.mjs'
import { checker, client, loadState, localBase } from '../../../k8s/tests/common.mjs'

const BASE = localBase('http://localhost')
const HEADED = process.argv.includes('--headed')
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
const created = [] // ids of images this run created (originals and copies)
let browser = null
let cleanedUp = false

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  await browser?.close().catch(() => {})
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
    void cleanup().finally(() => process.exit(130))
  })
}

// ---------------------------------------------------------------- helpers

const NAME = /^[\p{L}\p{M}][\p{L}\p{M}'’ -]{0,98}[\p{L}\p{M}]$/u
/** A free FHIR test patient whose name has a word Search accepts (letters only). FHIR: one GET. */
async function searchablePatient() {
  const bundle = await fhirGet('Patient?_count=50&_elements=id,name')
  const patients = (bundle?.entry ?? []).map((e) => e?.resource).filter((p) => FHIR_ID.test(p?.id ?? ''))
  const taken = takenPatientIds(patients.map((p) => p.id))
  for (const patient of patients) {
    if (taken.has(patient.id)) continue
    const name = patient.name?.[0]
    const word = String(name?.family ?? name?.given?.[0] ?? name?.text ?? '').match(/^[\p{L}\p{M}]+/u)?.[0]
    if (word && word.length >= 2 && NAME.test(word)) return { id: patient.id, word }
  }
  throw new Error('no free FHIR test patient with a searchable name (read-only GET)')
}

async function launch() {
  for (const channel of ['chrome', 'msedge']) {
    try {
      const launched = await chromium.launch({ channel, headless: !HEADED })
      console.log(`Browser: ${channel} ${launched.version()}`)
      return launched
    } catch { /* try the next installed browser */ }
  }
  throw new Error('neither Chrome nor Edge is installed (playwright-core uses an installed browser only)')
}

async function signIn(who) {
  const page = await (await browser.newContext()).newPage()
  await page.goto(`${BASE}/login`)
  await page.getByRole('button', { name: 'Continue to sign in' }).click()
  // Keycloak's own page (NIT-1001).
  await page.locator('#username').fill(accounts[who].email)
  await page.locator('#password').fill(password)
  await page.locator('#kc-login').click()
  await page.waitForURL((url) => /^\/(patient|doctor|staff)$/.test(url.pathname), { timeout: 15000 })
  return page
}

/** Navigation "Find a patient" -> search by name -> the run patient's "Open profile" link. */
async function findPatient(page, word, patientId) {
  await page.getByRole('link', { name: 'Find a patient' }).first().click()
  await page.waitForURL((url) => url.pathname === '/patients/search', { timeout: 10000 })
  await page.locator('#patient-search-name').fill(word)
  await page.locator('form[role="search"] button[type="submit"]').click()
  const link = page.locator(`a[href="/patients/${encodeURIComponent(patientId)}"]`)
  await link.waitFor({ timeout: 30000 })
  return link
}

// ---------------------------------------------------------------- the run

try {
  heading('0. Preconditions: a registered test patient with one image')
  const patient = await searchablePatient()
  registration = await registerRunPatient(accounts.doctor.id, patient.id)
  const api = client(BASE)
  await api.call('POST', '/api/auth/login', { email: accounts.doctor.email, password })
  const seeded = await upload(BASE, api.token, { file: png(48, 32), patientId: patient.id })
  check('DOCTOR uploads one image for the run patient through the API -> 201', seeded.status === 201, `status=${seeded.status}`)
  if (seeded.json?.id) created.push(seeded.json.id)
  browser = await launch()

  heading('1. STAFF: Find a patient (Search) -> profile -> Images gallery')
  const staff = await signIn('staff')
  const staffLink = await findPatient(staff, patient.word, patient.id)
  check('STAFF: the search result lists the registered run patient', await staffLink.isVisible())
  await staffLink.click()
  await staff.waitForURL((url) => url.pathname === `/patients/${patient.id}`, { timeout: 10000 })
  const thumb = staff.locator(`[data-image-id="${seeded.json?.id}"]`)
  await thumb.waitFor({ timeout: 20000 })
  check('STAFF: the opened profile shows the image in the Images gallery', await thumb.isVisible())
  await thumb.scrollIntoViewIfNeeded() // thumbnails load when they come near the visible part of the page
  const loaded = await thumb.locator('img').elementHandle()
    .then((img) => staff.waitForFunction((element) => element.naturalWidth > 0, img, { timeout: 20000 }))
    .then(() => true, () => false)
  check('STAFF: the thumbnail loads through Envoy', loaded)

  heading('2. DOCTOR: Doctor\'s day; then search -> profile -> upload -> annotate, all in the UI')
  const doctor = await signIn('doctor')
  await doctor.getByRole('link', { name: 'Doctor\'s day' }).first().click()
  await doctor.waitForURL((url) => url.pathname === '/doctors/day', { timeout: 10000 })
  await doctor.locator('#doctor-day-name').fill('an')
  await doctor.locator('.doctor-day__finder button[type="submit"]').click()
  const doctors = doctor.locator('ul[aria-label="Matching doctors"]')
  await doctors.waitFor({ timeout: 30000 })
  check('DOCTOR: Doctor\'s day finds practitioners', (await doctors.locator('li').count()) > 0)

  const doctorLink = await findPatient(doctor, patient.word, patient.id)
  check('DOCTOR: the search result lists the registered run patient', await doctorLink.isVisible())
  await doctorLink.click()
  await doctor.waitForURL((url) => url.pathname === `/patients/${patient.id}`, { timeout: 10000 })
  await doctor.locator(`[data-image-id="${seeded.json?.id}"]`).waitFor({ timeout: 20000 })
  const uploaded = png(64, 48)
  await doctor.getByRole('button', { name: 'Upload Image' }).click()
  await doctor.locator('#image-file').setInputFiles({ name: 'synthetic-scan.png', mimeType: 'image/png', buffer: uploaded })
  await doctor.getByRole('button', { name: 'Upload image', exact: true }).click()
  await doctor.getByText('The image was uploaded.').waitFor({ timeout: 30000 })
  await doctor.waitForFunction(() => document.querySelectorAll('[data-image-id]').length >= 2, null, { timeout: 20000 })
  const newest = doctor.locator('[data-image-id]').first()
  const originalId = await newest.getAttribute('data-image-id')
  if (originalId) created.push(originalId)
  check('DOCTOR: Upload Image stores a new original, shown first in the gallery', Boolean(originalId) && originalId !== seeded.json?.id)

  await newest.click()
  await doctor.locator('dialog.image-preview').getByRole('button', { name: 'Annotate' }).click()
  const editor = doctor.locator('dialog.image-editor')
  await editor.and(doctor.locator('[data-state="ready"]')).waitFor({ timeout: 60000 })
  await doctor.waitForFunction(() => {
    const canvas = document.getElementById('image-editor-canvas')
    return canvas !== null && canvas.style.width !== '' && canvas.getBoundingClientRect().width > 50
  })
  const box = await doctor.locator('#image-editor-canvas').boundingBox()
  await doctor.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3)
  await doctor.mouse.down()
  await doctor.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.7, { steps: 15 })
  await doctor.mouse.up()
  await editor.getByRole('button', { name: 'Save annotated copy' }).click()
  await doctor.getByText('The annotated copy was saved. The original image is unchanged.').waitFor({ timeout: 30000 })
  check('DOCTOR: draws on the image in the editor and saves an annotated copy', !(await editor.isVisible()))

  const images = await listAll(BASE, api.token, patient.id)
  const copy = images?.find((image) => image.originalId === originalId)
  if (copy) created.push(copy.id)
  check('the original and its annotated copy are both listed', Boolean(copy && images.some((i) => i.id === originalId && i.originalId === null)),
    `listed=${images?.length}`)
  const [o, c] = [await get(BASE, `/api/images/${originalId}`, api.token), copy ? await get(BASE, `/api/images/${copy.id}`, api.token) : null]
  check('the original downloads with the uploaded bytes unchanged; the copy is a different PNG',
    o.status === 200 && o.body.equals(uploaded) && c?.status === 200 && !c.body.equals(uploaded), `status=${o.status}/${c?.status}`)

  heading('3. PATIENT: no patient search')
  const patientPage = await signIn('patient')
  check('PATIENT: no "Find a patient" in the navigation', (await patientPage.getByRole('link', { name: 'Find a patient' }).count()) === 0)
  await patientPage.goto(`${BASE}/patients/search`)
  await patientPage.waitForLoadState('networkidle')
  check('PATIENT: /patients/search shows no search form', (await patientPage.locator('#patient-search-name').count()) === 0)
} catch (error) {
  check('the run completed', false, error.message.split('\n')[0])
} finally {
  await cleanup()
}
finish()
