# MediCore on local Kubernetes (kind)

How to run the whole MediCore platform (PostgreSQL, Identity, Clinical, Messaging, Search, MediPortal) in a local Kubernetes
cluster, update it, look into it and recover it (EPIC-03, US-03.02: NIT-365, NIT-366, NIT-363, NIT-367). The service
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
computer must be free. The cluster needs internet access: it pulls `postgres:18` and Contour's images, and Clinical
calls the KTH HAPI FHIR server.

**Platforms.** Every script exists twice: `*.ps1` for Windows PowerShell 5.1 / PowerShell 7 and `*.sh` for Bash
(macOS, Linux, Git Bash). The PowerShell scripts were run and verified on Windows 11 with Docker Desktop. The Bash
scripts were run in Git Bash on Windows against the same cluster (`cluster-up.sh --skip-build`, `deploy.sh`,
`redeploy.sh --skip-build`, and a refused `reset.sh --data`); **they have not been run on a Mac**. They use only Bash 3.2 features (the default on macOS) and the same `docker`, `kind` and `kubectl` commands.

## 2. Start everything (first time)

Windows (from the repository root):

```powershell
.\k8s\cluster-up.ps1     # kind cluster + Contour + build and load the 5 images   (~3-6 min the first time)
.\k8s\deploy.ps1         # secrets (first time) + kubectl apply -k k8s/ + wait     (~2-3 min)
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
| `k8s/deploy` | Creates `k8s/secrets.env` with random values if it does not exist (never overwrites it), runs `kubectl apply -k k8s/`, waits until PostgreSQL and all Deployments are ready and checks `http://localhost`. | yes |
| `k8s/redeploy` | After a code change: builds the given services (default: all), loads them and runs `kubectl rollout restart`; waits for the new pods. Data is kept. `-SkipBuild` / `--skip-build`. | yes |
| `k8s/reset` | **Destructive**, asks you to type `medicore`: `-Data` / `--data` deletes the namespace `medicore` with the cluster's database; `-Cluster` / `--cluster` deletes the whole kind cluster. `-Yes` / `--yes` skips the question. | – |
| `infrastructure/build-images` | Builds `medicore-{identity,clinical,messaging,search,mediportal}:dev`. | yes |
| `k8s/generate-secrets` | Writes `k8s/secrets.env`; refuses to overwrite it. Called by `deploy` when needed. | yes |

Every script stops at the first failing step with a message that names the step and, where useful, what to check.
All `kubectl` calls use the context `kind-medicore`, so another cluster in your kubeconfig is never changed.

## 4. Everyday work

| Task | Command |
|---|---|
| Code of a service changed | `.\k8s\redeploy.ps1 clinical` (several: `identity mediportal`) |
| A file in `k8s/` changed (ConfigMap, resources, Ingress, …) | `.\k8s\deploy.ps1` |
| Stop the cluster for the day | `docker stop medicore-control-plane` (data is kept); start: `docker start medicore-control-plane`, then wait ~1 min until `kubectl -n medicore get pods` shows all `1/1` (right after the start, `rollout status` can still report the old, ready state) |
| See what runs | `kubectl -n medicore get pods,svc,ingress` |
| Open the cluster's database | `kubectl -n medicore exec -it postgres-0 -- psql -U medinexus -d medinexus_db` |
| Scale a service | `kubectl -n medicore scale deployment/identity --replicas=3` (back with `--replicas=1`; `deploy` also resets it to the file's value) |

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
  `/actuator/health/readiness`, Search (Quarkus) `/q/health/ready`, PostgreSQL `pg_isready`); the liveness probe restarts a pod that stops answering.
  Measured (NIT-367, before Search existed): after deleting all four application pods at once, every Service had a Ready endpoint again
  after about 20 s. With one replica per service, that is also how long the service is unavailable.
