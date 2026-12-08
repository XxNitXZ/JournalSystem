#Requires -Version 5.1
<#
.SYNOPSIS
    Creates the local kind cluster `medicore` with the Ingress controller (Contour) and loads the five MediCore images
    (NIT-365, NIT-366). k8s/cluster-up.sh does the same on macOS and Linux.

.DESCRIPTION
    Idempotent: an existing cluster is reused, Contour is updated in place, the images are rebuilt (Docker reuses
    unchanged layers) and loaded again. Does not deploy the application: run .\k8s\deploy.ps1 next. Never touches other
    Docker containers or volumes. See docs/kubernetes.md.

.EXAMPLE
    .\k8s\cluster-up.ps1               cluster + Contour + build and load all images
    .\k8s\cluster-up.ps1 -SkipBuild    load the images that are already built
#>
param([switch]$SkipBuild)

. (Join-Path $PSScriptRoot 'lib.ps1')
Assert-Tools @('docker', 'kind', 'kubectl')

# 1. The cluster: one node (a Docker container); ports 80/443 of this computer go to it (k8s/kind-config.yaml).
if (Test-Cluster) {
    Write-Host "==> Cluster '$ClusterName' exists; reusing it"
} else {
    Invoke-Step "Create cluster '$ClusterName'" { kind create cluster --config (Join-Path $K8sDir 'kind-config.yaml') } `
        'Is port 80 or 443 already used by another program? See docs/kubernetes.md (Troubleshooting).'
}
Invoke-Step 'Node ready' { kubectl --context $Context wait --for=condition=Ready node --all --timeout=180s }

# 2. Ingress controller: Contour + Envoy (k8s/ingress-controller).
Invoke-Step 'Install Contour' { kubectl --context $Context apply -k (Join-Path $K8sDir 'ingress-controller') } `
    'The manifest is downloaded from GitHub: is the internet reachable?'
Invoke-Step 'Contour certificates' { kubectl --context $Context -n projectcontour wait --for=condition=complete job --all --timeout=180s }
Invoke-Step 'Contour ready' { kubectl --context $Context -n projectcontour rollout status deployment/contour --timeout=300s }
Invoke-Step 'Envoy ready' { kubectl --context $Context -n projectcontour rollout status daemonset/envoy --timeout=300s }

# 3. Images: built locally and copied into the node; no registry (imagePullPolicy: Never in the manifests).
if (-not $SkipBuild) { Invoke-Step 'Build images' { & (Join-Path $Repo 'infrastructure\build-images.ps1') } }
$images = @($Services | ForEach-Object { "medicore-${_}:dev" })
Invoke-Step 'Load images into kind' { kind load docker-image @images --name $ClusterName } `
    'Build them first: .\infrastructure\build-images.ps1'

Write-Host ''
Write-Host "Cluster '$ClusterName' is ready (kubectl context $Context). Images in the node: $((Get-LoadedImages) -join ', ')"
Write-Host 'Next: .\k8s\deploy.ps1'
