# MediCore on local Kubernetes (kind)

How to run the whole MediCore platform (PostgreSQL, Keycloak, Identity, Clinical, Messaging, Search, Images, MediPortal) in a local
Kubernetes cluster, update it, look into it and recover it (EPIC-03, US-03.02: NIT-365, NIT-366, NIT-363, NIT-367). The service
architecture itself is described in [architecture.md](architecture.md) (§7 schemas, §8 routes, §9 authentication).

## 1. Prerequisites

| Tool | Version used | Install |
|---|---|---|
| Docker Desktop | 29.8.1 (Linux containers; give it ≥ 4 CPUs and ≥ 6 GB memory) | docker.com |
| kind | 0.33.0 | Windows `winget install Kubernetes.kind` · macOS `brew install kind` |
| kubectl | 1.36.1 (kustomize 5.8.1 built in) | Windows `winget install Kubernetes.kubectl` · macOS `brew install kubectl` |
| Kubernetes in the cluster | 1.37.0 (`kindest/node`, pinned in `k8s/kind-config.yaml`) | via kind |
| Contour / Envoy | 1.33.8 / 1.38.9 | via `k8s/cluster-up.*` |

kubectl may differ by one minor version from the cluster (1.36–1.38 work with 1.37). Ports 80 and 443 on this
computer must be free. The cluster needs internet access: it pulls `postgres:18`, Keycloak and Contour's images, and Clinical
calls the KTH HAPI FHIR server.

**Platforms.** Every script exists twice: `*.ps1` for Windows PowerShell 5.1 / PowerShell 7 and `*.sh` for Bash
(macOS, Linux, Git Bash). The PowerShell scripts were run and verified on Windows 11 with Docker Desktop. The Bash
scripts were run in Git Bash on Windows against the same cluster (`cluster-up.sh --skip-build`, `deploy.sh`,
`redeploy.sh --skip-build`, and a refused `reset.sh --data`); **they have not been run on a Mac**. They use only Bash 3.2 features (the default on macOS) and the same `docker`, `kind` and `kubectl` commands.

## 2. Start everything (first time)

Windows (from the repository root):

```powershell
.\k8s\cluster-up.ps1     # kind cluster + Contour + build and load the 6 images   (~3-6 min the first time)
.\k8s\deploy.ps1         # secrets + kubectl apply -k k8s/ + provision + wait      (~2-3 min)
start http://localhost
```

macOS / Linux:

```bash
bash k8s/cluster-up.sh
bash k8s/deploy.sh
open http://localhost
```

The cluster's database starts empty: register accounts in MediPortal. (`k8s/load-test-data.*` can copy the rows of a
local development database into it; that copies real account data, so only use it with data that may be copied.)

## 3. The scripts

| Script (`.ps1` / `.sh`) | What it does | Safe to repeat |
|---|---|---|
| `k8s/cluster-up` | Creates the kind cluster `medicore` (or reuses it), installs or updates Contour, builds the images and loads them into the node. `-SkipBuild` / `--skip-build`: only load. | yes |
| `k8s/deploy` | Runs `generate-secrets` (creates `k8s/secrets.env`, or adds keys it lacks; never changes a value), runs `kubectl apply -k k8s/`, waits for PostgreSQL, provisions the Images schema and user (`provision-images.sql`, idempotent, §11) and Keycloak's database (`provision-keycloak.sql`, idempotent, §13), waits until all Deployments are ready and checks `http://localhost` (MediPortal, `/api/health`, and without a token `POST /api/images` and `GET /api/search/practitioners` = 401; Keycloak's realm `medicore` with the right issuer). | yes |
| `k8s/redeploy` | After a code change: builds the given services (default: all), loads them and runs `kubectl rollout restart`; waits for the new pods. Data is kept. `-SkipBuild` / `--skip-build`. | yes |
| `k8s/reset` | **Destructive**, asks you to type `medicore`: `-Data` / `--data` deletes the namespace `medicore` with the cluster's database; `-Cluster` / `--cluster` deletes the whole kind cluster. `-Yes` / `--yes` skips the question. | – |
| `infrastructure/build-images` | Builds `medicore-{identity,clinical,messaging,search,images,mediportal}:dev`. | yes |
| `k8s/generate-secrets` | Writes `k8s/secrets.env` with random values; if it exists, only adds the keys it lacks (e.g. `IMAGES_DB_PASSWORD`) and never changes an existing value. Called by every `deploy`. | yes |

Every script stops at the first failing step with a message that names the step and, where useful, what to check.
All `kubectl` calls use the context `kind-medicore`, so another cluster in your kubeconfig is never changed.

