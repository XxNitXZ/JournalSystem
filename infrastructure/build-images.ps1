# Builds the MediCore images for the local Kubernetes cluster (NIT-359), tagged :dev.
#
#   .\infrastructure\build-images.ps1                        all images
#   .\infrastructure\build-images.ps1 identity mediportal    only these
#
# Run it again after changing code: Docker reuses every unchanged layer and the Maven/npm caches, so only what changed
# is rebuilt. The images are built locally; loading them into kind is a separate step (US-03.02).
$ErrorActionPreference = 'Stop'

Set-Location (Join-Path $PSScriptRoot '..')

$Tag = 'dev'
$All = @('identity', 'clinical', 'messaging', 'mediportal')
$Selected = if ($args.Count -gt 0) { $args } else { $All }

foreach ($name in $Selected) {
    switch ($name) {
        { $_ -in 'identity', 'clinical', 'messaging' } {
            Write-Host "==> medicore-${name}:$Tag"
            docker build -f infrastructure/spring-service/Dockerfile --build-arg "SERVICE=$name" -t "medicore-${name}:$Tag" .
        }
        'mediportal' {
            Write-Host "==> medicore-mediportal:$Tag"
            docker build -f infrastructure/mediportal/Dockerfile -t "medicore-mediportal:$Tag" MediPortal
        }
        default {
            throw "Unknown image '$name'. Choose from: $($All -join ', ')"
        }
    }
    if ($LASTEXITCODE -ne 0) { throw "Building $name failed (exit code $LASTEXITCODE)." }
}

Write-Host ''
docker image ls --filter "reference=medicore-*:$Tag"
