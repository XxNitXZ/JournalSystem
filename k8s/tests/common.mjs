// Shared helpers for the Kubernetes verification scripts in k8s/tests (see docs/kubernetes.md, section 10).
// Node.js 20 or newer. Never prints tokens, passwords or secret values.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { endsWithin, KEYCLOAK, renew, signIn, signOut } from './keycloak-login.mjs'

export const K8S_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
export const CONTEXT = 'kind-medicore'
export const NAMESPACE = 'medicore'

// The synthetic accounts of a run (with their random password) are kept OUTSIDE the repository, in the user's temp
// folder, so that verify-data.mjs and verify-replicas.mjs can log in again later. MEDICORE_K8S_TEST_STATE overrides it.
export const STATE_FILE = process.env.MEDICORE_K8S_TEST_STATE || join(tmpdir(), 'medicore-k8s-tests', 'accounts.json')

export function fatal(message) {
  console.error(`STOP: ${message}`)
  process.exit(2)
}

// Only the local cluster: http://localhost or 127.0.0.1, any port.
export function localBase(url = 'http://localhost') {
  const base = url.replace(/\/+$/, '')
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) fatal(`local URLs only, not ${base}`)
  return base
}

export function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

export function loadState() {
  if (!existsSync(STATE_FILE)) fatal(`no test accounts found (${STATE_FILE}); run k8s/tests/verify-platform.mjs --keep first`)
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
}

/** The saved accounts, or null if there are none (no exit). */
export function peekState() {
  if (!existsSync(STATE_FILE)) return null
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch { return null }
}

export function removeState() {
  if (existsSync(STATE_FILE)) unlinkSync(STATE_FILE)
}

// ---------------------------------------------------------------- synthetic test data of verify-platform.mjs

/** The run tag of verify-platform.mjs: six lower-case letters (also part of every synthetic e-mail address). */
export const TAG = /^[a-z]{6}$/

/**
 * Deletes the synthetic data of verify-platform.mjs: of one run (`tag`) or of every run (`tag` null). In one
 * transaction in postgres-0; with `apply` false it is a dry run (the same statements, then ROLLBACK).
 *
 * An account counts as synthetic only if ALL of these hold: e-mail `k8s-<tag>-(pa|pb|doc|staff)@example.test`, given
 * name "Synt", no FHIR patient or practitioner link, and the role that the e-mail suffix stands for. Deleted with it:
 * its journal access requests and the messages between two synthetic accounts. Nothing is deleted (exception,
 * ROLLBACK) if any other data refers to such an account: a request of another account it reviewed, a message to or
 * from another account, a registered patient it registered or an image it uploaded. Accounts with a `k8s-` address
 * that fail any other rule are never touched and are reported. Returns the counts; prints nothing personal.
 */
export function cleanupSynthetic({ tag = null, apply }) {
  return parseCleanup(databaseSql(cleanupStatement({ tag, apply })), apply)
}

