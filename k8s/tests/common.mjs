// Shared helpers for the Kubernetes verification scripts in k8s/tests (see docs/kubernetes.md, section 10).
// Node.js 18 or newer (built-in fetch). Never prints tokens, passwords or secret values.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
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
  if (!existsSync(STATE_FILE)) fatal(`no test accounts found (${STATE_FILE}); run k8s/tests/verify-platform.mjs first`)
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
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
  return { check, finish }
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
