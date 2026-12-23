import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

test('own record after approval: renew the token once, retry at most once (NIT-338, NIT-1020)', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const originalFetch = globalThis.fetch
  try {
    const { withRenewedRecordLink, isRecordNotLinked } = await server.ssrLoadModule('/src/features/journalaccess/recordLink.ts')
    const { getOwnPatientRecord } = await server.ssrLoadModule('/src/features/patientmanagement/patientService.ts')
    const { ApiError } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const record = { id: 'syn-1' }
    let calls: string[] = []
    const renew = async () => { calls.push('new token') }
    const notLinked = () => Response.json({ status: 404, code: 'RECORD_NOT_LINKED' }, { status: 404 })

    /** Answers each path from its own queue of responses and records the requests in order. */
    function serve(routes: Record<string, Array<() => Response>>): void {
      calls = []
      globalThis.fetch = async (url, init) => {
        const path = String(url)
        calls.push(`${init?.method} ${path}`)
        assert.equal(init?.credentials, 'omit')
        const next = routes[path]?.shift()
        if (!next) throw new Error(`unexpected ${path}`)
        return next()
      }
    }

    await context.test('a linked record loads with one request', async () => {
      serve({ '/api/patients/me': [() => Response.json(record)] })
      assert.deepEqual(await withRenewedRecordLink(getOwnPatientRecord, undefined, renew), record)
      assert.deepEqual(calls, ['GET /api/patients/me'])
    })

    await context.test('a token from before the approval: fetch a new one, then one retry succeeds', async () => {
      serve({
        '/api/patients/me': [notLinked, () => Response.json(record)],
        '/api/journal-access/me': [() => Response.json({ status: 'APPROVED' })],
      })
      assert.deepEqual(await withRenewedRecordLink(getOwnPatientRecord, undefined, renew), record)
      assert.deepEqual(calls, ['GET /api/patients/me', 'GET /api/journal-access/me', 'new token', 'GET /api/patients/me'])
    })

    await context.test('never more than one retry, even if the record is still not linked', async () => {
      serve({
        '/api/patients/me': [notLinked, notLinked],
        '/api/journal-access/me': [() => Response.json({ status: 'APPROVED' })],
      })
      await assert.rejects(withRenewedRecordLink(getOwnPatientRecord, undefined, renew), (error: unknown) => isRecordNotLinked(error))
      assert.deepEqual(calls, ['GET /api/patients/me', 'GET /api/journal-access/me', 'new token', 'GET /api/patients/me'])
    })

    for (const status of ['NONE', 'AWAITING_RECORD', 'PENDING', 'REJECTED']) {
      await context.test(`no retry while access is ${status}: the original error is kept`, async () => {
        serve({
          '/api/patients/me': [notLinked],
          '/api/journal-access/me': [() => Response.json({ status })],
        })
        await assert.rejects(withRenewedRecordLink(getOwnPatientRecord, undefined, renew), (error: unknown) => isRecordNotLinked(error))
        assert.deepEqual(calls, ['GET /api/patients/me', 'GET /api/journal-access/me'])
      })
    }

    await context.test('an unknown status keeps the original error and does not retry', async () => {
      serve({
        '/api/patients/me': [notLinked],
        '/api/journal-access/me': [() => new Response(null, { status: 503 })],
      })
      await assert.rejects(withRenewedRecordLink(getOwnPatientRecord, undefined, renew), (error: unknown) => isRecordNotLinked(error))
      assert.deepEqual(calls, ['GET /api/patients/me', 'GET /api/journal-access/me'])
    })

    for (const [status, code] of [[404, 'RECORD_NOT_FOUND'], [403, undefined], [401, undefined], [503, undefined]] as const) {
      await context.test(`other failures (${status} ${code ?? ''}) are returned without renewing`, async () => {
        serve({ '/api/patients/me': [() => Response.json({ code }, { status })] })
        await assert.rejects(withRenewedRecordLink(getOwnPatientRecord, undefined, renew), (error: unknown) =>
          error instanceof ApiError && error.status === status)
        assert.deepEqual(calls, ['GET /api/patients/me'])
      })
    }

    await context.test('the abort signal reaches every request', async () => {
      const controller = new AbortController()
      const signals: (AbortSignal | null | undefined)[] = []
      const answers = [notLinked(), Response.json({ status: 'APPROVED' }), Response.json(record)]
      globalThis.fetch = async (_url, init) => { signals.push(init?.signal); return answers.shift() as Response }
      await withRenewedRecordLink(getOwnPatientRecord, { signal: controller.signal }, renew)
      assert.deepEqual(signals, [controller.signal, controller.signal, controller.signal])
    })
  } finally {
    globalThis.fetch = originalFetch
    await server.close()
  }
})
