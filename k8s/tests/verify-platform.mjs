// NIT-363: end-to-end check of the deployed platform through Contour/Envoy at http://localhost.
//
//   node k8s/tests/verify-platform.mjs [baseUrl] [--keep]      (default http://localhost)
//   node k8s/tests/verify-platform.mjs --cleanup [--dry-run]
//
// - Creates four NEW synthetic accounts per run (k8s-<tag>-*@example.test, fictional names and personnummer), one
//   journal access request and a short synthetic message thread. Nothing else is written.
// - By default the run deletes that data again at the end, also when a check fails, an error occurs or the run is
//   interrupted (Ctrl+C): only the accounts of this run's tag, their journal access requests and their messages
//   (cleanupSynthetic in common.mjs, one transaction), and then their Keycloak users (cleanupKeycloak).
// - Registration only makes patients (NIT-1002), so the run gives two of them the role DOCTOR and STAFF itself, in the
//   database and in Keycloak.
// - --keep keeps the accounts as the fixture for verify-data.mjs, verify-replicas.mjs and verify-images.mjs: they and
//   their random password are saved outside the repository (common.mjs, STATE_FILE), and the fixture of the previous
//   --keep run is deleted. A --keep run with a failed check deletes its own data and leaves the previous fixture.
// - --cleanup deletes the synthetic data of every earlier run, the saved fixture included; with --dry-run it only
//   reports what it would delete (the same transaction, rolled back). It refuses, and deletes nothing, if any other
//   data refers to a synthetic account. Data that is not strictly synthetic is never touched (see common.mjs).
// - The external KTH HAPI FHIR server is only READ (organizations, practitioners and a lookup of a patient ID that
//   does not exist). Nothing is created on it.
// - Reads JWT_SECRET from k8s/secrets.env to sign an expired and a service token, and KEYCLOAK_IDENTITY_SECRET for the
//   Keycloak users; never prints them or any token.
// Exit code 0 if every check passed (or the cleanup succeeded), 1 if a check failed, 2 if the test could not start,
// 130 if interrupted.
import { createHmac, randomBytes } from 'node:crypto'
import { checker, cleanupKeycloak, cleanupSynthetic, client, fatal, jwtSecret, keycloakAccount, localBase, makeClinician,
  peekState, removeState, saveState, STATE_FILE, TAG } from './common.mjs'

const args = process.argv.slice(2)
const flags = new Set(args.filter((a) => a.startsWith('--')))
const unknown = [...flags].filter((f) => !['--keep', '--cleanup', '--dry-run'].includes(f))
if (unknown.length) fatal(`unknown option ${unknown.join(' ')}`)
if (flags.has('--dry-run') && !flags.has('--cleanup')) fatal('--dry-run only goes with --cleanup')
if (flags.has('--cleanup') && flags.has('--keep')) fatal('--cleanup and --keep exclude each other')
const KEEP = flags.has('--keep')

const summary = (res) => `${res.accounts} account(s), ${res.requests} journal access request(s), ${res.messages} message(s)`
// Only the database's error line (counts, never e-mail addresses or other personal data).
const errorText = (e) => String(e?.stderr ?? '').split(/\r?\n/).filter((l) => /\b(ERROR|FATAL)\b/.test(l)).join(' ').trim()
  || e?.message || String(e)

if (flags.has('--cleanup')) {
  const dryRun = flags.has('--dry-run')
  let res
  try { res = cleanupSynthetic({ apply: !dryRun }) } catch (e) { fatal(`cleanup refused or failed, nothing was deleted: ${errorText(e)}`) }
  console.log(`Synthetic verify-platform data${dryRun ? ' (DRY RUN: rolled back, nothing deleted)' : ''}:`)
  for (const [runTag, n] of Object.entries(res.tags)) console.log(`  run ${runTag}: ${n} account(s)`)
  console.log(`${dryRun ? 'Would delete' : 'Deleted'}: ${summary(res)}`)
  if (!dryRun) {
    try { console.log(`Deleted: ${await cleanupKeycloak({})} Keycloak user(s)`) } catch (e) { fatal(`the Keycloak users were not deleted: ${e.message}`) }
  }
  if (res.skipped) console.log(`Not touched: ${res.skipped} k8s-* account(s) that are not strictly synthetic (check them by hand).`)
  const state = peekState()
  if (!dryRun && state && (state.tag in res.tags || !res.skipped)) {
    removeState()
    console.log(`The saved fixture (run ${state.tag}) is gone; removed ${STATE_FILE}. Run verify-platform.mjs --keep for a new one.`)
  }
  process.exit(0)
}

