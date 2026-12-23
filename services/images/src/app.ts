// Builds the Fastify application without starting it (NIT-341). server.ts starts it with real dependencies; the
// tests build it with fakes and call it in memory with app.inject (no port, no network), much like MockMvc.
//
// Everything the app needs comes in as a parameter (dependency injection by hand): the token check, the image
// repository, the patient directory (Clinical) and the readiness check.
import multipart from '@fastify/multipart'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify from 'fastify'
import type { FastifyError, FastifyInstance, FastifyServerOptions } from 'fastify'
import type { TokenVerifier } from './auth/keycloak.ts'
import type { PatientDirectory } from './clinical/clinicalClient.ts'
import { apiError, HttpError } from './errors.ts'
import { healthRoutes } from './health/healthRoutes.ts'
import { ImageRejectedError } from './images/imageFormat.ts'
import type { ImageRepository } from './images/imageRepository.ts'
import { imageRoutes } from './images/imageRoutes.ts'
import { uploadLimits } from './images/uploadForm.ts'
import { openApiDocument } from './openapi.ts'

export interface AppDependencies {
  /** Checks a request's token: Keycloak's or MediCore's own. */
  verifyToken: TokenVerifier
  maxImageBytes: number
  maxConcurrentUploads: number
  maxConcurrentDownloads: number
  images: ImageRepository
  patients: PatientDirectory
  isReady: () => Promise<boolean>
  /** Fastify's pino logger settings; false in tests. */
  logger?: FastifyServerOptions['logger']
  /** Id generator; tests pass a fixed one. */
  newId?: () => string
  /** For tests: download chunk size and time limit (src/images/downloads.ts). */
  downloadChunkBytes?: number
  downloadTimeoutMs?: number
}

/**
 * Longest time a client may take to send a whole request. An upload holds one of the MAX_CONCURRENT_UPLOADS slots
 * while it arrives, so without a limit a few very slow uploads would block all others (Fastify's default is none).
 * 120 s still lets 10 MiB through at 1 Mbit/s.
 */
export const REQUEST_TIMEOUT_MS = 120_000

/** Pino settings: never log credentials (cookie, Authorization, Set-Cookie). */
export function loggerOptions(level: string): FastifyServerOptions['logger'] {
  return {
    level,
    redact: {
      paths: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]',
        'headers.cookie', 'headers.authorization'],
      censor: '[redacted]',
    },
  }
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? false,
    // JSON bodies are not used by this API; uploads are multipart and limited separately.
    bodyLimit: 64 * 1024,
    requestTimeout: REQUEST_TIMEOUT_MS,
    return503OnClosing: true,
  })

  // One error body for every failure (ApiError, docs/architecture.md §10). Messages and details of the underlying
  // error are never sent; only its status and our own code.
  app.setErrorHandler((failure: FastifyError | Error, request, reply) => {
    if (failure instanceof HttpError) return reply.code(failure.status).send(apiError(failure.status, failure.code))
    if (failure instanceof ImageRejectedError) return reply.code(400).send(apiError(400, failure.problem))
    const status = (failure as FastifyError).statusCode
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Fastify's own client errors: unsupported content type 415, body too large 413, malformed JSON 400, …
      return reply.code(status).send(apiError(status))
    }
    request.log.error({ errorType: failure.name, errorCode: (failure as FastifyError).code }, 'request failed')
    return reply.code(500).send(apiError(500))
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(apiError(404)))

  // On every answer: the browser must not guess a type other than the declared one. Under /api/ (patient data, errors
  // included) nothing may be stored by the browser or a proxy, like Spring Security's default Cache-Control.
  app.addHook('onSend', (request, reply, payload, done) => {
    reply.header('x-content-type-options', 'nosniff')
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'private, no-store')
    done(null, payload)
  })

  await app.register(multipart, { limits: uploadLimits(deps.maxImageBytes), throwFileSizeLimit: true })

  await app.register(swagger, { mode: 'static', specification: { document: openApiDocument } })
  await app.register(swaggerUi, { routePrefix: '/docs' })
  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger())

  healthRoutes(app, { isReady: deps.isReady })
  const routeOptions = {
    verifyToken: deps.verifyToken,
    maxConcurrentUploads: deps.maxConcurrentUploads,
    maxConcurrentDownloads: deps.maxConcurrentDownloads,
    images: deps.images,
    patients: deps.patients,
    ...(deps.newId ? { newId: deps.newId } : {}),
    ...(deps.downloadChunkBytes === undefined ? {} : { downloadChunkBytes: deps.downloadChunkBytes }),
    ...(deps.downloadTimeoutMs === undefined ? {} : { downloadTimeoutMs: deps.downloadTimeoutMs }),
  }
  imageRoutes(app, routeOptions)
  return app
}