## 4. Everyday work

| Task | Command |
|---|---|
| Code of a service changed | `.\k8s\redeploy.ps1 clinical` (several: `identity mediportal`; the Node.js service: `images`) |
| A file in `k8s/` changed (ConfigMap, resources, Ingress, …) | `.\k8s\deploy.ps1` |
| Stop the cluster for the day | `docker stop medicore-control-plane` (data is kept); start: `docker start medicore-control-plane`, then wait ~1 min until `kubectl -n medicore get pods` shows all `1/1` (right after the start, `rollout status` can still report the old, ready state) |
| See what runs | `kubectl -n medicore get pods,svc,ingress` |
| Open the cluster's database | `kubectl -n medicore exec -it postgres-0 -- psql -U medinexus -d medinexus_db` |
| Scale a service | `kubectl -n medicore scale deployment/identity --replicas=3` (back with `--replicas=1`; `deploy` also resets it to the file's value) |
| Run the API tests (EPIC-06) | `.\tests\hurl\run-api-tests.ps1` / `bash tests/hurl/run-api-tests.sh` (§12) |

Use `kubectl config use-context kind-medicore` once, or add `--context kind-medicore` to every command.

## 5. Logs and inspection

| Question | Command |
|---|---|
| Logs of a service | `kubectl -n medicore logs deploy/identity` (follow: `-f`, last lines: `--tail=100`) |
| Logs of every replica | `kubectl -n medicore logs -l app=identity --prefix` |
| Logs before the last restart | `kubectl -n medicore logs <pod> --previous` |
| Why a pod doesn't start | `kubectl -n medicore describe pod <pod>` (Events at the bottom) |
| Recent events in the namespace | `kubectl -n medicore get events --sort-by=.lastTimestamp` |
| PostgreSQL's first-start script | `kubectl -n medicore logs postgres-0` |
| Ingress controller | `kubectl -n projectcontour logs deploy/contour` · `kubectl -n projectcontour logs ds/envoy -c envoy` |
| Which pods receive traffic | `kubectl -n medicore get endpointslices` |
| CPU and memory settings | `kubectl -n medicore describe deployment/clinical` |

## 6. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `kind create cluster` fails: port 80/443 | Another program uses the port. Windows: `Get-NetTCPConnection -LocalPort 80 -State Listen`; macOS: `lsof -i :80`. Stop it, or change `hostPort` in `k8s/kind-config.yaml`. |
| Pod `ErrImageNeverPull` | The image is not in the node: `.\k8s\cluster-up.ps1 -SkipBuild` or `.\k8s\redeploy.ps1 <name>`. |
| Pod stays `Init:0/1` | The init container waits for PostgreSQL: see `kubectl -n medicore logs postgres-0`. |
| `keycloak` stays `Init:0/1` after `kubectl apply -k k8s/` | Its database doesn't exist yet: only `deploy` creates it. Run `deploy`. |
| A change in `medicore-realm.json` has no effect | The realm is imported only when it doesn't exist: see §13. |
| Pod `CrashLoopBackOff` | `kubectl -n medicore logs <pod> --previous`. Typical: database password mismatch (below), missing `JWT_SECRET`. |
| `password authentication failed for user "identity_svc"` | `k8s/secrets.env` was replaced after the cluster's database was created; the database keeps its first passwords. Fix: restore the old file, or `.\k8s\reset.ps1 -Data` and `.\k8s\deploy.ps1` (empty database). |
| `http://localhost` gives an empty reply | Nothing deployed yet (Envoy opens port 80 only when an Ingress exists), or Envoy not ready: `kubectl -n projectcontour get pods`. |
| Old code still runs after `docker build` | The tag `:dev` doesn't change, so Kubernetes keeps the old pods: use `redeploy` (load + rollout restart). |
| Clinical answers 502/503 | The KTH FHIR server is unreachable from the cluster (internet, VPN). Identity and Messaging keep working. |
| Everything slow / pods `Pending` | Docker Desktop has too little memory: `kubectl describe pod` shows `Insufficient memory`. |

## 7. Recovery

| Situation | Steps |
|---|---|
| A pod is broken | Delete it: `kubectl -n medicore delete pod <pod>`. Its Deployment/StatefulSet creates a new one. |
| Application state is confused, data may go | `.\k8s\reset.ps1 -Data`, then `.\k8s\deploy.ps1`. Empty database, same passwords. |
| The cluster is broken | `.\k8s\reset.ps1 -Cluster`, then `.\k8s\cluster-up.ps1` and `.\k8s\deploy.ps1`. |
| Lost `k8s/secrets.env` but the cluster's data matters | Not recoverable from the file: the values live in the Secret `medicore-secrets-<hash>` of the namespace (`kubectl -n medicore get secret`). Without them, `reset -Data` is the way out. |

`reset` never touches `k8s/secrets.env`, other Docker containers, Docker volumes or the local PostgreSQL container
`medinexus-postgres`. The cluster's data lives only inside the kind node container: `reset -Cluster` and
`kind delete cluster` remove it.

## 8. How the platform behaves (self-healing, persistence, scaling)

- **Self-healing.** Deployments and the StatefulSet keep the declared number of pods: a deleted or crashed pod is
  replaced. A new pod receives traffic only after its readiness probe passes (Spring Boot
  `/actuator/health/readiness`, Search (Quarkus) `/q/health/ready`, Images (Node.js) `/health/ready`, PostgreSQL `pg_isready`); the liveness probe restarts a pod that stops answering.
  Measured (NIT-367, before Search existed): after deleting all four application pods at once, every Service had a Ready endpoint again
  after about 20 s. With one replica per service, that is also how long the service is unavailable.
- **Persistence.** PostgreSQL stores its data on the PersistentVolumeClaim `data-postgres-0` (1 Gi, kind's
  `standard` StorageClass). Deleting the pod keeps the data; the StatefulSet reattaches the same claim (verified:
  new pod after about 7 s, same claim, identical rows; the services reconnect by themselves). Stopping and starting the
  node container (`docker stop/start medicore-control-plane`) also keeps the data (verified); every container restarts
  once.
- **Scaling.** The services keep no session state: the login is a token that every replica verifies with
  Keycloak's public keys, so a request can go to any replica. Only Identity has been scaled and tested (3 replicas: the same
  token was accepted by all three, and Envoy spread the requests evenly).