const BASE = localBase(args.find((a) => !a.startsWith('--')))
const JWT_SECRET = jwtSecret()
const { check: report, finish, failures } = checker()
let interrupted = null
/** Reports a check. After Ctrl+C the run stops here, so nothing new is created while its data is being deleted. */
const check = (...args) => {
  report(...args)
  if (interrupted) throw new Error(`interrupted by ${interrupted}`)
}
const heading = (title) => console.log(`\n=== ${title}`)

const tag = Array.from(randomBytes(6), (b) => 'abcdefghijklmnopqrstuvwxyz'[b % 26]).join('') // letters only: names allow no digits
let serial = 1000 + Math.floor(Math.random() * 8000)
const pnr = (year) => `${year}0${1 + Math.floor(Math.random() * 9)}1${Math.floor(Math.random() * 9)}${serial++}`
const password = randomBytes(18).toString('base64') + 'aA1!'
const acc = {
  patient: { email: `k8s-${tag}-pa@example.test`, pnr: pnr(1971), role: 'PATIENT', given: 'Synt', family: `Kube${tag}` },
  patient2: { email: `k8s-${tag}-pb@example.test`, pnr: pnr(1972), role: 'PATIENT', given: 'Synt', family: `Kubb${tag}` },
  doctor: { email: `k8s-${tag}-doc@example.test`, pnr: pnr(1973), role: 'DOCTOR', given: 'Synt', family: 'Doktor' },
  staff: { email: `k8s-${tag}-staff@example.test`, pnr: pnr(1974), role: 'STAFF', given: 'Synt', family: 'Personal' },
}
const c = { patient: client(BASE), patient2: client(BASE), doctor: client(BASE), staff: client(BASE) }
const anon = client(BASE)
console.log(`Base: ${BASE}  run tag: ${tag}${KEEP ? '  (--keep: kept as the fixture if every check passes)' : ''}`)

try { await fetch(BASE + '/') } catch { fatal(`${BASE} does not answer; is the cluster running and deployed?`) }

// From here on the run writes to the database: whatever happens, its data is deleted again (unless kept).
let cleaned = false
async function cleanupRun(reason) {
  if (cleaned) return true
  cleaned = true
  try {
    console.log(`\nCleanup (${reason}): deleted the synthetic data of run ${tag}: ${summary(cleanupSynthetic({ tag, apply: true }))}`)
    console.log(`Cleanup: deleted ${await cleanupKeycloak({ tag })} Keycloak user(s)`)
    return true
  } catch (e) {
    console.error(`\nCLEANUP FAILED for run ${tag}: ${errorText(e)}\n  Delete it later with: node k8s/tests/verify-platform.mjs --cleanup`)
    return false
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    console.log(`\n${signal}: stopping and cleaning up…`)
    interrupted = signal
  })
}
const previous = KEEP ? peekState() : null

