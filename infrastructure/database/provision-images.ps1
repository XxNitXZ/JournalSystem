#Requires -Version 5.1
<#
.SYNOPSIS
    Adds the Images service's schema and user to the local PostgreSQL container (NIT-342).

.DESCRIPTION
    Runs provision-images.sql in the medinexus-postgres container, once for each database given (default:
    medinexus_db and medinexus_test). It creates the `images` schema and the `images_svc` user if they are
    missing. An existing images_svc keeps its password unless -ResetPassword is given. Other schemas, users and
    data are never touched; nothing is dropped. Safe to run any number of times.

    Passwords come from the repository's .env and are never printed or put on a command line:
      * DB_PASSWORD          the database owner (medinexus), to run the script;
      * IMAGES_DB_PASSWORD   the password for images_svc when it is created (or with -ResetPassword); if missing,
                             DB_PASSWORD is used (locally every service user has the owner's password, the
                             project's decision).

    A stopped container is started for the run and stopped again afterwards. A missing container is an error:
    create it first with start-postgres.ps1.

    macOS / Linux equivalent: provision-images.sh.

.EXAMPLE
    .\infrastructure\database\provision-images.ps1
.EXAMPLE
    .\infrastructure\database\provision-images.ps1 -Database medinexus_test
.EXAMPLE
    .\infrastructure\database\provision-images.ps1 -ResetPassword
    Sets images_svc's password to the value from .env again (e.g. after IMAGES_DB_PASSWORD was changed there).
#>
[CmdletBinding()]
param(
    [string[]]$Database = @('medinexus_db', 'medinexus_test'),
    [switch]$ResetPassword
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Container = 'medinexus-postgres'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$SqlFile = Join-Path $PSScriptRoot 'provision-images.sql'

function Read-DotEnv([string]$Name) {
    $path = Join-Path $Repo '.env'
    if (-not (Test-Path $path)) { return $null }
    foreach ($line in Get-Content $path) {
        if ($line -match "^\s*$Name\s*=\s*(.*?)\s*$") { return $Matches[1].Trim('"').Trim("'") }
    }
    return $null
}

function Invoke-Native([scriptblock]$Command) {
    # Native stderr must not become a terminating PowerShell error; the exit code decides.
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $Command 2>&1 | ForEach-Object { "$_" } }
    finally { $ErrorActionPreference = $previous }
    return @{ Ok = ($LASTEXITCODE -eq 0); Output = ($out -join "`n").Trim() }
}

$ownerPassword = Read-DotEnv 'DB_PASSWORD'
if (-not $ownerPassword) { throw 'DB_PASSWORD is missing in .env. Nothing was changed.' }
$imagesPassword = Read-DotEnv 'IMAGES_DB_PASSWORD'
if (-not $imagesPassword) { $imagesPassword = $ownerPassword }

$state = Invoke-Native { docker inspect -f '{{.State.Status}}' $Container }
if (-not $state.Ok) { throw "Container $Container not found. Create it with infrastructure/database/start-postgres.ps1." }
$startedHere = $false
if ($state.Output -ne 'running') {
    Write-Host "==> Starting $Container for this run"
    $start = Invoke-Native { docker start $Container }
    if (-not $start.Ok) { throw "Could not start $Container." }
    $startedHere = $true
    $ready = $false
    for ($i = 0; $i -lt 30 -and -not $ready; $i++) {
        Start-Sleep -Seconds 1
        $ready = (Invoke-Native { docker exec $Container pg_isready -q }).Ok
    }
    if (-not $ready) { throw "$Container did not become ready." }
}

# Piped text reaches docker as UTF-8 without a byte order mark.
$OutputEncoding = New-Object System.Text.UTF8Encoding $false

$saved = @{
    PGPASSWORD = $env:PGPASSWORD; IMAGES_DB_PASSWORD = $env:IMAGES_DB_PASSWORD
    IMAGES_DB_PASSWORD_RESET = $env:IMAGES_DB_PASSWORD_RESET
}
try {
    # docker exec -e NAME (without =value) copies the variable from this process: the values stay off the command line.
    $env:PGPASSWORD = $ownerPassword
    $env:IMAGES_DB_PASSWORD = $imagesPassword
    $env:IMAGES_DB_PASSWORD_RESET = if ($ResetPassword) { '1' } else { '0' }
    $sql = Get-Content -Raw $SqlFile
    foreach ($db in $Database) {
        if ($db -notmatch '^[a-z_][a-z0-9_]{0,62}$') { throw "Invalid database name: $db" }
        Write-Host "==> Provisioning images schema in $db"
        $result = Invoke-Native { $sql | docker exec -i -e PGPASSWORD -e IMAGES_DB_PASSWORD -e IMAGES_DB_PASSWORD_RESET $Container `
                psql -X -q -U medinexus -d $db -v ON_ERROR_STOP=1 -f - }
        if (-not $result.Ok) { throw "Provisioning $db failed: $($result.Output)" }
        Write-Host "OK: $db - $($result.Output)" -ForegroundColor Green
    }
} finally {
    $env:PGPASSWORD = $saved.PGPASSWORD
    $env:IMAGES_DB_PASSWORD = $saved.IMAGES_DB_PASSWORD
    $env:IMAGES_DB_PASSWORD_RESET = $saved.IMAGES_DB_PASSWORD_RESET
    if ($startedHere) {
        Write-Host "==> Stopping $Container again"
        Invoke-Native { docker stop $Container } | Out-Null
    }
}