- **Resources.** Each Spring service requests 100m CPU / 384 Mi and may use up to 768 Mi (heap 75 % of it); Search
  (Quarkus) 50m / 128 Mi, up to 384 Mi (about 125 Mi at rest; the heap may grow to 75 % of the limit under load); Images
  (Node.js) 50m / 128 Mi, limit 384 Mi; Keycloak 100m / 768 Mi, up to 1280 Mi (about 740 Mi at rest); MediPortal 32–64 Mi; PostgreSQL 256–512 Mi. No CPU limits (they slow the JVM's
  start-up).

## 9. Secrets

`k8s/secrets.env` (gitignored) holds the PostgreSQL owner password, one password per service user (identity, clinical,
messaging, images, keycloak), Keycloak's administrator password, the secret of Identity's login at Keycloak and the JWT
key. kustomize turns it into the Secret `medicore-secrets`; each pod receives only its
own keys. The file is created by the first `deploy` and must not be replaced while the cluster's database exists;
later `deploy` runs only add keys that are missing (`IMAGES_DB_PASSWORD` was added this way in NIT-342), and
`provision-images.sql` or `provision-keycloak.sql` then creates the matching database user. A changed Secret gives it a new generated name, so
every pod that uses it restarts once (PostgreSQL too; its data stays on the claim). Never commit it; `k8s/secrets.env.example`
is the template.

## 10. Verification tests (`k8s/tests/`)

Five Node.js scripts (Node 20 or newer, no `npm install`) check the running cluster from outside, through
http://localhost. They are the checks used for NIT-363 and NIT-367 and work the same on Windows, macOS and Linux
(verified on Windows only). Run them from the repository root after `deploy`:

