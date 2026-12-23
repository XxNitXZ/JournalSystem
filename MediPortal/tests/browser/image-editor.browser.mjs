// NIT-349: the image editor (US-04.03) in a real browser, against the deployed application in the local cluster
// (MediPortal and the APIs through Contour/Envoy at http://localhost). Uses playwright-core with the Chrome (or Edge)
// already installed on the machine; it never downloads a browser.
//
//   cd MediPortal && npm run test:browser              headless
//   cd MediPortal && npm run test:browser -- --headed  with a visible browser window
//
// Needs the synthetic accounts kept by `node k8s/tests/verify-platform.mjs --keep` (DOCTOR, STAFF, PATIENT, all
// k8s-<tag>-…@example.test). The six migrated accounts are never used. What the run creates, all synthetic:
// - a test patient: an existing KTH FHIR test patient that is neither registered nor linked, registered for this run
//   (k8s/tests/images-fixture.mjs; FHIR is only read, with GET; nothing is written to FHIR);
// - two generated original PNGs (a gradient and a ~10 MB noise picture) uploaded through the API as the DOCTOR, and the
//   annotated copies saved in the browser;
// - the synthetic PATIENT account is linked to the run's test patient for the PATIENT view, in identity.users and in
//   Keycloak (the token says which record a patient may see).
// Cleanup runs at the end, also after a failure and on Ctrl+C: annotated copies first, then the originals, then the
// PATIENT link (only if it is still the run's), then the registry row (only if it is still the run's).
// Prints PASS/FAIL, never tokens, passwords or patient ids. On a failure a screenshot of the synthetic page is written to
// the test state directory. Exit code 0 if every check passed.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { chromium } from 'playwright-core'
import { ACCOUNT_ID, deleteRunImages, get, listAll, png, pngHeader, registerRunPatient, sha256, sql, upload, UUID }
  from '../../../k8s/tests/images-fixture.mjs'
import { STATE_FILE, checker, client, loadState, localBase, setKeycloakPatient } from '../../../k8s/tests/common.mjs'

const BASE = localBase('http://localhost')
const HEADED = process.argv.includes('--headed')
const { tag, password, accounts } = loadState()
const { check, finish } = checker()
const heading = (title) => console.log(`\n=== ${title}`)
const MAX_BYTES = 10 * 1024 * 1024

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
let patientLinked = false
const created = [] // ids of images this run created (originals and copies)
let browser = null
let cleanedUp = false

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  await browser?.close().catch(() => {})
  if (!registration && created.length === 0) return
  try {
    if (patientLinked) {
      await setKeycloakPatient(accounts.patient.email, null)
      const unlinked = sql(`WITH u AS (UPDATE identity.users SET fhir_patient_id = NULL WHERE id = ${accounts.patient.id}
        AND fhir_patient_id = '${registration.patientId}' RETURNING 1) SELECT count(*) FROM u;`)
      check('cleanup: the synthetic PATIENT account is unlinked from the run\'s test patient', unlinked === '1', `rows=${unlinked}`)
    }
    const removed = deleteRunImages(registration, { ids: created, creators: [accounts.doctor.id, accounts.staff.id] })
    check('cleanup: the run\'s annotated copies, then its originals, and its registry entry are deleted',
      removed.left === 0 && (registration === null || removed.registryRemoved === 1),
      `copies=${removed.copies}, originals=${removed.originals}, registry rows removed=${removed.registryRemoved}, images left=${removed.left}`)
    console.log(`\nCleanup: ${removed.copies} annotated cop${removed.copies === 1 ? 'y' : 'ies'} and ${removed.originals} original(s) deleted.`)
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

// ---------------------------------------------------------------- browser helpers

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

async function signIn(context, who) {
  const page = await context.newPage()
  await page.goto(`${BASE}/login`)
  await page.getByRole('button', { name: 'Continue to sign in' }).click()
  // Keycloak's own page (NIT-1001).
  await page.locator('#username').fill(accounts[who].email)
  await page.locator('#password').fill(password)
  await page.locator('#kc-login').click()
  await page.waitForURL((url) => /^\/(patient|doctor|staff)$/.test(url.pathname), { timeout: 15000 })
  return page
}

const frame = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

/**
 * Counts annotation colors in the editor's display canvas. The synthetic gradient has blue = 0x80 in every pixel, so a
 * pixel with blue far from 0x80 can only come from an annotation: red (#e53935), yellow (#fdd835), green (#43a047)
 * and blue (#1e88e5).
 */
async function canvasColors(page) {
  await frame(page)
  return page.evaluate(() => {
    const canvas = document.getElementById('image-editor-canvas')
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    const counts = { red: 0, yellow: 0, green: 0, blue: 0 }
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      if (b < 100 && r > 190 && g < 110) counts.red++
      else if (b < 100 && r > 200 && g > 180) counts.yellow++
      else if (b < 110 && r < 120 && g > 130 && g < 190) counts.green++
      else if (b > 190 && r < 90 && g > 100 && g < 170) counts.blue++
    }
    return counts
  })
}

