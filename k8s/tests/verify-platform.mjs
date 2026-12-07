// NIT-363: end-to-end check of the deployed platform through Contour/Envoy at http://localhost.
//
//   node k8s/tests/verify-platform.mjs [baseUrl]      (default http://localhost)
//
// - Creates four NEW synthetic accounts per run (k8s-<tag>-*@example.test, fictional names and personnummer) and a
//   short synthetic message thread. Nothing else is written. The data stays in the cluster's database until
//   `reset -Data`; the accounts and their random password are saved outside the repository (common.mjs, STATE_FILE).
// - The external KTH HAPI FHIR server is only READ (organizations, practitioners and a lookup of a patient ID that
//   does not exist). Nothing is created on it.
// - Reads JWT_SECRET from k8s/secrets.env to sign an expired and a service token; never prints it or any token.
// Exit code 0 if every check passed, 1 if a check failed, 2 if the test could not start.
import { createHmac, randomBytes } from 'node:crypto'
import { checker, client, fatal, jwtSecret, localBase, saveState, STATE_FILE } from './common.mjs'

const BASE = localBase(process.argv[2])
const JWT_SECRET = jwtSecret()
const { check, finish } = checker()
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
console.log(`Base: ${BASE}  run tag: ${tag}`)

try { await fetch(BASE + '/') } catch { fatal(`${BASE} does not answer; is the cluster running and deployed?`) }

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

heading('2. Registration, login, JWT cookie')
for (const [who, a] of Object.entries(acc)) {
  const body = { email: a.email, password, role: a.role, givenName: a.given, familyName: a.family, personnummer: a.pnr }
  r = await (a.role === 'PATIENT' ? c[who] : anon).call('POST', '/api/auth/register', body)
  a.id = r.json?.id
  check(`${a.role} ${who} registers -> 201`, r.status === 201 && a.id, `id=${a.id}`)
  if (a.role !== 'PATIENT') {
    anon.token = null
    r = await c[who].call('POST', '/api/auth/login', { email: a.email, password })
    check(`${a.role} logs in -> 200 + cookie`, r.status === 200 && c[who].token && r.json?.role === a.role)
  }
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

heading('3. Authorization (JWT validated in all three services)')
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
for (const path of ['/api/auth/me', '/api/practitioners', '/api/messages/inbox']) {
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

saveState({ tag, password, accounts: acc })
console.log(`\nSynthetic accounts of this run (tag ${tag}) saved for verify-data.mjs / verify-replicas.mjs: ${STATE_FILE}`)
finish()
