// Prepares what has to be entered and uploaded on cbhcloud (NIT-991, NIT-1089). It contacts nothing: it only writes
// files to cloud/generated/, which is gitignored because it holds passwords. Guide: docs/cloud.md.
//
//   node cloud/prepare.mjs
//
// If the Deployments exist already, copy the shared secrets.env to cloud/generated/ first: new passwords won't fit them.
//
//   secrets.env       every password of the cloud platform. Existing values are never changed, so it is safe to run again.
//   postgres.env      the environment variables of the Deployment medicore-postgres
//   keycloak.env      the environment variables of the Deployment medicore-keycloak
//   upload/medicore/  the folder to upload to cbhcloud's storage: Postgres' first-start scripts and Keycloak's realm
//
// Needs Node.js 20 or newer; the same on macOS and Windows. Never prints a password.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ADMIN_USER, GENERATED, KEYCLOAK_NAME, KEYCLOAK_URL, PORTAL_URL, POSTGRES_NAME, REPO, readEnv } from './settings.mjs'

const SECRETS = join(GENERATED, 'secrets.env')
const KEYS = ['POSTGRES_PASSWORD', 'IDENTITY_DB_PASSWORD', 'CLINICAL_DB_PASSWORD', 'MESSAGING_DB_PASSWORD', 'IMAGES_DB_PASSWORD',
  'KEYCLOAK_DB_PASSWORD', 'KEYCLOAK_ADMIN_PASSWORD', 'KEYCLOAK_IDENTITY_SECRET']

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, text, { mode: 0o600 })
}
const writeSettings = (name, values) =>
  write(join(GENERATED, name), Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''))

// Passwords. Postgres and Keycloak only read them on their first start, so new values would lock us out.
const secrets = existsSync(SECRETS) ? readEnv(SECRETS) : {}
const added = KEYS.filter((key) => !secrets[key])
for (const key of added) secrets[key] = randomBytes(24).toString('hex')
if (added.length) writeSettings('secrets.env', secrets)

const { KEYCLOAK_ADMIN_PASSWORD, KEYCLOAK_IDENTITY_SECRET, ...databasePasswords } = secrets
writeSettings('postgres.env', {
  PORT: 5432,
  POSTGRES_DB: 'medinexus_db',
  POSTGRES_USER: 'medinexus',
  ...Object.fromEntries(KEYS.filter((key) => key in databasePasswords).map((key) => [key, databasePasswords[key]])),
})

// The same settings as k8s/keycloak.yaml, which explains them, except for the addresses.
writeSettings('keycloak.env', {
  PORT: 8080,
  KC_DB: 'postgres',
  KC_DB_URL_HOST: POSTGRES_NAME,
  KC_DB_URL_DATABASE: 'keycloak',
  KC_DB_USERNAME: 'keycloak_svc',
  KC_DB_PASSWORD: secrets.KEYCLOAK_DB_PASSWORD,
  KC_BOOTSTRAP_ADMIN_USERNAME: ADMIN_USER,
  KC_BOOTSTRAP_ADMIN_PASSWORD: KEYCLOAK_ADMIN_PASSWORD,
  KEYCLOAK_IDENTITY_SECRET,
  KC_HOSTNAME: KEYCLOAK_URL,
  KC_HOSTNAME_BACKCHANNEL_DYNAMIC: true,
  KC_HTTP_RELATIVE_PATH: '/auth',
  // cbhcloud ends HTTPS in front of the container and forwards plain http.
  KC_HTTP_ENABLED: true,
  KC_PROXY_HEADERS: 'xforwarded',
  KC_CACHE: 'local',
})

// The upload folder. Postgres and Keycloak mount one subfolder each (docs/cloud.md).
const upload = join(GENERATED, 'upload')
rmSync(upload, { recursive: true, force: true })
const copy = (from, to) => write(join(upload, 'medicore', to), readFileSync(join(REPO, 'k8s', from), 'utf8').replaceAll('\r\n', '\n'))
copy('postgres/10-init-schemas.sh', 'postgres-start/10-init-schemas.sh')
for (const name of ['init-schemas.sql', 'provision-images.sql', 'provision-keycloak.sql']) copy(`postgres/${name}`, `postgres-sql/${name}`)

// The same realm as the local cluster, but MediPortal may only log in from its cloud address, not from localhost.
const realm = JSON.parse(readFileSync(join(REPO, 'k8s/keycloak/medicore-realm.json'), 'utf8'))
const portal = realm.clients.find((client) => client.clientId === 'mediportal')
Object.assign(portal, { rootUrl: PORTAL_URL, redirectUris: [`${PORTAL_URL}/*`], webOrigins: [PORTAL_URL] })
const realmText = `${JSON.stringify(realm, null, 2)}\n`
if (realmText.includes('localhost')) throw new Error('the realm for the cloud still mentions localhost')
write(join(upload, 'medicore/keycloak-realm/medicore-realm.json'), realmText)

console.log(added.length ? `New passwords: ${added.join(' ')}` : 'All passwords exist already; none were changed.')
console.log(`Written to cloud/generated/. Postgres: ${POSTGRES_NAME}. Keycloak: ${KEYCLOAK_NAME}, ${KEYCLOAK_URL}`)
if (added.length) console.log('Do the Deployments exist already? Then these passwords are wrong: use the shared secrets.env instead (docs/cloud.md §1).')
console.log('Next: docs/cloud.md')
