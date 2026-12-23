// PostgreSQL storage, reading and migrations (NIT-342, NIT-343, NIT-344) against a real database: the `images` schema of the local
// TEST database medinexus_test, never the dev database or the cluster.
//
// Runs only when all of these hold, and is skipped otherwise:
//   PGDATABASE=medinexus_test, PGHOST is localhost or 127.0.0.1, IMAGES_DB_PASSWORD is set
// (provision the schema first: infrastructure/database/provision-images.ps1 -Database medinexus_test). Every row
// it writes has a patient id starting with TEST_PREFIX and is deleted again at the end.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, describe, test } from 'node:test'
import type pg from 'pg'
import { ClinicalClient } from '../src/clinical/clinicalClient.ts'
import { loadConfig } from '../src/config.ts'
import { loadMigrations, migrate, MigrationError, MIGRATIONS_DIR } from '../src/db/migrate.ts'
import type { Migration } from '../src/db/migrate.ts'
import { createPool } from '../src/db/pool.ts'
import { HttpError } from '../src/errors.ts'
import { PgImageRepository } from '../src/images/imageRepository.ts'
import type { ListPosition } from '../src/images/imageRepository.ts'
import { FakeClinical, testApp, uploadForm } from './helpers/fakes.ts'
import { jpeg, largePng, png } from './helpers/images.ts'
import { keycloakToken } from './helpers/keycloak.ts'
import { TEST_SECRET, TEST_SECRET_TEXT } from './helpers/tokens.ts'

const TEST_PREFIX = `nit343-${process.pid}-`
const env = process.env
const guard = env.PGDATABASE !== 'medinexus_test' ? 'PGDATABASE is not medinexus_test'
  : !['localhost', '127.0.0.1'].includes(env.PGHOST ?? '') ? 'PGHOST is not localhost'
    : !env.IMAGES_DB_PASSWORD ? 'IMAGES_DB_PASSWORD is not set'
      : false