| Script | What it checks | Writes |
|---|---|---|
| `verify-platform.mjs` | Ingress routes (Contour/Envoy) and that `/internal` and `/actuator` are not exposed; MediPortal; registration (account and Keycloak user, only as PATIENT), login on Keycloak's page, the old login gone (endpoint, cookie, token), tampered and service tokens, role checks; journal access request (Identity ↔ Clinical); Clinical reading from the FHIR server; Search (route, 401/403/400, a patient search over the registry and a practitioner search via FHIR, the old Clinical search gone); messaging. | 4 new synthetic accounts, one journal access request and one message thread per run; deleted at the end, also after a failure or Ctrl+C. `--keep` keeps them as the fixture of the other scripts and MediPortal's browser tests (and deletes the previous fixture); `--cleanup [--dry-run]` deletes the synthetic data of all earlier runs |
| `verify-data.mjs` | Logs in again with the accounts of the last `verify-platform --keep` run at Keycloak and finds the message thread and the journal access request. Run it after deleting pods, restarting the node or scaling. | nothing |
| `verify-images.mjs` | The Images service (NIT-868, NIT-310): login at Keycloak, uploads of PNGs and of baseline and progressive JPEGs (DOCTOR, STAFF) through Envoy and directly on the Service; listing (pages of 2) and download of every image byte for byte through Envoy with the security headers; read access for DOCTOR, STAFF and a PATIENT linked to the run's patient (in Keycloak, for the run only), 403 for PATIENT tokens linked elsewhere or not at all, 400/404 for bad ids, cursors and limits; a check that the deployed MediPortal contains the gallery; for a FHIR test patient that is not registered and is registered only for the run (FHIR is only read; existing registrations are never used or deleted), 401/403 for missing, old-login, forged and service tokens and for PATIENT, 400/404/413 for bad input (including JPEGs with damaged compressed data) with nothing stored, health and OpenAPI, no token in the logs, and the SHA-256 and length of every stored image in PostgreSQL. `--recreate-pods` also deletes the Images pod and `postgres-0` and checks the bytes again. Details in §11. | synthetic images and one temporary registry entry of its own; both deleted at the end, also after a failure or Ctrl+C (`--keep` keeps them) |
| `verify-search.mjs` | Search (EPIC-05) and Search together with Images: for a FHIR test patient that is not registered (one with an Encounter with a Practitioner and a Condition; FHIR is only read), that none of the four Search endpoints returns it before it is registered (Clinical C5) and all of them do afterwards, for DOCTOR and STAFF (name, condition, both, the narrowing filters, a practitioner's patients, a practitioner's encounters on a day); 400 for invalid input, 401 without login, 403 for PATIENT; `/internal/**` (C5, C6) and `/q/*` not reachable through the Ingress; then the DOCTOR uploads an image for the patient Search returned (Images asks Clinical C6), annotates it, and the original (unchanged bytes) and the copy are listed and downloadable, STAFF cannot annotate and an unlinked PATIENT cannot list. | one temporary registry entry and synthetic images of its own; deleted at the end, also after a failure or Ctrl+C |
| `verify-replicas.mjs` | Opens a `kubectl port-forward` to every Identity pod, signs in at Keycloak and checks that every replica accepts the token; then 30 requests through Envoy. `--scale 3` scales Identity up first and back to its previous count afterwards. | nothing |

```bash
node k8s/tests/verify-platform.mjs --keep          # first: creates and keeps the synthetic accounts   (~10 s)
node k8s/tests/verify-data.mjs                     # data still there, platform answers
node k8s/tests/verify-replicas.mjs --scale 3       # authentication across 3 Identity replicas (~1 min)
node k8s/tests/verify-images.mjs --recreate-pods   # Images: upload, listing, download, authorization, restart (~1 min)
node k8s/tests/verify-search.mjs                   # Search, and Search + Images together (~30 s)
node k8s/tests/verify-platform.mjs --cleanup       # last: deletes the kept accounts (and any older synthetic data)
```

The same fixture drives MediPortal's two browser tests (Chrome or Edge, `MediPortal/README.md`): `cd MediPortal; npm run
test:browser` (the image editor) and `npm run test:browser:search` (Find a patient → profile → upload → annotate, Doctor's
day, no search for PATIENT).

`node k8s/tests/verify-platform.mjs` without `--keep` is a self-contained check that leaves nothing behind.
`--cleanup --dry-run` only reports what `--cleanup` would delete, per run tag.

Each script prints one `PASS`/`FAIL` line per check and a summary; exit code 0 = all passed, 1 = a check failed,
2 = the test could not start (cluster not reachable, no accounts yet, …). `verify-data.mjs` takes an optional base
URL and a label for the output, e.g. `node k8s/tests/verify-data.mjs http://localhost after-postgres-delete`.

**Self-healing and persistence (NIT-367)**, step by step:

```bash
node k8s/tests/verify-platform.mjs --keep
kubectl --context kind-medicore -n medicore delete pod postgres-0          # database pod
kubectl --context kind-medicore -n medicore wait --for=condition=Ready pod/postgres-0 --timeout=180s
node k8s/tests/verify-data.mjs http://localhost after-postgres-delete
kubectl --context kind-medicore -n medicore delete pod -l 'app in (identity,clinical,messaging,search,images,mediportal)'
kubectl --context kind-medicore -n medicore get endpointslices -w           # Ctrl+C when every Service is ready again
node k8s/tests/verify-data.mjs http://localhost after-app-pods-delete
node k8s/tests/verify-replicas.mjs --scale 3
```

**Data and safety.**

- Only synthetic data: accounts `k8s-<run tag>-*@example.test` with fictional names and personnummer, and messages
  marked "Syntetisk".
