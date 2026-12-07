# k8s/ – MediCore on a local Kubernetes cluster (kind)

Full guide: [docs/kubernetes.md](../docs/kubernetes.md) (prerequisites, scripts, logs, troubleshooting, recovery).

Quick start (Windows PowerShell; macOS/Linux: the same names with `.sh`, run with `bash`):

```powershell
.\k8s\cluster-up.ps1        # kind cluster `medicore` + Contour + build and load the images
.\k8s\deploy.ps1            # secrets (first time) + kubectl apply -k k8s/ + wait  ->  http://localhost
.\k8s\redeploy.ps1 <name>   # after a code change: build, load, rollout restart
.\k8s\reset.ps1 -Data       # destructive (asks first): the application and the cluster's database
.\k8s\reset.ps1 -Cluster    # destructive (asks first): the whole cluster
```

| File | Purpose |
|---|---|
| `kind-config.yaml` | The kind cluster: one node, Kubernetes 1.37.0 (pinned), ports 80/443 on 127.0.0.1, label `ingress-ready` |
| `ingress-controller/` | Contour v1.33.8 (Envoy) and the IngressClass `contour`; installed by `cluster-up` |
| `kustomization.yaml` | The application: namespace, ConfigMaps, Secret (from `secrets.env`) and the files below |
| `postgres.yaml`, `postgres/` | PostgreSQL 18 (StatefulSet with a 1 Gi volume) and its first-start script |
| `identity.yaml`, `clinical.yaml`, `messaging.yaml`, `search.yaml`, `mediportal.yaml` | Deployment + Service per component (Search: Quarkus, no database) |
| `ingress.yaml` | Path routes from http://localhost to the Services (`ingressClassName: contour`) |
| `cluster-up.*`, `deploy.*`, `redeploy.*`, `reset.*`, `lib.*` | Automation (NIT-366) |
| `generate-secrets.*`, `secrets.env.example` | Creates the gitignored `secrets.env` |
| `load-test-data.*` | Optional: copies rows from a local development database into the cluster |
| `tests/` | Verification of the running cluster: `node k8s/tests/verify-platform.mjs`, `verify-data.mjs`, `verify-replicas.mjs` (docs/kubernetes.md §10) |
