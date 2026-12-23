#Requires -Version 5.1
<#
.SYNOPSIS
    Deploys the whole MediCore platform (PostgreSQL, Keycloak, Identity, Clinical, Messaging, Search, Images, MediPortal) into the
    kind cluster and waits until it is healthy (NIT-366, NIT-868). k8s/deploy.sh does the same on macOS and Linux.

.DESCRIPTION
    Idempotent: `kubectl apply -k k8s/` only changes what differs from the files. Creates k8s/secrets.env with random
    values the first time and never changes a value in it (the cluster's PostgreSQL keeps the passwords it was first
    started with); keys added later, like IMAGES_DB_PASSWORD, are filled in. After PostgreSQL is up, the Images schema
    and user and Keycloak's database are provisioned (idempotent, other data untouched). Run .\k8s\cluster-up.ps1 first. See docs/kubernetes.md.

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

# Secrets: existing values are kept; only missing keys get new random values (never printed).
Write-Host '==> k8s/secrets.env'
& (Join-Path $K8sDir 'generate-secrets.ps1')

Invoke-Step 'Apply k8s/ (kustomize)' { kubectl --context $Context apply -k $K8sDir } `
    'Check the YAML with: kubectl kustomize k8s'
Wait-Platform $TimeoutSeconds

# Smoke test through the Ingress: http://localhost -> Envoy -> MediPortal, Identity, Images and Search (an upload and
# a search without a token must be refused by Images and Search themselves with 401). Keycloak must
# serve the realm with the issuer that every token carries.
Write-Host '==> Smoke test http://localhost'
$portal = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://localhost/'
$health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://localhost/api/health'
$images = 0
try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 -Method Post 'http://localhost/api/images' | Out-Null }
catch { if ($_.Exception.Response) { $images = [int]$_.Exception.Response.StatusCode } }
$search = 0
try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://localhost/api/search/practitioners?name=an' | Out-Null }
catch { if ($_.Exception.Response) { $search = [int]$_.Exception.Response.StatusCode } }
if ($portal.StatusCode -ne 200 -or $health.StatusCode -ne 200 -or $images -ne 401 -or $search -ne 401) {
    throw "http://localhost does not answer as expected (without a token /api/images: HTTP $images, /api/search: HTTP $search)."
}
Write-Host "    MediPortal: HTTP $($portal.StatusCode), /api/health: $($health.Content), without a token /api/images: HTTP $images, /api/search: HTTP $search"
$keycloak = $null
try { $keycloak = Invoke-RestMethod -TimeoutSec 10 'http://localhost/auth/realms/medicore/.well-known/openid-configuration' }
catch { }  # A failed request gets the message below.
if ($keycloak.issuer -ne 'http://localhost/auth/realms/medicore') {
    throw 'Keycloak does not serve the realm medicore. See: kubectl -n medicore logs deploy/keycloak'
}
Write-Host "    Keycloak: issuer $($keycloak.issuer)"

Write-Host ''
Invoke-Native { kubectl --context $Context -n $Namespace get pods -o wide } | Out-Null
Write-Host ''
Write-Host 'MediCore runs at http://localhost   (logs: kubectl -n medicore logs deploy/<name>; see docs/kubernetes.md)'