async function runChecks() {
  heading('1. Ingress (Contour/Envoy) and MediPortal')
  let r = await anon.call('GET', '/')
  check('GET / -> 200 HTML from MediPortal, served by Envoy', r.status === 200 && r.type.includes('text/html') && /<div id="root">/.test(r.text), `server=${r.server}`)
  r = await anon.call('GET', '/login')
  check('SPA route /login -> 200 HTML (nginx fallback to index.html)', r.status === 200 && r.type.includes('text/html'))
  const asset = r.text.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  r = asset ? await anon.call('GET', asset) : { status: 0, type: '' }
  check('JavaScript bundle from MediPortal -> 200', r.status === 200 && /javascript/.test(r.type), asset)
  r = await anon.call('GET', '/api/health')
  check('/api/health -> Identity UP', r.status === 200 && r.json?.status === 'UP')
  for (const [path, svc] of [['/api/auth/me', 'identity'], ['/api/journal-access/me', 'identity'], ['/api/patients/me', 'clinical'],
    ['/api/practitioners', 'clinical'], ['/api/organizations', 'clinical'], ['/api/messages/inbox', 'messaging'],
    ['/api/search/practitioners?name=an', 'search']]) {
    r = await anon.call('GET', path)
    check(`${path} routed to ${svc} (JSON 401 without login)`, r.status === 401 && r.type.includes('json'), `status=${r.status}`)
  }
  for (const path of ['/internal/patients/registered', '/actuator/health', '/actuator/env']) {
    r = await anon.call('GET', path)
    check(`${path} is NOT routed to a service (SPA HTML instead)`, r.type.includes('text/html') && !r.type.includes('json'), `status=${r.status}`)
  }

  heading('2. Registration (account and Keycloak user), old login, JWT cookie')
  for (const [who, a] of Object.entries(acc)) {
    const body = { email: a.email, password, givenName: a.given, familyName: a.family, personnummer: a.pnr }
    r = await anon.call('POST', '/api/auth/register', body)
    a.id = r.json?.id
    check(`${who} registers -> 201, as a PATIENT and without being signed in`, r.status === 201 && a.id && r.json?.role === 'PATIENT'
      && !r.setCookie, `status=${r.status} id=${a.id}`)
    const user = await keycloakAccount(a.email)
    check(`${who} has a Keycloak user with the same account id and only the role PATIENT`,
      user?.accountId === String(a.id) && user.roles.join() === 'PATIENT')
    if (a.role !== 'PATIENT') await makeClinician(a, a.role)
    r = await c[who].call('POST', '/api/auth/login', { email: a.email, password })
    check(`${a.role} logs in -> 200 + cookie`, r.status === 200 && c[who].token && r.json?.role === a.role)
  }
  for (const role of ['DOCTOR', 'STAFF']) {
    r = await anon.call('POST', '/api/auth/register', { email: `k8s-${tag}-${role === 'DOCTOR' ? 'doc' : 'staff'}@example.test`, password, role,
      givenName: 'Synt', familyName: 'Refused', personnummer: pnr(1976) })
    check(`nobody can register as ${role} -> 400`, r.status === 400, `status=${r.status}`)
  }
  r = await anon.call('POST', '/api/auth/login', { email: acc.staff.email, password })
  check('cookie: HttpOnly, SameSite=Strict, Path=/, not Secure (http in kind)', /HttpOnly/i.test(r.setCookie) && /SameSite=Strict/i.test(r.setCookie)
    && /Path=\//.test(r.setCookie) && !/;\s*Secure/i.test(r.setCookie))
  anon.token = null
  r = await anon.call('POST', '/api/auth/login', { email: acc.patient.email, password: 'wrong password' })
  check('wrong password -> 401', r.status === 401)
  r = await anon.call('POST', '/api/auth/register', { email: acc.patient.email, password, role: 'PATIENT', givenName: 'X', familyName: 'Y', personnummer: pnr(1975) })
  check('duplicate e-mail -> 409', r.status === 409)
  anon.token = null
  r = await c.patient.call('GET', '/api/auth/me')
  check('/api/auth/me with cookie -> the PATIENT', r.status === 200 && r.json?.email === acc.patient.email && r.json?.role === 'PATIENT')
  const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString())
  const [jwtHeader, jwtPayload] = (c.doctor.token ?? '..').split('.')
  let claimsOk = false
  try { const p = decode(jwtPayload); claimsOk = decode(jwtHeader).alg === 'HS256' && p.iss === 'medicore' && p.typ === 'user' && p.role === 'DOCTOR' } catch { /* no token */ }
  check('JWT is HS256, iss=medicore, typ=user, role=DOCTOR', claimsOk)

  heading('3. Authorization (JWT validated in Identity, Clinical, Messaging and Search; Images: verify-images.mjs)')
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const sign = (claims) => { const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64(claims)
    return `${h}.${p}.${createHmac('sha256', Buffer.from(JWT_SECRET, 'utf8')).update(`${h}.${p}`).digest('base64url')}` }
  const now = Math.floor(Date.now() / 1000)
  const expired = client(BASE)
  expired.token = sign({ iss: 'medicore', sub: String(acc.doctor.id), typ: 'user', role: 'DOCTOR', email: acc.doctor.email, iat: now - 7200, exp: now - 3600 })
  const tampered = client(BASE)
  tampered.token = (c.doctor.token ?? 'x.y.zzz').slice(0, -3) + ((c.doctor.token ?? '').endsWith('AAA') ? 'BBB' : 'AAA')
  const service = client(BASE)
  service.token = sign({ iss: 'medicore', sub: 'identity', typ: 'service', role: 'SERVICE', iat: now, exp: now + 60 })
  for (const path of ['/api/auth/me', '/api/practitioners', '/api/messages/inbox', '/api/search/practitioners?name=an']) {
    check(`expired token on ${path} -> 401`, (await expired.call('GET', path)).status === 401)
    check(`tampered token on ${path} -> 401`, (await tampered.call('GET', path)).status === 401)
  }
  check('service token is not a user session -> 403', (await service.call('GET', '/api/patients/me')).status === 403)
  check('PATIENT cannot list practitioners -> 403', (await c.patient.call('GET', '/api/practitioners')).status === 403)
  check('PATIENT cannot list organizations -> 403', (await c.patient.call('GET', '/api/organizations')).status === 403)
  check('PATIENT has no clinician inbox -> 403', (await c.patient.call('GET', '/api/messages/inbox')).status === 403)
  check('DOCTOR has no own patient record -> 403', (await c.doctor.call('GET', '/api/patients/me')).status === 403)
  check('PATIENT cannot use Search -> 403', (await c.patient.call('GET', '/api/search/practitioners?name=an')).status === 403)

  heading('4. Journal access (Identity <-> Clinical, internal service calls)')
  r = await c.patient.call('GET', '/api/journal-access/me')
  check('status before asking -> NONE', r.status === 200 && r.json?.status === 'NONE')
  r = await c.patient.call('POST', '/api/journal-access/me/request', {})
  check('PATIENT asks -> AWAITING_RECORD (Identity asked Clinical: no record)', r.json?.status === 'AWAITING_RECORD', `status=${r.json?.status}`)
  r = await c.patient.call('GET', '/api/patients/me')
  check('PATIENT without linked record -> 403/404 from Clinical', [403, 404].includes(r.status), `status=${r.status} ${r.json?.code ?? ''}`)
  r = await c.doctor.call('GET', '/api/journal-access-requests')
  check('DOCTOR can list journal access requests -> 200', r.status === 200)
  r = await c.staff.call('POST', '/api/search/patients', { name: acc.patient.family })
  check('STAFF patient search via Search (registry only) -> 200', r.status === 200 && Array.isArray(r.json?.items),
    `status=${r.status} count=${r.json?.items?.length ?? '?'}`)
  r = await c.staff.call('POST', '/api/patients/search', { query: acc.patient.family })
  check('old Clinical patient search is gone -> 403 (no rule: denied)', r.status === 403, `status=${r.status}`)

  heading('5. Clinical + external KTH HAPI FHIR (read-only)')
  r = await c.doctor.call('GET', '/api/organizations')
  check('DOCTOR lists organizations -> 200 (read from FHIR)', r.status === 200 && Array.isArray(r.json), `count=${r.json?.length}`)
  r = await c.staff.call('GET', '/api/organizations')
  check('STAFF lists organizations -> 200 (read from FHIR)', r.status === 200 && Array.isArray(r.json), `count=${r.json?.length}`)
  r = await c.doctor.call('GET', '/api/practitioners')
  check('DOCTOR lists practitioners -> 200, no own practitioner (not linked)', r.status === 200 && Array.isArray(r.json) && !r.json.some((p) => p.own), `count=${r.json?.length}`)
  r = await c.doctor.call('POST', '/api/patients/import/search', { mode: 'ID', value: `syn-k8s-${tag}-missing` })
  check('lookup of a non-existing FHIR patient ID -> 200, 0 hits (FHIR answered 404)', r.status === 200 && r.json?.patients?.length === 0, `status=${r.status}`)
  r = await c.doctor.call('GET', `/api/patients/syn-k8s-${tag}-missing`)
  check('unknown patient id -> 404', r.status === 404, `status=${r.status}`)

  r = await c.doctor.call('GET', '/api/search/practitioners?name=an&limit=2')
  check('DOCTOR searches practitioners via Search (Quarkus -> FHIR)', r.status === 200 && Array.isArray(r.json?.items)
    && r.json.items.length <= 2 && r.json.limit === 2, `status=${r.status}`)
  r = await c.staff.call('GET', '/api/search/practitioners?name=a')
  check('Search rejects a too short name -> 400', r.status === 400, `status=${r.status}`)

  heading('6. Messaging (Messaging -> Identity for recipients)')
  r = await c.patient.call('GET', '/api/messages/recipients')
  check('PATIENT recipients include the doctor and staff', r.status === 200 && r.json?.some((x) => x.id === acc.doctor.id) && r.json?.some((x) => x.id === acc.staff.id))
  r = await c.patient.call('POST', '/api/messages', { recipientId: acc.doctor.id, content: `Syntetisk fråga k8s ${tag}.` })
  check('PATIENT sends a message -> 201', r.status === 201)
  r = await c.patient.call('POST', '/api/messages', { recipientId: acc.doctor.id, content: '   ' })
  check('blank message -> 400', r.status === 400)
  r = await c.patient.call('POST', '/api/messages', { recipientId: acc.patient2.id, content: 'hej' })
  check('message to another PATIENT is refused (4xx)', r.status >= 400 && r.status < 500, `status=${r.status}`)
  r = await c.doctor.call('GET', `/api/messages/inbox/${acc.patient.id}`)
  check('DOCTOR opens the thread', r.status === 200 && JSON.stringify(r.json).includes(`Syntetisk fråga k8s ${tag}`))
  r = await c.doctor.call('POST', `/api/messages/inbox/${acc.patient.id}/reply`, { content: `Syntetiskt svar k8s ${tag}.` })
  check('DOCTOR replies -> 201', r.status === 201)
  r = await c.patient.call('GET', `/api/messages/conversations/${acc.doctor.id}`)
  check('PATIENT sees question and reply', r.status === 200 && JSON.stringify(r.json).includes(`Syntetiskt svar k8s ${tag}`))
  r = await c.doctor.call('POST', '/api/messages', { recipientId: acc.patient.id, content: 'x' })
  check('DOCTOR cannot start a new message -> 403', r.status === 403)

  heading('7. Logout')
  r = await c.patient2.call('POST', '/api/auth/logout')
  check('logout clears the cookie', [200, 204].includes(r.status) && !c.patient2.token)
  check('after logout /api/auth/me -> 401', (await c.patient2.call('GET', '/api/auth/me')).status === 401)
}

