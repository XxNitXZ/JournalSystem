// Migration checksums and line endings: a Windows checkout (core.autocrlf=true gives CRLF) must have the same checksum
// as the LF file in Git, because every checksum recorded in images.schema_migrations was computed from the LF text
// (the services/images V1 row in the cluster: 79a41b8c…). Any real change, whitespace included, must still change it.
// No database needed; the database side (migrate() accepting a CRLF copy, refusing a changed one) is in db.test.ts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, describe, test } from 'node:test'
import { loadMigrations, migrationChecksum, MIGRATIONS_DIR, normalizeLineEndings } from '../src/db/migrate.ts'

/** The checksum of V1__images.sql as recorded when it was applied (LF file in Git); it must never change. */
const V1_RECORDED = '79a41b8c767c229eccc5814b1dec185caa7c51f67ec49a29f9e5752d3199ca02'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const lf = (text: string) => text.replace(/\r\n/g, '\n')
const crlf = (text: string) => lf(text).replace(/\n/g, '\r\n')

describe('migration checksums and line endings', () => {
  let original: string
  let dir: string
  const folder = async (name: string, files: Record<string, string>) => {
    const path = join(dir, name)
    await rm(path, { recursive: true, force: true })
    await mkdir(path)
    for (const [file, text] of Object.entries(files)) await writeFile(join(path, file), text, 'utf8')
    return pathToFileURL(`${path}/`)
  }
  const checksumOf = async (name: string, text: string) => (await loadMigrations(await folder(name, { 'V1__images.sql': text })))[0]!.checksum

  before(async () => {
    original = lf(await readFile(new URL('V1__images.sql', MIGRATIONS_DIR), 'utf8'))
    dir = await mkdtemp(join(tmpdir(), 'images-migrate-'))
  })
  after(async () => { await rm(dir, { recursive: true, force: true }) })

  test('V1 in this checkout has exactly the recorded checksum, whatever its line endings', async () => {
    const [v1] = await loadMigrations()
    assert.equal(v1?.version, 1)
    assert.equal(v1?.checksum, V1_RECORDED)
    assert.equal(sha256(original), V1_RECORDED, 'the LF text is what the recorded checksum was computed from')
  })

  test('a CRLF copy of V1 (Windows checkout) has the recorded checksum and the same SQL text', async () => {
    const text = crlf(original)
    assert.ok(text.includes('\r\n'))
    assert.equal(migrationChecksum(text), V1_RECORDED)
    assert.equal(await checksumOf('crlf', text), V1_RECORDED)
    const [loaded] = await loadMigrations(await folder('crlf-sql', { 'V1__images.sql': text }))
    assert.equal(loaded?.sql, original, 'the SQL that would run is the LF text, without CR')
  })

  test('mixed line endings are normalized the same way', () => {
    // Every second line break becomes CRLF (the CR always directly before an LF).
    let count = 0
    const mixed = original.replace(/\n/g, () => (count++ % 2 ? '\r\n' : '\n'))
    assert.ok(mixed.includes('\r\n') && /[^\r]\n/.test(mixed))
    assert.equal(migrationChecksum(mixed), V1_RECORDED)
  })

  test('genuine changes are still detected: SQL, comments and whitespace', () => {
    const changes: Record<string, string> = {
      'a changed statement': original.replace('CREATE TABLE', 'CREATE UNLOGGED TABLE'),
      'an extra statement': `${original}\nSELECT 1;\n`,
      'a changed comment': original.replace('--', '-- changed:'),
      'a trailing space': original.replace('\n', ' \n'),
      'an extra empty line': original.replace('\n', '\n\n'),
      'a missing final newline': original.replace(/\n$/, ''),
      'a tab instead of spaces': original.replace('  ', '\t'),
    }
    for (const [what, text] of Object.entries(changes)) {
      assert.notEqual(text, original, `${what}: the test input must differ`)
      assert.notEqual(migrationChecksum(text), V1_RECORDED, `${what} must change the checksum`)
      assert.notEqual(migrationChecksum(crlf(text)), V1_RECORDED, `${what} must change the checksum also with CRLF`)
    }
  })

  test('only CR directly before LF is normalized: a lone CR is a change', () => {
    assert.equal(normalizeLineEndings('a\r\nb\r\n'), 'a\nb\n')
    assert.equal(normalizeLineEndings('a\rb\n'), 'a\rb\n')
    assert.equal(normalizeLineEndings('a\r\r\nb'), 'a\r\nb')
    assert.notEqual(migrationChecksum(original.replace('\n', '\r')), V1_RECORDED)
  })

  test('the checksum of LF text is plain SHA-256, as recorded by earlier versions of this service', () => {
    for (const text of ['', 'SELECT 1;\n', original]) assert.equal(migrationChecksum(text), sha256(text))
  })
})