describe('PostgreSQL (medinexus_test)', { skip: guard }, () => {
  let pool: pg.Pool
  let migrations: Migration[]
  const config = () => loadConfig({ ...env, JWT_SECRET: TEST_SECRET_TEXT })
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

  before(async () => {
    pool = createPool(config().db)
    migrations = await loadMigrations()
    await migrate(pool, migrations)
  })

  after(async () => {
    // Annotated copies first: original_id is a foreign key ON DELETE RESTRICT.
    await pool.query('DELETE FROM images WHERE patient_id LIKE $1 AND original_id IS NOT NULL', [`${TEST_PREFIX}%`])
    await pool.query('DELETE FROM images WHERE patient_id LIKE $1', [`${TEST_PREFIX}%`])
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM images WHERE patient_id LIKE $1', [`${TEST_PREFIX}%`])
    assert.equal(rows[0]?.n, 0)
    await pool.end()
  })

  const stored = async (id: string) => (await pool.query<{ data: Buffer; patient_id: string; content_type: string; created_by: string; original_id: string | null }>(
    'SELECT data, patient_id, content_type, created_by, original_id FROM images WHERE id = $1', [id])).rows[0]
  const rowsFor = async (patientId: string) => (await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM images WHERE patient_id = $1', [patientId])).rows[0]?.n

  describe('migrations', () => {
    test('connected as images_svc, in the images schema', async () => {
      const { rows } = await pool.query<{ u: string; s: string }>('SELECT current_user AS u, current_schema() AS s')
      assert.deepEqual(rows[0], { u: 'images_svc', s: 'images' })
    })

    test('V1 is recorded with its checksum; running again applies nothing', async () => {
      assert.deepEqual(await migrate(pool, migrations), [])
      const { rows } = await pool.query<{ version: number; checksum: string }>('SELECT version, checksum FROM schema_migrations ORDER BY version')
      assert.deepEqual(rows.map((r) => [r.version, r.checksum]), migrations.map((m) => [m.version, m.checksum]))
    })

    test('five replicas migrating at once: no errors, nothing applied twice', async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => migrate(pool, migrations)))
      assert.deepEqual(results, [[], [], [], [], []])
    })

    test('a changed or missing migration file stops the migration', async () => {
      const changed = migrations.map((m) => ({ ...m, checksum: '0'.repeat(64) }))
      await assert.rejects(migrate(pool, changed), MigrationError)
      await assert.rejects(migrate(pool, []), MigrationError)
    })

    test('a CRLF checkout of the applied files is accepted; a genuinely changed file still stops the migration', async () => {
      // A Windows checkout with core.autocrlf=true gives CRLF files; the checksums recorded here were computed from LF.
      const dir = await mkdtemp(join(tmpdir(), 'images-migrations-'))
      try {
        const folder = async (name: string, change: (text: string) => string) => {
          await mkdir(join(dir, name))
          for (const file of await readdir(MIGRATIONS_DIR)) {
            if (!file.endsWith('.sql')) continue
            const text = (await readFile(new URL(file, MIGRATIONS_DIR), 'utf8')).replace(/\r\n/g, '\n')
            await writeFile(join(dir, name, file), change(text), 'utf8')
          }
          return loadMigrations(pathToFileURL(`${join(dir, name)}/`))
        }
        const crlf = await folder('crlf', (text) => text.replace(/\n/g, '\r\n'))
        assert.deepEqual(crlf.map((m) => m.checksum), migrations.map((m) => m.checksum))
        assert.deepEqual(await migrate(pool, crlf), [], 'nothing is applied again')
        const changed = await folder('changed', (text) => `${text}\n-- an edit after the migration was applied\n`.replace(/\n/g, '\r\n'))
        await assert.rejects(migrate(pool, changed), (e: Error) => e instanceof MigrationError && /was changed after it was applied/.test(e.message))
        const recorded = await pool.query<{ version: number; checksum: string }>('SELECT version, checksum FROM schema_migrations ORDER BY version')
        assert.deepEqual(recorded.rows.map((r) => [r.version, r.checksum]), migrations.map((m) => [m.version, m.checksum]), 'checksums untouched')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    test('the table has the agreed columns, constraints and indexes', async () => {
      const columns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'images' AND table_name = 'images' ORDER BY ordinal_position`)
      assert.deepEqual(columns.rows.map((c) => `${c.column_name} ${c.data_type} ${c.is_nullable}`), [
        'id uuid NO', 'patient_id character varying NO', 'original_id uuid YES', 'content_type character varying NO',
        'data bytea NO', 'created_by bigint NO', 'created_at timestamp with time zone NO',
      ])
      const indexes = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'images' AND tablename = 'images' ORDER BY indexname`)
      assert.deepEqual(indexes.rows.map((r) => r.indexname), ['images_original_idx', 'images_patient_created_idx', 'images_pkey'])
    })

    test('images_svc has no rights outside its schema', async () => {
      for (const sql of ['SELECT 1 FROM identity.users LIMIT 1', 'SELECT 1 FROM public.users LIMIT 1', 'CREATE SCHEMA other']) {
        await assert.rejects(pool.query(sql), (e: { code?: string }) => e.code === '42501' || e.code === '42P01')
      }
    })
  })

  describe('PgImageRepository', () => {
    const repository = () => new PgImageRepository(pool)
    const base = (patientId: string, data: Buffer, contentType: 'image/png' | 'image/jpeg' = 'image/png') =>
      ({ id: randomUUID(), patientId, originalId: null, contentType, data, createdBy: '101' })

    test('stores PNG and JPEG bytes identically and returns the metadata', async () => {
      for (const [file, type] of [[png(), 'image/png'], [jpeg(), 'image/jpeg'], [largePng(9 * 1024 * 1024), 'image/png']] as const) {
        const image = base(`${TEST_PREFIX}bytes`, file, type)
        const metadata = await repository().insert(image)
        assert.equal(metadata.id, image.id)
        assert.equal(metadata.size, file.length)
        assert.equal(metadata.contentType, type)
        assert.equal(metadata.originalId, null)
        assert.ok(Math.abs(metadata.createdAt.getTime() - Date.now()) < 60_000)
        const row = await stored(image.id)
        assert.ok(row)
        assert.equal(sha256(row.data), sha256(file))
        assert.ok(row.data.equals(file), 'byte-identical')
      }
    })

    test('the creator is kept exactly, up to the largest Java long', async () => {
      const image = { ...base(`${TEST_PREFIX}creator`, png()), createdBy: '9223372036854775807' }
      assert.equal((await repository().insert(image)).createdBy, '9223372036854775807')
      assert.equal((await stored(image.id))?.created_by, '9223372036854775807')
    })

    test('original_id may point to another image (prepared for annotations), not to itself or nothing', async () => {
      const original = await repository().insert(base(`${TEST_PREFIX}orig`, png()))
      const copy = { ...base(`${TEST_PREFIX}orig`, png()), originalId: original.id }
      assert.equal((await repository().insert(copy)).originalId, original.id)
      const self = base(`${TEST_PREFIX}orig`, png())
      await assert.rejects(repository().insert({ ...self, originalId: self.id }), (e) => e instanceof HttpError && e.status === 500)
      await assert.rejects(repository().insert({ ...base(`${TEST_PREFIX}orig`, png()), originalId: randomUUID() }),
        (e) => e instanceof HttpError && e.status === 500)
      await assert.rejects(pool.query('DELETE FROM images WHERE id = $1', [original.id]), (e: { code?: string }) => e.code === '23001') // ON DELETE RESTRICT
      await pool.query('DELETE FROM images WHERE original_id = $1', [original.id])
    })

    test('the database rejects what the service never sends (defence in depth): 500, nothing stored', async () => {
      const bad = [
        { ...base(`${TEST_PREFIX}bad`, png()), contentType: 'image/gif' as 'image/png' },
        base(`${TEST_PREFIX}bad`, Buffer.alloc(0)),
        { ...base(`${TEST_PREFIX}bad`, png()), createdBy: '0' },
        { ...base(`${TEST_PREFIX}bad`, png()), patientId: `${TEST_PREFIX}bad id` },
        base(`${TEST_PREFIX}bad`, Buffer.alloc(10 * 1024 * 1024 + 1, 1)),
      ]
      for (const image of bad) await assert.rejects(repository().insert(image), (e) => e instanceof HttpError && e.status === 500)
      assert.equal(await rowsFor(`${TEST_PREFIX}bad`), 0)
      const duplicate = base(`${TEST_PREFIX}dup`, png())
      await repository().insert(duplicate)
      await assert.rejects(repository().insert(duplicate), (e) => e instanceof HttpError && e.status === 500)
      assert.equal(await rowsFor(`${TEST_PREFIX}dup`), 1)
    })

    test('a database that cannot be reached: 503', async () => {
      const unreachable = createPool({ ...config().db, port: 1, connectionTimeoutMs: 1000 })
      await assert.rejects(new PgImageRepository(unreachable).insert(base(`${TEST_PREFIX}down`, png())),
        (e) => e instanceof HttpError && e.status === 503)
      await unreachable.end()
    })

    test('a wrong password is not "unavailable" but an error: 500', async () => {
      const wrong = createPool({ ...config().db, password: 'not-the-password' })
      await assert.rejects(new PgImageRepository(wrong).insert(base(`${TEST_PREFIX}auth`, png())),
        (e) => e instanceof HttpError && e.status === 500)
      await wrong.end()
    })
  })

  describe('reading (NIT-344)', () => {
    const repository = () => new PgImageRepository(pool)
    const at = async (id: string, createdAt: string) => {
      await pool.query('UPDATE images SET created_at = $2::timestamptz WHERE id = $1', [id, createdAt])
    }
    const insert = async (patientId: string, data: Buffer, createdAt?: string, id: string = randomUUID()) => {
      await repository().insert({ id, patientId, originalId: null, contentType: 'image/png', data, createdBy: '101' })
      if (createdAt !== undefined) await at(id, createdAt)
      return id
    }

    test('pages: newest first, then by id; exact at equal and microsecond-apart created_at', async () => {
      const patientId = `${TEST_PREFIX}pages`
      const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
      // In expected order.
      const rows: [string, string][] = [
        [ids(6), '2026-06-02T08:00:01.000000Z'], [ids(7), '2026-06-02T08:00:01.000000Z'],
        [ids(4), '2026-06-02T08:00:00.000001Z'],
        [ids(1), '2026-06-02T08:00:00.000000Z'], [ids(2), '2026-06-02T08:00:00.000000Z'], [ids(3), '2026-06-02T08:00:00.000000Z'],
        [ids(5), '2026-06-02T07:59:59.999999Z'],
      ]
      for (const [id, createdAt] of [...rows].reverse()) await insert(patientId, png(), createdAt, id)
      await insert(`${TEST_PREFIX}other`, png(), '2026-06-02T08:00:00.000000Z')
      for (const limit of [1, 2, 3, 7, 8]) {
        const seen: string[] = []
        let after: ListPosition | null = null
        do {
          const page = await repository().listByPatient(patientId, limit, after)
          seen.push(...page.images.map((image) => image.id))
          after = page.next
        } while (after !== null)
        assert.deepEqual(seen, rows.map(([id]) => id), `limit ${limit}`)
      }
      const first = await repository().listByPatient(patientId, 3, null)
      assert.deepEqual(first.next, { createdAt: '2026-06-02T08:00:00.000001Z', id: ids(4) })
      assert.equal(first.images[0]?.size, png().length)
      assert.deepEqual(Object.keys(first.images[0] ?? {}).sort(),
        ['contentType', 'createdAt', 'createdBy', 'id', 'originalId', 'patientId', 'size'])
      assert.deepEqual(await repository().listByPatient(`${TEST_PREFIX}nobody`, 10, null), { images: [], next: null })
    })

    test('a page is read from images_patient_created_idx in order (no sort, no table scan)', async () => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL enable_seqscan = off')
        for (const [sql, params] of [
          [`EXPLAIN SELECT id, octet_length(data) AS size, created_at FROM images WHERE patient_id = $1 ORDER BY created_at DESC, id ASC LIMIT $2`, ['x', 51]],
          [`EXPLAIN SELECT id, octet_length(data) AS size, created_at FROM images WHERE patient_id = $1 AND (created_at < $3::timestamptz
             OR (created_at = $3::timestamptz AND id > $4::uuid)) ORDER BY created_at DESC, id ASC LIMIT $2`,
          ['x', 51, '2026-06-02T08:00:00.000000Z', randomUUID()]],
        ] as const) {
          const plan = (await client.query<{ 'QUERY PLAN': string }>(sql, [...params])).rows.map((row) => row['QUERY PLAN']).join('\n')
          assert.match(plan, /Index (Only )?Scan using images_patient_created_idx/, plan)
          assert.doesNotMatch(plan, /Sort/, plan)
        }
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    })

    test('metadata and chunks: exact bytes from any offset, null for an unknown image', async () => {
      const file = largePng(3 * 1024 * 1024 + 123)
      const id = await insert(`${TEST_PREFIX}chunks`, file)
      const metadata = await repository().findMetadata(id)
      assert.equal(metadata?.size, file.length)
      assert.equal(metadata?.patientId, `${TEST_PREFIX}chunks`)
      assert.ok((await repository().readChunk(id, 0, 10))?.equals(file.subarray(0, 10)))
      assert.ok((await repository().readChunk(id, 1_048_576, 1_048_576))?.equals(file.subarray(1_048_576, 2_097_152)))
      assert.ok((await repository().readChunk(id, file.length - 5, 100))?.equals(file.subarray(file.length - 5)))
      assert.equal(await repository().findMetadata(randomUUID()), null)
      assert.equal(await repository().readChunk(randomUUID(), 0, 10), null)
    })

    test('through the app: list and download from PostgreSQL, a 9 MiB image byte for byte in 1 MiB chunks', async () => {
      const patientId = `${TEST_PREFIX}download`
      const file = largePng(9 * 1024 * 1024)
      const id = await insert(patientId, file)
      const { app } = await testApp({ images: repository(), newId: undefined })
      const doctor = await keycloakToken('DOCTOR')
      const own = await keycloakToken('PATIENT', { fhirPatientId: patientId })
      const other = await keycloakToken('PATIENT', { fhirPatientId: `${TEST_PREFIX}someone-else` })
      const list = await app.inject({ url: `/api/images?patientId=${patientId}`, headers: { authorization: `Bearer ${own}` } })
      assert.equal(list.statusCode, 200)
      assert.deepEqual(list.json<{ images: { id: string }[] }>().images.map((image) => image.id), [id])
      const bytes = await app.inject({ url: `/api/images/${id}`, headers: { authorization: `Bearer ${doctor}` } })
      assert.equal(bytes.statusCode, 200)
      assert.equal(bytes.headers['content-length'], String(file.length))
      assert.equal(sha256(bytes.rawPayload), sha256(file))
      const denied = await app.inject({ url: `/api/images/${id}`, headers: { authorization: `Bearer ${other}` } })
      assert.equal(denied.statusCode, 403)
      await app.close()
    })
  })

  describe('annotated copies (NIT-348)', () => {
    const repository = () => new PgImageRepository(pool)
    const original = async (patientId: string, data: Buffer = jpeg(), contentType: 'image/png' | 'image/jpeg' = 'image/jpeg') =>
      repository().insert({ id: randomUUID(), patientId, originalId: null, contentType, data, createdBy: '102' })
    const fingerprint = async (id: string) => (await pool.query<{ f: string }>(
      `SELECT octet_length(data) || '|' || encode(sha256(data), 'hex') || '|' || patient_id || '|' || content_type || '|'
        || created_by || '|' || coalesce(original_id::text, '-') || '|' || created_at AS f FROM images WHERE id = $1`, [id])).rows[0]?.f

    test('one INSERT ... SELECT: new id and time, the original\'s patient, original_id, PNG, the DOCTOR; the original unchanged', async () => {
      const source = await original(`${TEST_PREFIX}annotate`)
      const before = await fingerprint(source.id)
      const file = png({ width: 40, height: 30 })
      const id = randomUUID()
      const result = await repository().insertAnnotation({ id, originalId: source.id, data: file, createdBy: '101' })
      assert.equal(result.kind, 'created')
      assert.ok('image' in result)
      assert.deepEqual([result.image.id, result.image.patientId, result.image.originalId, result.image.contentType, result.image.size,
        result.image.createdBy], [id, `${TEST_PREFIX}annotate`, source.id, 'image/png', file.length, '101'])
      assert.ok(result.image.createdAt.getTime() >= source.createdAt.getTime())
      const row = await stored(id)
      assert.ok(row?.data.equals(file))
      assert.deepEqual([row?.patient_id, row?.original_id, row?.content_type, row?.created_by],
        [`${TEST_PREFIX}annotate`, source.id, 'image/png', '101'])
      assert.equal(await fingerprint(source.id), before, 'the original row is byte for byte as before')
      const listed = await repository().listByPatient(`${TEST_PREFIX}annotate`, 10, null)
      assert.deepEqual(listed.images.map((image) => [image.id, image.originalId]), [[id, source.id], [source.id, null]])
    })

    test('missing original, a copy as original, an id taken by other content: nothing inserted', async () => {
      const source = await original(`${TEST_PREFIX}annotate-no`)
      const copyId = randomUUID()
      await repository().insertAnnotation({ id: copyId, originalId: source.id, data: png(), createdBy: '101' })
      const rows = (await rowsFor(`${TEST_PREFIX}annotate-no`)) ?? 0
      assert.deepEqual(await repository().insertAnnotation({ id: randomUUID(), originalId: randomUUID(), data: png(), createdBy: '101' }),
        { kind: 'original-missing' })
      assert.deepEqual(await repository().insertAnnotation({ id: randomUUID(), originalId: copyId, data: png(), createdBy: '101' }),
        { kind: 'original-annotated' })
      for (const other of [{ data: png({ width: 17 }) }, { createdBy: '999' }, { originalId: (await original(`${TEST_PREFIX}annotate-no`)).id }]) {
        assert.deepEqual(await repository().insertAnnotation({ id: copyId, originalId: source.id, data: png(), createdBy: '101', ...other }),
          { kind: 'id-taken' })
      }
      assert.equal(await rowsFor(`${TEST_PREFIX}annotate-no`), rows + 1, 'only the second original was added')
    })

    test('the same submission repeated, also at the same time: one row; the others are "replayed"', async () => {
      const source = await original(`${TEST_PREFIX}annotate-retry`)
      const id = randomUUID()
      const file = largePng(2 * 1024 * 1024)
      const results = await Promise.all(Array.from({ length: 6 },
        () => repository().insertAnnotation({ id, originalId: source.id, data: file, createdBy: '101' })))
      assert.deepEqual(results.map((r) => r.kind).sort(), ['created', 'replayed', 'replayed', 'replayed', 'replayed', 'replayed'])
      assert.equal(new Set(results.map((r) => ('image' in r ? r.image.id : '-'))).size, 1)
      assert.equal(await rowsFor(`${TEST_PREFIX}annotate-retry`), 2)
      assert.ok((await stored(id))?.data.equals(file))
    })

    test('separate submissions at the same time are separate copies', async () => {
      const source = await original(`${TEST_PREFIX}annotate-many`)
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
        repository().insertAnnotation({ id: randomUUID(), originalId: source.id, data: png({ width: 10 + i }), createdBy: '101' })))
      assert.deepEqual(results.map((r) => r.kind), ['created', 'created', 'created', 'created', 'created'])
      assert.equal(await rowsFor(`${TEST_PREFIX}annotate-many`), 6)
    })

    test('a database that cannot be reached: 503', async () => {
      const unreachable = createPool({ ...config().db, port: 1, connectionTimeoutMs: 1000 })
      await assert.rejects(new PgImageRepository(unreachable).insertAnnotation({ id: randomUUID(), originalId: randomUUID(), data: png(), createdBy: '101' }),
        (e) => e instanceof HttpError && e.status === 503)
      await unreachable.end()
    })

    describe('through the app, with Clinical over HTTP', () => {
      let clinical: FakeClinical
      before(async () => { clinical = await FakeClinical.start() })
      after(async () => { await clinical.stop() })

      async function annotateThrough(originalId: string, file: Buffer, options: { role?: string; key?: string; fields?: boolean } = {}) {
        const { app } = await testApp({
          images: new PgImageRepository(pool),
          patients: new ClinicalClient({ baseUrl: clinical.url, serviceName: 'images', jwtSecret: TEST_SECRET,
            connectTimeoutMs: 3000, responseTimeoutMs: 500 }),
          newId: undefined,
        })
        const form = uploadForm(file, options.fields ? 'someone-else' : undefined)
        const headers: Record<string, string> = { ...form.headers, authorization: `Bearer ${await keycloakToken(options.role ?? 'DOCTOR')}` }
        if (options.key) headers['idempotency-key'] = options.key
        const response = await app.inject({ method: 'POST', url: `/api/images/${originalId}/annotated`, payload: form.payload, headers })
        await app.close()
        return response
      }

      test('201 and retrieval: the copy is in PostgreSQL, listed and read back; the original\'s SHA-256 and length unchanged', async () => {
        const patientId = `${TEST_PREFIX}annotate-e2e`
        clinical.behaviour = { kind: 'directory', known: [patientId] }
        const source = await original(patientId)
        const before = await fingerprint(source.id)
        const file = png({ width: 64, height: 48 })
        const key = randomUUID()
        const response = await annotateThrough(source.id, file, { key })
        assert.equal(response.statusCode, 201, response.body)
        const body = response.json<{ id: string; patientId: string; originalId: string; createdBy: number }>()
        assert.deepEqual([body.patientId, body.originalId, body.createdBy], [patientId, source.id, 101])
        assert.equal(clinical.requests.at(-1)?.path, `/internal/patients/${patientId}/exists`)
        const again = await annotateThrough(source.id, file, { key })
        assert.equal(again.statusCode, 200)
        assert.equal(again.json<{ id: string }>().id, body.id)
        assert.equal(await rowsFor(patientId), 2)
        assert.equal(await fingerprint(source.id), before)
        const { app } = await testApp({ images: repository(), newId: undefined })
        const own = await keycloakToken('PATIENT', { fhirPatientId: patientId })
        const bytes = await app.inject({ url: `/api/images/${body.id}`, headers: { authorization: `Bearer ${own}` } })
        assert.equal(bytes.statusCode, 200)
        assert.equal(sha256(bytes.rawPayload), sha256(file))
        const list = await app.inject({ url: `/api/images?patientId=${patientId}&limit=1`, headers: { authorization: `Bearer ${own}` } })
        assert.deepEqual(list.json<{ images: { id: string }[] }>().images.map((image) => image.id), [body.id])
        await app.close()
      })

      test('failed checks write nothing: STAFF, a copy, a JPEG, a patientId field, unknown patient, Clinical down', async () => {
        const patientId = `${TEST_PREFIX}annotate-rejected`
        clinical.behaviour = { kind: 'directory', known: [patientId] }
        const source = await original(patientId)
        const copy = await annotateThrough(source.id, png())
        assert.equal(copy.statusCode, 201)
        const rows = await rowsFor(patientId)
        const before = await fingerprint(source.id)
        assert.equal((await annotateThrough(source.id, png(), { role: 'STAFF' })).statusCode, 403)
        assert.equal((await annotateThrough(copy.json<{ id: string }>().id, png())).statusCode, 409)
        assert.equal((await annotateThrough(source.id, jpeg())).statusCode, 400)
        assert.equal((await annotateThrough(source.id, png(), { fields: true })).statusCode, 400)
        assert.equal((await annotateThrough(randomUUID(), png())).statusCode, 404)
        clinical.behaviour = { kind: 'directory', known: [] }
        assert.equal((await annotateThrough(source.id, png())).statusCode, 404)
        clinical.behaviour = { kind: 'status', status: 500 }
        assert.equal((await annotateThrough(source.id, png())).statusCode, 502)
        clinical.behaviour = { kind: 'hang' }
        assert.equal((await annotateThrough(source.id, png())).statusCode, 503)
        assert.equal(await rowsFor(patientId), rows)
        assert.equal(await fingerprint(source.id), before)
      })
    })
  })

  describe('the whole upload: app + PostgreSQL + Clinical over HTTP', () => {
    let clinical: FakeClinical
    before(async () => { clinical = await FakeClinical.start() })
    after(async () => { await clinical.stop() })

    async function uploadThrough(patientId: string, file: Buffer, role = 'DOCTOR') {
      const { app } = await testApp({
        images: new PgImageRepository(pool),
        patients: new ClinicalClient({ baseUrl: clinical.url, serviceName: 'images', jwtSecret: TEST_SECRET,
          connectTimeoutMs: 3000, responseTimeoutMs: 500 }),
        newId: undefined,
      })
      const form = uploadForm(file, patientId)
      const response = await app.inject({ method: 'POST', url: '/api/images', payload: form.payload,
        headers: { ...form.headers, authorization: `Bearer ${await keycloakToken(role)}` } })
      await app.close()
      return response
    }

    test('201: the row holds the uploaded bytes, the patient and the creator', async () => {
      const patientId = `${TEST_PREFIX}e2e`
      clinical.behaviour = { kind: 'directory', known: [patientId] }
      const file = jpeg()
      const response = await uploadThrough(patientId, file, 'STAFF')
      assert.equal(response.statusCode, 201)
      const body = response.json<{ id: string; size: number; createdBy: number; createdAt: string }>()
      const row = await stored(body.id)
      assert.ok(row)
      assert.ok(row.data.equals(file))
      assert.deepEqual([row.patient_id, row.content_type, row.created_by, row.original_id], [patientId, 'image/jpeg', '102', null])
      assert.equal(body.size, file.length)
      assert.equal(body.createdBy, 102)
    })

    test('rejected uploads leave no row: unknown patient, Clinical down or slow, bad image, PATIENT', async () => {
      const patientId = `${TEST_PREFIX}rejected`
      clinical.behaviour = { kind: 'directory', known: [] }
      assert.equal((await uploadThrough(patientId, png())).statusCode, 404)
      clinical.behaviour = { kind: 'status', status: 500 }
      assert.equal((await uploadThrough(patientId, png())).statusCode, 502)
      clinical.behaviour = { kind: 'delay', ms: 2000, status: 204 }
      assert.equal((await uploadThrough(patientId, png())).statusCode, 503)
      clinical.behaviour = { kind: 'directory', known: [patientId] }
      assert.equal((await uploadThrough(patientId, Buffer.from('MZ not an image'))).statusCode, 400)
      assert.equal((await uploadThrough(patientId, png(), 'PATIENT')).statusCode, 403)
      assert.equal(await rowsFor(patientId), 0)
    })
  })
})