/** Runs SQL as the database owner in postgres-0. Callers check the format of every value they put in. */
export function databaseSql(statement) {
  return execFileSync('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'exec', '-i', 'postgres-0', '-c', 'postgres', '--',
    'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'medinexus', '-d', 'medinexus_db'],
  { input: statement, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
}

/**
 * Turns a freshly registered synthetic PATIENT into a DOCTOR or STAFF member, in MediCore and in Keycloak. The API can't
 * do this: registration only makes patients (NIT-1002).
 */
export async function makeClinician({ id, email }, role) {
  if (!SYNTHETIC_EMAIL.test(email) || !/^\d{1,18}$/.test(String(id)) || !['DOCTOR', 'STAFF'].includes(role)) throw new Error('not a synthetic account')
  const changed = databaseSql(`WITH u AS (UPDATE identity.users SET role = '${role}' WHERE id = ${id} AND email = '${email}'
    AND given_name = 'Synt' AND role = 'PATIENT' RETURNING 1) SELECT count(*) FROM u;`).trim()
  if (changed !== '1') throw new Error('the synthetic account was not found')
  await setKeycloakRole(email, role)
}

/** The SQL of cleanupSynthetic (exported for its tests). */
export function cleanupStatement({ tag = null, apply }) {
  if (tag !== null && !TAG.test(tag)) throw new Error('invalid run tag')
  if (typeof apply !== 'boolean') throw new Error('apply must be true or false')
  const pattern = `^k8s-${tag ?? '[a-z]{6}'}-(pa|pb|doc|staff)@example\\.test$`
  return `
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE identity.users, identity.journal_access_requests, messaging.messages, clinical.registered_patients IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE doomed ON COMMIT DROP AS
  SELECT id FROM identity.users
   WHERE email ~ '${pattern}' AND given_name = 'Synt' AND fhir_patient_id IS NULL AND fhir_practitioner_id IS NULL
     AND role = CASE substring(email from '-(pa|pb|doc|staff)@') WHEN 'doc' THEN 'DOCTOR' WHEN 'staff' THEN 'STAFF' ELSE 'PATIENT' END;
SELECT 'SKIPPED|' || count(*) FROM identity.users WHERE email ~ '${pattern}' AND id NOT IN (SELECT id FROM doomed);
SELECT 'TAG|' || t || '|' || n FROM (SELECT substring(u.email from '^k8s-([a-z]{6})-') AS t, count(*) AS n
  FROM identity.users u JOIN doomed d USING (id) GROUP BY 1) s ORDER BY t;
DO $$
DECLARE refs text; migrated bigint := 0;
BEGIN
  -- Accounts migrated from the Docker database (if that ledger exists here) are never synthetic.
  IF to_regclass('migration_audit.id_map') IS NOT NULL THEN
    EXECUTE $q$SELECT count(*) FROM migration_audit.id_map WHERE table_name IN ('users', 'identity.users') AND new_key::text IN (SELECT id::text FROM doomed)$q$ INTO migrated;
  END IF;
  IF migrated > 0 THEN RAISE EXCEPTION '% migrated account(s) match the synthetic pattern; nothing deleted', migrated; END IF;
  SELECT concat_ws(', ',
    nullif((SELECT count(*) FROM identity.journal_access_requests WHERE reviewed_by IN (SELECT id FROM doomed) AND user_id NOT IN (SELECT id FROM doomed)), 0) || ' journal request(s) of other accounts',
    nullif((SELECT count(*) FROM messaging.messages WHERE (sender_id IN (SELECT id FROM doomed)) <> (recipient_id IN (SELECT id FROM doomed))), 0) || ' message(s) with other accounts',
    nullif((SELECT count(*) FROM clinical.registered_patients WHERE registered_by IN (SELECT id FROM doomed)), 0) || ' registered patient(s)',
    nullif((SELECT count(*) FROM images.images WHERE created_by IN (SELECT id FROM doomed)), 0) || ' image(s)') INTO refs;
  IF refs <> '' THEN RAISE EXCEPTION 'synthetic accounts are still referenced by %; nothing deleted', refs; END IF;
END $$;
WITH m AS (DELETE FROM messaging.messages WHERE sender_id IN (SELECT id FROM doomed) AND recipient_id IN (SELECT id FROM doomed) RETURNING 1)
SELECT 'MESSAGES|' || count(*) FROM m;
WITH j AS (DELETE FROM identity.journal_access_requests WHERE user_id IN (SELECT id FROM doomed) RETURNING 1)
SELECT 'REQUESTS|' || count(*) FROM j;
WITH u AS (DELETE FROM identity.users WHERE id IN (SELECT id FROM doomed) RETURNING 1)
SELECT 'ACCOUNTS|' || count(*) FROM u;
SELECT 'LEFT|' || count(*) FROM identity.users WHERE id IN (SELECT id FROM doomed);
${apply ? 'COMMIT;' : 'ROLLBACK;'}
`
}

/** The counts that cleanupStatement prints (exported for its tests). */
export function parseCleanup(out, apply) {
  const value = (key) => Number(out.match(new RegExp(`^${key}\\|(\\d+)$`, 'm'))?.[1] ?? NaN)
  const result = { accounts: value('ACCOUNTS'), requests: value('REQUESTS'), messages: value('MESSAGES'),
    skipped: value('SKIPPED'), left: value('LEFT') }
  if (Object.values(result).some((v) => Number.isNaN(v)) || result.left !== 0) throw new Error('unexpected cleanup output')
  const tags = Object.fromEntries([...out.matchAll(/^TAG\|([a-z]{6})\|(\d+)$/gm)].map((m) => [m[1], Number(m[2])]))
  return { ...result, tags, applied: apply }
}

// A value from k8s/secrets.env (or MEDICORE_SECRETS_FILE). Never printed.
function secret(key) {
  const file = process.env.MEDICORE_SECRETS_FILE || join(K8S_DIR, 'secrets.env')
  if (!existsSync(file)) fatal(`${file} not found; run the deploy script first`)
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith(`${key}=`))
  if (!line || line.length <= key.length + 1) fatal(`${key} is missing in ${file}`)
  return line.slice(key.length + 1)
}

/** Used only to sign a service token and a token of the old login for the negative tests. */
export const jwtSecret = () => secret('JWT_SECRET')

// ---------------------------------------------------------------- the synthetic accounts' Keycloak users (NIT-1002)

/** Calls Keycloak's admin API as Identity's own client, which may only manage users. */
export async function keycloakAdmin(clientSecret = secret('KEYCLOAK_IDENTITY_SECRET')) {
  const answer = await fetch(`${KEYCLOAK}/realms/medicore/protocol/openid-connect/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'identity', client_secret: clientSecret }) })
  if (!answer.ok) throw new Error(`Keycloak refused the client "identity" (HTTP ${answer.status}): its secret differs from the one in this computer's secrets.env, or the realm is older than the client. See docs/kubernetes.md §13, for cbhcloud docs/cloud.md`)
  const { access_token: token } = await answer.json()
  return async (method, path, body) => {
    const res = await fetch(`${KEYCLOAK}/admin/realms/medicore${path}`, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) })
    if (!res.ok) throw new Error(`Keycloak answered HTTP ${res.status} to ${method} ${path.replace(/\?.*/, '')}`)
    const text = await res.text()
    return text ? JSON.parse(text) : null
  }
}