/** The same counts and one corner pixel in a stored image, decoded by the browser. */
async function storedColors(page, bytes) {
  return page.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    context.drawImage(bitmap, 0, 0)
    const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data
    const counts = { red: 0, yellow: 0, width: bitmap.width, height: bitmap.height, corner: [...data.slice(0, 4)] }
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      if (b < 100 && r > 190 && g < 110) counts.red++
      else if (b < 100 && r > 200 && g > 180) counts.yellow++
    }
    bitmap.close()
    return counts
  }, bytes.toString('base64'))
}

const editor = (page) => page.locator('dialog.image-editor')

async function openEditor(page, imageId) {
  await page.locator(`[data-image-id="${imageId}"]`).click()
  const preview = page.locator('dialog.image-preview')
  await preview.getByRole('button', { name: 'Annotate' }).click()
  await editor(page).and(page.locator('[data-state="ready"]')).waitFor({ timeout: 60000 })
  // The canvas gets its display size from a ResizeObserver right after the image is ready: wait for it, or a gesture
  // computed from the box before would land on a 1 × 1 canvas.
  await page.waitForFunction(() => {
    const canvas = document.getElementById('image-editor-canvas')
    return canvas !== null && canvas.style.width !== '' && canvas.getBoundingClientRect().width > 50
  })
  await frame(page)
  return page.locator('#image-editor-canvas')
}

async function canvasPoint(canvas, fx, fy) {
  const box = await canvas.boundingBox()
  return { x: box.x + box.width * fx, y: box.y + box.height * fy }
}

async function mouseStroke(page, canvas, from, to) {
  const a = await canvasPoint(canvas, ...from), b = await canvasPoint(canvas, ...to)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 20 })
  await page.mouse.up()
}

async function touchStroke(cdp, canvas, from, to) {
  const a = await canvasPoint(canvas, ...from), b = await canvasPoint(canvas, ...to)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y, id: 1 }] })
  for (let i = 1; i <= 20; i++) {
    const x = a.x + (b.x - a.x) * i / 20, y = a.y + (b.y - a.y) * i / 20
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function penStroke(cdp, canvas, from, to) {
  const a = await canvasPoint(canvas, ...from), b = await canvasPoint(canvas, ...to)
  const pen = { pointerType: 'pen', button: 'left', force: 0.5 }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, buttons: 1, clickCount: 1, ...pen })
  for (let i = 1; i <= 20; i++) {
    const x = a.x + (b.x - a.x) * i / 20, y = a.y + (b.y - a.y) * i / 20
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1, ...pen })
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, buttons: 0, clickCount: 1, ...pen })
}

async function addText(page, canvas, at, text) {
  await editor(page).getByRole('button', { name: 'Text', exact: true }).click()
  const point = await canvasPoint(canvas, ...at)
  await page.mouse.click(point.x, point.y)
  const input = page.getByLabel('Annotation text. Enter adds it, Escape cancels.')
  await input.fill(text)
  await input.press('Enter')
  await editor(page).getByRole('button', { name: 'Draw', exact: true }).click()
}

const pick = (page, color) => editor(page).getByLabel(color, { exact: true }).check()

/** The stored row of an image: SHA-256 and length of its bytes, type, creator, time and original_id. */
const row = (id) => sql(`SELECT encode(sha256(data), 'hex') || '|' || octet_length(data) || '|' || content_type || '|'
  || created_by || '|' || created_at::text || '|' || coalesce(original_id::text, 'none') FROM images.images WHERE id = '${id}';`)
