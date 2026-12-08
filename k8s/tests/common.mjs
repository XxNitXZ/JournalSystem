// Shared helpers for the Kubernetes verification scripts in k8s/tests (see docs/kubernetes.md, section 10).
// Node.js 18 or newer (built-in fetch). Never prints tokens, passwords or secret values.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  const out = execFileSync('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'exec', '-i', 'postgres-0', '-c', 'postgres', '--',
    'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'medinexus', '-d', 'medinexus_db'],
  { input: cleanupStatement({ tag, apply }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  return parseCleanup(out, apply)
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

// JWT_SECRET from k8s/secrets.env (or MEDICORE_SECRETS_FILE): used only to sign an expired and a service token for the
// negative tests. The value is never printed.
export function jwtSecret() {
  const file = process.env.MEDICORE_SECRETS_FILE || join(K8S_DIR, 'secrets.env')
  if (!existsSync(file)) fatal(`${file} not found; run the deploy script first`)
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith('JWT_SECRET='))
  if (!line || line.length <= 'JWT_SECRET='.length) fatal(`JWT_SECRET is missing in ${file}`)
  return line.slice('JWT_SECRET='.length)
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

// A cookie-holding HTTP client (the login cookie medicore_token).
export function client(base) {
  let token = null
  return {
    get token() { return token },
    set token(value) { token = value },
    async call(method, path, body, headers = {}) {
      const h = { Accept: 'application/json', ...headers }
      if (body !== undefined) h['Content-Type'] = 'application/json'
      if (token) h.Cookie = `medicore_token=${token}`
      const res = await fetch(base + path, { method, headers: h, redirect: 'manual',
        body: body === undefined ? undefined : JSON.stringify(body) })
      const setCookie = res.headers.get('set-cookie') ?? ''
      const match = setCookie.match(/medicore_token=([^;]*)/)
      if (match) token = match[1] || null
      const text = await res.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
      return { status: res.status, json, text, setCookie, server: res.headers.get('server'),
        type: res.headers.get('content-type') ?? '' }
    },
  }
}