const SYNTHETIC_EMAIL = /^k8s-([a-z]{6})-(pa|pb|doc|staff)@example\.test$/

/** The Keycloak user of a synthetic account; null if there is none. Refuses any other address. */
async function syntheticUser(admin, email) {
  if (!SYNTHETIC_EMAIL.test(email)) throw new Error('not a synthetic account')
  const users = await admin('GET', `/users?exact=true&briefRepresentation=false&email=${encodeURIComponent(email)}`)
  return users[0] ?? null
}

/** What Keycloak knows about a synthetic account: `{ accountId, roles }`, or null. */
export async function keycloakAccount(email) {
  const admin = await keycloakAdmin()
  const user = await syntheticUser(admin, email)
  if (!user) return null
  const roles = await admin('GET', `/users/${user.id}/role-mappings/realm`)
  return { accountId: user.attributes?.account_id?.[0],
    roles: roles.map((r) => r.name).filter((name) => ['PATIENT', 'DOCTOR', 'STAFF'].includes(name)) }
}

/** Gives a synthetic account DOCTOR or STAFF instead of PATIENT in Keycloak, like an administrator does by hand. */
export async function setKeycloakRole(email, role) {
  const admin = await keycloakAdmin()
  const user = await syntheticUser(admin, email)
  if (!user) throw new Error('the synthetic account has no Keycloak user')
  const path = `/users/${user.id}/role-mappings/realm`
  const wanted = (await admin('GET', `${path}/available`)).filter((r) => r.name === role)
  if (wanted.length !== 1) throw new Error(`the role ${role} is not available in Keycloak`)
  await admin('DELETE', path, (await admin('GET', path)).filter((r) => r.name === 'PATIENT'))
  await admin('POST', path, wanted)
}

