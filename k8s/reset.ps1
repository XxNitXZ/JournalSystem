#Requires -Version 5.1
<#
.SYNOPSIS
    Destructive reset of the local Kubernetes platform, after an explicit confirmation (NIT-366). k8s/reset.sh on
    macOS/Linux.

.DESCRIPTION
    -Data     Deletes the namespace `medicore`: every MediCore pod, Service, ConfigMap, Secret and the PostgreSQL disk
              (PersistentVolumeClaim) of the cluster, so all data in the cluster's database is lost. The cluster,
              Contour and the loaded images stay; .\k8s\deploy.ps1 starts again with an empty database.
    -Cluster  Deletes the whole kind cluster (the Docker container medicore-control-plane) and everything in it.
              Start again with .\k8s\cluster-up.ps1 and .\k8s\deploy.ps1.

    Never touches k8s/secrets.env (a new, empty database is created with the same passwords), other Docker containers
    or volumes, or the local PostgreSQL (medinexus-postgres). Asks you to type the cluster name unless -Yes is given.

.EXAMPLE
    .\k8s\reset.ps1 -Data
    .\k8s\reset.ps1 -Cluster
#>
param([switch]$Data, [switch]$Cluster, [switch]$Yes)

. (Join-Path $PSScriptRoot 'lib.ps1')
Assert-Tools @('docker', 'kind', 'kubectl')

if ($Data.IsPresent -eq $Cluster.IsPresent) { throw 'Choose exactly one: -Data (the application and its data) or -Cluster (everything).' }

if ($Data) {
    Assert-Cluster
    if ($null -eq (Get-NativeOutput { kubectl --context $Context get namespace $Namespace -o name })) {
        Write-Host "Namespace '$Namespace' does not exist; nothing to reset."
        return
    }
    Confirm-Destructive "delete namespace '$Namespace' in cluster '$ClusterName': all MediCore pods and ALL DATA in the cluster's PostgreSQL." $ClusterName -Yes:$Yes
    Invoke-Step "Delete namespace $Namespace" { kubectl --context $Context delete namespace $Namespace --wait=true --timeout=300s }
    Write-Host 'Done. Deploy again with .\k8s\deploy.ps1 (empty database).'
} else {
    if (-not (Test-Cluster)) { Write-Host "Cluster '$ClusterName' does not exist; nothing to reset."; return }
    Confirm-Destructive "delete the whole kind cluster '$ClusterName' (container $ClusterName-control-plane) and everything in it." $ClusterName -Yes:$Yes
    Invoke-Step "Delete cluster $ClusterName" { kind delete cluster --name $ClusterName }
    Write-Host 'Done. Start again with .\k8s\cluster-up.ps1 and .\k8s\deploy.ps1.'
}
