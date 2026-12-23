# MediNexus

A patient journal system: the **MediPortal** web frontend and the **MediCore** backend microservices, run locally on
Kubernetes (kind). Patient data comes from an external FHIR server (KTH's HAPI FHIR R4), which MediCore only reads.

| Component | Technology | Owns | Cluster port (local dev port) | Details |
|---|---|---|---|---|
| MediPortal | React, TypeScript, Vite (nginx in the cluster) | – | 80 → 8080 (5173) | [MediPortal/README.md](MediPortal/README.md) |
| Identity | Spring Boot | accounts and their Keycloak users, journal access requests | 8080 (8091) | [docs/architecture.md](docs/architecture.md) |
| Clinical | Spring Boot | the patient registry, FHIR reads | 8080 (8092) | [docs/architecture.md](docs/architecture.md) |
| Messaging | Spring Boot | messages between patients and staff | 8080 (8093) | [docs/architecture.md](docs/architecture.md) |
| Images | Node.js, Fastify | patient images and annotated copies (EPIC-04) | 3000 (3000) | [services/images/README.md](services/images/README.md) |
| Search | Quarkus | read-only patient and practitioner search in FHIR (EPIC-05) | 8080 (8094) | [services/search/README.md](services/search/README.md) |
| PostgreSQL | PostgreSQL 18 | one schema and user per service | 5432 | [infrastructure/database/README.md](infrastructure/database/README.md) |

In the cluster Contour/Envoy routes `http://localhost` by path: `/api/auth`, `/api/journal-access*` and `/api/health` to
Identity, `/api/patients`, `/api/practitioners` and `/api/organizations` to Clinical, `/api/messages` to Messaging,
`/api/images` to Images, `/api/search` to Search, and everything else to MediPortal. Service-to-service endpoints
(`/internal/**`, e.g. Clinical's C5 for Search and C6 for Images) are never routed. Data ownership:
[infrastructure/DATA_OWNERSHIP.md](infrastructure/DATA_OWNERSHIP.md).

## Quick start (local Kubernetes)

Needs Docker, kind and kubectl. Windows PowerShell:

```powershell
.\k8s\cluster-up.ps1     # kind cluster + Contour + build and load the six images
.\k8s\deploy.ps1         # secrets + kubectl apply -k k8s/ + provisioning + wait  ->  http://localhost
.\k8s\redeploy.ps1 search   # after a code change: build, load and restart one service (or all without a name)
```

macOS / Linux: the same scripts with `.sh`, run with `bash` (`bash k8s/cluster-up.sh`, `bash k8s/deploy.sh`). Full guide
with troubleshooting and the verification tests: [docs/kubernetes.md](docs/kubernetes.md) and [k8s/README.md](k8s/README.md).

## Cloud (cbhcloud)

PostgreSQL and Keycloak run as cbhcloud Deployments (NIT-991, NIT-1089). Setup, checks and pitfalls:
[docs/cloud.md](docs/cloud.md).

## Tests

| What | Command |
|---|---|
| Spring Boot services | `.\mvnw.cmd -pl services/common,services/identity,services/clinical,services/messaging test` (needs the local test database, [infrastructure/database/README.md](infrastructure/database/README.md)) |
| Search | `.\mvnw.cmd -f services/search test` |
| Images | `cd services/images; npm test` (database and Java contract tests: [services/images/README.md](services/images/README.md)) |
| MediPortal | `cd MediPortal; npm test; npm run lint; npm run build` |
| The running cluster | `node k8s/tests/verify-platform.mjs --keep`, then `verify-data`, `verify-replicas`, `verify-images`, `verify-search` and MediPortal's `npm run test:browser` / `test:browser:search`, then `verify-platform.mjs --cleanup` ([docs/kubernetes.md](docs/kubernetes.md) §10) |

Line endings: `.gitattributes` keeps `*.sh` and `*.sql` with LF on every platform (the Images service checksums its SQL
migrations); `HELP.md` is the Spring Initializr reference page.