/** Sets or removes (null) the linked FHIR patient of a synthetic account in Keycloak. */
export async function setKeycloakPatient(email, patientId) {
  const admin = await keycloakAdmin()
  const user = await syntheticUser(admin, email)
  if (!user) throw new Error('the synthetic account has no Keycloak user')
  const attributes = { ...user.attributes }
  if (patientId === null) delete attributes.fhirPatientId
  else attributes.fhirPatientId = [patientId]
  await admin('PUT', `/users/${user.id}`, { ...user, attributes })
}

/**
 * Deletes the Keycloak users of synthetic accounts that are no longer in MediCore's database, so call it after
 * cleanupSynthetic. The same strict rules: the address pattern (of one run, or of every run with `tag` null) and the
 * first name "Synt". Returns how many it deleted.
 */
export async function cleanupKeycloak({ tag = null }) {
  if (tag !== null && !TAG.test(tag)) throw new Error('invalid run tag')
  const admin = await keycloakAdmin()
  const found = await admin('GET', `/users?briefRepresentation=false&max=1000&search=${encodeURIComponent(`k8s-${tag ? `${tag}-` : ''}`)}`)
  const users = found.filter((user) => {
    const match = SYNTHETIC_EMAIL.exec(user.email ?? '')
    return match && (tag === null || match[1] === tag) && user.firstName === 'Synt'
      && /^\d{1,18}$/.test(user.attributes?.account_id?.[0] ?? '')
  })
  if (users.length === 0) return 0
  const ids = users.map((user) => user.attributes.account_id[0])
  const kept = new Set(databaseSql(`SELECT id FROM identity.users WHERE id IN (${ids.join(',')});`).split(/\s+/))
  let deleted = 0
  for (const user of users) {
    if (kept.has(user.attributes.account_id[0])) continue
    await admin('DELETE', `/users/${user.id}`)
    deleted++
  }
  return deleted
}

export function checker() {
  let passed = 0, failed = 0
  const check = (name, ok, detail = '') => {
    if (ok) passed++; else failed++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  [' + detail + ']' : ''}`)
  }
  const finish = (label = 'RESULT') => {
    console.log(`\n${label}: ${passed}/${passed + failed} passed, ${failed} failed`)
    process.exit(failed ? 1 : 0)
  }
  return { check, finish, failures: () => failed }
}

/**
 * An HTTP client that signs in at Keycloak and sends the access token as `Authorization: Bearer`, like MediPortal. After
 * `login` it renews the token when it is about to expire; a token that is set by hand is sent as it is.
 */
export function client(base) {
  let token = null
  let refresh = null
  const set = (tokens) => { token = tokens?.access ?? null; refresh = tokens?.refresh ?? null }
  return {
    get token() { return token },
    set token(value) { token = value; refresh = null },
    /** False if Keycloak refuses the e-mail address or password. */
    async login(email, password) {
      set(await signIn(email, password))
      return token !== null
    },
    /** Fetches a new token without signing in again; false if the session has ended. */
    async renew() {
      set(refresh && await renew(refresh))
      return token !== null
    },
    /** Ends the session at Keycloak; the current token stays valid for its last minutes. */
    async logout() { await signOut(refresh) },
    /** A token that is valid for at least another minute. */
    async fresh() {
      if (refresh && endsWithin(token, 60)) await this.renew()
      return token
    },
    async call(method, path, body, headers = {}) {
      const h = { Accept: 'application/json', ...headers }
      if (body !== undefined) h['Content-Type'] = 'application/json'
      const current = await this.fresh()
      if (current) h.Authorization = `Bearer ${current}`
      const res = await fetch(base + path, { method, headers: h, redirect: 'manual',
        body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await res.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
      return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') ?? '', server: res.headers.get('server'),
        type: res.headers.get('content-type') ?? '' }
    },
  }
}
