// Cross-check with the real Java decoder (NIT-343). Each token below is judged both by verifyToken and by
// services/common's JwtSecurityConfig#jwtDecoder (through test/java-contract/JavaTokenContract.java); the two must
// agree on every one. Needs a JDK and the compiled services/common, so it runs only when MEDICORE_COMMON_CLASSPATH
// is set (see services/images/README.md, "JWT compatibility"); otherwise it is skipped.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { signServiceToken, verifyToken } from '../src/auth/tokens.ts'
import { oldLoginToken, OTHER_SECRET, TEST_SECRET, sign, serviceClaims, without } from './helpers/tokens.ts'

const classpath = process.env.MEDICORE_COMMON_CLASSPATH

/** name -> token for each offset in seconds. */
async function byOffset(offsets: number[], name: (d: number) => string, make: (d: number) => Promise<string>) {
  const entries: Array<[string, string]> = await Promise.all(offsets.map(async (d): Promise<[string, string]> => [name(d), await make(d)]))
  return Object.fromEntries(entries)
}

test('Node and the Java JwtDecoder accept and reject the same tokens', { skip: !classpath && 'MEDICORE_COMMON_CLASSPATH not set' }, async () => {
  const now = Math.floor(Date.now() / 1000)
  const cases: Record<string, string> = {
    'images service token': await signServiceToken('images', TEST_SECRET),
    'clinical service token': await sign(serviceClaims('clinical')),
    'old login, doctor': await oldLoginToken('DOCTOR'),
    'old login, patient': await oldLoginToken('PATIENT'),
    'typ header JWT': await sign(serviceClaims('images'), { header: { typ: 'JWT' } }),
    // Around the 60 s clock skew, measured from when Java decodes (about now + 1-3 s).
    ...await byOffset([-70, -62, -61, -60, -59, -58, -57, -56, -55, -50], (d) => `exp ${d} s`,
      (d) => sign(serviceClaims('images', { iat: now - 1800, exp: now + d }))),
    ...await byOffset([55, 58, 59, 60, 61, 62, 63, 65, 120], (d) => `nbf +${d} s`,
      (d) => sign(serviceClaims('images', { nbf: now + d }))),
    'exp before iat': await sign(serviceClaims('images', { iat: now, exp: now - 10 })),
    'exp equal to iat': await sign(serviceClaims('images', { iat: now + 30, exp: now + 30 })),
    'no iat': await sign(without(serviceClaims('images'), 'iat')),
    'iat as text': await sign(serviceClaims('images', { iat: 'yesterday' })),
    'forged': await sign(serviceClaims('images'), { key: OTHER_SECRET }),
    'wrong issuer': await sign(serviceClaims('images', { iss: 'other' })),
    'no issuer': await sign(without(serviceClaims('images'), 'iss')),
    'no exp': await sign(without(serviceClaims('images'), 'exp')),
    'no typ claim': await sign(without(serviceClaims('images'), 'typ')),
    'typ header at+jwt': await sign(serviceClaims('images'), { header: { typ: 'at+jwt' } }),
    'role ADMIN': await sign(serviceClaims('images', { role: 'ADMIN' })),
    'service with user role': await sign(serviceClaims('images', { role: 'DOCTOR' })),
    'service name uppercase': await sign(serviceClaims('Images')),
    'HS512': await sign(serviceClaims('images'), { header: { alg: 'HS512' } }),
    'malformed': 'not.a.token',
  }

  const source = fileURLToPath(new URL('./java-contract/JavaTokenContract.java', import.meta.url))
  const run = spawnSync('java', ['-cp', classpath!, source, 'verify'], {
    input: Object.entries(cases).map(([name, token]) => `${name}\t${token}`).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(run.status, 0, run.stderr)
  // Node judges each token at the same instant Java did (the JVM starts a second or two after the tokens are made).
  const java: Record<string, string> = {}
  const node: Record<string, string> = {}
  for (const line of run.stdout.split(/\r?\n/)) {
    const [name, verdict, millis] = line.split('\t')
    const token = name === undefined ? undefined : cases[name]
    if (!name || !verdict || !millis || token === undefined) continue
    java[name] = verdict
    node[name] = await verifyToken(token, TEST_SECRET, new Date(Number(millis))).then(
      (p) => `ACCEPTED ${p.kind} ${p.name}`, () => 'REJECTED')
  }
  assert.deepEqual(Object.keys(java).sort(), Object.keys(cases).sort(), 'Java judged every token')
  assert.deepEqual(node, java)
  assert.equal(java['images service token'], 'ACCEPTED service images')
  const verdicts = Object.values(java)
  assert.ok(verdicts.some((v) => v.startsWith('ACCEPTED')) && verdicts.includes('REJECTED'))
})
