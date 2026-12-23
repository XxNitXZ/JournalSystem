// Summarises JUnit XML reports on the workflow run's page, and fails if tests are missing or skipped (NIT-995, NIT-997).
//
//   node test-summary.mjs [--allow-skip="<exact test name>"] "<label>=<report file or folder>" ...
//
// Reads the reports of Maven (Surefire, one TEST-*.xml per class) and Node (--test-reporter=junit, one file).
// A failed test already fails its own step. A skipped one doesn't, so a wrong database variable could switch off tests
// without anyone noticing: every skip must therefore be allowed by name.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ALLOW = '--allow-skip='
const args = process.argv.slice(2)
const allowed = args.filter((a) => a.startsWith(ALLOW)).map((a) => a.slice(ALLOW.length))
const suites = args.filter((a) => !a.startsWith(ALLOW)).map((a) => {
  const at = a.indexOf('=')
  return { label: a.slice(0, at), path: a.slice(at + 1) }
})

function reportFiles(path) {
  if (!existsSync(path)) return []
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path).filter((f) => /^TEST-.*\.xml$/.test(f)).map((f) => join(path, f))
}

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
const decode = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => ENTITIES[name])
const attribute = (attributes, name) => decode(attributes.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? '')

function testCases(file) {
  // Logs and stack traces are CDATA and may contain anything, also text that looks like XML.
  const xml = readFileSync(file, 'utf8').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  return [...xml.matchAll(/<testcase((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, attributes, body = '']) => {
    const name = attribute(attributes, 'name')
    const className = attribute(attributes, 'classname')
    return {
      name,
      // Node writes the class name "test" for every test.
      title: className && className !== 'test' ? `${className.split('.').pop()} ${name}`.trim() : name,
      result: /<(failure|error)\b/.test(body) ? 'failed' : /<skipped\b/.test(body) ? 'skipped' : 'passed',
    }
  })
}

/** Node's own totals, at the end of its report. It leaves out a parent test that fails while its subtests pass. */
function nodeFailures(file) {
  const totals = [...readFileSync(file, 'utf8').matchAll(/^\t<!-- (?:fail|cancelled) (\d+) -->$/gm)]
  return totals.reduce((sum, [, n]) => sum + Number(n), 0)
}

const rows = []
const failed = []
const problems = []
for (const { label, path } of suites) {
  const files = reportFiles(path)
  const tests = files.flatMap(testCases)
  const count = (result) => tests.filter((t) => t.result === result).length
  rows.push(`| ${label} | ${count('passed')} | ${count('failed')} | ${count('skipped')} |`)
  failed.push(...tests.filter((t) => t.result === 'failed').map((t) => `${label}: ${t.title}`))
  const unlisted = files.reduce((sum, f) => sum + nodeFailures(f), 0) - count('failed')
  if (unlisted > 0) failed.push(`${label}: ${unlisted} more, see the log of the test step`)
  if (tests.length === 0) problems.push(`${label}: no test results found`)
  for (const t of tests) {
    if (t.result === 'skipped' && !allowed.includes(t.name)) problems.push(`${label}: skipped "${t.title}"`)
  }
}

const list = (heading, items) => items.length === 0 ? [] : ['', `**${heading}**`, '', ...items.map((i) => `- \`${i.replace(/[`\r\n]+/g, ' ')}\``)]
const summary = [
  '| Tests | Passed | Failed | Skipped |', '|---|---:|---:|---:|', ...rows,
  ...list('Failed', failed), ...list('Missing or skipped', problems), '',
].join('\n')
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
for (const p of problems) console.log(`::error::${p}`)
process.exit(failed.length + problems.length > 0 ? 1 : 0)
