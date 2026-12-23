import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

// US-04.02 (NIT-345): the image gallery, the upload form and their calls to MediCore Images. Synthetic data only.
test('images: gallery, upload, API calls and messages', async (context) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
  const original = globalThis.fetch
  try {
    const form = await server.ssrLoadModule('/src/features/images/imageForm.ts')
    const api = await server.ssrLoadModule('/src/features/images/imageService.ts')
    const { ApiError, apiPostForm } = await server.ssrLoadModule('/src/services/apiClient.ts')
    const render = await server.ssrLoadModule('/tests/images-render.tsx')
    const image = (id: string, overrides: Record<string, unknown> = {}) => ({
      id, patientId: 'syn-p1', originalId: null, contentType: 'image/png', size: 48_213, createdBy: 101,
      createdAt: '2026-06-01T10:00:00.000Z', ...overrides,
    })
    const pngFile = (size = 1000, name = 'scan.png', type = 'image/png') =>
      new File([new Uint8Array(size)], name, { type })

    await context.test('a file is checked before it is sent: PNG/JPEG, not empty, at most 10 MB', () => {
      assert.equal(form.checkImageFile({ name: 'a.png', type: 'image/png', size: 1 }), null)
      assert.equal(form.checkImageFile({ name: 'a.jpg', type: 'image/jpeg', size: form.MAX_IMAGE_BYTES }), null)
      assert.equal(form.checkImageFile({ name: 'scan.JPEG', type: '', size: 10 }), null, 'unknown type, known extension')
      for (const file of [null, undefined, { name: 'a.gif', type: 'image/gif', size: 1 }, { name: 'a.png', type: 'application/pdf', size: 1 },
        { name: 'a.exe', type: '', size: 1 }, { name: 'a.png', type: 'image/png', size: 0 },
        { name: 'a.png', type: 'image/png', size: form.MAX_IMAGE_BYTES + 1 }]) {
        assert.equal(typeof form.checkImageFile(file), 'string', JSON.stringify(file))
      }
    })

    await context.test('server errors become fixed messages, never server text', () => {
      const error = (status: number, code?: string) => new ApiError(status, '', '/api/images', code)
      assert.match(form.imageUploadError(error(413, 'FILE_TOO_LARGE')), /10 MB/)
      assert.match(form.imageUploadError(error(400, 'IMAGE_INVALID')), /not a complete, valid PNG or JPEG/)
      assert.match(form.imageUploadError(error(400, 'IMAGE_TYPE_UNSUPPORTED')), /Only PNG and JPEG/)
      assert.match(form.imageUploadError(error(400, 'IMAGE_DIMENSIONS_TOO_LARGE')), /too many pixels/)
      assert.match(form.imageUploadError(error(404, 'PATIENT_NOT_FOUND')), /not registered/)
      assert.match(form.imageUploadError(error(503, 'UPLOADS_BUSY')), /Try again in a moment/)
      assert.match(form.imageUploadError(error(401)), /sign in again/)
      assert.match(form.imageUploadError(error(403)), /permission to upload/)
      assert.match(form.imageUploadError(new Error('network')), /Check the gallery before trying again/)
      assert.match(form.imageListError(error(403)), /permission to view/)
      assert.match(form.imageListError(error(401)), /sign in again/)
      assert.match(form.imageListError(error(503)), /could not be loaded/)
      assert.match(form.imageListError(new TypeError('Failed to fetch')), /could not be loaded/)
    })

    await context.test('sizes, labels and alt text', () => {
      assert.equal(form.formatImageSize(512), '512 B')
      assert.equal(form.formatImageSize(48_213), '47 KB')
      assert.equal(form.formatImageSize(2.5 * 1024 * 1024), '2.5 MB')
      assert.equal(form.imageTypeLabel('image/jpeg'), 'JPEG')
      assert.match(form.imageAlt(image('i1')), /^PNG image uploaded \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    })

    await context.test('a further page is appended without repeating images', () => {
      const shown = [image('i1'), image('i2')]
      const merged = form.appendImagePage(shown, { images: [image('i2'), image('i3')], nextCursor: null })
      assert.deepEqual(merged.map((item: { id: string }) => item.id), ['i1', 'i2', 'i3'])
      assert.equal(shown.length, 2, 'not changed in place')
    })

    await context.test('list and bytes: one endpoint for every role, patientId and cursor encoded, no cookie', async () => {
      const calls: { url: string; init?: RequestInit }[] = []
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init })
        return new Response(JSON.stringify({ images: [image('i1')], nextCursor: 'eyJ0Ijo' }), { status: 200 })
      }
      const controller = new AbortController()
      const page = await api.listPatientImages('syn/p 1', { signal: controller.signal })
      assert.equal(page.nextCursor, 'eyJ0Ijo')
      await api.listPatientImages('syn-p1', { cursor: 'abc+/=_-', signal: controller.signal })
      assert.equal(calls[0].url, '/api/images?patientId=syn%2Fp+1')
      assert.equal(calls[1].url, '/api/images?patientId=syn-p1&cursor=abc%2B%2F%3D_-')
      for (const { init } of calls) {
        assert.equal(init?.method, 'GET')
        assert.equal(init?.credentials, 'omit')
        assert.equal(init?.signal, controller.signal)
      }
      assert.equal(api.imageUrl('7f6c1e2a-0000-4000-8000-000000000001'), '/api/images/7f6c1e2a-0000-4000-8000-000000000001')
      assert.equal(api.imageUrl('../x?y'), '/api/images/..%2Fx%3Fy')
    })

    await context.test('upload: multipart with patientId and file, no Content-Type of our own, no CSRF token', async () => {
      let seen: RequestInit | undefined
      let seenUrl = ''
      globalThis.fetch = async (url, init) => {
        seenUrl = String(url); seen = init
        return new Response(JSON.stringify(image('new')), { status: 201 })
      }
      const file = pngFile(10)
      const created = await api.uploadImage('syn-p1', file, file.name)
      assert.equal(created.id, 'new')
      assert.equal(seenUrl, '/api/images')
      assert.equal(seen?.method, 'POST')
      assert.equal(seen?.credentials, 'omit')
      const headers = seen?.headers as Record<string, string>
      assert.equal(headers.Accept, 'application/json')
      assert.equal(Object.keys(headers).some((name) => /content-type|csrf/i.test(name)), false)
      const body = seen?.body as FormData
      assert.ok(body instanceof FormData)
      assert.deepEqual([...body.keys()], ['patientId', 'file'])
      assert.equal(body.get('patientId'), 'syn-p1')
      assert.equal((body.get('file') as File).name, 'scan.png')
      assert.equal((body.get('file') as File).size, 10)
      // A caller's Content-Type never replaces the multipart boundary that fetch sets.
      await apiPostForm('/api/images', new FormData(), { headers: { 'content-type': 'application/json', 'If-Match': '1' } })
      assert.deepEqual(seen?.headers, { 'If-Match': '1', Accept: 'application/json' })
    })

    await context.test('upload errors keep the MediCore error code', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ status: 400, error: 'Bad Request', message: 'x', code: 'IMAGE_INVALID' }), { status: 400 })
      await assert.rejects(api.uploadImage('syn-p1', pngFile(), 'scan.png'),
        (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === 'IMAGE_INVALID')
    })

    await context.test('submit: checked first, sent once, confirmed only after success, silent after unmount', async () => {
      const guard = { current: false }
      const controller = new AbortController()
      let sent = 0, confirmed = 0
      let release!: (value: unknown) => void
      const deps = { send: () => { sent++; return new Promise((done) => { release = done }) }, confirmed: () => { confirmed++ } }
      assert.match(await form.submitImage(null, guard, controller.signal, deps), /Choose a PNG or JPEG/)
      assert.match(await form.submitImage(pngFile(10, 'a.gif', 'image/gif'), guard, controller.signal, deps), /Only PNG and JPEG/)
      assert.equal(sent, 0, 'an invalid file is never sent')
      const pending = form.submitImage(pngFile(), guard, controller.signal, deps)
      assert.equal(await form.submitImage(pngFile(), guard, controller.signal, deps), null)
      assert.equal(sent, 1, 'a second submit while uploading does nothing')
      release(image('new')); assert.equal(await pending, null)
      assert.equal(confirmed, 1)
      assert.equal(guard.current, false)
      const failed = await form.submitImage(pngFile(), guard, controller.signal, {
        send: async () => { throw new ApiError(400, '', '/api/images', 'IMAGE_INVALID') }, confirmed: () => assert.fail('not confirmed') })
      assert.match(failed, /not a complete, valid/)
      const stale = form.submitImage(pngFile(), guard, controller.signal, deps)
      controller.abort(); release(image('late'))
      assert.equal(await stale, null)
      assert.equal(confirmed, 1, 'nothing reported after the form is gone')
    })

    await context.test('gallery states: loading, error, empty, thumbnails with lazy loading, load more', () => {
      assert.match(render.renderGallery({ status: 'loading' }), /Loading images…/)
      const failed = render.renderGallery({ status: 'failed', message: 'You do not have permission to view these images.' })
      assert.match(failed, /role="alert"[^>]*>.*permission to view/)
      assert.match(render.renderGallery({ status: 'loaded', images: [], nextCursor: null }), /No images have been uploaded yet\./)
      const loaded = render.renderGallery({ status: 'loaded', images: [image('i1'), image('i2', { contentType: 'image/jpeg', size: 900 })], nextCursor: 'c1' },
        { loading: false, error: '' })
      assert.equal(loaded.match(/<img /g)?.length, 2)
      // An <img src> can't carry the access token: StoredImage fetches the bytes after mounting, and is hidden until then.
      assert.match(loaded, /<img alt="PNG image uploaded [^"]+" decoding="async" style="visibility:hidden"/)
      assert.doesNotMatch(loaded, /src=/)
      assert.match(loaded, /aria-label="Images, most recent first"/)
      assert.match(loaded, /JPEG · 900 B/)
      assert.match(loaded, />Load more images</)
      assert.doesNotMatch(render.renderGallery({ status: 'loaded', images: [image('i1')], nextCursor: null }, { loading: false, error: '' }), /Load more/)
      const more = render.renderGallery({ status: 'loaded', images: [image('i1')], nextCursor: 'c1' }, { loading: true, error: '' })
      assert.match(more, /disabled="">Loading more images…/)
      assert.match(render.renderGallery({ status: 'loaded', images: [image('i1')], nextCursor: 'c1' },
        { loading: false, error: 'The images could not be loaded. Try again later.' }), /role="alert".*could not be loaded/)
    })

    await context.test('roles: DOCTOR/STAFF get upload and refresh, PATIENT reads only; nobody gets Edit (NIT-311)', () => {
      const state = { status: 'loaded', images: [image('i1')], nextCursor: null }
      const staffView = render.renderImagesSection(state, 'syn-p1')
      assert.match(staffView, /aria-labelledby="images-title"/)
      assert.match(staffView, /<button[^>]*>Upload Image</)
      assert.match(staffView, />Refresh</)
      const patientView = render.renderImagesSection(state)
      assert.match(patientView, /data-image-id="i1"><img /)
      assert.doesNotMatch(patientView, /Upload|Refresh|type="file"/)
      for (const html of [staffView, patientView, render.renderImagesSection(state, 'syn-p1', true), render.renderPreview(image('i1'))]) {
        assert.doesNotMatch(html, /\bEdit\b|Annotat/i)
      }
    })

    await context.test('upload form: PNG/JPEG picker, pending state disables the form', () => {
      const idle = render.renderImagesSection({ status: 'loaded', images: [], nextCursor: null }, 'syn-p1', true)
      assert.match(idle, /<input id="image-file" type="file" accept="image\/png,image\/jpeg,.png,.jpg,.jpeg" required=""/)
      assert.match(idle, />Upload image</)
      assert.doesNotMatch(idle, /<button[^>]*>Upload Image</, 'the open-form button is hidden while the form is open')
      const pending = render.renderUploadForm(true)
      assert.match(pending, /aria-busy="true"/)
      assert.match(pending, /<fieldset disabled="">/)
      assert.match(pending, />Uploading…</)
      assert.match(pending, /role="status"[^>]*>.*Uploading image…/)
      assert.doesNotMatch(render.renderUploadForm(false), /Uploading/)
    })

    await context.test('preview: the full image in a dialog with a close button', () => {
      const html = render.renderPreview(image('i1', { contentType: 'image/jpeg' }))
      assert.match(html, /<dialog class="image-preview" aria-labelledby="image-preview-title">/)
      assert.match(html, /<img class="image-preview__image" alt="JPEG image uploaded [^"]+"/)
      assert.match(html, />Close</)
    })
  } finally {
    globalThis.fetch = original
    await server.close()
  }
})