- The scripts only talk to `localhost`/`127.0.0.1` and the kubectl context `kind-medicore`.
- The external FHIR server is only read: organizations, practitioners and a lookup of a patient ID that does not
  exist. Nothing is created on it.
- `verify-platform` reads `JWT_SECRET` from `k8s/secrets.env` (or the file named by `MEDICORE_SECRETS_FILE`) to sign
  an expired and a service token, and `KEYCLOAK_IDENTITY_SECRET` to check, change and delete the Keycloak users of its
  synthetic accounts. It gives two of them the role DOCTOR and STAFF itself, because registration doesn't. No script prints a token, a password or a secret.
- The accounts of the last `--keep` run, with their random password, are kept outside the repository in
  `<temp folder>/medicore-k8s-tests/accounts.json` (`MEDICORE_K8S_TEST_STATE` overrides the path).
- Cleanup of `verify-platform` (`cleanupSynthetic` in `k8s/tests/common.mjs`) runs in one transaction in
  `postgres-0`. An account counts as synthetic only if **all** of these hold: e-mail
  `k8s-<six letters>-(pa|pb|doc|staff)@example.test`, given name `Synt`, no FHIR patient or practitioner link, and
  the role the suffix stands for (PATIENT, DOCTOR, STAFF). Deleted with it: its journal access requests and the
  messages between two synthetic accounts. Nothing at all is deleted (the transaction is rolled back with a message
  that names only counts) if a synthetic account is still referenced by other data: a journal access request of
  another account it reviewed, a message to or from another account, a registered patient it registered, an image it
  uploaded (e.g. after `verify-images --keep`), or the migration ledger `migration_audit.id_map`. `k8s-` accounts
  that fail any rule are never touched and only counted. Their Keycloak users are deleted afterwards (`cleanupKeycloak`):
  the same address pattern and first name, and only if the account is no longer in the database. No e-mail address or other personal data is printed.
- Exit code 130 when a run was interrupted (after its cleanup). If a cleanup itself fails, the script says so and
  `--cleanup` removes the data later.

**Verified (2026-12-08)**: the 24 synthetic accounts left by six earlier runs (6 journal access requests, 12 messages)
were found by `--cleanup --dry-run` and deleted by `--cleanup`; the migrated accounts, their journal access requests,
the patient registry, the images and the migration ledger were identical before and after (row digests). Each guard
was shown to refuse, with nothing changed, in transactions that were rolled back. A normal run (57/57) and runs that
failed a check, crashed midway or got SIGINT each left no synthetic row behind; `--keep` replaced the previous
fixture, and `verify-data` (6/6), `verify-replicas --scale 3` (13/13) and `verify-images` (67/67) passed with it.

## 11. Images service (NIT-868)