const copiesOf = (id) => Number(sql(`SELECT count(*) FROM images.images WHERE original_id = '${id}';`))

// ---------------------------------------------------------------- the run

let page = null
try {
  heading('0. Synthetic test data')
  registration = await registerRunPatient(accounts.doctor.id)
  const { patientId } = registration
  check('a free FHIR test patient is registered for this run only (FHIR read with GET only)', true)
  const api = client(BASE)
  const login = await api.call('POST', '/api/auth/login', { email: accounts.doctor.email, password })
  check('the synthetic DOCTOR signs in at Identity (API)', login.status === 200 && api.token, `status=${login.status}`)

  const noisyFile = png(1860, 1860, true) // ~10.4 MB of random pixels: below the 10 MiB upload limit
  let r = await upload(BASE, api.token, { file: noisyFile, patientId, filename: 'synthetic-noise.png' })
  check(`a synthetic ${(noisyFile.length / 1048576).toFixed(2)} MiB noise PNG (1860 × 1860) is uploaded -> 201`, r.status === 201, `status=${r.status}`)
  const noisy = r.status === 201 ? r.json.id : null
  if (noisy) created.push(noisy)
  const originalFile = png(320, 240)
  r = await upload(BASE, api.token, { file: originalFile, patientId, filename: 'synthetic-gradient.png' })
  check('a synthetic 320 × 240 gradient PNG is uploaded -> 201 (step 2: an original synthetic image is available)', r.status === 201, `status=${r.status}`)
  if (r.status !== 201 || !UUID.test(r.json?.id ?? '')) throw new Error('the synthetic original could not be uploaded')
  const original = r.json.id
  created.push(original)
  const originalRow = row(original)
  check('the original is stored with the uploaded bytes', originalRow.startsWith(`${sha256(originalFile)}|${originalFile.length}|image/png|`))

  browser = await launch()

  heading('1. DOCTOR signs in and opens the editor')
  const doctorContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: true })
  page = await signIn(doctorContext, 'doctor')
  check('step 1: the DOCTOR signs in on Keycloak\'s page', !new URL(page.url()).pathname.startsWith('/login'))
  const posts = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && /^\/api\/images\/[^/]+\/annotated$/.test(new URL(request.url()).pathname)) posts.push(request)
  })
  await page.addInitScript(() => {
    window.__pointerTypes = []
    addEventListener('pointerdown', (event) => { window.__pointerTypes.push(event.pointerType) }, true)
    // What the application hands to fetch for an annotation (the browser does not expose a multipart body with a Blob
    // to the test): the form's parts and the request headers.
    window.__annotationRequests = []
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (/\/annotated$/.test(url) && init?.body instanceof FormData) {
        window.__annotationRequests.push({
          parts: [...init.body.entries()].map(([name, value]) => value instanceof Blob
            ? { name, type: value.type, size: value.size, filename: value.name ?? null } : { name, type: 'string' }),
          headers: Object.fromEntries(new Headers(init.headers).entries()),
        })
      }
      return fetch(input, init)
    }
  })
  await page.goto(`${BASE}/patients/${patientId}`)
  await page.locator(`[data-image-id="${original}"]`).waitFor({ timeout: 30000 })
  check('the patient page shows the original in the gallery', true)
  let canvas = await openEditor(page, original)
  check('step 3: Annotate opens the editor in a modal dialog with the image loaded',
    await editor(page).evaluate((dialog) => dialog.open && dialog.matches(':modal')))
  const blank = await canvasColors(page)
  check('the editor shows the original without any annotation color', Object.values(blank).every((n) => n === 0), JSON.stringify(blank))

  heading('2. Draw (mouse, touch, pen), text, undo')
  await pick(page, 'Red')
  await mouseStroke(page, canvas, [0.2, 0.3], [0.8, 0.3])
  let colors = await canvasColors(page)
  check('step 4: a mouse stroke draws visible red pixels on the canvas', colors.red > 200, `red=${colors.red}`)
  const cdp = await doctorContext.newCDPSession(page)
  await pick(page, 'Blue')
  await touchStroke(cdp, canvas, [0.2, 0.5], [0.8, 0.5])
  colors = await canvasColors(page)
  check('a touch stroke (Pointer Events, pointerType touch) draws blue pixels', colors.blue > 200, `blue=${colors.blue}`)
  await pick(page, 'Green')
  await penStroke(cdp, canvas, [0.2, 0.7], [0.8, 0.7])
  colors = await canvasColors(page)
  const pointerTypes = await page.evaluate(() => window.__pointerTypes)
  check('a pen stroke (pointerType pen) draws green pixels', colors.green > 200, `green=${colors.green}`)
  check('the editor received mouse, touch and pen pointers', ['mouse', 'touch', 'pen'].every((t) => pointerTypes.includes(t)), pointerTypes.join(','))
  await pick(page, 'Yellow')
  await addText(page, canvas, [0.3, 0.1], 'Synthetic note')
  colors = await canvasColors(page)
  check('step 5: a text is added and drawn in yellow', colors.yellow > 50, `yellow=${colors.yellow}`)
  await editor(page).getByRole('button', { name: 'Undo' }).click()
  colors = await canvasColors(page)
  check('step 6: Undo removes the text and keeps the strokes', colors.yellow === 0 && colors.green > 200 && colors.red > 200, JSON.stringify(colors))
  await page.keyboard.press('Control+z')
  colors = await canvasColors(page)
  check('Ctrl+Z removes the pen stroke', colors.green === 0 && colors.blue > 200 && colors.red > 200, JSON.stringify(colors))

  heading('3. Leaving without saving')
  let unloadDialog = null
  page.once('dialog', (dialog) => { unloadDialog = dialog.type(); void dialog.dismiss() })
  await page.reload({ timeout: 4000 }).catch(() => {})
  check('with unsaved annotations, reloading the page asks first (beforeunload); staying keeps the drawing',
    unloadDialog === 'beforeunload' && await editor(page).isVisible() && (await canvasColors(page)).red > 200, `dialog=${unloadDialog}`)
  await editor(page).locator('h3').click()
  await page.keyboard.press('Escape')
  const confirm = editor(page).getByRole('alertdialog')
  check('Escape asks before discarding the annotations', await confirm.isVisible())
  await confirm.getByRole('button', { name: 'Keep editing' }).click()
  check('Keep editing returns to the drawing', await editor(page).isVisible() && (await canvasColors(page)).red > 200)
  await editor(page).getByRole('button', { name: 'Cancel' }).click()
  await confirm.getByRole('button', { name: 'Discard annotations' }).click()
  await editor(page).waitFor({ state: 'detached' })
  check('step 7: Cancel and Discard close the editor without a request', posts.length === 0, `POSTs=${posts.length}`)
  check('step 7: the original is unchanged and has no copy after cancelling', row(original) === originalRow && copiesOf(original) === 0)

  heading('4. Save an annotated copy')
  canvas = await openEditor(page, original)
  await pick(page, 'Red')
  await mouseStroke(page, canvas, [0.2, 0.4], [0.8, 0.6])
  await pick(page, 'Yellow')
  await addText(page, canvas, [0.25, 0.15], 'Synthetic note')
  colors = await canvasColors(page)
  check('the drawing and the text are on the canvas before saving', colors.red > 200 && colors.yellow > 50, JSON.stringify(colors))
  // Two clicks in the same task, before React can disable the button: the second one must not send a second request.
  await editor(page).evaluate((dialog) => {
    const save = [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save annotated copy')
    save.click(); save.click()
  })
  await page.getByText('The annotated copy was saved. The original image is unchanged.').waitFor({ timeout: 30000 })
  check('step 8: Save stores the annotated copy and closes the editor', !(await editor(page).isVisible()))
  check('a double click on Save sends exactly one request', posts.length === 1, `POSTs=${posts.length}`)
  const sent = await page.evaluate(() => window.__annotationRequests)
  const parts = sent[0]?.parts ?? []
  check('the request holds exactly one part, the PNG file (no patientId), and an Idempotency-Key',
    sent.length === 1 && parts.length === 1 && parts[0].name === 'file' && parts[0].type === 'image/png'
      && parts[0].filename === 'annotated.png' && UUID.test(sent[0].headers['idempotency-key'] ?? '')
      && (await posts[0]?.headerValue('content-type'))?.startsWith('multipart/form-data; boundary='),
    JSON.stringify(parts.map((part) => part.name)))

  const listed = await listAll(BASE, api.token, patientId)
  const copies = (listed ?? []).filter((image) => image.originalId === original)
  check('exactly one annotated copy of the original exists', copies.length === 1, `copies=${copies.length}`)
  const copy = copies[0]
  if (copy) created.push(copy.id)
  check('the copy\'s metadata: new id, originalId = the original, patient inherited, PNG, creator = the DOCTOR',
    copy && copy.id !== original && copy.patientId === patientId && copy.contentType === 'image/png'
      && String(copy.createdBy) === String(accounts.doctor.id) && copy.size <= MAX_BYTES)
  const copyBytes = copy ? await get(BASE, `/api/images/${copy.id}`, api.token) : null
  const header = copyBytes ? pngHeader(copyBytes.body) : null
  check('the stored copy is a PNG at the original\'s full resolution (320 × 240)', header?.width === 320 && header?.height === 240,
    header ? `${header.width} × ${header.height}` : 'no PNG')
  check('the copy downloads byte for byte as stored in PostgreSQL', copy && copyBytes.status === 200
    && row(copy.id).startsWith(`${sha256(copyBytes.body)}|${copyBytes.body.length}|image/png|${accounts.doctor.id}|`)
    && row(copy.id).endsWith(`|${original}`))
  const decoded = copy ? await storedColors(page, copyBytes.body) : null
  check('the saved PNG holds the red stroke and the yellow text, flattened onto the picture', decoded && decoded.red > 100 && decoded.yellow > 30,
    decoded ? `red=${decoded.red} yellow=${decoded.yellow}` : '')
  check('the saved PNG keeps the original\'s pixels where nothing was drawn (corner 0,0 = 0,0,128)',
    decoded && decoded.corner[0] === 0 && decoded.corner[1] === 0 && decoded.corner[2] === 128 && decoded.corner[3] === 255,
    decoded ? decoded.corner.join(',') : '')

  const item = page.locator('.image-gallery li', { has: page.locator(`[data-image-id="${copy?.id}"]`) })
  check('step 9: the copy appears in the gallery with the Annotated badge', await item.getByText('Annotated', { exact: true }).isVisible())
  const originalNow = await get(BASE, `/api/images/${original}`, api.token)
  check('step 10: the original is unchanged (API bytes and the PostgreSQL row)', sha256(originalNow.body) === sha256(originalFile) && row(original) === originalRow)
  await page.locator(`[data-image-id="${copy.id}"]`).click()
  check('the preview of an annotated copy offers no Annotate (only originals can be annotated)',
    await page.locator('dialog.image-preview').getByRole('button', { name: 'Annotate' }).count() === 0)
  await page.locator('dialog.image-preview').getByRole('button', { name: 'Close' }).click()

  await page.reload()
  await page.locator(`[data-image-id="${copy.id}"]`).waitFor({ timeout: 30000 })
  // Thumbnails load when they come near the visible part of the page, so scroll there like a user does.
  await page.locator(`[data-image-id="${copy.id}"]`).scrollIntoViewIfNeeded()
  const thumbLoaded = await page.locator(`[data-image-id="${copy.id}"] img`).elementHandle()
    // The bytes are fetched first (StoredImage), so the element exists before it has an image.
    .then((img) => page.waitForFunction((element) => element.naturalWidth, img, { timeout: 20000 }))
    .then((width) => width.jsonValue()).catch(() => 0)
  check('step 11: after a reload the copy is still in the gallery, with the badge and a loaded thumbnail',
    await item.getByText('Annotated', { exact: true }).isVisible() && thumbLoaded === 320, `width=${thumbLoaded}`)

  heading('5. A copy too large for 10 MiB: explicit lower resolution')
  if (noisy) {
    const noisyRow = row(noisy)
    canvas = await openEditor(page, noisy)
    await pick(page, 'Red')
    await mouseStroke(page, canvas, [0.2, 0.2], [0.8, 0.8])
    const before = posts.length
    await editor(page).getByRole('button', { name: 'Save annotated copy' }).click()
    const reduce = editor(page).locator('.image-editor__reduce')
    await reduce.waitFor({ timeout: 120000 })
    const text = await reduce.innerText()
    const offer = reduce.getByRole('button', { name: /^Save at \d+ × \d+ pixels$/ })
    const label = await offer.innerText()
    check('at full size the PNG is over 10 MB: the editor says so, saves nothing and offers a lower resolution with its dimensions',
      /more than the 10 MB/.test(text) && /Nothing has been saved/.test(text) && posts.length === before && copiesOf(noisy) === 0,
      label)
    let [, width, height] = label.match(/(\d+) × (\d+)/).map(Number)
    for (let attempt = 0; attempt < 3; attempt++) {
      await offer.click()
      const done = page.getByText('The annotated copy was saved. The original image is unchanged.')
      await Promise.race([done.waitFor({ timeout: 120000 }), reduce.getByRole('button', { name: /^Save at/ }).waitFor({ timeout: 120000 })])
      if (await done.isVisible()) break
      ;[, width, height] = (await offer.innerText()).match(/(\d+) × (\d+)/).map(Number)
    }
    const big = ((await listAll(BASE, api.token, patientId)) ?? []).filter((image) => image.originalId === noisy)
    if (big[0]) created.push(big[0].id)
    const bigBytes = big[0] ? await get(BASE, `/api/images/${big[0].id}`, api.token) : null
    const bigHeader = bigBytes ? pngHeader(bigBytes.body) : null
    check('after the explicit confirmation the copy is saved at exactly the offered size and within 10 MiB',
      big.length === 1 && bigHeader?.width === width && bigHeader?.height === height && bigBytes.body.length <= MAX_BYTES,
      bigHeader ? `${bigHeader.width} × ${bigHeader.height}, ${(bigBytes.body.length / 1048576).toFixed(2)} MiB` : 'none')
    check('the large original is unchanged', row(noisy) === noisyRow)
  }
  await doctorContext.close()

  heading('6. STAFF and PATIENT: no annotation controls')
  const staffContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  page = await signIn(staffContext, 'staff')
  await page.goto(`${BASE}/patients/${patientId}`)
  await page.locator(`[data-image-id="${original}"]`).waitFor({ timeout: 30000 })
  check('STAFF keeps the upload button', await page.getByRole('button', { name: 'Upload Image' }).isVisible())
  let noAnnotate = true
  for (const id of [original, copy.id]) {
    await page.locator(`[data-image-id="${id}"]`).click()
    noAnnotate &&= await page.locator('dialog.image-preview').getByRole('button', { name: 'Annotate' }).count() === 0
    await page.locator('dialog.image-preview').getByRole('button', { name: 'Close' }).click()
  }
  check('step 12: STAFF sees no Annotate control (original and copy)', noAnnotate && await editor(page).count() === 0)
  await staffContext.close()

  const linked = sql(`WITH u AS (UPDATE identity.users SET fhir_patient_id = '${patientId}' WHERE id = ${accounts.patient.id}
    AND role = 'PATIENT' AND fhir_patient_id IS NULL RETURNING 1) SELECT count(*) FROM u;`)
  patientLinked = linked === '1'
  if (patientLinked) await setKeycloakPatient(accounts.patient.email, patientId)
  check('the synthetic PATIENT account is linked to the run\'s test patient', patientLinked, `rows=${linked}`)
  const patientContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  page = await signIn(patientContext, 'patient')
  await page.goto(`${BASE}/patient/record`)
  await page.locator(`[data-image-id="${copy.id}"]`).waitFor({ timeout: 30000 })
  const patientItem = page.locator('.image-gallery li', { has: page.locator(`[data-image-id="${copy.id}"]`) })
  check('PATIENT sees the annotated copy in the own record, with the Annotated badge',
    await patientItem.getByText('Annotated', { exact: true }).isVisible() && await page.locator(`[data-image-id="${original}"]`).isVisible())
  await page.locator(`[data-image-id="${copy.id}"]`).click()
  check('step 12: PATIENT sees no Annotate and no upload control',
    await page.locator('dialog.image-preview').getByRole('button', { name: 'Annotate' }).count() === 0
      && await page.getByRole('button', { name: 'Upload Image' }).count() === 0)
  await patientContext.close()
  page = null
} catch (error) {
  check('browser test ran', false, error.message.split('\n')[0])
  if (page) {
    const file = join(dirname(STATE_FILE), 'image-editor-failure.png')
    try { mkdirSync(dirname(file), { recursive: true }); await page.screenshot({ path: file }); console.log(`Screenshot: ${file}`) } catch { /* ignore */ }
  }
} finally {
  await cleanup()
}
finish()
