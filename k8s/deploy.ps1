#Requires -Version 5.1
<#
.SYNOPSIS
    Deploys the whole MediCore platform (PostgreSQL, Identity, Clinical, Messaging, Search, MediPortal) into the kind cluster
    and waits until it is healthy (NIT-366). k8s/deploy.sh does the same on macOS and Linux.

.DESCRIPTION
    Idempotent: `kubectl apply -k k8s/` only changes what differs from the files. Creates k8s/secrets.env with random
    values the first time and never overwrites it: the cluster's PostgreSQL keeps the passwords it was first started
    with. Run .\k8s\cluster-up.ps1 first. See docs/kubernetes.md.

.EXAMPLE
    .\k8s\deploy.ps1
#>
param([int]$TimeoutSeconds = 600)

. (Join-Path $PSScriptRoot 'lib.ps1')
Assert-Tools @('docker', 'kind', 'kubectl')
Assert-Cluster

if ($null -eq (Get-NativeOutput { kubectl --context $Context get ingressclass contour -o name })) {
    throw 'The Ingress controller is missing. Run .\k8s\cluster-up.ps1 first.'
}
$missing = $Services | Where-Object { (Get-LoadedImages) -notcontains $_ }
if ($missing) { throw "Images not loaded into kind: $($missing -join ', '). Run .\k8s\cluster-up.ps1 (or redeploy.ps1)." }

# Secrets: created once, never overwritten (generate-secrets.ps1 refuses to overwrite as well).
$secrets = Join-Path $K8sDir 'secrets.env'
if (Test-Path $secrets) {
    Write-Host '==> k8s/secrets.env exists; keeping it'
} else {
    Write-Host '==> Creating k8s/secrets.env (random values, never printed)'
    & (Join-Path $K8sDir 'generate-secrets.ps1')
}

Invoke-Step 'Apply k8s/ (kustomize)' { kubectl --context $Context apply -k $K8sDir } `
    'Check the YAML with: kubectl kustomize k8s'
Wait-Platform $TimeoutSeconds

# Smoke test through the Ingress: http://localhost -> Envoy -> MediPortal and Identity.
Write-Host '==> Smoke test http://localhost'
$portal = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://localhost/'
$health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://localhost/api/health'
if ($portal.StatusCode -ne 200 -or $health.StatusCode -ne 200) { throw 'http://localhost does not answer as expected.' }
Write-Host "    MediPortal: HTTP $($portal.StatusCode), /api/health: $($health.Content)"

Write-Host ''
Invoke-Native { kubectl --context $Context -n $Namespace get pods -o wide } | Out-Null
Write-Host ''
Write-Host 'MediCore runs at http://localhost   (logs: kubectl -n medicore logs deploy/<name>; see docs/kubernetes.md)'