The Node.js service of US-04.01–US-04.03 (`services/images`, [architecture §17](architecture.md#17-images-service-us-0401)).

| Part | Value |
|---|---|
| Image | `medicore-images:dev` from `infrastructure/images/Dockerfile` (context `services/images`): multi-stage, `npm ci` from the lock file, only production dependencies in the runtime stage, `node:24-alpine`, user 10001, no configuration or secrets inside |
| Manifest | `k8s/images.yaml`: Deployment (1 replica, user 10001, read-only root file system, all capabilities dropped, no privilege escalation, seccomp `RuntimeDefault`, no Kubernetes API token) and ClusterIP Service `images:3000` |
| Route | `/api/images` → `images:3000` (`k8s/ingress.yaml`), which also covers `POST /api/images/{id}/annotated` (NIT-348; no Ingress change); `/health*`, `/openapi.json` and `/docs` are not routed (port-forward: `kubectl -n medicore port-forward svc/images 3000:3000`) |
| Configuration | ConfigMap `images-config`: `PGHOST=postgres`, `PGPORT=5432`, `PGDATABASE=medinexus_db`, `PGUSER=images_svc` (node-postgres' own variables, not the JDBC URL); `CLINICAL_URL` from `medicore-config`; `IMAGES_DB_PASSWORD` and `JWT_SECRET` from `medicore-secrets` |
| Probes | startup and liveness `/health/live` (the process only), readiness `/health/ready` (migrations done and the database answers). No wait-for-postgres init container: the service starts without the database, retries its migrations every 5 s and stays not-ready meanwhile |
| Resources | requests 50m CPU / 128 Mi, memory limit 384 Mi. At most 4 uploads of up to 10 MiB are held in memory at once (more get 503 `UPLOADS_BUSY`). One JPEG is decoded at a time; a progressive JPEG may need up to 128 MiB for its coefficients (larger ones are refused). Measured in the cluster: about 50 Mi while idle; decoding a 33.6-megapixel progressive JPEG took 408 ms and about 106 MiB more. Downloads (NIT-344) are streamed in 1 MiB chunks, at most 8 at once (`MAX_CONCURRENT_DOWNLOADS`), about 2 MiB each |

**Existing cluster databases.** `10-init-schemas.sh` only runs on an empty data directory, so a cluster created before
NIT-342 has no `images` schema. `deploy` therefore runs `provision-images.sql` in `postgres-0` after every rollout of
PostgreSQL: it creates `images_svc` and the schema if they are missing and touches nothing else; an existing
`images_svc` keeps its password (a deploy never changes a credential). To set it again from the secret on purpose:
`kubectl -n medicore exec postgres-0 -c postgres -- sh -c 'IMAGES_DB_PASSWORD_RESET=1 psql -X -q -v ON_ERROR_STOP=1
-U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /medicore-init/provision-images.sql'`. This is how the existing cluster was
upgraded (2026-12-07): before and after, a read-only fingerprint of the database
(every table's row count and a digest of all its rows, every role's password hash, schema owners and grants) was
identical except for the new role, the new schema with its two tables and the role's `CONNECT` grant. No pod's data,
no claim and no other password was changed; the secrets file kept its five values and gained `IMAGES_DB_PASSWORD`.

**Storage capacity.** Images are stored as `bytea` in the cluster's PostgreSQL, so they share the claim
`data-postgres-0` with all other data:

- The claim asks for **1 Gi**, but kind's `standard` StorageClass (`rancher.io/local-path`) does **not enforce** a size:
  the data is a directory on the node, limited only by Docker Desktop's disk (942 GB free when measured). The real
  limit is therefore that disk, not 1 Gi. The database held about 8 MB before the first image.
- Every annotated copy (US-04.03) is a new image of up to 10 MiB next to its original, so annotations count against
  the same capacity.
- At the maximum image size (10 MiB), 1 Gi would hold about 100 images; typical photos and scans (0.2–3 MB) a few
  hundred to a few thousand. Rows of deleted images are freed for reuse by autovacuum, not returned to the disk.
- The size of the claim cannot be raised in place: a StatefulSet's `volumeClaimTemplates` are immutable and
  local-path does not support volume expansion. Growing it means a new claim and a dump and restore of the database,
  which is a destructive operation and was not done. Before production use, plan the size (or move image bytes to
  object storage, outside this task's scope).
- Watch it with `kubectl -n medicore exec postgres-0 -- psql -U medinexus -d medinexus_db -c "SELECT
  pg_size_pretty(pg_total_relation_size('images.images'))"`.

**Verified (2026-12-07)** with `node k8s/tests/verify-images.mjs` (41/41 checks) and `--recreate-pods` (54/54).
Uploads of PNGs and of baseline and progressive JPEGs through Envoy and on the Service; tokens from Identity accepted;
every unauthorized or invalid request rejected with nothing stored, including JPEGs with damaged compressed data
(one found by the entropy check, one only by the libjpeg decode inside the pod); length and SHA-256 identical in
PostgreSQL after upload, after deleting the Images pod and `postgres-0`, and after a new upload. The script's cleanup
was also shown to run when the run fails midway and on SIGINT, and to leave an existing registration untouched.
`verify-platform` (55/55), `verify-data` (6/6) and `verify-replicas --scale 3` (13/13) passed on the same cluster
afterwards. A `deploy` left the database's read-only fingerprint identical, including the password hash of
`images_svc`. The Envoy route timeout (Contour's default) was not measured with a slow upload.

**Verified (2026-12-08, NIT-310)** after `redeploy.ps1 images` and `redeploy.ps1 mediportal` (no manifest change):
`verify-images.mjs` 67/67 and `--recreate-pods` 82/82. Listing in pages of 2 and download of every image through
Envoy with identical SHA-256, type and length, also after deleting the Images pod and `postgres-0`; a 2.3 MB image
read in 1 MiB chunks; the security headers arrive unchanged through Envoy; DOCTOR, STAFF and a PATIENT token linked to
the run's patient may read, PATIENT tokens linked to another patient or to none (and the synthetic PATIENT's own
session) get 403; reads change nothing in the database. `verify-platform` (55/55), `verify-data` (6/6) and
`verify-replicas --scale 3` (13/13) passed afterwards. The read-only database fingerprint was unchanged except for
the synthetic rows `verify-platform` adds on every run (accounts, a journal access request, messages).

**Verified (2026-12-08, NIT-311: US-04.03 annotated copies)** after `redeploy.ps1 images mediportal` (no manifest
change), with the fixture lifecycle of §10: `verify-platform --keep` (55/55), `verify-images.mjs` (104/104),
the browser test `MediPortal: npm run test:browser` in the installed Chrome 158 (45/45), `verify-images.mjs
--recreate-pods` (127/127), `verify-data` (6/6), `verify-replicas --scale 3` (13/13) and `verify-platform
--cleanup`. Through Envoy: a DOCTOR's annotation is stored as a new image with the original's patient, `originalId`
and the DOCTOR as creator; a repeated submission with the same `Idempotency-Key` gives 200 and the same copy, also
after deleting the Images pod and `postgres-0`; STAFF, PATIENT, service and missing or expired tokens, a JPEG, a
`patientId` field, a copy as the original, an unknown id, 11 MB and a non-multipart body are refused with nothing
stored; the original's row (SHA-256, length, type, creator, time) is unchanged throughout; copies download byte for
byte (STAFF, the linked PATIENT) and survive the pod restarts. In the browser: drawing with mouse, touch and pen, text,
Undo and Ctrl+Z, Cancel and Escape with confirmation, `beforeunload`, one request for a double click on Save, the
saved PNG's pixels, the badge after a reload, the explicit lower-resolution save of a ~10 MB original, and no
annotation controls for STAFF and PATIENT. Each script deletes the annotated copies before their originals. The
read-only database fingerprint (accounts, journal requests, messages, registry, images, migration ledger) was
identical before and after the whole run.

## 12. API tests (Hurl, EPIC-06)

A second test suite, separate from §10: [Hurl](https://hurl.dev) files that call the REST APIs through the Ingress the
way a client does. Its README is [tests/hurl/README.md](../tests/hurl/README.md). Run it after `deploy` (or
`redeploy`) with the test data loaded:

```bash
bash tests/hurl/run-api-tests.sh                 # everything (~1–1.5 min)
bash tests/hurl/run-api-tests.sh scenarios       # one or more folders
.\tests\hurl\run-api-tests.ps1                    # Windows
```

| Folder | What it checks |
|---|---|
| `identity/`, `clinical/`, `messaging/`, `images/`, `search/` (US-06.01) | Each service's main endpoints: happy paths with key JSON fields, 401 without a token, 403 for the wrong role, 400 for invalid input; bad image type (400) and size (413), empty search query (400), unknown FHIR id (404). |
| `scenarios/` (US-06.02) | Multi-step stories across services: import a patient → encounter + diagnosis in the journal; upload → annotate → the patient views, another patient gets 403; request journal access → a doctor approves (staff 403) → journal → message and reply; a doctor's patients and day. |

- **Accounts.** The demo users (doctor, staff, patient, patient2) come from `MEDICORE_*` environment variables or are
  asked for, with their Keycloak passwords. The runner signs them in on Keycloak's login page and gives Hurl the tokens; the journal-access scenario registers a throwaway patient per run. Passwords are Hurl secrets, shown as
  `***`.
- **Writes.** Unlike §10, this suite leaves data behind: records, messages and images on the demo patient (marked
  "Hurl test"), and per run new synthetic Patients on the KTH HAPI server, their MediCore registry entries and one
  throwaway account. `bash k8s/reset.sh --data` followed by `bash k8s/load-test-data.sh` clears the cluster's side.
- **Evidence.** Exit code 0 when every file passed (4 when an assertion failed); the HTML report with every request
  and response is written to `tests/hurl/report/index.html` (not committed).
- **Timing.** HAPI FHIR answers a repeated search from its cache for up to ~60 s, so the checks that a new encounter is
  listed retry until it is; `clinical/doctor-record.hurl` therefore takes about a minute.

**Verified (2026-12-11)** on macOS against the kind cluster: all 9 service files and all 4 scenario files passed.

## 13. Keycloak (US-03.01, US-03.02)

Keycloak 26.8.4 is the login server: it keeps users and passwords, shows the login page and signs the tokens. MediPortal
logs in through it, and Identity creates its users at registration (architecture.md §9). Accounts from before that need
a Keycloak user first (below).

| | Address |
|---|---|
| Issuer, in every token (`iss`) | `http://localhost/auth/realms/medicore` |
| Admin console | `http://localhost/auth/admin`, user `admin`, password `KEYCLOAK_ADMIN_PASSWORD` in `k8s/secrets.env` |
| Public keys, for services in the cluster | `http://keycloak:8080/auth/realms/medicore/protocol/openid-connect/certs` |

**One issuer, two addresses.** Inside a pod, `localhost` is the pod itself, so a service can't fetch anything from the
issuer address. It fetches the keys from `keycloak:8080` and only compares `iss` as text. In Spring that means setting
both the address with the keys and the expected issuer, not `issuer-uri` alone. The two are `KEYCLOAK_ISSUER` and
`KEYCLOAK_JWKS_URL` in the ConfigMap `medicore-config`, and all five services read them (architecture.md §9).

**Data.** Users, passwords and signing keys are in the database `keycloak` in the same PostgreSQL, owned by
`keycloak_svc`. No other service user may connect to it, and `keycloak_svc` can't read MediCore's schemas. A new
Keycloak pod therefore continues where the old one stopped; `reset -Data` deletes this data too.

**The realm** is [k8s/keycloak/medicore-realm.json](../k8s/keycloak/medicore-realm.json), without people or secrets:

- Realm roles `PATIENT`, `DOCTOR`, `STAFF`, in the token under `realm_access.roles`.
- The client `mediportal`: public (a browser can't keep a secret), only authorization code with PKCE (S256). Allowed
  to log in from: `http://localhost` and Vite's `http://localhost:5173`. Keycloak ignores the port for `localhost`, so
  any program on this computer could start a login; the cloud version allows only its exact https address ([cloud.md](cloud.md)).
- The client `identity`: Identity's own login (a service account), which may manage users and nothing else. Its secret is
  `KEYCLOAK_IDENTITY_SECRET` in `k8s/secrets.env`; the file only has a placeholder that Keycloak fills in at import. The
  import leaves one user, `service-account-identity`.
- The username is always the e-mail address.
- The access token lives for 5 minutes and has the audience `medicore-api`, `sub` (Keycloak's own user id), `account_id`
  (MediCore's account id) and, if the user has them, `fhirPatientId` and `fhirPractitionerId`. All three ids are
  **strings**.
- Those three are user attributes that only an administrator can see or change. If users could edit their own
  `account_id`, they could become somebody else. Email and name are also changed by administrators only, because
  Identity owns them.
- No self-registration and no password reset by email.

**Changing the realm.** The file is imported only when the realm doesn't exist, so that a deploy never overwrites users.
To change an existing realm, do both:

1. Change the file, so new clusters get it.
2. Make the same change in the admin console. If there are no users worth keeping, delete the realm there instead and
   run `kubectl -n medicore rollout restart deploy/keycloak`: it is imported again. **Deleting a realm deletes its users.**

`KEYCLOAK_ADMIN_PASSWORD` only applies the first time Keycloak starts. Change it later in the admin console (realm
`master`), not in the file.

**Changing Identity's secret.** Both sides must have the same value. Change `KEYCLOAK_IDENTITY_SECRET` in the file and run
`deploy`, then set the same value in the admin console: realm `medicore` → Clients → `identity` → Credentials. If they
differ, registration answers 502 and Identity logs `Keycloak refused the client "identity"`.

**Giving older accounts a login** (NIT-1021). Accounts from before Keycloak, and rows copied with `load-test-data`, keep their
data but can't sign in. This script creates their Keycloak users, with the same account id, name, role and FHIR links. It
asks once for a new password, the same for every address given; accounts that have a Keycloak user already keep their
password and only get a missing FHIR link, e.g. for a journal approved before NIT-1020:

```bash
node k8s/move-accounts-to-keycloak.mjs first@example.com second@example.com
```

An account without a first and last name is refused, because Keycloak requires them.

**Linking a doctor or staff member to a FHIR Practitioner by hand** needs both places too: `fhir_practitioner_id` in
`identity.users` and the attribute `fhirPractitionerId` on the Keycloak user (Users → the person → Attributes). Approving a
patient's journal access sets `fhirPatientId` in both by itself (NIT-1020). Identity's operator command
(`FhirIdentityProvisioning`) only changes MediCore's side.

**Making a doctor or staff account** (the registration form only makes patients):

1. Register the person in MediPortal.
2. Change the role in MediCore's database, with the right address and `DOCTOR` or `STAFF`:

   ```bash
   kubectl -n medicore exec postgres-0 -c postgres -- psql -U medinexus -d medinexus_db -c \
     "UPDATE identity.users SET role = 'DOCTOR' WHERE email = 'doctor@example.test'"
   ```

3. Change it in the admin console: realm `medicore` → Users → the person → Role mapping. Assign `DOCTOR` (Assign role →
   Realm roles) and unassign `PATIENT`. A user with two of the three roles is refused (401).
4. The person signs out and in again.
