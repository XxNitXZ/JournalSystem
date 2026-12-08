// NIT-367: logs in again with the synthetic accounts that `verify-platform.mjs --keep` kept and checks that the accounts,
// the message thread and the journal access request are still there. Run it after deleting pods, restarting the
// node or scaling, to prove that the data persisted and the platform recovered.
//
//   node k8s/tests/verify-data.mjs [baseUrl] [label]    (default http://localhost)
//
// Read-only: only logins and GET requests (KTH FHIR is only read). Prints PASS/FAIL, never tokens or passwords.
import { checker, client, loadState, localBase } from './common.mjs'

const BASE = localBase(process.argv[2])
const label = process.argv[3] || BASE
const { tag, password, accounts } = loadState()
const { check, finish } = checker()
console.log(`Base: ${BASE}  accounts of run tag: ${tag}`)

const patient = client(BASE), doctor = client(BASE)
let r = await patient.call('POST', '/api/auth/login', { email: accounts.patient.email, password })
check(`[${label}] PATIENT logs in (account survived)`, r.status === 200 && patient.token, `status=${r.status}`)
r = await doctor.call('POST', '/api/auth/login', { email: accounts.doctor.email, password })
check(`[${label}] DOCTOR logs in (account survived)`, r.status === 200 && doctor.token, `status=${r.status}`)
if (patient.token && doctor.token) {
  r = await patient.call('GET', '/api/auth/me')
  check(`[${label}] /api/auth/me -> the PATIENT`, r.status === 200 && r.json?.email === accounts.patient.email)
  r = await patient.call('GET', `/api/messages/conversations/${accounts.doctor.id}`)
  check(`[${label}] stored question and reply are still there`, r.status === 200
    && r.text.includes(`Syntetisk fråga k8s ${tag}`) && r.text.includes(`Syntetiskt svar k8s ${tag}`))
  r = await patient.call('GET', '/api/journal-access/me')
  check(`[${label}] journal access request still AWAITING_RECORD`, r.status === 200 && r.json?.status === 'AWAITING_RECORD')
  r = await doctor.call('GET', '/api/organizations')
  check(`[${label}] DOCTOR reads organizations (Clinical -> FHIR)`, r.status === 200, `status=${r.status}`)
}
finish(`RESULT [${label}]`)
