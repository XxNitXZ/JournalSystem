#Requires -Version 5.1
<#
.SYNOPSIS
    Rebuilds, reloads and restarts MediCore services after a code change (NIT-366). k8s/redeploy.sh on macOS/Linux.

.DESCRIPTION
    The manifests use the fixed tag :dev, so Kubernetes does not notice a new image by itself. For each service this
    script builds the image, loads it into the kind node and runs `kubectl rollout restart`: new pods start with the new
    image and replace the old ones once they are Ready. Data in PostgreSQL is kept. Configuration changes in k8s/ are
    applied with .\k8s\deploy.ps1 instead.

.EXAMPLE
    .\k8s\redeploy.ps1                      all six (Identity, Clinical, Messaging, Search, Images, MediPortal)
    .\k8s\redeploy.ps1 images               only the Images service (Node.js)
    .\k8s\redeploy.ps1 search               only the Search service (Quarkus)
    .\k8s\redeploy.ps1 identity mediportal  only these
    .\k8s\redeploy.ps1 -SkipBuild clinical  reload and restart without building
#>
param([switch]$SkipBuild, [Parameter(ValueFromRemainingArguments = $true)][string[]]$Names)

. (Join-Path $PSScriptRoot 'lib.ps1')
Assert-Tools @('docker', 'kind', 'kubectl')
Assert-Cluster

# @(...): always a list, also for one name (splatting a single string would pass it letter by letter).
$selected = @(if ($Names) { $Names } else { $Services })
$unknown = $selected | Where-Object { $Services -notcontains $_ }
if ($unknown) { throw "Unknown service: $($unknown -join ', '). Choose from: $($Services -join ', ')" }
if ($null -eq (Get-NativeOutput { kubectl --context $Context -n $Namespace get deployment identity -o name })) {
    throw 'MediCore is not deployed yet. Run .\k8s\deploy.ps1 first.'
}

if (-not $SkipBuild) { Invoke-Step "Build $($selected -join ', ')" { & (Join-Path $Repo 'infrastructure\build-images.ps1') @selected } }
$images = @($selected | ForEach-Object { "medicore-${_}:dev" })
Invoke-Step 'Load images into kind' { kind load docker-image @images --name $ClusterName }
foreach ($name in $selected) {
    Invoke-Step "Restart $name" { kubectl --context $Context -n $Namespace rollout restart "deployment/$name" }
}
foreach ($name in $selected) {
    Invoke-Step "$name ready" { kubectl --context $Context -n $Namespace rollout status "deployment/$name" --timeout=600s } `
        "The new pods did not become Ready; the old ones keep running. See: kubectl -n medicore logs deploy/$name"
}
Write-Host ''
Write-Host "Redeployed: $($selected -join ', ')"
