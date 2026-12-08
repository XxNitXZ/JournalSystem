import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

// US-04.03 (NIT-347, NIT-349): the annotation editor's model, drawing, export, save flow, API call and role checks.
// What is tested here: the logic and the drawing COMMANDS (with a recording 2D context). Real pointer input, real
// canvas pixels and the PNG a browser exports are tested in a real browser: tests/browser/image-editor.browser.mjs.
test('image editor: model, drawing, export, saving and gallery integration', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const original = globalThis.fetch
  try {
    const model = await server.ssrLoadModule('/src/features/images/editor/annotationModel.ts')
    const renderer = await server.ssrLoadModule('/src/features/images/editor/annotationRenderer.ts')
    const saving = await server.ssrLoadModule('/src/features/images/editor/annotationSave.ts')
    const form = await server.ssrLoadModule('/src/features/images/imageForm.ts')
    const api = await server.ssrLoadModule('/src/features/images/imageService.ts')
    const { ApiError } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const render = await server.ssrLoadModule('/tests/image-editor-render.tsx')

    type Point = { x: number; y: number }
    const image = (id: string, overrides: Record<string, unknown> = {}) => ({
      id, patientId: 'syn-p1', originalId: null, contentType: 'image/png', size: 48_213, createdBy: 101,
      createdAt: '2026-06-01T10:00:00.000Z', ...overrides,
    })
    const IMAGE = { width: 4000, height: 3000 }
    const stroke = (points: Point[], color = '#e53935', width = 8) => ({ color, width, points })
    const text = (value: string, x = 100, y = 200) => ({ x, y, size: 48, color: '#1e88e5', text: value })

    /** Records every call and property set of a 2D context, like a canvas would receive them. */
    function recorder() {
      const calls: unknown[][] = []
      const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]) }
      const surface: Record<string, unknown> = { calls }
      for (const name of ['save', 'restore', 'setTransform', 'clearRect', 'drawImage', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'arc',
        'fill', 'fillText', 'strokeText', 'strokeRect', 'setLineDash']) surface[name] = record(name)
      surface.measureText = (value: string) => ({ width: value.length * 10 })
      return new Proxy(surface, {
        set(target, property, value) { calls.push([`set ${String(property)}`, value]); target[property as string] = value; return true },
      }) as Record<string, unknown> & { calls: unknown[][] }
    }
    const named = (calls: unknown[][], name: string) => calls.filter((call) => call[0] === name)

    await context.test('model: strokes and texts are added, moved and undone; each change is one undo step', () => {
      let state = model.emptyEditor
      assert.equal(model.hasChanges(state), false)
      assert.equal(model.canUndo(state), false)
      state = model.addStroke(state, stroke([{ x: 1, y: 2 }, { x: 30, y: 40 }])).state
      const added = model.addText(state, text('  Syntetisk  markering\n '))
      state = added.state
      assert.equal(added.id, 2)
      assert.deepEqual(state.annotations.map((a: { kind: string }) => a.kind), ['stroke', 'text'])
      assert.equal(state.annotations[1].text, 'Syntetisk  markering')
      const moved = model.moveText(state, 2, { x: 500, y: 600 }, IMAGE)
      assert.deepEqual([moved.annotations[1].x, moved.annotations[1].y], [500, 600])
      assert.equal(state.annotations[1].x, 100, 'the earlier version is unchanged (immutable)')
      assert.deepEqual(model.moveText(moved, 2, { x: -50, y: 99_999 }, IMAGE).annotations[1], { ...moved.annotations[1], x: 0, y: 2999 },
        'kept inside the image')
      assert.equal(model.moveText(moved, 99, { x: 1, y: 1 }, IMAGE), moved, 'unknown id: nothing changes')
      let back = model.undo(moved)
      assert.equal(back.annotations[1].x, 100, 'undo the move')
      back = model.undo(back)
      assert.deepEqual(back.annotations.map((a: { kind: string }) => a.kind), ['stroke'], 'undo the text')
      back = model.undo(back)
      assert.equal(model.hasChanges(back), false, 'undo the stroke: nothing to save')
      assert.equal(model.undo(back), back, 'nothing more to undo')
      assert.ok(back.revision > moved.revision, 'every change, also an undo, is a new revision')
    })

    await context.test('model: blank text and empty strokes add nothing; text is one line, at most 200 characters', () => {
      const state = model.emptyEditor
      assert.equal(model.addText(state, text(' \n\t ')).state, state)
      assert.equal(model.addStroke(state, stroke([])).state, state)
      const long = model.addText(state, text('å'.repeat(300))).state
      assert.equal(Array.from(long.annotations[0].text).length, model.MAX_TEXT_LENGTH)
      assert.equal(model.cleanText('a\u0000b\u001bc'), 'a b c')
    })

    await context.test('model: history, annotation and point counts are bounded', () => {
      let state = model.emptyEditor
      for (let i = 0; i < model.MAX_UNDO + 20; i++) state = model.addStroke(state, stroke([{ x: i, y: i }])).state
      assert.equal(state.undoStack.length, model.MAX_UNDO)
      let full = { ...model.emptyEditor, annotations: Array.from({ length: model.MAX_ANNOTATIONS }, (_, i) => ({ kind: 'stroke', id: i, ...stroke([{ x: 1, y: 1 }]) })) }
      const refused = model.addText(full, text('more'))
      assert.equal(refused.state, full)
      assert.match(refused.refused, /At most 500 annotations/)
      full = { ...model.emptyEditor, annotations: [{ kind: 'stroke', id: 1, ...stroke(Array.from({ length: model.MAX_TOTAL_POINTS }, (_, i) => ({ x: i, y: 0 }))) }] }
      assert.match(model.addStroke(full, stroke([{ x: 1, y: 1 }])).refused, /too detailed/)
      let points: Point[] = []
      for (let i = 0; i < model.MAX_POINTS_PER_STROKE + 50; i++) points = model.appendPoint(points, { x: i, y: 0 }, 0.5)
      assert.equal(points.length, model.MAX_POINTS_PER_STROKE, 'a stroke ends at its point limit')
      const near = model.appendPoint([{ x: 10, y: 10 }], { x: 10.2, y: 10.2 }, 1)
      assert.equal(near.length, 1, 'a point too close to the last one is skipped')
    })

    await context.test('coordinates: screen position to image pixels at any display size, clamped to the image', () => {
      for (const rect of [{ left: 0, top: 0, width: 800, height: 600 }, { left: 37, top: 112, width: 400, height: 300 }, { left: 5, top: 5, width: 4000, height: 3000 }]) {
        const center = model.toImagePoint(rect.left + rect.width / 2, rect.top + rect.height / 2, rect, IMAGE)
        assert.deepEqual(center, { x: 2000, y: 1500 }, JSON.stringify(rect))
        const corner = model.toImagePoint(rect.left + rect.width, rect.top + rect.height, rect, IMAGE)
        assert.deepEqual(corner, { x: 4000, y: 3000 })
        assert.deepEqual(model.toImagePoint(rect.left - 50, rect.top + rect.height + 50, rect, IMAGE), { x: 0, y: 3000 }, 'outside: clamped')
      }
      assert.equal(model.imagePixelsPerCssPixel({ left: 0, top: 0, width: 800, height: 600 }, IMAGE), 5)
    })

    await context.test('responsive size: aspect ratio kept, at most 4x enlarged, backing store sharp but bounded', () => {
      assert.deepEqual(model.displaySize(IMAGE, { width: 800, height: 900 }), { width: 800, height: 600 })
      assert.deepEqual(model.displaySize(IMAGE, { width: 2000, height: 300 }), { width: 400, height: 300 })
      assert.deepEqual(model.displaySize({ width: 16, height: 8 }, { width: 1000, height: 1000 }), { width: 64, height: 32 })
      assert.deepEqual(model.backingSize({ width: 800, height: 600 }, 2, IMAGE), { width: 1600, height: 1200 }, 'devicePixelRatio 2')
      assert.deepEqual(model.backingSize({ width: 800, height: 600 }, 1, IMAGE), { width: 800, height: 600 })
      assert.deepEqual(model.backingSize({ width: 800, height: 600 }, Number.NaN, IMAGE), { width: 800, height: 600 }, 'invalid ratio: 1')
      const huge = model.backingSize({ width: 6000, height: 4000 }, 3, { width: 30000, height: 20000 })
      assert.ok(huge.width * huge.height <= model.MAX_DISPLAY_PIXELS * 1.001)
      assert.ok(Math.abs(huge.width / huge.height - 1.5) < 0.01, 'still 3:2')
    })

    await context.test('text hit test: the topmost text under the point, with some tolerance', () => {
      const measure = (item: { text: string; size: number }) => item.text.length * item.size * 0.5
      let state = model.addText(model.emptyEditor, text('First', 100, 100)).state
      state = model.addText(state, text('Second', 110, 110)).state
      assert.equal(model.hitText(state.annotations, { x: 120, y: 120 }, measure)?.text, 'Second', 'topmost wins')
      assert.equal(model.hitText(state.annotations, { x: 101, y: 101 }, measure)?.text, 'First')
      assert.equal(model.hitText(state.annotations, { x: 5, y: 5 }, measure), null)
      assert.equal(model.hitText(state.annotations, { x: 95, y: 95 }, measure, 10)?.text, 'First', 'slop')
    })

    await context.test('drawing: strokes, dots and texts become the right canvas commands in image pixels', () => {
      const surface = recorder()
      renderer.drawStroke(surface, stroke([{ x: 10, y: 20 }, { x: 30, y: 40 }, { x: 50, y: 60 }], '#43a047', 12))
      assert.deepEqual(named(surface.calls, 'moveTo'), [['moveTo', 10, 20]])
      assert.deepEqual(named(surface.calls, 'lineTo'), [['lineTo', 30, 40], ['lineTo', 50, 60]])
      assert.ok(surface.calls.some((c) => c[0] === 'set strokeStyle' && c[1] === '#43a047'))
      assert.ok(surface.calls.some((c) => c[0] === 'set lineWidth' && c[1] === 12))
      assert.ok(surface.calls.some((c) => c[0] === 'set lineCap' && c[1] === 'round'))
      const dot = recorder()
      renderer.drawStroke(dot, stroke([{ x: 5, y: 6 }], '#000000', 10))
      assert.deepEqual(named(dot.calls, 'arc'), [['arc', 5, 6, 5, 0, Math.PI * 2]], 'a tap is a round dot as wide as the line')
      const tail = recorder()
      renderer.drawStroke(tail, stroke([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }]), 2)
      // A stroke in progress: 3 points were drawn (indexes 0-2), point 3 is new: only the segment 2 -> 3 is drawn.
      assert.deepEqual(named(tail.calls, 'moveTo'), [['moveTo', 2, 2]], 'extended from its last drawn point')
      assert.deepEqual(named(tail.calls, 'lineTo'), [['lineTo', 3, 3]])
      const label = recorder()
      renderer.drawText(label, { kind: 'text', id: 1, ...text('Höger lunga', 7, 8) })
      assert.deepEqual(named(label.calls, 'fillText'), [['fillText', 'Höger lunga', 7, 8]])
      assert.deepEqual(named(label.calls, 'strokeText'), [['strokeText', 'Höger lunga', 7, 8]], 'a contrasting outline')
      assert.ok(label.calls.some((c) => c[0] === 'set font' && String(c[1]).startsWith('600 48px')))
      assert.equal(renderer.outlineFor('#ffffff'), '#000000')
      assert.equal(renderer.outlineFor('#e53935'), '#ffffff')
    })

    await context.test('display: image first, then annotations scaled to the backing store; selected text framed', () => {
      const surface = recorder()
      const annotations = model.addText(model.addStroke(model.emptyEditor, stroke([{ x: 0, y: 0 }, { x: 4000, y: 3000 }])).state, text('A')).state.annotations
      const base = { name: 'base' }
      renderer.renderScene(surface, base, { width: 1600, height: 1200 }, IMAGE, annotations, 2)
      const order = surface.calls.map((c) => c[0])
      assert.ok(order.indexOf('drawImage') < order.indexOf('moveTo'), 'the image is drawn below the annotations')
      assert.deepEqual(named(surface.calls, 'drawImage'), [['drawImage', base, 0, 0, 1600, 1200]])
      assert.deepEqual(named(surface.calls, 'setTransform').at(-1), ['setTransform', 0.4, 0, 0, 0.4, 0, 0], '1600 / 4000')
      assert.equal(named(surface.calls, 'strokeRect').length, 1, 'a frame around the selected text')
      const plain = recorder()
      renderer.renderScene(plain, base, { width: 1600, height: 1200 }, IMAGE, annotations, null)
      assert.equal(named(plain.calls, 'strokeRect').length, 0)
      assert.deepEqual(renderer.withTextAt(annotations, 2, { x: 9, y: 9 })[1], { ...annotations[1], x: 9, y: 9 })
    })

    // A fake browser canvas for the export: records the size asked for and returns a PNG blob of a chosen size.
    function canvases(pngBytes: number | null, createOk = true) {
      const created: { width: number; height: number; surface: ReturnType<typeof recorder>; released: boolean }[] = []
      return {
        created,
        create(size: { width: number; height: number }) {
          if (!createOk) return null
          const entry = { ...size, surface: recorder(), released: false }
          created.push(entry)
          return { canvas: entry, surface: entry.surface }
        },
        toPng: async () => (pngBytes === null ? null : new Blob([new Uint8Array(pngBytes)], { type: 'image/png' })),
        release(canvas: { released: boolean }) { canvas.released = true },
      }
    }

    await context.test('export: the original resolution, image then annotations, the canvas released afterwards', async () => {
      const fake = canvases(1234)
      const annotations = model.addStroke(model.emptyEditor, stroke([{ x: 100, y: 100 }, { x: 200, y: 100 }])).state.annotations
      const source = { name: 'bitmap' }
      const png = await renderer.exportAnnotatedPng(source, IMAGE, annotations, 1, fake)
      assert.equal(png.size, 1234)
      assert.equal(png.type, 'image/png')
      assert.deepEqual([fake.created[0].width, fake.created[0].height], [4000, 3000], 'full resolution')
      assert.deepEqual(named(fake.created[0].surface.calls, 'drawImage'), [['drawImage', source, 0, 0, 4000, 3000]])
      assert.deepEqual(named(fake.created[0].surface.calls, 'setTransform').at(-1), ['setTransform', 1, 0, 0, 1, 0, 0])
      assert.deepEqual(named(fake.created[0].surface.calls, 'lineTo'), [['lineTo', 200, 100]])
      assert.equal(fake.created[0].released, true)
    })

    await context.test('export at a lower resolution: aspect ratio kept, annotations scaled with the image', async () => {
      const fake = canvases(10)
      const annotations = model.addStroke(model.emptyEditor, stroke([{ x: 100, y: 100 }, { x: 200, y: 100 }])).state.annotations
      await renderer.exportAnnotatedPng({}, IMAGE, annotations, 0.5, fake)
      assert.deepEqual([fake.created[0].width, fake.created[0].height], [2000, 1500])
      assert.deepEqual(named(fake.created[0].surface.calls, 'setTransform').at(-1), ['setTransform', 0.5, 0, 0, 0.5, 0, 0])
      assert.deepEqual(model.scaledSize({ width: 333, height: 101 }, 0.37), { width: 123, height: 37 })
    })

    await context.test('export failures: no canvas, no PNG, beyond MediCore\'s limits; the canvas is still released', async () => {
      await assert.rejects(renderer.exportAnnotatedPng({}, IMAGE, [], 1, canvases(10, false)), (e: { reason: string }) => e.reason === 'canvas')
      const failing = canvases(null)
      await assert.rejects(renderer.exportAnnotatedPng({}, IMAGE, [], 1, failing), (e: { reason: string }) => e.reason === 'encode')
      assert.equal(failing.created[0].released, true)
      await assert.rejects(renderer.exportAnnotatedPng({}, { width: 30_001, height: 10 }, [], 1, canvases(10)), (e: { reason: string }) => e.reason === 'limits')
      assert.equal(model.largestExportableFactor({ width: 10_000, height: 10_000 }), 0.7)
    })

    await context.test('a lower resolution is only proposed, never chosen silently: below 10 MiB, aspect ratio kept', () => {
      const proposal = model.proposeReduction(IMAGE, 1, 25 * 1024 * 1024)
      assert.ok(proposal.factor < 1 && proposal.factor <= 0.9)
      assert.deepEqual([proposal.width, proposal.height], [Math.round(4000 * proposal.factor), Math.round(3000 * proposal.factor)])
      assert.ok(25 * 1024 * 1024 * proposal.factor ** 2 < model.MAX_EXPORT_BYTES, 'estimated to fit')
      const slightly = model.proposeReduction(IMAGE, 1, model.MAX_EXPORT_BYTES + 1)
      assert.equal(slightly.factor, 0.9, 'always clearly smaller')
      assert.equal(model.proposeReduction(IMAGE, 0.01, 50 * 1024 * 1024), null, 'not below 1 %')
    })

    // ---------------------------------------------------------------- the save flow

    function saverWith(options: { sizes?: number[]; upload?: (png: Blob, key: string) => Promise<unknown>; exportError?: unknown } = {}) {
      const exports: number[] = []
      const uploads: { png: Blob; key: string }[] = []
      let keys = 0
      const sizes = [...(options.sizes ?? [5000])]
      const saver = new saving.AnnotationSaver(IMAGE, {
        exportPng: async (_annotations: unknown, factor: number) => {
          exports.push(factor)
          if (options.exportError) throw options.exportError
          return new Blob([new Uint8Array(sizes.shift() ?? 5000)], { type: 'image/png' })
        },
        upload: async (png: Blob, key: string) => {
          uploads.push({ png, key })
          return options.upload ? options.upload(png, key) : image('copy-1', { originalId: 'orig' })
        },
        newKey: () => `key-${++keys}`,
      })
      return { saver, exports, uploads }
    }
    const signal = () => new AbortController().signal

    await context.test('save: export at the original resolution and upload once with an Idempotency-Key', async () => {
      const { saver, exports, uploads } = saverWith()
      const outcome = await saver.save([], 3, 1, signal())
      assert.equal(outcome.kind, 'saved')
      assert.equal(outcome.image.originalId, 'orig')
      assert.deepEqual(exports, [1])
      assert.deepEqual(uploads.map((u) => [u.key, u.png.size]), [['key-1', 5000]])
    })

    await context.test('save guard: a second Save while one runs does nothing', async () => {
      let release = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const { saver, uploads } = saverWith({ upload: async () => { await gate; return image('c') } })
      const first = saver.save([], 1, 1, signal())
      assert.equal(saver.busy, true)
      assert.deepEqual(await saver.save([], 1, 1, signal()), { kind: 'ignored' })
      release()
      assert.equal((await first).kind, 'saved')
      assert.equal(uploads.length, 1)
      assert.equal(saver.busy, false)
    })

    await context.test('save larger than 10 MiB: nothing uploaded, a reduction proposed; confirmed, it is checked again', async () => {
      const { saver, exports, uploads } = saverWith({ sizes: [12 * 1024 * 1024, 11 * 1024 * 1024, 4 * 1024 * 1024] })
      const tooLarge = await saver.save([], 1, 1, signal())
      assert.equal(tooLarge.kind, 'needs-reduction')
      assert.equal(tooLarge.reason, 'bytes')
      assert.equal(tooLarge.bytes, 12 * 1024 * 1024)
      assert.deepEqual(tooLarge.tried, IMAGE)
      assert.equal(uploads.length, 0, 'never uploaded, never reduced silently')
      const stillLarge = await saver.save([], 1, tooLarge.reduction.factor, signal())
      assert.equal(stillLarge.kind, 'needs-reduction', 'the final PNG is checked before it is sent')
      assert.ok(stillLarge.reduction.factor < tooLarge.reduction.factor)
      const saved = await saver.save([], 1, stillLarge.reduction.factor, signal())
      assert.equal(saved.kind, 'saved')
      assert.deepEqual(exports, [1, tooLarge.reduction.factor, stillLarge.reduction.factor])
      assert.equal(uploads.length, 1)
      assert.equal(uploads[0].png.size, 4 * 1024 * 1024)
    })

    await context.test('save: the browser cannot create the canvas: a smaller size is proposed, nothing uploaded', async () => {
      const { ExportError } = renderer
      const { saver, uploads } = saverWith({ exportError: new ExportError('canvas', IMAGE) })
      const outcome = await saver.save([], 1, 1, signal())
      assert.equal(outcome.kind, 'needs-reduction')
      assert.equal(outcome.reason, 'canvas')
      assert.deepEqual([outcome.reduction.factor, outcome.reduction.width, outcome.reduction.height], [0.7, 2800, 2100])
      assert.equal(uploads.length, 0)
      const encode = await saverWith({ exportError: new ExportError('encode', IMAGE) }).saver.save([], 1, 1, signal())
      assert.equal(encode.kind, 'failed')
    })

    await context.test('save retry: an unknown outcome resends the same PNG with the same key; a change is a new submission', async () => {
      let fail = true
      const { saver, exports, uploads } = saverWith({
        sizes: [100, 200],
        upload: async () => { if (fail) throw new TypeError('Failed to fetch'); return image('c') },
      })
      const failed = await saver.save([], 7, 1, signal())
      assert.equal(failed.kind, 'failed')
      assert.equal(failed.canRetry, true)
      assert.match(failed.message, /never stored twice/)
      fail = false
      assert.equal((await saver.save([], 7, 1, signal())).kind, 'saved')
      assert.deepEqual(uploads.map((u) => [u.key, u.png.size]), [['key-1', 100], ['key-1', 100]], 'same key, same bytes')
      assert.deepEqual(exports, [1], 'not exported again')
      await saver.save([], 8, 1, signal())
      assert.deepEqual(uploads.at(-1) && [uploads.at(-1)!.key, uploads.at(-1)!.png.size], ['key-2', 200], 'a new revision: a new submission')
    })

    await context.test('save rejected by MediCore: a fixed message; a definite rejection is not resent as the same submission', async () => {
      const error = (status: number, code?: string) => new ApiError(status, '', '/api/images/x/annotated', code)
      const cases: [unknown, RegExp, boolean][] = [
        [error(409, 'IMAGE_ALREADY_ANNOTATED'), /already an annotated copy/, false],
        [error(404, 'IMAGE_NOT_FOUND'), /no longer exists/, false],
        [error(404, 'PATIENT_NOT_FOUND'), /no longer registered/, false],
        [error(413, 'FILE_TOO_LARGE'), /larger than 10 MB/, false],
        [error(409, 'IDEMPOTENCY_KEY_REUSED'), /Check the gallery/, false],
        [error(403), /Only doctors/, false],
        [error(401), /session has expired/, false],
        [error(503, 'UPLOADS_BUSY'), /Try again in a moment/, true],
        [error(503), /did not confirm/, true],
        [error(502), /did not confirm/, true],
      ]
      for (const [failure, message, retry] of cases) {
        const { saver, uploads } = saverWith({ upload: async () => { throw failure } })
        const outcome = await saver.save([], 1, 1, signal())
        assert.equal(outcome.kind, 'failed')
        assert.match(outcome.message, message)
        assert.equal(outcome.canRetry, retry, String(message))
        await saver.save([], 1, 1, signal())
        assert.equal(uploads[1].key === uploads[0].key, retry, `same key on retry only when the outcome is unknown: ${message}`)
      }
    })

    await context.test('save after the editor closed: ignored', async () => {
      const controller = new AbortController()
      const { saver } = saverWith({ upload: async () => { controller.abort(); throw new DOMException('aborted', 'AbortError') } })
      assert.deepEqual(await saver.save([], 1, 1, controller.signal), { kind: 'ignored' })
    })

    await context.test('Idempotency-Key: random version 4 UUIDs', () => {
      const keys = new Set(Array.from({ length: 50 }, () => model.newSubmissionKey()))
      assert.equal(keys.size, 50)
      for (const key of keys) assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      assert.equal(model.newSubmissionKey((bytes: Uint8Array) => bytes.fill(0)), '00000000-0000-4000-8000-000000000000')
    })

    await context.test('API: POST /api/images/{id}/annotated with only the file and the Idempotency-Key; bytes read with the session', async () => {
      const calls: { url: string; init: RequestInit }[] = []
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        if (init.method === 'GET') return new Response(new Uint8Array([137, 80]), { status: 200, headers: { 'Content-Type': 'image/png' } })
        return new Response(JSON.stringify(image('copy', { originalId: 'orig-1' })), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch
      const png = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
      const saved = await api.saveAnnotatedImage('orig-1', png, 'key-abc')
      assert.equal(saved.originalId, 'orig-1')
      const post = calls[0]
      assert.equal(post.url, '/api/images/orig-1/annotated')
      assert.equal(post.init.method, 'POST')
      assert.equal(post.init.credentials, 'include')
      assert.equal((post.init.headers as Record<string, string>)['Idempotency-Key'], 'key-abc')
      assert.equal((post.init.headers as Record<string, string>)['Content-Type'], undefined, 'the browser sets the multipart boundary')
      const body = post.init.body as FormData
      assert.deepEqual([...body.keys()], ['file'], 'no patientId: MediCore takes the patient from the original')
      assert.equal((body.get('file') as File).name, 'annotated.png')
      const bytes = await api.fetchImageBytes('orig-1')
      assert.equal(bytes.size, 2)
      assert.equal(calls[1].url, '/api/images/orig-1')
      assert.equal(calls[1].init.credentials, 'include')
      globalThis.fetch = (async () => new Response(JSON.stringify({ status: 409, code: 'IMAGE_ALREADY_ANNOTATED' }), { status: 409 })) as typeof fetch
      await assert.rejects(api.saveAnnotatedImage('copy', png, 'k'), (e: { status: number; code: string }) => e.status === 409 && e.code === 'IMAGE_ALREADY_ANNOTATED')
      globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch
      await assert.rejects(api.fetchImageBytes('gone'), (e: { status: number }) => e.status === 404)
    })

    await context.test('roles: only a DOCTOR annotates, only originals; load errors are fixed messages', () => {
      assert.equal(form.canAnnotateImages('DOCTOR'), true)
      for (const role of ['STAFF', 'PATIENT', undefined, null]) assert.equal(form.canAnnotateImages(role), false)
      assert.equal(form.canBeAnnotated(image('a')), true)
      assert.equal(form.canBeAnnotated(image('b', { originalId: 'a' })), false)
      assert.match(form.imageAlt(image('b', { originalId: 'a' })), /^Annotated copy \(PNG\) saved \d{4}-/)
      const error = (status: number) => new ApiError(status, '', '/api/images/x')
      assert.match(form.imageEditorLoadError(error(403)), /permission/)
      assert.match(form.imageEditorLoadError(error(404)), /no longer exists/)
      assert.match(form.imageEditorLoadError(Object.assign(new Error('x'), { name: 'ImageDecodeError' })), /could not be opened for editing/)
      assert.match(form.imageEditorLoadError(new TypeError('Failed to fetch')), /could not be loaded/)
    })

    await context.test('gallery: annotated copies have a badge; the Annotate action only for a DOCTOR and an original', () => {
      const loaded = { status: 'loaded', images: [image('copy', { originalId: 'orig' }), image('orig')], nextCursor: null }
      const gallery = render.renderGallery(loaded)
      assert.equal((gallery.match(/>Annotated</g) ?? []).length, 1, 'one badge, on the copy')
      assert.match(gallery, /aria-label="View Annotated copy \(PNG\) saved/)
      assert.match(gallery, /data-image-id="orig"/)
      assert.match(render.renderPreview(image('orig'), true), />\s*Annotate<\/button>/)
      assert.doesNotMatch(render.renderPreview(image('orig'), false), /Annotate/, 'STAFF and PATIENT: no Annotate')
      const copy = render.renderPreview(image('copy', { originalId: 'orig' }), false)
      assert.match(copy, /Annotated/)
      assert.match(copy, /the original image is unchanged/)
      for (const options of [{ uploadFor: 'syn-p1', annotate: true }, { uploadFor: 'syn-p1', annotate: false }, {}]) {
        const section = render.renderSection(loaded, options)
        assert.doesNotMatch(section, /Annotate image/, 'the editor opens only from the preview')
        assert.equal(section.includes('Upload Image'), Boolean(options.uploadFor), 'STAFF keeps the upload')
      }
    })

    await context.test('editor view: named colors, line width, text size, undo, cancel; loading, saving and errors', () => {
      const doc = image('orig')
      const loading = render.renderEditor(doc)
      assert.match(loading, /<dialog[^>]*class="image-editor"[^>]*data-state="loading"/)
      assert.match(loading, /Loading the image/)
      assert.match(loading, /role="toolbar" aria-label="Annotation tools"/)
      for (const name of ['Red', 'Yellow', 'Green', 'Blue', 'Black', 'White']) assert.match(loading, new RegExp(`type="radio"[^>]*/>.*?${name}`))
      assert.match(loading, /<legend>Color<\/legend>/)
      assert.match(loading, /Line width<select/)
      assert.match(loading, /Text size<select/)
      assert.match(loading, /aria-keyshortcuts="Control\+Z"[^>]*>.*Undo/)
      assert.match(loading, /<button type="button" class="btn btn--secondary">Cancel<\/button>/)
      assert.match(loading, /original image is not changed/)
      const ready = { status: 'ready', source: {}, size: { width: 400, height: 300 } }
      const fresh = render.renderEditor(doc, { load: ready })
      assert.match(fresh, /data-state="ready"/)
      assert.match(fresh, /<canvas[^>]*tabindex="0"[^>]*role="img"/)
      assert.match(fresh, /disabled="">Save annotated copy</, 'nothing to save yet')
      const drawn = model.addStroke(model.emptyEditor, stroke([{ x: 1, y: 1 }, { x: 9, y: 9 }])).state
      const withChanges = render.renderEditor(doc, { load: ready, editor: drawn })
      assert.match(withChanges, /class="btn btn--primary">Save annotated copy</)
      assert.doesNotMatch(withChanges, /aria-keyshortcuts="Control\+Z" title="Undo \(Ctrl\+Z\)" disabled/)
      const busy = render.renderEditor(doc, { load: ready, editor: drawn, save: { status: 'saving', label: 'Saving the annotated image…' } })
      assert.match(busy, /data-state="saving"/)
      assert.match(busy, /disabled="">Saving…</)
      assert.match(busy, /<button type="button" class="btn btn--secondary" disabled="">Cancel/, 'no cancel while saving')
      const reduce = render.renderEditor(doc, { load: ready, editor: drawn, save: { status: 'needs-reduction', reason: 'bytes', bytes: 12 * 1024 * 1024,
        tried: { width: 400, height: 300 }, reduction: { factor: 0.8, width: 320, height: 240 } } })
      assert.match(reduce, /12\.0 MB, more than the 10 MB MediCore stores/)
      assert.match(reduce, /Nothing has been saved/)
      assert.match(reduce, /Save at 320 × 240 pixels/)
      assert.match(reduce, /80 % of the original/)
      const failed = render.renderEditor(doc, { load: ready, editor: drawn, save: { status: 'failed', message: 'MediCore did not confirm the save.', canRetry: true, factor: 1 } })
      assert.match(failed, /role="alert"[^>]*>.*MediCore did not confirm the save/)
      assert.match(failed, />Try saving again</)
      const broken = render.renderEditor(doc, { load: { status: 'failed', message: 'The image no longer exists.' } })
      assert.match(broken, /The image no longer exists/)
      assert.doesNotMatch(broken, /<canvas/)
    })
  } finally {
    globalThis.fetch = original
    await server.close()
  }
})
