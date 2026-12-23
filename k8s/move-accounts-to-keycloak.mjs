// Gives existing MediCore accounts a login in Keycloak (NIT-1021). Their old passwords are not moved: you choose a new
// one, the same for every account named in one run.
//
//   node k8s/move-accounts-to-keycloak.mjs first@example.com second@example.com
//
// Each account keeps its id, so its journal, messages and images stay with it. The Keycloak user gets that id, the
// account's e-mail address, name, role and FHIR patient or practitioner link, like Identity does at registration.
// An account that already has a Keycloak user keeps its password and role, and only gets a FHIR link that Keycloak is
// missing (a journal approved before NIT-1020). So the script can be run again. The database is only
// read. Needs the local cluster (kubectl context kind-medicore), k8s/secrets.env and Node.js 20 or newer. The password
// is typed hidden, or read as one line from standard input, and never printed.
import { createInterface } from 'node:readline'
import { databaseSql, fatal, keycloakAdmin } from './tests/common.mjs'

const emails = [...new Set(process.argv.slice(2).map((email) => email.trim().toLowerCase()))]
if (emails.length === 0) fatal('name at least one account: node k8s/move-accounts-to-keycloak.mjs first@example.com …')
const invalid = emails.filter((email) => !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(email))
if (invalid.length) fatal(`not an e-mail address: ${invalid.join(' ')}`)

/** Reads one line without showing it. */
function hidden(question) {
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => {
      const lines = createInterface({ input: process.stdin })
      lines.once('line', (line) => { resolve(line); lines.close() })
      lines.once('close', () => resolve(''))
    })
  }
  process.stdout.write(question)
  return new Promise((resolve) => {
    let typed = ''
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0003') {
          process.stdin.off('data', onData).setRawMode(false).pause()
          process.stdout.write('\n')
          if (char === '\u0003') process.exit(130)
          return resolve(typed)
        }
        typed = char === '\u007f' || char === '\b' ? typed.slice(0, -1) : typed + char
      }
    }
    process.stdin.setRawMode(true).setEncoding('utf8').resume().on('data', onData)
  })
}

async function newPassword() {
  const password = await hidden('New password for these accounts: ')
  if (password.trim() === '' || Buffer.byteLength(password) > 72) fatal('the password must not be empty or longer than 72 bytes, as at registration')
  if (process.stdin.isTTY && await hidden('The same password again: ') !== password) fatal('the two passwords differ')
  return password
}

let accounts
try {
  accounts = JSON.parse(databaseSql(`SELECT coalesce(json_agg(json_build_object('id', id::text, 'email', email, 'role', role,
    'givenName', given_name, 'familyName', family_name, 'fhirPatientId', fhir_patient_id,
    'fhirPractitionerId', fhir_practitioner_id) ORDER BY id), '[]') FROM identity.users
    WHERE lower(email) IN (${emails.map((email) => `'${email}'`).join(', ')});`))
} catch (failure) {
  fatal(`the accounts could not be read from the cluster: ${String(failure.stderr || failure.message).trim().split('\n')[0]}`)
}
const admin = await keycloakAdmin().catch((failure) => fatal(failure.message))

const find = async (parameter, value) => (await admin('GET',
  `/users?exact=true&briefRepresentation=false&${parameter}=${encodeURIComponent(value)}`)) ?? []
const byAccount = async (id) => (await find('q', `account_id:${id}`)).filter((user) => user.attributes?.account_id?.[0] === id)

let problems = 0
const problem = (email, text) => { problems++; console.log(`NOT MOVED  ${email}: ${text}`) }
const toMove = []
for (const email of emails) {
  const account = accounts.find((candidate) => candidate.email.toLowerCase() === email)
  if (!account) problem(email, 'MediCore has no account with this address')
  else if (!account.givenName || !account.familyName) problem(email, 'the account has no name, and Keycloak requires one')
  else if ((await byAccount(account.id)).length) await addLinks(account)
  else if ((await find('email', account.email)).length) problem(email, 'another Keycloak user has this address')
  else toMove.push(account)
}

if (toMove.length) {
  console.log(`Creating a Keycloak user for: ${toMove.map((account) => `${account.email} (${account.role})`).join(', ')}`)
  const password = await newPassword()
  for (const account of toMove) {
    try {
      await create(account, password)
      console.log(`MOVED      ${account.email}: account ${account.id}, ${account.role}`)
    } catch (failure) {
      problem(account.email, failure.message)
    }
  }
}
process.exit(problems ? 1 : 0)

/** Copies the account's FHIR links to its existing Keycloak user. */
async function addLinks({ id, email, fhirPatientId, fhirPractitionerId }) {
  const users = await byAccount(id)
  if (users.length !== 1) return problem(email, `${users.length} Keycloak users have this account id`)
  const [user] = users
  const missing = Object.entries({ fhirPatientId, fhirPractitionerId })
    .filter(([name, value]) => value && user.attributes[name]?.[0] !== value)
  if (missing.length === 0) return console.log(`UNCHANGED  ${email}: has a Keycloak user already`)
  // Keycloak replaces what is sent as a whole, so send the user as it was, with the new attributes.
  await admin('PUT', `/users/${user.id}`, { ...user,
    attributes: { ...user.attributes, ...Object.fromEntries(missing.map(([name, value]) => [name, [value]])) } })
  console.log(`LINKED     ${email}: had a Keycloak user already, now with ${missing.map(([name]) => name).join(' and ')}`)
}

async function create({ id, email, role, givenName, familyName, fhirPatientId, fhirPractitionerId }, password) {
  await admin('POST', '/users', { email, firstName: givenName, lastName: familyName, enabled: true,
    attributes: { account_id: [id], ...(fhirPatientId && { fhirPatientId: [fhirPatientId] }),
      ...(fhirPractitionerId && { fhirPractitionerId: [fhirPractitionerId] }) },
    credentials: [{ type: 'password', value: password, temporary: false }] })
  const [user] = await byAccount(id)
  if (!user) throw new Error('Keycloak does not show the new user')
  try {
    const path = `/users/${user.id}/role-mappings/realm`
    const wanted = (await admin('GET', `${path}/available`)).filter((candidate) => candidate.name === role)
    if (wanted.length !== 1) throw new Error(`the role ${role} is not available in Keycloak`)
    await admin('POST', path, wanted)
  } catch (failure) {
    // Without its role the user could not use anything, and the next run would leave it as it is.
    await admin('DELETE', `/users/${user.id}`)
    throw failure
  }
}