- **Persistence.** PostgreSQL stores its data on the PersistentVolumeClaim `data-postgres-0` (1 Gi, kind's
  `standard` StorageClass). Deleting the pod keeps the data; the StatefulSet reattaches the same claim (verified:
  new pod after about 7 s, same claim, identical rows; the services reconnect by themselves). Stopping and starting the
  node container (`docker stop/start medicore-control-plane`) also keeps the data (verified); every container restarts
  once.
- **Scaling.** The services keep no session state: the login is a JWT cookie that every replica verifies with the same
  `JWT_SECRET`, so a request can go to any replica. Only Identity has been scaled and tested (3 replicas: a cookie
  from any replica was accepted by all three, and Envoy spread the requests evenly).
- **Resources.** Each Spring service requests 100m CPU / 384 Mi and may use up to 768 Mi (heap 75 % of it); Search
  (Quarkus) 50m / 128 Mi, up to 384 Mi (about 125 Mi at rest; the heap may grow to 75 % of the limit under load); MediPortal
  32–64 Mi; PostgreSQL 256–512 Mi. No CPU limits (they slow the JVM's start-up).

## 9. Secrets

`k8s/secrets.env` (gitignored) holds the PostgreSQL owner password, one password per service user and the JWT key.
kustomize turns it into the Secret `medicore-secrets`; each pod receives only its own keys. The file is created once
by `deploy` and must not be replaced while the cluster's database exists. Never commit it; `k8s/secrets.env.example`
is the template.

## 10. Verification tests (`k8s/tests/`)

Three Node.js scripts (Node 18 or newer, no `npm install`) check the running cluster from outside, through
http://localhost. They are the checks used for NIT-363 and NIT-367 and work the same on Windows, macOS and Linux
(verified on Windows only). Run them from the repository root after `deploy`:

| Script | What it checks | Writes |
|---|---|---|
| `verify-platform.mjs` | Ingress routes (Contour/Envoy) and that `/internal` and `/actuator` are not exposed; MediPortal; registration, login, JWT cookie, expired/tampered/service tokens, role checks; journal access request (Identity ↔ Clinical); Clinical reading from the FHIR server; Search (route, 401/403/400, a practitioner search via FHIR); messaging. | 4 new synthetic accounts and one message thread per run |
| `verify-data.mjs` | Logs in again with the accounts of the last `verify-platform` run and finds the message thread and the journal access request. Run it after deleting pods, restarting the node or scaling. | nothing |
| `verify-replicas.mjs` | Opens a `kubectl port-forward` to every Identity pod, logs in on each replica and checks that every other replica accepts the cookie; then 30 requests through Envoy. `--scale 3` scales Identity up first and back to its previous count afterwards. | nothing |

```bash
node k8s/tests/verify-platform.mjs                 # first: creates the synthetic accounts   (~10 s)
node k8s/tests/verify-data.mjs                     # data still there, platform answers
node k8s/tests/verify-replicas.mjs --scale 3       # authentication across 3 Identity replicas (~1 min)
```

Each script prints one `PASS`/`FAIL` line per check and a summary; exit code 0 = all passed, 1 = a check failed,
2 = the test could not start (cluster not reachable, no accounts yet, …). `verify-data.mjs` takes an optional base
URL and a label for the output, e.g. `node k8s/tests/verify-data.mjs http://localhost after-postgres-delete`.

**Self-healing and persistence (NIT-367)**, step by step:

```bash
node k8s/tests/verify-platform.mjs
kubectl --context kind-medicore -n medicore delete pod postgres-0          # database pod
kubectl --context kind-medicore -n medicore wait --for=condition=Ready pod/postgres-0 --timeout=180s
node k8s/tests/verify-data.mjs http://localhost after-postgres-delete
kubectl --context kind-medicore -n medicore delete pod -l 'app in (identity,clinical,messaging,search,mediportal)'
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
  an expired and a service token. No script prints a token, a password or a secret.
- The accounts of the last run, with their random password, are kept outside the repository in
  `<temp folder>/medicore-k8s-tests/accounts.json` (`MEDICORE_K8S_TEST_STATE` overrides the path).
- The test rows stay in the cluster's database until `reset -Data`.