let crashed = false
try {
  await runChecks()
} catch (e) {
  crashed = true
  report('the run finished without an unexpected error', false, e?.message ?? String(e))
}

heading('8. Synthetic test data')
if (KEEP && !crashed && !interrupted && failures() === 0) {
  cleaned = true // kept on purpose
  saveState({ tag, password, accounts: acc })
  console.log(`Kept the synthetic accounts of run ${tag} for verify-data.mjs / verify-replicas.mjs / verify-images.mjs: ${STATE_FILE}`)
  if (previous?.tag && previous.tag !== tag && TAG.test(previous.tag)) {
    try {
      console.log(`Deleted the previous fixture (run ${previous.tag}): ${summary(cleanupSynthetic({ tag: previous.tag, apply: true }))}`)
      await cleanupKeycloak({ tag: previous.tag })
    } catch (e) {
      report(`previous fixture (run ${previous.tag}) deleted`, false, errorText(e))
    }
  }
} else {
  if (KEEP) console.log(`--keep: run ${tag} had a failure, so it is not kept; the previous fixture is unchanged.`)
  const ok = await cleanupRun(crashed || failures() ? 'after a failure' : 'end of run')
  report(`synthetic data of run ${tag} deleted (accounts, journal access request, messages)`, ok)
  if (ok && !crashed) {
    let status = 0
    try { status = (await anon.call('POST', '/api/auth/login', { email: acc.patient.email, password })).status } catch { /* no answer */ }
    report('a deleted synthetic account can no longer log in -> 401', status === 401, `status=${status}`)
  }
}
if (interrupted) process.exit(130)
finish()
