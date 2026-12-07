# Shared helpers for k8s/*.ps1 (NIT-366). Loaded with `. (Join-Path $PSScriptRoot 'lib.ps1')`; not run on its own.
# Windows PowerShell 5.1 and PowerShell 7. k8s/lib.sh is the Bash counterpart for macOS and Linux.

$ErrorActionPreference = 'Stop'
$K8sDir = $PSScriptRoot
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ClusterName = 'medicore'
$Context = "kind-$ClusterName"     # every kubectl call names it, so another cluster can never be changed by accident
$Namespace = 'medicore'
$Services = @('identity', 'clinical', 'messaging', 'search', 'mediportal')

# Runs a native command (kind, kubectl, docker). They write progress to stderr, which Windows PowerShell 5.1 turns into
# errors when output is redirected; here stderr is shown as text and only the exit code decides. Returns the exit code.
function Invoke-Native([scriptblock]$Command) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $Command 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Host "$($_.TargetObject)" } else { Write-Host "$_" }
        }
    } finally { $ErrorActionPreference = $previous }
    return $LASTEXITCODE
}

# One named step: prints the title, runs it, and stops the script with a clear message (and a hint) if it fails.
function Invoke-Step([string]$Title, [scriptblock]$Command, [string]$Hint = '') {
    Write-Host "==> $Title"
    $code = Invoke-Native $Command
    if ($code -ne 0) {
        $message = "$Title failed (exit code $code)."
        if ($Hint) { $message += " $Hint" }
        throw $message
    }
}

# Output of a native command as text, without stopping on stderr. $null if it failed.
function Get-NativeOutput([scriptblock]$Command) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $out = & $Command 2>$null } finally { $ErrorActionPreference = $previous }
    if ($LASTEXITCODE -ne 0) { return $null }
    return ($out -join "`n")
}

function Assert-Tools([string[]]$Tools) {
    foreach ($tool in $Tools) {
        if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
            throw "$tool is not installed or not on PATH. See docs/kubernetes.md (Prerequisites)."
        }
    }
    if ($null -eq (Get-NativeOutput { docker info --format '{{.ServerVersion}}' })) {
        throw 'Docker is not running. Start Docker Desktop and try again.'
    }
}

function Test-Cluster { return (@((Get-NativeOutput { kind get clusters }) -split "`n") -contains $ClusterName) }

function Assert-Cluster {
    if (-not (Test-Cluster)) { throw "The kind cluster '$ClusterName' does not exist. Create it with .\k8s\cluster-up.ps1" }
}

# Names of the medicore-* images that are loaded into the kind node.
function Get-LoadedImages {
    $out = Get-NativeOutput { docker exec "$ClusterName-control-plane" crictl images }
    if (-not $out) { return @() }
    return @(($out -split "`n") | Where-Object { $_ -match 'medicore-(\w+)\s+dev\s' } | ForEach-Object { $Matches[1] })
}

# Asks before anything destructive. -Yes skips the question (for scripts that already confirmed).
function Confirm-Destructive([string]$What, [string]$Word, [switch]$Yes) {
    if ($Yes) { return }
    Write-Host ''
    Write-Host "This will $What" -ForegroundColor Yellow
    $answer = Read-Host "Type '$Word' to continue, anything else cancels"
    # -cne: case-sensitive, the answer must be exactly the word (like the Bash version).
    if ($answer -cne $Word) { throw 'Not confirmed. Nothing was changed.' }
}

# Waits until Postgres and every Deployment of the platform are rolled out (pods Running and Ready).
function Wait-Platform([int]$TimeoutSeconds = 600) {
    Invoke-Step 'PostgreSQL ready' { kubectl --context $Context -n $Namespace rollout status statefulset/postgres --timeout="${TimeoutSeconds}s" } `
        'See: kubectl -n medicore describe pod postgres-0 ; kubectl -n medicore logs postgres-0'
    foreach ($name in $Services) {
        Invoke-Step "$name ready" { kubectl --context $Context -n $Namespace rollout status "deployment/$name" --timeout="${TimeoutSeconds}s" } `
            "See: kubectl -n medicore describe pods -l app=$name ; kubectl -n medicore logs deploy/$name"
    }
}
