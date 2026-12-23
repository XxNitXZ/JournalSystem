# Images service (US-04.01, US-04.02, US-04.03)

Patient images for MediCore: NIT-341 (service, upload API, authentication, validation), NIT-342 (PostgreSQL
storage), NIT-343 (tests), NIT-868 (Docker and Kubernetes), NIT-344 (listing and retrieval) and NIT-348 (annotated copies). The first Node.js service in the
repository; the others are Spring Boot. Architecture: [docs/architecture.md §17](../../docs/architecture.md#17-images-service-us-0401).

| | |
|---|---|
| Runtime | Node.js 24 LTS, TypeScript (strict), ES modules |
| Web framework | Fastify 5 with `@fastify/multipart`, `@fastify/swagger` (+ UI) |
| JPEG decoding | `sharp` (libvips with libjpeg-turbo/mozjpeg, prebuilt), only to check uploads; the bytes are never changed |
| JWT | `jose`: users' tokens from Keycloak (RS256) and service tokens (HS256), rules identical to `services/common` (docs/architecture.md §9) |
| Database | `pg` (node-postgres), schema `images`, user `images_svc`, in the shared `medinexus_db` |
| Logging | pino (Fastify's logger), cookie and `Authorization` redacted |
| Tests | `node:test` and Fastify's `app.inject` (in-memory requests, like MockMvc) |
| Port | 3000 |

## API

`POST /api/images` (DOCTOR, STAFF): `multipart/form-data` with exactly two parts, `file` (PNG or JPEG, at most
10 MiB) and `patientId` (a FHIR Patient id known to MediCore). Answers `201` with metadata only:

```json
{"id":"7f6c…","patientId":"pat-1","originalId":null,"contentType":"image/png","size":5123,"createdBy":101,"createdAt":"2026-12-07T09:30:00.000Z"}
```

Errors use MediCore's `ApiError` body (`{"status","error","message","code"}`): 401 not signed in, 403 wrong role or a
service token, 400 bad input (`FILE_REQUIRED`, `PATIENT_ID_REQUIRED`, `PATIENT_ID_INVALID`, `MULTIPART_INVALID`,
`IMAGE_TYPE_UNSUPPORTED`, `IMAGE_INVALID`, `IMAGE_DIMENSIONS_TOO_LARGE`), 404 `PATIENT_NOT_FOUND`, 413
`FILE_TOO_LARGE`, 415 not multipart, 502/503 Clinical or the database could not answer (503 `UPLOADS_BUSY`: too many
uploads at once). A request must arrive within 120 s.

`GET /api/images?patientId=…&limit=…&cursor=…` (PATIENT, DOCTOR, STAFF): one page of a patient's images, newest first,
metadata only:

```json
{"images":[{"id":"7f6c…","patientId":"pat-1","originalId":null,"contentType":"image/png","size":5123,"createdBy":101,"createdAt":"2026-12-07T09:30:00.000Z"}],"nextCursor":"eyJ0Ijoi…"}
```

`limit` is 1–100 (default 50); pass `nextCursor` unchanged as `cursor` for the next page (null on the last). Errors:
400 `PATIENT_ID_REQUIRED`, `PATIENT_ID_INVALID`, `LIMIT_INVALID`, `CURSOR_INVALID`; 401; 403.

`GET /api/images/{id}` (PATIENT, DOCTOR, STAFF): the stored bytes, unchanged, with `Content-Type` `image/png` or
`image/jpeg` and `Content-Length`. Errors: 400 `IMAGE_ID_INVALID` (not a UUID), 401, 403, 404 `IMAGE_NOT_FOUND`, 503
`DOWNLOADS_BUSY`.

Who may read ([`src/images/imageAccess.ts`](src/images/imageAccess.ts)): DOCTOR and STAFF every patient; a PATIENT only
the patient record in the `fhirPatientId` claim of their token (403 for any other patient, and for a PATIENT without a
linked record). Reads never call Clinical, so an unknown patient gives 200 with an empty list. Every answer has
`X-Content-Type-Options: nosniff`, everything under `/api/` `Cache-Control: private, no-store`, and image bytes also
`Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`,
`Content-Disposition: inline` and `Referrer-Policy: no-referrer`. Downloads are streamed from PostgreSQL in 1 MiB
chunks ([`src/images/downloads.ts`](src/images/downloads.ts)), never as whole images in memory.

`POST /api/images/{id}/annotated` (DOCTOR only, NIT-348): stores an annotated copy of the original image `{id}`.
`multipart/form-data` with exactly one part, `file`: a PNG (the flattened image MediPortal's editor exports), at most
10 MiB and within the same dimension limits as an upload. Any other part, `patientId` included, is refused: the copy
always belongs to the original's patient. The original is never changed. One atomic statement
(`INSERT … SELECT … FROM images WHERE id = $original AND original_id IS NULL`) writes the copy with a new id, the
original's `patient_id`, `original_id` = the original, `image/png`, `created_by` = the doctor and its own
`created_at`. Answers `201` with the copy's metadata (`originalId` set).

Order of checks: the role (before the body is read: 401, 403 for STAFF, PATIENT and service tokens), the id (400
`IMAGE_ID_INVALID`), `Idempotency-Key` (400 `IDEMPOTENCY_KEY_INVALID`), multipart (415), the original exists (404
`IMAGE_NOT_FOUND`) and is not itself a copy (409 `IMAGE_ALREADY_ANNOTATED`; only originals can be annotated), a free
upload slot (503 `UPLOADS_BUSY`, shared with uploads), the form (400 `FILE_REQUIRED`, `MULTIPART_INVALID`; 413
`FILE_TOO_LARGE`), the content (400 `IMAGE_TYPE_UNSUPPORTED` for anything but PNG, `IMAGE_INVALID`,
`IMAGE_DIMENSIONS_TOO_LARGE`), Clinical's C6 check of the original's patient (404 `PATIENT_NOT_FOUND`, 502/503), and
only then the insert. A rejected request stores nothing.

Retries and duplicates: an original may have any number of copies (each deliberate annotation is a new one). To make a
*retry of the same submission* safe, the client may send `Idempotency-Key: <UUID>` (MediPortal does, one key per
submission). The copy's id is then derived from (doctor, original, key) (SHA-256, shaped as a UUID), and the insert is
`ON CONFLICT (id) DO NOTHING`: the same submission again, also after a timeout, a restart or from two requests at once,
gives `200` with the copy already stored and `Idempotency-Replayed: true`; the same key with other bytes gives 409
`IDEMPOTENCY_KEY_REUSED`. The key is scoped to the doctor and the original, so it never collides with another
doctor's submissions. Without the header every request creates a new copy. Copies are read, listed and authorized
exactly like originals: a PATIENT sees the copies in their own linked record. There is no UPDATE or DELETE endpoint.

Also: `/health/live`, `/health/ready`, `/health`, `/openapi.json` and Swagger UI at `/docs`.

## For a Spring Boot developer: where things are

| Spring Boot | Here |
|---|---|
| `main` class, `application.properties` | [`src/server.ts`](src/server.ts), [`src/config.ts`](src/config.ts) (environment variables only) |
| `@SpringBootApplication` wiring, beans | [`src/app.ts`](src/app.ts): `buildApp(deps)` gets every dependency as a parameter (constructor injection by hand) |
| `@RestController` | [`src/images/imageRoutes.ts`](src/images/imageRoutes.ts) |
| Spring Security filter + `@PreAuthorize` | [`src/auth/authenticate.ts`](src/auth/authenticate.ts) (an `onRequest` hook), [`src/auth/keycloak.ts`](src/auth/keycloak.ts), [`src/auth/tokens.ts`](src/auth/tokens.ts) |
| `@ExceptionHandler`, `ApiError` | the error handler in `app.ts`, [`src/errors.ts`](src/errors.ts) |
| `RestClient` + `ServiceClients` | [`src/clinical/clinicalClient.ts`](src/clinical/clinicalClient.ts) (Clinical C6) |
| Spring Data repository, HikariCP | [`src/images/imageRepository.ts`](src/images/imageRepository.ts), [`src/db/pool.ts`](src/db/pool.ts) |
| Flyway | [`src/db/migrate.ts`](src/db/migrate.ts) + [`migrations/`](migrations/) |
| Actuator health groups | [`src/health/healthRoutes.ts`](src/health/healthRoutes.ts) |
| springdoc | [`src/openapi.ts`](src/openapi.ts) (a static OpenAPI 3 document) |
| `pom.xml`, Maven wrapper | `package.json`, `package-lock.json` (exact versions; `npm ci` installs exactly these) |
| MockMvc tests | [`test/`](test/) with `app.inject` |

`async`/`await` replaces blocking calls: one Node.js process serves many requests on one thread, and a request that
waits for Clinical or PostgreSQL doesn't hold a thread. That is why every I/O call is awaited and ESLint reports a
promise that is neither awaited nor handled.

## Configuration (environment)

| Variable | Default | Notes |
|---|---|---|
| `JWT_SECRET` | – (required, ≥ 32 bytes) | The same value as every other service |
| `IMAGES_DB_PASSWORD` | – (required) | Password of `images_svc` |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` | `localhost`, `5432`, `medinexus_db`, `images_svc` | node-postgres' standard variables (no JDBC URL) |
| `KEYCLOAK_ISSUER` | `http://localhost/auth/realms/medicore` | Issuer that Keycloak's tokens must name |
| `KEYCLOAK_JWKS_URL` | `<issuer>/protocol/openid-connect/certs` | Where to fetch Keycloak's public keys |
| `CLINICAL_URL` | `http://localhost:8092` | Clinical, for C6 |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | |
| `LOG_LEVEL` | `info` | |
| `CLINICAL_CONNECT_TIMEOUT_MS`, `CLINICAL_RESPONSE_TIMEOUT_MS` | `3000`, `10000` | as `ServiceClients` |
| `MAX_CONCURRENT_UPLOADS` | `4` | uploads held in memory at once |
| `MAX_CONCURRENT_DOWNLOADS` | `8` | downloads streamed at once (about 2 MiB each); up to 32 more wait at most 10 s, then 503 |
| `PG_POOL_MAX`, `PG_CONNECTION_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` | `10`, `3000`, `10000` | |

## Run locally

Needs Node.js 24 and the local PostgreSQL container with the `images` schema:

```powershell
.\infrastructure\database\provision-images.ps1          # once: schema + user in medinexus_db and medinexus_test
cd services\images
npm ci
$env:JWT_SECRET = '<the same value as the Java services>'
$env:IMAGES_DB_PASSWORD = '<password of images_svc>'
npm run dev                                              # node --watch src/server.ts (Node runs TypeScript directly)
```

On start the service listens at once, then applies its migrations; until they have run `/health/ready` answers 503.
The migrations (`migrations/V<n>__<name>.sql`, `src/db/migrate.ts`) are recorded with a SHA-256 in
`images.schema_migrations`, and an applied file that was changed stops the service, like Flyway. The checksum is taken
after CRLF → LF, so a Windows checkout with `core.autocrlf=true` has the same checksum as the LF file in Git;
`.gitattributes` also checks out every `*.sql` with LF. Any other change, whitespace included, still counts as a change.
Clinical must run on `CLINICAL_URL` for uploads (C6); reading needs only the database. MediPortal's Vite proxy forwards
`/api/images` to `http://localhost:3000` (`MEDIPORTAL_IMAGES_URL` to change it).

## Build, test, lint

```bash
npm run typecheck   # tsc, strict, no output files
npm run lint        # ESLint with type information
npm test            # node:test, every file in test/
npm run build       # dist/ (what the Docker image runs)
```

Test files: `auth` (who may upload), `upload` (accepted and rejected uploads, nothing stored on failure),
`annotation` (NIT-348: who may annotate, accepted and rejected copies, only originals, idempotent retries, nothing
stored on failure),
`retrieval` (who may list and read which images, pagination with equal timestamps, the cursor, the bytes and their
headers, chunked streaming, the download limits),
`imageFormat` (the PNG/JPEG checks, damaged compressed JPEG data, the decoder and its limits), `clinicalClient` (C6
over real HTTP against a fake Clinical: answers, timeouts, the service token), `jwt` (the Java contract), `keycloak` (Keycloak's tokens), `health`
(probes, OpenAPI, log redaction), `migrate` (migration checksums: the recorded V1 checksum, CRLF and mixed line endings
give the same checksum, every real change, whitespace included, gives another), and two that need something outside
Node and are **skipped** unless it is configured:

- **`db.test.ts`**: the real PostgreSQL repository and migrations (byte identity, constraints, concurrent
  migrations, a CRLF checkout of the applied files accepted and a changed one refused, rights of `images_svc`, a full upload through the app, keyset pages at microsecond precision, the
  listing read from the index without a sort, chunk reads, a 9 MiB download through the app; annotated copies: the atomic insert, the original unchanged, concurrent identical and separate submissions). Runs only when `PGDATABASE=medinexus_test`,
  `PGHOST` is `localhost`/`127.0.0.1` and `IMAGES_DB_PASSWORD` is set, so it can never touch the dev database or the
  cluster. Its rows have a `nit343-<pid>-` patient id and are deleted at the end.

  ```powershell
  $env:PGHOST = '127.0.0.1'; $env:PGDATABASE = 'medinexus_test'; $env:IMAGES_DB_PASSWORD = '<password>'
  npm test
  ```

- **`javaContract.test.ts`** (service token compatibility): signs about 40 tokens (valid, expired around the 60 s skew, forged,
  wrong claims, …) and has both this service and the real Java `JwtDecoder` judge each one; they must agree. Needs a
  JDK and the compiled `services/common` (`.\mvnw.cmd -pl services/common compile`), with its classpath in
  `MEDICORE_COMMON_CLASSPATH`:

  ```powershell
  .\mvnw.cmd -q -pl services/common dependency:build-classpath "-Dmdep.outputFile=$env:TEMP\common-cp.txt" -Dmdep.includeScope=test
  $env:MEDICORE_COMMON_CLASSPATH = "$PWD\services\common\target\classes;" + (Get-Content -Raw "$env:TEMP\common-cp.txt").Trim()
  ```

  [`test/fixtures/java-tokens.json`](test/fixtures/java-tokens.json) holds a service token signed by the Java `JwtTokenService`
  (test-only key); regenerate it with
  `java -cp <classpath> test/java-contract/JavaTokenContract.java sign test/fixtures/java-tokens.json`.

All test data is synthetic: generated PNGs, JPEGs encoded from generated patterns (sharp), hand-built minimal JPEGs, a
16×16 gradient JPEG and a 64×48 progressive JPEG (fixtures), `@example.test` accounts, the Java tests' public
test key.

## Docker and Kubernetes

`infrastructure/images/Dockerfile` (context: this folder; see [`.dockerignore`](.dockerignore)) builds
`medicore-images:dev`: TypeScript is compiled in a build stage, and the runtime stage holds only `dist/`,
`migrations/` and the production dependencies, runs as user 10001 and contains no configuration or secrets.
Kubernetes: [`k8s/images.yaml`](../../k8s/images.yaml), operations in
[docs/kubernetes.md §11](../../docs/kubernetes.md#11-images-service-nit-868).

```powershell
.\infrastructure\build-images.ps1 images    # build only this image
.\k8s\redeploy.ps1 images                   # build, load into kind, restart only this service
node k8s/tests/verify-images.mjs            # end-to-end check in the cluster
```

## Known limitations

- JPEG has no checksum. Every JPEG is checked structurally, sequential ones code by code, and every one is decoded
  completely by libjpeg-turbo (see [`src/images/jpeg.ts`](src/images/jpeg.ts)): truncated, zero-filled, extended or
  garbled compressed data is rejected whenever it breaks the code structure. Damaged bytes that still form valid
  codes, in the right number, only change pixels and cannot be detected by any decoder (in tests, a quarter to a third
  of random single-bit flips are found). PNGs are checked completely (CRCs and the exact size of the decompressed
  pixel data), but a PNG has no checksum over the pixel values after decompression either.
- Strict on purpose: 12-bit, lossless, hierarchical and arithmetic-coded JPEGs are refused, and so is a JPEG that
  libjpeg only warns about (e.g. a few stray bytes before the end marker, which some old cameras write).
- A progressive JPEG needs all its coefficients in memory while it is decoded; above 128 MiB (about 44 megapixels
  with 4:2:0 colour, 22 with 4:4:4) it is refused with `IMAGE_DIMENSIONS_TOO_LARGE`, to stay within the pod's memory.
- The client's declared MIME type and file name are ignored, not compared with the content.
- The bytes are kept in PostgreSQL; capacity is the database disk (docs/kubernetes.md §11).
- Annotated copies are new images (US-04.03); nothing is ever edited, and there is no deletion. A copy is stored as a
  flattened PNG: its drawing and text cannot be edited later, only annotated again from the original.
- Idempotency covers retries that send the same `Idempotency-Key`; a client that loses its key (e.g. a reloaded page)
  and saves again creates a second copy, which is allowed by design.
- Thumbnails are not stored: MediPortal scales the originals with CSS and loads them lazily, so a gallery of large
  images downloads the full files.
- A PATIENT's access follows the `fhirPatientId` claim of the token (valid up to 30 minutes), like Clinical. There is
  no way to unlink a record today; if one is added, a token issued before would keep access until it expires.
- No rate limit per user: the download limits bound memory and slots, not how often one account may read.
