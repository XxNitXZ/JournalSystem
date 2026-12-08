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
$All = @('identity', 'clinical', 'messaging', 'search', 'images', 'mediportal')
$Selected = if ($args.Count -gt 0) { $args } else { $All }

# docker build writes its progress to stderr. Windows PowerShell 5.1 turns stderr lines into errors when the output is
# redirected (a log file, CI, another script), which stopped the build at once (NIT-366). So stderr is shown as plain
# text and success is judged by docker's exit code only.
function Invoke-DockerBuild([string[]]$Arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    # Write-Host shows the progress (and still follows *> redirection); the function itself returns only the exit code.
    # A stderr line arrives as an ErrorRecord whose TargetObject is the original text.
    try {
        & docker build @Arguments 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Host "$($_.TargetObject)" } else { Write-Host "$_" }
        }
    } finally { $ErrorActionPreference = $previous }
    return $LASTEXITCODE
}

foreach ($name in $Selected) {
    switch ($name) {
        { $_ -in 'identity', 'clinical', 'messaging' } {
            Write-Host "==> medicore-${name}:$Tag"
            $code = Invoke-DockerBuild @('-f', 'infrastructure/spring-service/Dockerfile', '--build-arg', "SERVICE=$name",
                '-t', "medicore-${name}:$Tag", '.')
        }
        'search' {
            Write-Host "==> medicore-search:$Tag"
            $code = Invoke-DockerBuild @('-f', 'infrastructure/search/Dockerfile', '-t', "medicore-search:$Tag", '.')
        }
        'mediportal' {
            Write-Host "==> medicore-mediportal:$Tag"
            $code = Invoke-DockerBuild @('-f', 'infrastructure/mediportal/Dockerfile', '-t', "medicore-mediportal:$Tag", 'MediPortal')
        }
        'images' {
            Write-Host "==> medicore-images:$Tag"
            $code = Invoke-DockerBuild @('-f', 'infrastructure/images/Dockerfile', '-t', "medicore-images:$Tag", 'services/images')
        }
        default {
            throw "Unknown image '$name'. Choose from: $($All -join ', ')"
        }
    }
    if ($code -ne 0) { throw "Building $name failed (exit code $code)." }
}

Write-Host ''
docker image ls --filter "reference=medicore-*:$Tag"
