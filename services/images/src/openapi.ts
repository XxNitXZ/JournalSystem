// The Images API contract (NIT-341, NIT-344, NIT-348), served as /openapi.json and as Swagger UI at /docs
// (docs/architecture.md §8, "OpenAPI per service"). A static document, because the upload is a multipart stream that
// is checked in code, not by a JSON schema. Keep it in step with src/images/imageRoutes.ts.
import type { OpenAPIV3 } from 'openapi-types'

const error = (description: string): OpenAPIV3.ResponseObject => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
})

const PATIENT_ID_PATTERN = '^[A-Za-z0-9.-]{1,64}$'

export const openApiDocument: OpenAPIV3.Document = {
  openapi: '3.0.3',
  info: {
    title: 'MediCore Images',
    version: '0.3.0',
    description: 'Patient images stored in PostgreSQL: upload (NIT-309), listing and retrieval (NIT-310), annotated '
      + 'copies made by a DOCTOR (NIT-311). DOCTOR and STAFF may read the images of every patient, a PATIENT only '
      + 'those of the patient record linked to their account (the `fhirPatientId` claim). Authentication: the '
      + '`medicore_token` cookie set by Identity, or `Authorization: Bearer` (docs/architecture.md §9). Every '
      + 'answer under /api/ has `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.',
  },
  servers: [{ url: '/' }],
  tags: [{ name: 'images' }, { name: 'health' }],
  paths: {
    '/api/images': {
      get: {
        tags: ['images'],
        summary: "List a patient's images, newest first (metadata only)",
        description: 'DOCTOR and STAFF: any patient (a patient without images, or unknown to MediCore, gives an empty '
          + 'list). PATIENT: only the patient linked to the account. Pages are cursor based: pass `nextCursor` of '
          + 'one page as `cursor` to get the next; it is null on the last page. Images uploaded while paging do not '
          + 'shift later pages.',
        security: [{ cookie: [] }, { bearer: [] }],
        parameters: [
          {
            name: 'patientId', in: 'query', required: true, description: 'FHIR Patient logical id',
            schema: { type: 'string', pattern: PATIENT_ID_PATTERN },
          },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          {
            name: 'cursor', in: 'query', required: false, description: 'Opaque: `nextCursor` of the previous page',
            schema: { type: 'string' },
          },
        ],
        responses: {
          200: {
            description: 'One page of metadata',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageList' } } },
          },
          400: error('Invalid input. code: PATIENT_ID_REQUIRED, PATIENT_ID_INVALID, LIMIT_INVALID or CURSOR_INVALID'),
          401: error('Not signed in, or the token is invalid or expired'),
          403: error('A PATIENT asking for another patient, or without a linked patient record; a service token'),
          500: error('Unexpected error'),
          503: error('The database is unavailable or too slow'),
        },
      },
      post: {
        tags: ['images'],
        summary: 'Upload a PNG or JPEG image for a patient (DOCTOR, STAFF)',
        description: 'The type is decided by the file content, not by its name or declared MIME type. The patient '
          + 'must be registered in MediCore and exist in FHIR (checked with Clinical). Nothing is stored unless every '
          + 'check passes.',
        security: [{ cookie: [] }, { bearer: [] }],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file', 'patientId'],
                properties: {
                  file: { type: 'string', format: 'binary', description: 'PNG or JPEG, at most 10 MiB' },
                  patientId: { type: 'string', pattern: PATIENT_ID_PATTERN, description: 'FHIR Patient logical id' },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Stored; metadata only',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageMetadata' } } },
          },
          400: error('Invalid input. code: MULTIPART_INVALID, PATIENT_ID_REQUIRED, PATIENT_ID_INVALID, FILE_REQUIRED, '
            + 'IMAGE_TYPE_UNSUPPORTED, IMAGE_INVALID or IMAGE_DIMENSIONS_TOO_LARGE'),
          401: error('Not signed in, or the token is invalid or expired'),
          403: error('Signed in without the DOCTOR or STAFF role, or a service token'),
          404: error('code PATIENT_NOT_FOUND: the patient is not registered in MediCore or not in FHIR'),
          413: error('code FILE_TOO_LARGE: the file is larger than 10 MiB'),
          415: error('The request is not multipart/form-data'),
          500: error('Unexpected error'),
          502: error('Clinical gave an invalid answer'),
          503: error('Clinical or the database is unavailable or too slow (code UPLOADS_BUSY: too many uploads at once)'),
        },
      },
    },
    '/api/images/{id}': {
      get: {
        tags: ['images'],
        summary: 'The bytes of one image',
        description: 'Exactly the bytes that were uploaded, with the stored type (image/png or image/jpeg) and '
          + 'length. Same access rule as the listing, decided by the patient the image belongs to. Response headers: '
          + "`Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, "
          + '`Content-Disposition: inline`, `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, '
          + '`X-Content-Type-Options: nosniff`.',
        security: [{ cookie: [] }, { bearer: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: {
            description: 'The image',
            content: {
              'image/png': { schema: { type: 'string', format: 'binary' } },
              'image/jpeg': { schema: { type: 'string', format: 'binary' } },
            },
          },
          400: error('code IMAGE_ID_INVALID: the id is not a UUID'),
          401: error('Not signed in, or the token is invalid or expired'),
          403: error("A PATIENT asking for another patient's image, or without a linked patient record; a service token"),
          404: error('code IMAGE_NOT_FOUND: no image with this id'),
          500: error('Unexpected error'),
          503: error('The database is unavailable or too slow (code DOWNLOADS_BUSY: too many downloads at once)'),
        },
      },
    },
    '/api/images/{id}/annotated': {
      post: {
        tags: ['images'],
        summary: 'Store an annotated copy of an original image (DOCTOR)',
        description: 'The doctor sends the annotated image, flattened into one PNG (drawing and text already part of '
          + 'the pixels). It is stored as a NEW image: its own id and creation time, `originalId` = {id}, the patient of '
          + 'the original (taken from the stored original, never from the request) and the doctor as `createdBy`. The '
          + 'original and its bytes are never changed. Only original images can be annotated; one original may have '
          + 'any number of annotated copies. The patient must still be registered in MediCore and exist in FHIR '
          + '(checked with Clinical). The copy appears in the listing and is read with GET /api/images/{id}, under the '
          + 'same access rule as every image (a PATIENT sees the copies of their own linked record).\n\n'
          + 'Retries: send a new random UUID as `Idempotency-Key` for each submission and the same one when the same '
          + 'submission is sent again. A repeated submission (same doctor, original, key and bytes) stores nothing '
          + 'new and answers 200 with the metadata of the copy stored the first time (header '
          + '`Idempotency-Replayed: true`); the same key with other bytes is 409 IDEMPOTENCY_KEY_REUSED. Without the '
          + 'header every request stores a new copy.',
        security: [{ cookie: [] }, { bearer: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Id of the original image', schema: { type: 'string', format: 'uuid' } },
          {
            name: 'Idempotency-Key', in: 'header', required: false,
            description: 'A random UUID per submission; repeated unchanged when the same submission is retried',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                additionalProperties: false,
                properties: {
                  file: { type: 'string', format: 'binary', description: 'The flattened PNG, at most 10 MiB and 50 megapixels' },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'This submission was stored before (same Idempotency-Key); nothing new was stored',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageMetadata' } } },
          },
          201: {
            description: 'The annotated copy was stored; metadata only',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageMetadata' } } },
          },
          400: error('Invalid input. code: IMAGE_ID_INVALID, IDEMPOTENCY_KEY_INVALID, MULTIPART_INVALID (any part '
            + 'other than one `file`, e.g. a patientId field), FILE_REQUIRED, IMAGE_TYPE_UNSUPPORTED (not a PNG), '
            + 'IMAGE_INVALID or IMAGE_DIMENSIONS_TOO_LARGE'),
          401: error('Not signed in, or the token is invalid or expired'),
          403: error('Signed in without the DOCTOR role (STAFF, PATIENT), or a service token'),
          404: error('code IMAGE_NOT_FOUND: no image with this id; code PATIENT_NOT_FOUND: its patient is no longer '
            + 'registered in MediCore or not in FHIR'),
          409: error('code IMAGE_ALREADY_ANNOTATED: the image is an annotated copy itself; code '
            + 'IDEMPOTENCY_KEY_REUSED: the key was used for another submission'),
          413: error('code FILE_TOO_LARGE: the file is larger than 10 MiB'),
          415: error('The request is not multipart/form-data'),
          500: error('Unexpected error'),
          502: error('Clinical gave an invalid answer'),
          503: error('Clinical or the database is unavailable or too slow (code UPLOADS_BUSY: too many uploads at once)'),
        },
      },
    },
    '/health': { get: { tags: ['health'], summary: 'Overall state (same as readiness)', responses: { 200: { description: 'UP' }, 503: { description: 'DOWN' } } } },
    '/health/live': { get: { tags: ['health'], summary: 'Liveness: the process answers', responses: { 200: { description: 'UP' } } } },
    '/health/ready': { get: { tags: ['health'], summary: 'Readiness: migrated and database reachable', responses: { 200: { description: 'UP' }, 503: { description: 'DOWN' } } } },
  },
  components: {
    securitySchemes: {
      cookie: { type: 'apiKey', in: 'cookie', name: 'medicore_token' },
      bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas: {
      ImageMetadata: {
        type: 'object',
        required: ['id', 'patientId', 'originalId', 'contentType', 'size', 'createdBy', 'createdAt'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          patientId: { type: 'string' },
          originalId: {
            type: 'string', format: 'uuid', nullable: true,
            description: 'Null for an uploaded original; the original image for an annotated copy',
          },
          contentType: { type: 'string', enum: ['image/png', 'image/jpeg'], description: 'Annotated copies are always image/png' },
          size: { type: 'integer', description: 'Bytes' },
          createdBy: { type: 'integer', format: 'int64', description: 'Account id of the uploader (the annotating DOCTOR for a copy)' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      ImageList: {
        type: 'object',
        required: ['images', 'nextCursor'],
        properties: {
          images: { type: 'array', items: { $ref: '#/components/schemas/ImageMetadata' } },
          nextCursor: { type: 'string', nullable: true, description: 'Opaque; null on the last page' },
        },
      },
      ApiError: {
        type: 'object',
        required: ['status', 'error', 'message'],
        properties: {
          status: { type: 'integer' },
          error: { type: 'string' },
          message: { type: 'string' },
          code: { type: 'string', description: 'Machine-readable reason (UPPER_SNAKE_CASE); absent when there is none' },
        },
      },
    },
  },
}
