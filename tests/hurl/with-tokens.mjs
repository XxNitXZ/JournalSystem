// Runs a command (Hurl) with a Keycloak access token for each test user in its environment: HURL_SECRET_doctor_token and
// so on. Signs in on Keycloak's own login page (k8s/tests/keycloak-login.mjs) with the HURL_SECRET_<user>_email and
// _password set by run-api-tests. A token is valid for 5 minutes. Never prints passwords or tokens.
import { spawnSync } from 'node:child_process'
import { signIn } from '../../k8s/tests/keycloak-login.mjs'

const [command, ...args] = process.argv.slice(2)
const env = { ...process.env }
try {
  for (const user of ['doctor', 'staff', 'patient', 'patient2']) {
    const tokens = await signIn(env[`HURL_SECRET_${user}_email`], env[`HURL_SECRET_${user}_password`])
    if (!tokens) {
      throw new Error(`Keycloak refused the login of MEDICORE_${user.toUpperCase()}_EMAIL. Has the account been moved to`
        + ' Keycloak (k8s/move-accounts-to-keycloak.mjs), and is this its new password?')
    }
    env[`HURL_SECRET_${user}_token`] = tokens.access
  }
} catch (failure) {
  console.error(`ERROR: ${failure.message}`)
  process.exit(1)
}
const run = spawnSync(command, args, { env, stdio: 'inherit' })
if (run.error) console.error(`ERROR: ${run.error.message}`)
process.exit(run.status ?? 1)
