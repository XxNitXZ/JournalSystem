// NIT-367: authentication across several Identity replicas. Opens a `kubectl port-forward` to every Ready Identity pod
// (random local ports), logs in directly on each replica and checks that every other replica accepts that cookie, then
// sends 30 requests through Envoy with one cookie. Needs the accounts kept by verify-platform.mjs --keep.
//
//   node k8s/tests/verify-replicas.mjs              Identity must already run with 2 or more replicas
//   node k8s/tests/verify-replicas.mjs --scale 3    scales Identity to 3 first and back to its old count afterwards
//
// Uses the kubectl context kind-medicore only. Prints PASS/FAIL, never tokens or passwords.
import { execFileSync, spawn } from 'node:child_process'
import { CONTEXT, NAMESPACE, checker, client, fatal, loadState, localBase } from './common.mjs'

const scaleArg = process.argv.indexOf('--scale')
const scaleTo = scaleArg > 0 ? Number(process.argv[scaleArg + 1]) : 0
if (scaleArg > 0 && !(Number.isInteger(scaleTo) && scaleTo >= 2 && scaleTo <= 5)) fatal('--scale needs a number from 2 to 5')
const { password, accounts } = loadState()
const { check, finish } = checker()

const kubectl = (...args) => execFileSync('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const scale = (replicas) => {
  console.log(`==> kubectl scale deployment/identity --replicas=${replicas}`)
  kubectl('scale', 'deployment/identity', `--replicas=${replicas}`)
  kubectl('rollout', 'status', 'deployment/identity', '--timeout=300s')
}

// One port-forward per pod on a random free local port; resolves with the port kubectl prints.
function portForward(pod) {
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', ['--context', CONTEXT, '-n', NAMESPACE, 'port-forward', `pod/${pod}`, ':8080'],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => reject(new Error(`port-forward to ${pod} did not start`)), 20000)
    child.stdout.on('data', (data) => {
      const port = String(data).match(/127\.0\.0\.1:(\d+)/)?.[1]
      if (port) { clearTimeout(timer); resolve({ pod, port, child }) }
    })
    child.on('exit', () => { clearTimeout(timer); reject(new Error(`port-forward to ${pod} stopped`)) })
  })
}

let before = 0
const forwards = []
try {
  try { before = Number(kubectl('get', 'deployment/identity', '-o', 'jsonpath={.spec.replicas}')) } catch {
    fatal('Identity is not deployed in the cluster kind-medicore (run the deploy script first)')
  }
  if (scaleTo) scale(scaleTo)
  const pods = kubectl('get', 'pods', '-l', 'app=identity', '-o',
    'jsonpath={range .items[?(@.status.containerStatuses[0].ready==true)]}{.metadata.name}{" "}{end}').split(/\s+/).filter(Boolean)
  // throw, not fatal(): process.exit would skip the finally block that scales back
  if (pods.length < 2) throw new Error(`only ${pods.length} Ready Identity replica; use --scale 3`)
  for (const pod of pods) forwards.push(await portForward(pod))
  forwards.forEach((f, i) => console.log(`replica ${i + 1}: ${f.pod} on 127.0.0.1:${f.port}`))

  const who = [accounts.patient, accounts.doctor, accounts.staff]
  for (const [i, f] of forwards.entries()) {
    const account = who[i % who.length]
    const session = client(localBase(`http://127.0.0.1:${f.port}`))
    const r = await session.call('POST', '/api/auth/login', { email: account.email, password })
    check(`login directly on replica ${i + 1} as ${account.role}`, r.status === 200 && session.token, `status=${r.status}`)
    for (const [j, other] of forwards.entries()) {
      const reuse = client(localBase(`http://127.0.0.1:${other.port}`))
      reuse.token = session.token
      const me = await reuse.call('GET', '/api/auth/me')
      check(`  cookie from replica ${i + 1} accepted by replica ${j + 1}`, me.status === 200 && me.json?.email === account.email)
    }
  }

  const viaEnvoy = client(localBase('http://localhost'))
  await viaEnvoy.call('POST', '/api/auth/login', { email: accounts.doctor.email, password })
  let ok = 0
  for (let n = 0; n < 30; n++) if ((await viaEnvoy.call('GET', '/api/auth/me')).status === 200) ok++
  check('30 x /api/auth/me through Envoy with one cookie -> all 200', ok === 30, `${ok}/30`)
  console.log('Which replica answered: kubectl -n projectcontour logs ds/envoy -c envoy --since=2m | grep "GET /api/auth/me"'
    + ' (the last field is the pod IP)')
} catch (error) {
  check('replica test ran', false, error.message.split('\n')[0])
} finally {
  forwards.forEach((f) => f.child.kill())
  if (scaleTo && before) {
    try { scale(before) } catch (error) { check(`Identity restored to ${before} replica(s)`, false, error.message.split('\n')[0]) }
  }
}
finish()
