# MediCore Lab 2 – Service architecture

This document describes the target microservice split of the Lab 1 monolith, what each service owns, and how
the services depend on each other. It is built up during EPIC-01:

| Section | Task | Status |
|---|---|---|
| Services, ownership, cross-service dependencies | NIT-323 | ✅ this version |
| Database schemas and Flyway split | NIT-324 | ✅ [§7](#7-database-schemas) |
| Gateway routes and OpenAPI | NIT-326 | ✅ [§8](#8-gateway-routes-and-openapi) |
| Authentication (JWT) | NIT-327 | ✅ [§9](#9-authentication-jwt) |
| Error format and timeouts | NIT-328 | ✅ [§10](#10-error-format-and-timeouts) |
| Repository layout and Maven modules | NIT-788 | ✅ [§11](#11-repository-layout-and-maven-modules) |
| Internal API Clinical → Identity (C1–C4) | NIT-330 | ✅ [§12](#12-internal-api-clinical-endpoints-used-by-identity) |
| Internal API Identity → Messaging (I1–I2) | NIT-336 | ✅ [§13](#13-internal-api-identity-endpoints-used-by-messaging) |
| Clinical service: D1, D3, D5 and C1–C4 moved | NIT-333 | ✅ [§14](#14-clinical-service-nit-333) |
| Clinical tests and database guard | NIT-334 | ✅ [§15](#15-clinical-tests-and-database-guard-nit-334) |
| Cut-over of the development database | US-02.04 | ✅ [§16](#16-cut-over-of-the-development-database-us-0204) |

Data ownership between PostgreSQL and HAPI FHIR is unchanged and described in
[`infrastructure/DATA_OWNERSHIP.md`](../infrastructure/DATA_OWNERSHIP.md): HAPI FHIR stays the source of truth for
all clinical data, and PostgreSQL holds only accounts, logical IDs, journal access decisions and messages.

## 1. Services

| Service | Tech | Owns | Lab 1 packages (`com.medinexus.medicore.*`) |
|---|---|---|---|
| **Identity** | Spring Boot | Accounts, roles, passwords, profile, account ↔ FHIR id links, journal access requests and decisions, login | `auth`, `journalaccess`, `config` (security parts), `persistence`*, `provisioning` (operator command) |
| **Clinical** | Spring Boot | All FHIR reads/writes: Patient, Encounter, Condition, Observation, DocumentReference, Practitioner, Organization, Location; the patient registry | `patient`, `medicalrecord`, `practitioner`, `organization`, `location`, `fhir` |
| **Messaging** | Spring Boot | Messages between patients and clinicians | `messaging` |
| **Images** (NIT-341) | Node.js 24, TypeScript, Fastify | Uploaded patient images (PNG/JPEG bytes in PostgreSQL); and their annotated copies (`original_id`, US-04.03). See [§17](#17-images-service-us-0401) | – |
| **Search** (EPIC-05) | Quarkus (reactive) | No data of its own; read-only FHIR queries for patients (limited to the registered ones, Clinical C5), practitioners and their encounters | – |

\* `persistence_check` is a Lab 1 technical table with no application data. It is dropped in the split (NIT-324),
because every service gets a real health check instead.

Shared code (JWT verification, error DTO, FHIR client config) goes in the `common` Maven module (NIT-788).
`PasswordEncoderConfig` stays in Identity only, and `CorsConfig` is no longer needed behind a same-origin Ingress.

## 2. Endpoints

All paths are unchanged from Lab 1. MediPortal calls every path in this table today, except `/v3/api-docs`,
`/swagger-ui` and the old `/api/auth/login` and `/api/auth/logout` (NIT-1001; removed in NIT-1021).

### Identity

| Method | Path | Roles | Lab 1 controller |
|---|---|---|---|
| POST | `/api/auth/register` | public | `RegistrationController`; always a PATIENT, with a Keycloak user (NIT-1002) |
| POST | `/api/auth/login` | public | `AuthenticationController` |
| POST | `/api/auth/logout` | authenticated | Spring Security logout filter (`SecurityConfig`) |
| GET | `/api/auth/me` | authenticated | `AuthenticationController` |
| GET | `/api/auth/csrf` | public | `AuthenticationController`, **removed**: unused since JWT auth (NIT-327), deleted from Identity with MediPortal's last call (NIT-338) |
| GET, PATCH | `/api/auth/profile` | authenticated | `ProfileController` |
| POST | `/api/auth/password` | authenticated | `ProfileController`, **removed** in NIT-1002: the password is changed on Keycloak's page |
| GET | `/api/journal-access/me` | PATIENT | `JournalAccessController` |
| POST | `/api/journal-access/me/request` | PATIENT | `JournalAccessController` |
| GET | `/api/journal-access-requests` | DOCTOR | `JournalAccessController` |
| GET | `/api/journal-access-requests/pending/count` | DOCTOR | `JournalAccessController` |
| GET | `/api/journal-access-requests/{id}` | DOCTOR | `JournalAccessController` |
| POST | `/api/journal-access-requests/{id}/approve` · `/reject` · `/reopen` | DOCTOR | `JournalAccessController` |
| GET | `/api/health` | public | `HealthController` (kept in Identity because MediPortal calls it) |

### Clinical

| Method | Path | Roles | Lab 1 controller |
|---|---|---|---|
| POST | `/api/patients` | DOCTOR, STAFF | `PatientController` (register a new FHIR Patient) |
| GET | `/api/patients/{id}` | DOCTOR, STAFF | `PatientController` |
| PATCH | `/api/patients/{id}` | DOCTOR, STAFF | `PatientController` |
| GET | `/api/patients/me` | PATIENT | `PatientController` |
| POST | `/api/patients/import/search` · `/api/patients/import` | DOCTOR, STAFF | `PatientImportController` |
| GET, POST | `/api/patients/{id}/encounters` | DOCTOR, STAFF | `EncounterController` |
| GET | `/api/patients/me/encounters` | PATIENT | `EncounterController` |
| GET, POST | `/api/patients/{id}/conditions` | DOCTOR, STAFF | `DiagnosisController` |
| GET | `/api/patients/me/conditions` | PATIENT | `DiagnosisController` |
| GET, POST | `/api/patients/{id}/observations` | DOCTOR, STAFF | `ObservationController` |
| GET | `/api/patients/me/observations` | PATIENT | `ObservationController` |
| GET, POST | `/api/patients/{id}/notes` | DOCTOR, STAFF | `ClinicalNoteController` (DocumentReference) |
| GET | `/api/patients/me/notes` | PATIENT | `ClinicalNoteController` |
| GET | `/api/practitioners` | DOCTOR, STAFF | `PractitionerController` |
| GET | `/api/organizations` | DOCTOR, STAFF | `OrganizationController` |

Location has no endpoint of its own. `FhirLocationClient` is only used when creating Encounters.

### Messaging

| Method | Path | Roles | Lab 1 controller |
|---|---|---|---|
| GET | `/api/messages/recipients` | PATIENT | `MessageController` |
| POST | `/api/messages` | PATIENT | `MessageController` |
| GET | `/api/messages/conversations` · `/conversations/{recipientId}` | PATIENT | `MessageController` |
| GET | `/api/messages/inbox` · `/inbox/{patientId}` | DOCTOR, STAFF | `MessageController` |
| POST | `/api/messages/inbox/{patientId}/reply` | DOCTOR, STAFF | `MessageController` |

Note: `{patientId}` and `{recipientId}` here are **account ids** (`users.id`), not FHIR ids.

### Every service

`/actuator/health` (Kubernetes probes), `/v3/api-docs`, `/swagger-ui` (springdoc). These are not exposed through the
Ingress.

## 3. Tables

| Table (Flyway) | Owner | Cross-service foreign keys today | After the split |
|---|---|---|---|
| `users` (V2, V3, V4, V6, V9) | Identity | – | unchanged |
| `journal_access_requests` (V7, V8) | Identity | `fhir_patient_id → registered_patients` (Clinical) | FK dropped; Identity checks the id with Clinical before it writes (see D2) |
| `registered_patients` (V5) | Clinical | `registered_by → users` (Identity) | FK dropped; plain account id |
| `messages` (V10) | Messaging | `sender_id`, `recipient_id → users` (Identity) | FKs dropped; plain account ids, checked through Identity on send (see D4) |
| `persistence_check` (V1) | – | – | dropped |

Foreign keys can't cross service boundaries: each service has its own schema and DB user (NIT-324), and the
database can't enforce references into another service's schema.

## 4. FHIR clients

All `fhir.client.*` classes, the mappers and `FhirClientConfig` move to **Clinical**.

| Client | FHIR resource | Used by (Lab 1) |
|---|---|---|
| `FhirPatientClient` | Patient | patient, medicalrecord, **journalaccess**, **auth** (provisioning) |
| `FhirPractitionerClient` | Practitioner | practitioner, medicalrecord, **auth** (provisioning) |
| `FhirEncounterClient` | Encounter | medicalrecord |
| `FhirConditionClient` | Condition | medicalrecord |
| `FhirObservationClient` | Observation | medicalrecord |
| `FhirDocumentReferenceClient` | DocumentReference | medicalrecord (clinical notes) |
| `FhirOrganizationClient` | Organization | organization, medicalrecord |
| `FhirLocationClient` | Location | medicalrecord |
| `FhirServerClient`, `FhirRequestExecutor`, `FhirReferences`, `FhirExceptionTranslator` | – (infrastructure) | all of the above |

The **bold** users are in Identity, so they lose direct FHIR access. D2 and D6 below replace those calls with
calls to Clinical. **Search** (Quarkus) gets its own reactive FHIR client in EPIC-05 and doesn't reuse these
classes.

## 5. Cross-service dependencies

These are every place where code in one future service uses another service's classes or tables, and how each
one is resolved. "Internal endpoint" means a `/internal/**` path that is **not** routed by the Ingress and is only
callable by another service with a service token (see [§6](#6-input-for-later-epic-01-tasks)).

| # | Where (Lab 1) | Needs | From | Solution |
|---|---|---|---|---|
| **D1** | `PatientAccessService` (used by `patient`, `medicalrecord`); `users.findById(principal)` role checks in `ClinicalNoteService`, `DiagnosisService`, `EncounterService`, `ObservationService`, `PatientService`, `PatientImportService`, `PractitionerDirectory`, `OrganizationDirectory`, `MessageService` | Caller's role, FHIR patient id, FHIR practitioner id | Identity (`users`) | **JWT claims** `role`, `fhirPatientId`, `fhirPractitionerId`. No call. `PatientAccessService` becomes a ~10-line check on claims in `common` |
| **D2** | `JournalAccessMatcher`, `JournalAccessService` (Identity) → `PatientRegistry`, `FhirPatientClient`, `PatientMapper` | Registered patients matching a personnummer; a patient's details for the doctor's review | Clinical | **Internal endpoints on Clinical:** `GET /internal/patients/registered?personnummer=…` → matching registered FHIR ids (plus whether each is free); `GET /internal/patients/{id}` → `PatientDto` |
| **D3** | `PatientService`, `PatientImportService` (Clinical) → `JournalAccessMatcher.onPatientRegistered` / import hook | Tell Identity that a patient with personnummer X was registered or imported, so an `AWAITING_RECORD` request can move to `PENDING` | Identity | **Internal endpoint on Identity:** `POST /internal/journal-access/patient-registered {fhirPatientId, personnummer}`. A failed call is logged but doesn't fail the registration, because `resolveAwaiting` already retries when the patient reads their status |
| **D4** | `MessageService` → `users` | Recipient list (DOCTOR/STAFF with names and roles); names and roles of a conversation's participants; checking a recipient exists and has the right role | Identity | **Internal endpoints on Identity:** `GET /internal/users?roles=DOCTOR,STAFF`, `GET /internal/users?ids=1,2,3` → `{id, displayName, role}`. The sender's own role comes from the JWT (D1) |
| **D5** | `PatientRegistry.isKnown/knownIds` → `users.fhir_patient_id`; `PatientService.linkedContact` → `users` e-mail and phone; `PractitionerDirectory` → `users.findClinicianPractitionerIds` | Which FHIR patients are linked to accounts; a linked patient's contact info; which practitioners have accounts | Identity | **Linked patients:** whenever Identity links an account to a FHIR Patient, that Patient goes into Clinical's `registered_patients` (approval only links registered patients already; provisioning registers through D6). `isKnown` then only checks `registered_patients`. **Contact and practitioners:** internal endpoints on Identity: `GET /internal/users/by-fhir-patient/{id}/contact`, `GET /internal/users/clinician-practitioner-ids` |
| **D6** | `AccountFhirIdentityService` + `FhirIdentityProvisioning` (operator command, Identity) → `FhirPatientClient`, `FhirPractitionerClient` | Check that a FHIR Patient or Practitioner exists before linking it to an account | Clinical | **Internal endpoints on Clinical:** `POST /internal/registry/{fhirPatientId}` (checks it exists, then registers it, which also covers D5) and `GET /internal/practitioners/{id}` (exists or 404). Identity has no FHIR dependency at all |
| **D7** | `organization`, `location` → `medicalrecord.dto.ObservationDto.*` (Concept, Identifier, …); `fhir` → `patient/medicalrecord/organization/location/practitioner` DTOs | Shared DTO types | – (all Clinical) | No action: all of these end up in Clinical |
| **D8** | `auth.service.RegistrationService` → `patient.validation.Personnummer` | Personnummer validation | – | `Personnummer` / `PatientPersonnummer` (pure validation, no dependencies) move to `common`, so Identity and Clinical both use the same rules |

**Result:** internal calls only go **Identity ↔ Clinical** (D2, D3, D5, D6), **Messaging → Identity** (D4) and
**Images → Clinical** (C6, [§12](#12-internal-api-clinical-endpoints-used-by-identity): does the patient exist before
an image is stored) and **Search → Clinical** (C5: the ids of the registered patients, before a patient search);
otherwise Search depends only on the JWT and FHIR. There are no cycles at startup: every
internal call is made per request, and a failing call returns 502/504 (NIT-328) instead of blocking a service
from starting.

## 6. Input for later EPIC-01 tasks

Found during the inventory. To be decided and documented in the named task:

- ~~NIT-327 (auth)~~: stale claims, service tokens and CSRF are handled in [§9](#9-authentication-jwt).
  The `/api/auth/csrf` no-op was removed from Identity in NIT-338, together with MediPortal's last call to it.
- ~~NIT-326 (routes)~~: both route findings are handled in [§8](#8-gateway-routes-and-openapi).
## 7. Database schemas

There is one PostgreSQL instance (`medinexus_db`) with **one schema and one database user per service**. The
isolation is enforced by PostgreSQL, not just agreed on: each user owns its own schema and has no rights anywhere
else.

| Schema | DB user | Tables | Flyway history |
|---|---|---|---|
| `identity` | `identity_svc` | `users`, `journal_access_requests` | `identity.flyway_schema_history` |
| `clinical` | `clinical_svc` | `registered_patients` | `clinical.flyway_schema_history` |
| `messaging` | `messaging_svc` | `messages` | `messaging.flyway_schema_history` |
| `images` (NIT-342) | `images_svc` | `images` | `images.schema_migrations` (the service's own runner, §17) |
| `public` | `medinexus` (owner) | Lab 1 monolith tables, read-only after the cut-over | Lab 1 `flyway_schema_history` |

Each user's `search_path` is its own schema, so the services use unqualified table names (`users`, not
`identity.users`). In each Spring service, `spring.flyway.schemas=<schema>` and `spring.flyway.default-schema=<schema>`
(set in EPIC-02).

**Files** (in `infrastructure/database/`):

| File | What it does | When |
|---|---|---|
| `init-schemas.sql` | Creates the 3 users (passwords passed in), their schemas and their rights. Safe to run again | Once per database, before the services first start |
| `provision-images.sql` (NIT-342) | Creates `images_svc` and the `images` schema with the same rules if they are missing; an existing `images_svc` keeps its password (replaced only with `IMAGES_DB_PASSWORD_RESET=1`). Touches nothing else; safe to run any number of times. Password from the environment (`IMAGES_DB_PASSWORD`) | Locally `provision-images.ps1`/`.sh`; in Kubernetes on Postgres' first start and in every `deploy` |
| `V1__baseline.sql` of each service (all three now live in their services' `src/main/resources/db/migration/`; Clinical's moved there in NIT-332) | Each service's first Flyway migration: its tables exactly as after Lab 1's V1–V10, minus the cross-schema foreign keys (§3) and `persistence_check` | Moved into each service when it is created (NIT-329, NIT-332, NIT-335); run by that service's Flyway on first start |
| `migrate-lab1-data.sql` | One-off copy of all Lab 1 rows (ids kept) into the new schemas, plus linked patients into the registry (D5). One transaction; checks row counts; refuses to run twice | Once, at the EPIC-02 cut-over: after each service has started once, with the monolith stopped |

`journal_access_requests.fhir_patient_id` lost its foreign key, so it got the same format check as
`registered_patients.fhir_patient_id` instead. Identity checks that the id exists through Clinical (D2).

**Verified** in a throwaway `postgres:18` container: Lab 1 V1–V10 with sample data → `init-schemas.sql` (twice) →
baselines applied as each service user → copy. All rows were identical column by column, the sequences continued
after the copied ids, a second copy was refused, and 8 cross-service reads and writes all failed with
`permission denied`.

## 8. Gateway routes and OpenAPI

### Services inside the cluster

These names become the Kubernetes Service names in EPIC-03 (NIT-360). Services call each other by these names, e.g.
`http://identity:8080/internal/users?ids=1,2`.

| Service name | Service port → container port | Local dev port (outside Kubernetes) |
|---|---|---|
| `mediportal` | 80 → 8080 (nginx-unprivileged) | 5173 (Vite dev server) |
| `identity` | 8080 → 8080 | 8091 |
| `clinical` | 8080 → 8080 | 8092 |
| `messaging` | 8080 → 8080 | 8093 |
| `search` | 8080 → 8080 | 8094 |
| `images` | 3000 → 3000 | 3000 |
| `keycloak` | 8080 → 8080 | – (use the cluster's, `http://localhost/auth`) |
| `postgres` | 5432 → 5432 | 5432 (`medinexus-postgres` container) |

Locally, each service needs its own port because they all run on one machine. The local ports start at 8091, not 8081,
because 8081 is Expo's default Metro bundler port: an Expo app on the same machine kept connecting to Identity and
used up the local ports (2026-11-27). In the cluster every pod has its own
address, so all Spring and Quarkus services can use 8080.

### Ingress routes

One Ingress at `http://localhost` (kind maps host ports 80/443 to the ingress controller, NIT-365). The controller is
Contour (Envoy), installed with `kubectl apply -k k8s/ingress-controller`; the Ingress names it with
`ingressClassName: contour`. Ingress NGINX is not used: it was retired in March 2026. Cluster setup, scripts and
operations: [`docs/kubernetes.md`](kubernetes.md). All rules use `pathType: Prefix`.

| # | Path prefix | → Service:port | Covers |
|---|---|---|---|
| 1 | `/api/auth` | `identity:8080` | register, login, logout, me, profile, password |
| 2 | `/api/journal-access` | `identity:8080` | `/me`, `/me/request` (PATIENT) |
| 3 | `/api/journal-access-requests` | `identity:8080` | doctor review list, count, detail, decisions |
| 4 | `/api/health` | `identity:8080` | MediPortal's health check |
| 5 | `/api/patients` | `clinical:8080` | everything under it, including `/me/*`, `/search`, `/import*` |
| 6 | `/api/practitioners` | `clinical:8080` | |
| 7 | `/api/organizations` | `clinical:8080` | |
| 8 | `/api/messages` | `messaging:8080` | |
| 9 | `/api/images` | `images:3000` | EPIC-04: `POST /api/images` upload (NIT-341); `GET /api/images?patientId=` listing and `GET /api/images/{id}` bytes (NIT-344); `POST /api/images/{id}/annotated` annotated copy (NIT-348) |
| 10 | `/api/search` | `search:8080` | EPIC-05: `GET /practitioners?name=`, `GET /practitioners/{id}/patients`, `GET /practitioners/{id}/encounters?date=`, `POST /patients` (JSON body, so a personnummer is never in a URL or Envoy's access log) |
| 11 | `/auth` | `keycloak:8080` | Keycloak: login pages, tokens, admin console (Lab 3, NIT-978) |
| 12 | `/` | `mediportal:80` | the React app and its static files |

**How matching works.** Kubernetes `Prefix` matches **whole path segments**: `/api/patients` matches
`/api/patients` and `/api/patients/me/notes`, but not `/api/patientsfoo`. That is why rules 2 and 3 are separate:
`/api/journal-access` does not match `/api/journal-access-requests`. When several rules match, the **longest prefix
wins**, so `/` (rule 12) only gets requests that no other rule matched.

**What is not routed, so it can't be reached from outside:**

| Path | Why it stays internal |
|---|---|
| `/internal/**` | Service-to-service calls (D2–D6), protected by a service token (NIT-327) |
| `/actuator/**`, `/q/health/**`, `/health` | Kubernetes probes call pods directly, not through the Ingress |
| `/v3/api-docs`, `/swagger-ui`, `/q/openapi`, `/openapi.json`, `/docs` | Developer docs; read them with port-forward (below) |

No rule points at them, so they fall through to rule 12 (`/`) like any unknown path, including unknown `/api/...`
paths. The MediPortal nginx then answers with its SPA page or a 404. No backend service is ever reached through
these paths from outside the cluster. (Checked with a script: all 34 paths MediPortal calls today route to the
intended service, and `/internal/*`, `/actuator/*` and `/v3/api-docs` land on `mediportal`.)

### OpenAPI per service

Every service publishes its own spec. It is the contract that MediPortal (NIT-338) and the Hurl tests (EPIC-06) rely
on, and it must match the endpoint tables in [§2](#2-endpoints).

| Service | Spec | UI | Tooling |
|---|---|---|---|
| identity, clinical, messaging | `/v3/api-docs` | `/swagger-ui.html` | springdoc (already in Lab 1) |
| search | `/q/openapi` | `/q/swagger-ui` | `quarkus-smallrye-openapi` |
| images | `/openapi.json` | `/docs` | a static OpenAPI 3 document (`services/images/src/openapi.ts`) served by `@fastify/swagger` |

Reading a spec in the cluster:

```bash
kubectl port-forward svc/identity 8091:8080
# then open http://localhost:8091/swagger-ui.html
```

### Local development without Kubernetes (Vite proxy)

So that the browser sees one origin in dev too, MediPortal's Vite dev server (`npm run dev`) and `vite preview` forward
`/api/*` with the same prefixes as the Ingress (NIT-338, `MediPortal/apiProxy.ts`). `apiClient.ts` uses relative
paths (`/api/...`); there is no `VITE_API_BASE_URL` or `http://localhost:8080` any more, and MediPortal no longer
needs the monolith. One origin means that no CORS is involved (Clinical and Messaging have no CORS configuration at
all). Keycloak is not forwarded: the browser opens it at its own address (`VITE_KEYCLOAK_URL`, default
`http://localhost/auth`, the cluster's).

| Prefix | → |
|---|---|
| `/api/auth`, `/api/journal-access`, `/api/journal-access-requests`, `/api/health` | `http://localhost:8091` |
| `/api/patients`, `/api/practitioners`, `/api/organizations` | `http://localhost:8092` |
| `/api/messages` | `http://localhost:8093` |
| `/api/search` | `http://localhost:8094` (Search, EPIC-05; override with `MEDIPORTAL_SEARCH_URL`) |
| `/api/images` | `http://localhost:3000` (Images, EPIC-04, NIT-345; override with `MEDIPORTAL_IMAGES_URL`) |

Plain Vite proxy keys match by string prefix, so `/api/journal-access` would also catch `/api/journal-access-requests`.
`apiProxy.ts` therefore uses regular-expression keys that match **whole segments**, like the Ingress:
`/api/journal-access` and `/api/journal-access-requests` are separate rules, `/api/patientsx` matches nothing, and
`/internal/**`, `/actuator/**` and every other unknown path are never forwarded. `tests/api-routing.test.ts` checks
every path MediPortal calls and runs a real Vite dev server against four fake services (routing, cookies both ways, a
multipart upload). The targets can be changed without touching code with `MEDIPORTAL_IDENTITY_URL`,
`MEDIPORTAL_CLINICAL_URL`, `MEDIPORTAL_MESSAGING_URL` and `MEDIPORTAL_IMAGES_URL` (read only by `vite.config.ts`,
never built into the bundle).

**Starting the services locally.** `infrastructure/local/start-services.ps1` starts Identity, Clinical and Messaging
(Windows PowerShell 5.1):

```powershell
.\infrastructure\local\start-services.ps1 -Database test        # medinexus_test, local in-memory FHIR server
.\infrastructure\local\start-services.ps1 -Database dev         # medinexus_db (asks for confirmation), KTH FHIR
.\infrastructure\local\start-services.ps1 -Database test -Detach; ...; .\infrastructure\local\start-services.ps1 -Stop
cd MediPortal; npm run dev                                         # http://localhost:5173
```

The database is never implicit: `-Database` is required, the script refuses a shell whose `DB_URL` points elsewhere,
and it first checks (read-only) that the chosen database has the three schemas with their service owners and no failed
Flyway migration. All services get `DB_PASSWORD` from `.env` and one `JWT_SECRET` (from the shell, else `.env`, else
random for the run); nothing secret is printed or logged. Logs go to `%LOCALAPPDATA%\MediCore\logs`, outside the repository. With
`-Fhir local` (the default for `test`) Clinical uses an in-memory FHIR server with one synthetic Practitioner, one
active Organization and one unregistered Patient for import (`infrastructure/local/LocalFhirStub.java`), so test data
never reaches the shared KTH server.

## 9. Authentication (JWT)

Every service accepts two kinds of user token while the login moves to Keycloak (Lab 3):

| | Keycloak's token (US-04.01) | MediCore's own token (Lab 2) |
|---|---|---|
| Used by | MediPortal (NIT-1001) | the API tests' login until NIT-1021, and service calls until NIT-1005 |
| Sent as | `Authorization: Bearer` | cookie `medicore_token`; service tokens as `Authorization: Bearer` |
| Signed with | RS256, Keycloak's private key | HS256, the shared `JWT_SECRET` |
| Issuer | `http://localhost/auth/realms/medicore` | `medicore` |

With both a Bearer header and the cookie, every service uses the header.

### Keycloak tokens (NIT-981, NIT-984, NIT-985, NIT-1019)

1. The service reads `iss` to choose the check. It is not verified yet, but each check uses only its own key and
   algorithm and requires its own issuer, so naming another issuer never gives a weaker check.
2. It checks the signature with Keycloak's public keys, the expiry (60 s clock skew), the issuer and the audience
   `medicore-api`.
3. It reads the user:

| Claim | Becomes | Rule |
|---|---|---|
| `account_id` | the account id (`identity.users.id`) | a positive whole number as text. `sub` is Keycloak's own user id and is never used |
| `realm_access.roles` | the role | exactly one of `PATIENT`, `DOCTOR`, `STAFF` |
| `typ` | – | must be `Bearer` (not an ID token) |
| `email` | the principal's e-mail | required |
| `given_name`, `family_name`, `fhirPatientId`, `fhirPractitionerId` | the same as in MediCore's own token | may be absent |

Anything missing or wrong gives **401**. After that the token is treated like MediCore's own: the role rules, principals
and controllers are the same.

| Service | Code |
|---|---|
| Identity, Clinical, Messaging | `services/common`, `security.jwt`: `IssuerRoutingJwtDecoder`, `KeycloakClaimsConverter` (translates the claims once, after verification) |
| Images | `src/auth/keycloak.ts` |
| Search | `security.KeycloakTokens`, `security.KeycloakKeys`, `security.BearerFirstMechanism` |

**Settings.** `KEYCLOAK_ISSUER` (compared as text) and `KEYCLOAK_JWKS_URL` (where the public keys are fetched). In the
cluster they differ, see [kubernetes.md §13](kubernetes.md). Without them a service uses `http://localhost/auth/...`,
the cluster's Keycloak seen from this computer. Neither is secret.

**The public keys** are fetched when the first Keycloak token arrives, so a service starts without Keycloak. They are
kept for 5 minutes, and fetched again earlier for an unknown key id. If Keycloak is down, the last keys stay usable for up
to 4 hours; a service that has none yet answers 401 and logs a warning.

**No cookie for Keycloak users.** Identity renews the login cookie on `GET /api/auth/me`, `GET /api/journal-access/me`
and a profile change, but only for someone who signed in with that cookie. Otherwise a Keycloak user would have a second
login that signing out of Keycloak doesn't end.

### Login, registration and account changes (US-03.02: NIT-1001, NIT-1002)

**Login.** MediPortal (`src/features/auth/keycloak.ts`, library `keycloak-js`) sends the browser to Keycloak's page,
where the user types the password. Keycloak sends it back with a one-time code, and MediPortal exchanges the code for
tokens. PKCE ties the code to the browser that started the login, so a stolen code is useless. MediPortal then asks
Identity's `GET /api/auth/me` which account and role it is.

- **The token is only in memory**, never in web storage or a cookie. After a reload a hidden frame
  (`public/silent-check-sso.html`) gets a new one, as long as Keycloak's session lasts (30 minutes without use, at most
  10 hours).
- `apiClient.ts` adds `Authorization: Bearer` to **every** call and renews the token first if it is valid for less than
  30 seconds. Cookies are never sent, so CSRF is not possible.
- **Images** are fetched the same way and shown from memory (`StoredImage.tsx`), because an `<img src>` can't carry a
  token. Thumbnails still load only when they come into view.
- A login without a MediCore account (no `account_id`) gets a clear message and can only sign out.

**Registration.** Our form stays, because it asks for the personnummer. Identity saves the account, creates the Keycloak
user with the same `account_id` and the role PATIENT, and commits last. If Keycloak fails nothing is saved; if the
transaction is rolled back the Keycloak user is deleted. One gap is left: if the database connection breaks during the
commit itself, Identity can't know the result. It logs an error and keeps the login, and a new registration with the same
address replaces a login without an account. The patient then signs in once at Keycloak, with the e-mail filled in. The
form can't create a DOCTOR or STAFF account (400); [kubernetes.md §13](kubernetes.md) shows how to make one by hand.

**Account changes.**

| Change | Where |
|---|---|
| Password | Keycloak's own page, opened from the account page. MediPortal and Identity never see the new password |
| E-mail | Our form. Identity updates the account and Keycloak together. Needs a login from the last 5 minutes (`auth_time` in the token), else 403 `RECENT_LOGIN_REQUIRED` and MediPortal asks for the password again |
| Phone | Our form, only in MediCore |

**Logout** ends Keycloak's session, so nobody can continue in that browser without the password. An access token copied
before that works until it expires, at most 5 minutes.

**Identity's own login at Keycloak** (`keycloak/KeycloakUsers.java`) is the client `identity` with a secret. It may
manage the realm's users, not its settings.

**Not done yet:** a journal approval doesn't reach Keycloak, so a patient who signs in there gets no `fhirPatientId` and
can't open the journal (NIT-1020). Accounts from before Keycloak have no Keycloak user, and the old login and its
password hashes still exist (NIT-1021). Until then a password changed in Keycloak doesn't change the old login's.

### MediCore's own tokens (JWT cookie and service tokens)

The cookie is only used by the API tests now; MediPortal signs in through Keycloak (above).


Implemented in the monolith first (NIT-327), in the self-contained package `com.medinexus.medicore.security.jwt`,
which NIT-788 moved into the shared `services/common` module, so every Spring service verifies tokens the same way. Node
and Quarkus verify the same HS256 tokens with `jose` and `smallrye-jwt`. Search (EPIC-05) sets smallrye-jwt's rules in
code (`security.JwtVerification`, because the JWT Dev Service would otherwise replace the secret in dev/test) and checks
the claim shape in `security.MediCoreClaimsCheck`.

**How it works**

1. `POST /api/auth/login` checks the password, then signs a JWT and sets it as the cookie `medicore_token`
   (`HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age=1800`; `Secure` when `JWT_COOKIE_SECURE=true`). There is no
   HTTP session and no `JSESSIONID`.
2. On every request, Spring Security's OAuth2 resource server reads the token from the cookie, or from an
   `Authorization: Bearer` header for service calls. It checks the signature, expiry (60 s clock skew), issuer
   and claim shape, then turns the claims into the same `UserDto` principal the controllers used before. Any
   failure gives **401**.
3. `GET /api/auth/me`, `GET /api/journal-access/me` and a profile e-mail change **re-issue** the cookie from the
   account as stored now. The 30 minutes therefore slide while MediPortal is in use, and new claims, such as a
   `fhirPatientId` after journal access is approved, take effect without signing in again.
4. `POST /api/auth/logout` overwrites the cookie with an expired one.

**User token claims**

| Claim | Example | Notes |
|---|---|---|
| `iss` | `medicore` | required on every token |
| `sub` | `42` | account id (`identity.users.id`) |
| `typ` | `user` | `user` or `service` |
| `role` | `PATIENT` | `PATIENT`, `DOCTOR`, `STAFF` (`SERVICE` for service tokens) |
| `email`, `givenName`, `familyName` | | for the principal; names may be absent |
| `fhirPatientId` / `fhirPractitionerId` | `syn-patient-1` | only if the account is linked (D1) |
| `iat`, `exp` | | 30 minutes apart |

Never in a token: password hash, personnummer, phone number, clinical data. The payload is signed, not encrypted:
anyone holding the cookie can read it. `HttpOnly` keeps it away from page scripts.

**Service tokens.** `JwtTokenService.serviceToken("clinical")` signs a 60-second token with `typ=service`,
`role=SERVICE` and `sub=<service name>`. It is sent as `Authorization: Bearer …` to `/internal/**`, which accepts
**only** `ROLE_SERVICE`. User tokens get 403 there, and service tokens get 403 on every user endpoint.

**Key.** One HS256 secret, `JWT_SECRET` (at least 32 bytes), shared by all services through a Kubernetes Secret
(EPIC-03). Startup fails without it. The secret is never logged (`JwtProperties.toString()` hides it). Tests use a
fixed test-only key in `services/monolith/src/test/resources/config/application.properties`.

**CSRF.** No CSRF tokens. The browser never sends a `SameSite=Strict` cookie on a request started by another site,
and behind the Ingress (and the Vite proxy in dev, §8) the frontend and the API share one origin. MediPortal sends no
cookie and no CSRF token, and Identity's old `GET /api/auth/csrf` no-op was removed in NIT-338 (the monolith keeps its copy).

**Trade-offs (accepted for Lab 2)**

- **Logout can't revoke a token.** Logout removes the cookie from that browser, but nothing on the server remembers
  the token. A token copied before logout keeps working until it expires, at most 30 minutes. The same applies
  after a password change. Covered by `JwtCookieAuthenticationIntegrationTest.aCopiedTokenStaysValidUntilItExpires…`.
  The Lab 1 session could be invalidated; a stateless token can't without a server-side blocklist, which would
  bring back the shared state we removed. Keycloak's access tokens in Lab 3 behave the same way.
- **One shared key.** With HS256, any service that holds the key could also sign a user token. RS256 (Identity
  signs with a private key, the others verify with the public key) avoids that, but services would then need
  another way to get service tokens. Lab 3 moves signing to Keycloak (RS256), and the verification code barely
  changes.
- **A changed role or deleted account** is noticed on the next `GET /api/auth/me`, which re-reads the database and
  returns 401 for a deleted account. Other endpoints trust the token until it expires.

## 10. Error format and timeouts

**One error body everywhere** (`common.exception.ApiError`):

```json
{"status":409,"error":"Conflict","message":"The request conflicts with the current state.","code":"EMAIL_TAKEN"}
```

- `message` is a fixed text chosen by status, **never** an exception message or user input, so an error can't
  leak a name or personnummer.
- `code` is the machine-readable reason MediPortal reads (`VERSION_CONFLICT`, `PERSONNUMMER_TAKEN`, …). It is left
  out when there is none.
- **Who produces it:**
  - Each controller's own `@ExceptionHandler`s keep their status codes and codes, and return `ApiError`.
  - `GlobalExceptionHandler` catches everything else: malformed input 400, wrong method 405, wrong content type 415,
    unknown 500.
  - The security filters write the same JSON for 401 and 403.
- Logs name only the exception type and where it was thrown.

**Status codes for failures of other systems**

| Cause | Status |
|---|---|
| FHIR server or another MediCore service timed out or is unreachable | **503** |
| FHIR server or another MediCore service answered with something invalid or an error | **502** |
| FHIR server rejected the request (4xx), on clinical write endpoints | **422** |

**Timeouts**

| Outgoing call | Connect | Read | Where |
|---|---|---|---|
| HAPI FHIR | 10 s | 30 s | `medinexus.fhir.*-timeout` (unchanged from Lab 1) |
| Another MediCore service (`/internal/**`) | 3 s | 10 s | `common.http.ServiceClients` |

`ServiceClients.forService("http://identity:8080")` gives a `RestClient` with these timeouts. It also adds a fresh
service token to every request. There are no retries, because a retried write could be applied twice.

## 11. Repository layout and Maven modules

```
pom.xml                       parent: Spring Boot and dependency versions, module list (packaging: pom)
services/
  common/                     medicore-common (jar + test-jar): code every Spring service shares
  monolith/                   MediCore: the Lab 1 app, unchanged; removed at the EPIC-02 cut-over
  identity/                   Identity service, port 8091: accounts, login, journal access (NIT-329, NIT-330)
  messaging/                  Messaging service, port 8093 (NIT-335; code moves in NIT-336)
  clinical/                   Clinical service, port 8092: patients, medical records, all FHIR access, C1–C4
                              (NIT-332 foundation, NIT-333 features; see §14)
MediPortal/                   React frontend (npm, not part of the Maven build)
infrastructure/  docs/
```

**What is in `common`** (package names unchanged, so no imports changed):

| Package | Contents |
|---|---|
| `security.jwt` | JWT signing and verification, cookie, service tokens ([§9](#9-authentication-jwt)) |
| `common.exception` | `ApiError`, `GlobalExceptionHandler` ([§10](#10-error-format-and-timeouts)) |
| `common.http` | `ServiceClients` |
| `auth.entity.Role`, `auth.dto.UserDto` | the principal every service gets from the token (D1) |
| `patient.validation.Personnummer` | personnummer rules shared by Identity and Clinical (D8) |

The common **test-jar** carries `TestTokens` (real test-signed tokens) and `ApiErrorMatchers`, so every service's
tests check tokens and error bodies the same way.

**Commands** (from the repository root):

| Goal | Command |
|---|---|
| Build and test everything | `./mvnw clean verify` |
| Build one service plus what it needs | `./mvnw -pl services/monolith -am package` |
| Run a service | `./mvnw -pl services/monolith -am spring-boot:run` (or `services/identity`, …) |
| One test class | `./mvnw test -Dtest=AuthenticationControllerTest -Dsurefire.failIfNoSpecifiedTests=false` |
| Docker image | `docker build -f infrastructure/medicore/Dockerfile -t medinexus-medicore:local .` |

`-am` ("also make") builds the modules a service depends on in the same run, so nothing has to be installed to
`~/.m2` first. The parent sets `spring-boot.run.skip=true`; only runnable services set it to `false`, so
`spring-boot:run` never tries to start the parent or `common`. With `-Dtest=…`, Surefire needs
`-Dsurefire.failIfNoSpecifiedTests=false` because the other modules have no test of that name.

## 12. Internal API: Clinical endpoints used by Identity

Identity has no FHIR access (D2, D6). Whenever it needs a fact about a FHIR Patient or Practitioner, it calls these
`/internal/**` endpoints with a **service token** (`ServiceClients`, [§10](#10-error-format-and-timeouts)).
**Clinical owns them.** Until the Clinical service exists, the **monolith** serves them (NIT-330), and Identity
reaches them at `CLINICAL_URL` (default `http://localhost:8080`). When Clinical is built (US-02.02), it implements
exactly this contract and `CLINICAL_URL` becomes `http://localhost:8092` (in Kubernetes `http://clinical:8080`).

**For all six endpoints (C1–C6):**
- They accept only `Authorization: Bearer <service token>` (`ROLE_SERVICE`). A user token gets 403, no token 401.
- A FHIR id must match `[A-Za-z0-9.-]{1,64}`, otherwise 400.
- FHIR failures: not found (404/410) gives **404**; timeout or unavailable gives **503**; an invalid response gives
  **502**. Every error uses the `ApiError` body.

| # | Request | Response 2xx | Used by |
|---|---|---|---|
| C1 | `GET /internal/patients/registered?personnummer=YYYYMMDDNNNN` | `200 {"records":[{"id":"…","personnummerStatus":"VALID","personnummer":"…"}]}` | `JournalAccessMatcher`: which registered patients match the account's personnummer |
| C2 | `GET /internal/patients/{id}` | `200 {"id","givenNames":[…],"familyName","personnummerStatus","personnummer","gender","birthDate"}` | `JournalAccessService`: the record a doctor reviews, and the personnummer check on approve |
| C3 | `POST /internal/registry/{id}` | `204` (the Patient exists in FHIR and is now in the registry; registering again changes nothing) | provisioning: link an account to an existing Patient (D5, D6) |
| C4 | `GET /internal/practitioners/{id}` | `204` (the Practitioner exists in FHIR) | provisioning: link an account to an existing Practitioner (D6) |
| C5 | `GET /internal/patients/registered-ids` | `200 {"ids":["…"]}` (sorted, possibly empty) | **Search** (NIT-353): restricts every patient search to these ids |
| C6 | `GET /internal/patients/{id}/exists` (NIT-341) | `204`, no body (the Patient is in the registry **and** exists in FHIR); otherwise `404` | **Images**: before an upload or an annotated copy is stored |

**C5 (Search, EPIC-05).** Search calls it with its own 60-second service token (`sub=search`, signed with `JWT_SECRET`
by `security.ServiceTokens`) before every patient search, then sends the ids to FHIR as `_id` in a form-encoded
`POST /Patient/_search` (a GET URL would grow too long with many registered patients). Ids only: no names or
personnummer. An empty list gives an empty result without calling FHIR.

**Numbering.** EPIC-04 and EPIC-05 were built in parallel and both called their new endpoint C5. At the merge the
Search endpoint, which reached `dev` first, kept C5 and the Images endpoint became C6; both URLs are unchanged.

**Details:**
- **C1** searches FHIR **only among registered patients** (the same exact-personnummer search as Lab 1's matcher). It
  returns every hit with its personnummer verdict from `PatientPersonnummer`: `personnummerStatus` is one of `VALID`,
  `AMBIGUOUS`, `INVALID` or `MISSING`, and `personnummer` is the canonical 12-digit value for `VALID`. An empty
  registry, or no hit, gives `{"records":[]}`. A personnummer that isn't 12 digits gives 400. Identity decides what
  a hit means (free, linked elsewhere, ambiguous), because only Identity knows the accounts.
- **C2** answers only for a **known** patient (registered, or linked to an account). It gives 404 for others, and
  502 if FHIR returns a different Patient than the one asked for. `givenNames`/`familyName` come from the official
  name (else the first name). `personnummer` is canonical when `VALID`, otherwise the first stored value.
  `gender`/`birthDate` are as in FHIR.
- **C6** answers with a status only, never personal data. It checks the registry first (an unregistered id gives 404
  without a FHIR call), then reads the Patient: 404/410 from FHIR, or no Patient, gives 404; a different Patient than
  the one asked for gives 502. Any service token may call it (like C1–C4, `/internal/**` requires `ROLE_SERVICE`);
  the Images service signs its token as `images`. C5 and C6 are tested in `ClinicalInternalControllerTest` together with C1–C4.
- **C3** reads the Patient first. 404 if it doesn't exist; otherwise it records the id in `registered_patients`
  (`registered_by` empty, because an operator did it, not an account).

**Status (NIT-330):** the monolith serves C1–C4 in `internal.ClinicalInternalController`, tested by
`ClinicalInternalControllerTest`. Identity calls them through `clinicalapi.ClinicalClient`, tested against a fake
Clinical by `ClinicalClientTest`. The logic that turns FHIR identifiers into a personnummer verdict
(`PatientPersonnummer`) and picks the record's name stays on the Clinical side. Identity only decides what a verdict
means for an account.

**Status (NIT-333):** the Clinical service serves C1–C4 itself (`internal.ClinicalInternalController`, moved unchanged,
tested by Clinical's `ClinicalInternalControllerTest`), and Identity's `CLINICAL_URL` defaults to
`http://localhost:8092`. The monolith still serves the same contract on 8080 until the cut-over (§14).

**One behaviour changed in the split:** if FHIR returns a different Patient than the one asked for, approving journal
access now fails with **502** (Clinical's answer to an invalid FHIR response). Before the split it failed with the
conflict `FHIR_PATIENT_MISSING`. It's a FHIR fault, not something the doctor can fix.

## 13. Internal API: Identity endpoints used by Messaging

Messaging has no accounts table (D4). Whenever it needs to know who the **other** person in a conversation is, it
calls these endpoints on Identity with a **service token**. The caller's own id and role come from the JWT (D1), so
they are never looked up. Messaging reaches Identity at `IDENTITY_URL` (default `http://localhost:8091`, in
Kubernetes `http://identity:8080`).

**For both endpoints:**
- They accept only `Authorization: Bearer <service token>` (`ROLE_SERVICE`). A user token gets 403, no token 401.
- The answer holds the **public directory fields only**: `id`, `displayName`, `role`. Never e-mail, personnummer,
  phone number or FHIR ids.
- `displayName` is first and last name. Without stored names it is `Doctor #4`, `Staff #5` or `Patient #6`
  (the Lab 1 rule, moved here from `MessageService`).
- Exactly one of `ids` and `roles` must be given. Anything else, a malformed id or role, or more than 200 ids gives
  **400**. Errors use the `ApiError` body.

| # | Request | Response 200 | Used by (Messaging) |
|---|---|---|---|
| I1 | `GET /internal/users?ids=4,7,9` | `{"users":[{"id":4,"displayName":"Ali Khan","role":"PATIENT"}, …]}`, sorted by id; unknown ids are left out | the names and roles of a list's counterparts (one call per list); the existence and role check of one recipient |
| I2 | `GET /internal/users?roles=DOCTOR,STAFF` | the same shape, everyone with those roles, sorted by name (case-insensitive), then role, then id | the recipient list a patient picks from |

**How Messaging uses them** (`identityapi.IdentityClient`, `messaging.service.MessageService`):
- The list queries (`conversations`, `inbox`) group `messages` by the other account's id
  (`MessageRepository.findCounterparts`), then ask I1 for all those ids in one call (split into batches of 200).
  Counterparts with the wrong role, or unknown to Identity, are left out. This replaces the Lab 1 SQL join on
  `users` and its role filter. The order (newest first, then lowest id) comes from the query.
- The inbox shows a patient only after they have written to the professional (`incomingCount > 0`), as in Lab 1.
- Sending, replying and opening a thread check the other account with I1. Unknown gives **404**; wrong role gives
  **403**.
- If Identity is down or too slow, the request fails with **503** (an error answer from Identity gives **502**), and no
  message is saved.

**Behaviour changes in the split:**
- **Your own role comes from the token.** Lab 1 re-read the caller's role from `users` on every request. Now a
  token stays valid until it expires (30 min, [§9](#9-authentication-jwt)), the same trade-off as everywhere
  else. The other person's role is still checked live.
- **No foreign keys to accounts.** `messages.sender_id`/`recipient_id` can't reference `identity.users` across
  schemas (NIT-324). The service checks every recipient with Identity before saving instead. Deleting accounts
  doesn't exist in the app, so the old "deleting a participant is blocked" rule has nothing to protect.

## 14. Clinical service (NIT-333)

The clinical packages (`patient`, `medicalrecord`, `fhir`, `practitioner`, `organization`, `location`, `internal`)
were **copied** from the monolith into `services/clinical` with their tests and adapted to the service boundary.
Endpoints, roles (§2, §8) and the FHIR behaviour are unchanged. The monolith keeps its copy until the cut-over
(US-02.04); since NIT-338 MediPortal calls the services through the Vite proxy (§8), not the monolith.

**D1, the caller from the JWT.** `auth.service.SignedInAccounts` returns the signed-in account from the verified token
of the current request (`ClinicalAccount`: id, e-mail, role, `fhirPatientId`, `fhirPractitionerId`), and only for
that account itself (`sub` must equal the id, and only user tokens). Every `users.findById(principal.id())` became
`accounts.findById(...)`, and `PatientAccessService` checks the claims: DOCTOR/STAFF any registered Patient, a PATIENT
only the Patient in their own `fhirPatientId` claim, never one from the URL. It stays in Clinical, not `common` (as §5
first planned), because the monolith has a class with the same name on the same classpath as `common`.

**D5, the registry and accounts.** `PatientRegistry.isKnown`/`knownIds` only read `registered_patients`. Identity
answers the rest, with a service token:

| Request | Answer |
|---|---|
| `GET /internal/users/clinician-practitioner-ids` | `200 {"ids":["p-a",…]}`, the Practitioners linked to DOCTOR/STAFF accounts |
| `GET /internal/users/by-fhir-patient/{id}/contact` | `200 {"email","phoneNumber"}` of the linked PATIENT account; `404` if none; `400` for a malformed id |

The contact is extra information on a profile: if Identity can't answer, the profile is shown without it (and a
patient's own record still shows the e-mail from the token). The Practitioner list decides what may be saved in an
Encounter, so it fails closed: without Identity, listing and creating Encounters answer 503/502.

**D3, registration and import.** After a Patient is registered or imported, Clinical calls
`POST /internal/journal-access/patient-registered {"fhirPatientId","personnummer"}` (answer `200 {"matched":bool}`;
unknown fields, a malformed id or a non-canonical personnummer give 400). Identity re-matches an AWAITING_RECORD request
with `JournalAccessMatcher.onPatientImported`: PENDING only if exactly one free registered Patient has the personnummer
(asked through C1). Lab 1 attached a newly *registered* Patient directly; both cases now take the stricter path. A
failed call is logged and never undoes the registration or import.

**Transitional duplication (until the cut-over).** The monolith still contains the same clinical code and serves the
same endpoints and C1–C4 on 8080, with its own registry in schema `public`. Clinical's registry is
`clinical.registered_patients`. The two are not synchronised: a patient registered through the monolith (what
MediPortal uses today) is not in Clinical's registry until `migrate-lab1-data.sql` runs at the cut-over.

## 15. Clinical tests and database guard (NIT-334)

**Database guard.** Every test that connects to PostgreSQL (monolith, Identity, Messaging, Clinical) runs only when
`DB_URL` is exactly `jdbc:postgresql://localhost:5432/medinexus_test` (or `127.0.0.1`) and the service's database
password is set; otherwise it is skipped, never run against `medinexus_db` or another database
(`@EnabledIfEnvironmentVariable(named = "DB_URL", …)`). Without these variables `mvnw test` runs every other test.

**Scenario tests without a database.** `ClinicalServiceScenariosTest` starts the whole Clinical application on a random
port with real test-signed JWTs, a local stateful FHIR server and a local fake of Identity's internal API (D3, D5);
the registry is an in-memory stand-in. It covers registration → D3, a PATIENT reaching only the record in their token,
Practitioner choice through D5, Identity failures (fail closed for Encounters, profile without contact) and C1–C4
called like Identity calls them. Identity is a fake there: these are not end-to-end tests of running services.

**Fix found by these tests.** Clinical's JWT `ProviderManager` erased credentials after authentication, which removed
the verified `Jwt` that `SignedInAccounts` (D1) reads, so every clinical user request got 403 over HTTP. Clinical's
`SecurityConfig` now keeps the credentials (`setEraseCredentialsAfterAuthentication(false)`), as Spring's own
`JwtAuthenticationToken` does; `SecurityConfigTest` checks it.

**Verified against the test database.** With `DB_URL` set to `medinexus_test` (after `init-schemas.sql` and Flyway V1
in all three schemas), every database test of Common, Identity, Messaging and Clinical passes, and Identity and Clinical
were also checked together as running processes (JWT, service tokens, C1, C4, D3, D5) with a local FHIR server.

**Known failures outside US-02.02: 13 monolith tests.** With the database variables set, 13 of the monolith's
integration tests fail because they still expect Lab 1 behaviour that later tasks changed on purpose: 7 expect 403 for
a signed-in user without a CSRF token (CSRF was replaced by the `SameSite=Strict` cookie in NIT-327, §9), 5 expect an
empty error body (errors are `ApiError` JSON since NIT-328, §10), and 1 expects a bare list of Encounters (the endpoint
returns `{"encounters":[…],"complete":…}`). The access checks in the same tests (anonymous 401, wrong role 403) pass.
The monolith is not changed by US-02.02; these tests are updated or removed with the monolith (cut-over, NIT-338).
To check the new services only: `mvnw -pl services/common,services/identity,services/messaging,services/clinical test`.

**Regression of US-02.04 (NIT-340).** Three parts, all against `medinexus_test` only: MediPortal `npm test`, the Maven
run above with `DB_URL` set to the test database (every database test runs, none is skipped), and
`infrastructure/local/run-http-regression.ps1`: Identity, Clinical and Messaging as real processes with the local FHIR
server, MediPortal's Vite proxy, 117 HTTP checks of the Lab 1 flows with synthetic accounts, cleanup of exactly that
run's rows, and a read-only fingerprint showing that `medinexus_db` did not change (exit code 1 otherwise). How to
run it: `infrastructure/local/README.md`. What the automated checks cannot show is listed in
`docs/manual-browser-checklist.md`, to be walked through in a browser.

## 16. Cut-over of the development database (US-02.04)

Done on 2026-12-01 in `medinexus_db`, with the monolith stopped (container `medinexus-medicore` exited, nothing on
port 8080, no other session on the database):

1. Backup: `pg_dump -Fc` of `medinexus_db` and `pg_dumpall --globals-only --no-role-passwords`, kept outside the
   repository next to the earlier backup and verified (checksum, `pg_restore --list`).
2. Dry run of `infrastructure/database/migrate-lab1-data.sql` in one transaction ending in `ROLLBACK`. Its three
   `setval()` calls were left out of the dry run, because sequence changes are never rolled back in PostgreSQL. The
   database was identical afterwards.
3. The unchanged script, committed: 6 accounts to `identity.users`, 4 journal access requests to
   `identity.journal_access_requests`, 4 registered patients to `clinical.registered_patients` and 0 messages. Every
   column of every row matches `public` in both directions (ids and password hashes included), no relation points to a
   missing row, all constraints are validated, and the sequences continue after the copied ids.
4. The tables in `public` were left unchanged and are not dropped: they are the Lab 1 history and the rollback path.
   From now on only the services write; the monolith must not be started against `medinexus_db` again, or the two
   copies drift apart (the script refuses to run a second time).

Since then `start-services.ps1 -Database dev` runs Identity, Clinical and Messaging as `identity_svc`,
`clinical_svc` and `messaging_svc` on their own schemas of `medinexus_db`, and MediPortal reaches them through the
Vite proxy only. Known limitations: the migrated DOCTOR account has no `fhir_practitioner_id`, so no Practitioner can be
chosen for a new Encounter until an operator links one (`FhirIdentityProvisioning`, which checks it on the KTH FHIR
server through Clinical C4); and the manual browser checklist (`docs/manual-browser-checklist.md`) is still
**not manually verified**.

## 17. Images service (US-04.01)

The first Node.js service (NIT-341, NIT-342, NIT-343, NIT-868), in `services/images`: Node.js 24 LTS, TypeScript
(strict), Fastify 5, `jose` for JWTs, `pg` (node-postgres) for PostgreSQL, `node:test` for tests. It owns uploaded
patient images. Details, local start and tests: [`services/images/README.md`](../services/images/README.md).

**Endpoint:** `POST /api/images`, `multipart/form-data` with exactly the fields `file` and `patientId`. DOCTOR and STAFF
only. Answers `201` with metadata only (`id`, `patientId`, `originalId`, `contentType`, `size`, `createdBy`,
`createdAt`), never the bytes and no `Location` header. Reading: see *Listing and retrieval* below. Health:
`/health/live` (no external dependency), `/health/ready` and `/health` (UP once the migrations have run and the
database answers). OpenAPI: `/openapi.json`, UI at `/docs`.

**Request flow** (cheapest and safest check first; nothing is stored unless every step passes):

1. `onRequest` hook, before the body is read: token from `Authorization: Bearer` first, else the first non-blank
   `medicore_token` cookie (as `CookieBearerTokenResolver`); no or invalid token **401**, a service token or PATIENT
   **403**. A request must arrive within 120 s, so slow uploads cannot hold the upload slots.
2. Multipart form with hard limits (one file of at most 10 MiB, one field, no other parts): too large **413**
   `FILE_TOO_LARGE` (the stream stops at the limit), anything unexpected **400**, not multipart **415**. At most
   `MAX_CONCURRENT_UPLOADS` (4) uploads are held in memory at once; more get **503** `UPLOADS_BUSY`.
3. `patientId` in the FHIR id format `[A-Za-z0-9.-]{1,64}` (**400** `PATIENT_ID_REQUIRED`/`PATIENT_ID_INVALID`) and a
   file (**400** `FILE_REQUIRED`).
4. The bytes decide the type, not the file name or declared MIME type: a complete PNG (all chunk CRCs, IHDR rules, the
   inflated pixel data has exactly the size the header promises) or an 8-bit baseline/extended/progressive JPEG that
   passes three checks: its segment structure (tables, frame, scans, nothing after EOI); for sequential JPEGs, a walk
   of every Huffman code of the compressed data (legal codes and coefficients, restart markers in order, data ending
   exactly with the last block); and a complete decode with libjpeg-turbo (`sharp`/libvips, any warning rejects;
   one decode at a time, 20 s timeout). Otherwise **400** `IMAGE_TYPE_UNSUPPORTED` or `IMAGE_INVALID`; more than 50
   megapixels, or a progressive JPEG needing more than 128 MiB of coefficients, **400** `IMAGE_DIMENSIONS_TOO_LARGE`.
   The stored bytes are always exactly the uploaded ones.
5. Clinical C6 with a 60-second service token (`sub=images`), 3 s connect and 10 s response timeout, no retries: 204
   continues, 404 gives **404** `PATIENT_NOT_FOUND`, no answer in time **503**, any other answer **502**.
6. One parameterized `INSERT` with a server-generated UUID; the client's file name is never stored or used as a
   path. Database unreachable **503**, other database errors **500**.

Every error is the `ApiError` body of [§10](#10-error-format-and-timeouts) with the same fixed messages and Spring 7
reason phrases. Logs never contain the cookie, the `Authorization` header or image bytes (pino redaction); an upload is
logged with its id, size and type only.

**Listing and retrieval (US-04.02, NIT-344).** Both answer PATIENT, DOCTOR and STAFF; who sees what is decided only
from the signed token and the patient of the request or of the stored image (`imageAccess.ts`), the same rule as
Clinical's `PatientAccessService`: DOCTOR and STAFF any patient, a PATIENT only the record in the `fhirPatientId` claim
(**403** for another patient and for a PATIENT without a linked record, checked before the database is asked). Reads
never call Clinical: a patient without images, or unknown to MediCore, simply gives an empty list (DOCTOR, STAFF).

- `GET /api/images?patientId=&limit=&cursor=`: `{"images": [ImageMetadata…], "nextCursor": string|null}`, newest first
  (`created_at DESC, id`), metadata only (the size comes from `octet_length`, the bytes are never read). `limit` 1–100,
  default 50. Cursor (keyset) pagination: `nextCursor` is an opaque base64url value holding the last row's
  `created_at` to the microsecond and its id; the next page is read from the index
  `(patient_id, created_at DESC, id)` after that position, so images uploaded meanwhile never shift or repeat pages
  and a page costs the same however many images a patient has. **400** `PATIENT_ID_REQUIRED`, `PATIENT_ID_INVALID`,
  `LIMIT_INVALID`, `CURSOR_INVALID` (anything this service did not issue).
- `GET /api/images/{id}`: exactly the stored bytes with their `Content-Type` and `Content-Length`. **400**
  `IMAGE_ID_INVALID` (not a UUID, before the database), **404** `IMAGE_NOT_FOUND`, **403** as above. The bytes are read
  with `substring` in 1 MiB chunks, each only when the client has taken the previous one, so a download holds about
  two chunks in memory whatever the image size (`EXTERNAL` storage lets PostgreSQL fetch only the needed TOAST
  chunks). At most `MAX_CONCURRENT_DOWNLOADS` (8) downloads run at once; up to 32 more wait at most 10 s, then
  **503** `DOWNLOADS_BUSY`. A download that takes longer than 120 s (a client that does not read) is cut off. An
  image that changes or disappears during a download ends it early instead of sending wrong bytes. No `HEAD`.
- Headers: every answer `X-Content-Type-Options: nosniff`; everything under `/api/`, errors included,
  `Cache-Control: private, no-store`; image bytes also `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin`, `Content-Disposition: inline` (no file name) and
  `Referrer-Policy: no-referrer`.

**MediPortal (NIT-345).** `src/features/images/`: an *Images* card on the patient profile (DOCTOR, STAFF: gallery and
upload) and on *My Medical Record* (PATIENT: gallery only). The thumbnails are the stored images scaled by CSS
(`object-fit: cover`) and loaded lazily (`loading="lazy"`), since no separate thumbnails are stored; a click opens the
full image in a native `<dialog>`. *Load more images* follows `nextCursor`. The upload sends `multipart/form-data`
with `fetch` (`apiPostForm`), checks type and size first, and shows a pending state (fetch has no upload progress);
after a successful upload the gallery is read again from the first page. Annotated copies carry an *Annotated*
badge; a DOCTOR can annotate an original (below).

**Annotated copies (US-04.03: NIT-347, NIT-348, NIT-349).** A DOCTOR draws on an original image and saves the result
as a **new** image; the original is never changed.

- `POST /api/images/{id}/annotated` (DOCTOR only; 401, 403 for STAFF, PATIENT and service tokens, decided before the
  body is read): `multipart/form-data` with exactly one part, `file`, a PNG within the upload limits (10 MiB, 50
  megapixels); any other part, `patientId` included, is **400** `MULTIPART_INVALID`, because the copy always
  belongs to the original's patient. Checks in order: id (**400** `IMAGE_ID_INVALID`), `Idempotency-Key` (**400**
  `IDEMPOTENCY_KEY_INVALID`), multipart (**415**), the original exists (**404** `IMAGE_NOT_FOUND`) and is an original
  (**409** `IMAGE_ALREADY_ANNOTATED`; a copy cannot be annotated again), an upload slot (**503** `UPLOADS_BUSY`,
  shared with uploads), the form and the PNG checks of an upload (**400**/**413**; JPEG is **400**
  `IMAGE_TYPE_UNSUPPORTED`), Clinical C6 for the original's patient (**404** `PATIENT_NOT_FOUND`, **502**/**503**),
  and only then one atomic `INSERT INTO images (…) SELECT $new, patient_id, id, 'image/png', $bytes, $doctor FROM
  images WHERE id = $original AND original_id IS NULL`: the patient is inherited inside the statement, so a copy can
  never point at another patient. **201** with the copy's metadata (`originalId` = the original).
- Duplicates: an original can have any number of copies; every deliberate save is a new one. A *retry of the same
  submission* is made safe with `Idempotency-Key: <UUID>`: MediPortal creates one key per submission (kept while the
  user retries, a new one after any further edit). The copy's id is derived from (doctor, original, key) with SHA-256
  and the insert is `ON CONFLICT (id) DO NOTHING`, so a repeated submission (a lost answer, a timeout, two requests
  at once, also after a restart) gives **200** with the stored copy and `Idempotency-Replayed: true`; the same key
  with other bytes gives **409** `IDEMPOTENCY_KEY_REUSED`. Without the header each request creates a copy.
- Reading and authorization are those of any image: copies appear in the patient's gallery (a PATIENT sees the copies
  in their own linked record), are downloaded byte for byte, and there is no UPDATE or DELETE endpoint.
- Editor (MediPortal, `src/features/images/editor/`): native HTML Canvas, no canvas framework.
  `annotationModel.ts` keeps the annotations as vectors in **image pixels** (strokes as point lists, texts with
  position, size and color), with bounded history (100 undo steps, 500 annotations, 5 000 points per stroke, 100 000
  in all, texts of at most 200 characters). `annotationRenderer.ts` draws the same model on two canvases: the
  display canvas (sized to the stage, backing store × `devicePixelRatio`, capped at 16 megapixels) and, on save, a
  separate export canvas at the image's own resolution, which is encoded with `toBlob('image/png')` and released.
  `ImageEditor.tsx` is a modal `<dialog>` with Pointer Events (mouse, touch and pen, pointer capture,
  `pointercancel` discards the stroke, coalesced events for smooth lines), tools Draw and Text, six named colors, line
  width, text size, Undo (also Ctrl/⌘+Z, not while typing in the text field), moving a text by dragging or with the
  arrow keys, Save and Cancel. Escape and Cancel ask before discarding unsaved annotations; `beforeunload` asks before
  the page is closed or reloaded while there are unsaved annotations or a save is running. `annotationSave.ts` guards
  against double submissions (one save at a time) and keeps the submission (bytes and key) for a retry.
- Large images: if the exported PNG is over 10 MiB (or the browser cannot create a canvas that large), nothing is
  sent; the editor says so and offers an explicit **Save at W × H pixels** button with the proposed smaller size. The
  image is never scaled down without that confirmation, and the result is checked against 10 MiB again before it is
  sent. The original keeps its full resolution; the dimensions of a copy may therefore differ from the original's.
- What the modal does **not** prevent: the browser's own back/forward buttons and links typed into the address bar
  change MediPortal's route without `beforeunload` (MediPortal uses `BrowserRouter`; React Router's `useBlocker`
  needs a data router), so the editor is closed and unsaved annotations are lost; a browser may also skip the
  `beforeunload` prompt when the user has not interacted with the page, and mobile browsers often never show it. An
  expired session (30 minutes) makes Save fail with a message; the annotations stay in the editor until it is closed.

**JWT compatibility.** Verification follows the Java contract exactly: HS256 only, key = the UTF-8 bytes of
`JWT_SECRET`, issuer `medicore`, `exp` required with 60 s clock skew (also for `nbf`), `typ` header absent or `JWT`,
`exp` after `iat` (Spring's `Jwt` class refuses anything else), and `MediCoreClaimsValidator`'s claim rules (user
token: positive `long` account id, role PATIENT/DOCTOR/STAFF, `email`; service token: role SERVICE and a service
name). `test/javaContract.test.ts` runs both implementations on the same 45 tokens, including the clock-skew edges.

**Storage (NIT-342).** Table `images.images`: `id uuid` PK, `patient_id varchar(64)` (FHIR id format check),
`original_id uuid` nullable, referencing `images(id)` `ON DELETE RESTRICT` (set on annotated copies; NULL on
originals), `content_type` (`image/png` or `image/jpeg`), `data bytea` (1 byte to 10 MiB, stored `EXTERNAL`: uncompressed
TOAST, since PNG and JPEG are compressed already), `created_by bigint` (> 0, the account id from the token),
`created_at timestamptz`. Indexes: `(patient_id, created_at DESC, id)` for a patient's images, and `original_id`.
Migrations are SQL files (`services/images/migrations/V<n>__<name>.sql`) applied in order by the service at startup,
with SHA-256 checksums in `images.schema_migrations` (a changed applied file stops the service, like Flyway; the
checksum is taken after CRLF → LF so a Windows checkout matches the LF file in Git, and `.gitattributes` checks out
`*.sql` with LF), all in one
transaction under a PostgreSQL advisory lock, so replicas starting together don't collide. `images_svc` can't create
schemas, so the schema and user come from `provision-images.sql` ([§7](#7-database-schemas)).

**Capacity.** The bytes live in the same PostgreSQL as everything else, so its disk is the limit: locally the Docker
volume `medinexus-postgres-data`, in Kubernetes the claim `data-postgres-0`. See
[`docs/kubernetes.md`](kubernetes.md#11-images-service-nit-868) for the cluster's numbers and what to do before they
matter.
