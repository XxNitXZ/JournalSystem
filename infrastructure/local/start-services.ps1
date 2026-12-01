#Requires -Version 5.1
<#
.SYNOPSIS
    Starts Identity (8091), Clinical (8092) and Messaging (8093) locally for MediPortal (NIT-338).

.DESCRIPTION
    The database must be chosen explicitly:
      -Database test  -> medinexus_test (for testing; FHIR defaults to a local in-memory server)
      -Database dev   -> medinexus_db   (normal development; FHIR defaults to the KTH server; asks for confirmation)

    Before anything starts, the script checks read-only that the chosen database exists and has the schemas
    identity/clinical/messaging owned by identity_svc/clinical_svc/messaging_svc (init-schemas.sql), and that the
    ports are free. All three services use DB_PASSWORD from the repository's .env (the project's decision) and one
    JWT_SECRET: from this shell's environment if set (at least 32 characters), else from .env, otherwise a random one
    for this run (sessions then end when the services stop). No password or secret is printed or written to a log; they exist only in this process's
    environment and in the services' environment.

    Then start MediPortal with `npm run dev` in MediPortal/ and open http://localhost:5173. The Vite dev server
    forwards /api/* to the services (MediPortal/apiProxy.ts, docs/architecture.md section 8).

.EXAMPLE
    .\infrastructure\local\start-services.ps1 -Database test
    .\infrastructure\local\start-services.ps1 -Database dev -Build
    .\infrastructure\local\start-services.ps1 -Database test -Detach      # start and return
    .\infrastructure\local\start-services.ps1 -Stop                       # stop what -Detach started
#>
[CmdletBinding(DefaultParameterSetName = 'Start')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Start')]
    [ValidateSet('test', 'dev')]
    [string]$Database,

    # kth: the shared KTH HAPI FHIR server. local: an in-memory server (Clinical's test helper). Default: test -> local, dev -> kth.
    [Parameter(ParameterSetName = 'Start')]
    [ValidateSet('kth', 'local')]
    [string]$Fhir,

    # Rebuild the three services (mvnw package -DskipTests) before starting.
    [Parameter(ParameterSetName = 'Start')]
    [switch]$Build,

    # Start, wait until healthy, and return; stop later with -Stop. Without it the script waits and Ctrl+C stops all.
    [Parameter(ParameterSetName = 'Start')]
    [switch]$Detach,

    # Skip the confirmation questions (dev database, test data on the KTH FHIR server).
    [Parameter(ParameterSetName = 'Start')]
    [switch]$Yes,

    [Parameter(Mandatory = $true, ParameterSetName = 'Stop')]
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$StateDir = Join-Path $env:LOCALAPPDATA 'MediCore'
$StateFile = Join-Path $StateDir 'services.json'
$Container = 'medinexus-postgres'
$Services = [ordered]@{
    identity  = @{ Port = 8091; Main = 'com.medinexus.medicore.IdentityApplication' }
    clinical  = @{ Port = 8092; Main = 'com.medinexus.medicore.ClinicalApplication' }
    messaging = @{ Port = 8093; Main = 'com.medinexus.medicore.MessagingApplication' }
}
$SecretVariables = 'PGPASSWORD', 'IDENTITY_DB_PASSWORD', 'CLINICAL_DB_PASSWORD', 'MESSAGING_DB_PASSWORD', 'JWT_SECRET'

function Stop-Recorded {
    if (-not (Test-Path $StateFile)) { Write-Host 'No services recorded as started with -Detach.'; return }
    $state = Get-Content $StateFile -Raw | ConvertFrom-Json
    foreach ($entry in $state.processes) {
        $process = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
        if ($process -and $process.ProcessName -eq 'java') {
            Stop-Process -Id $entry.pid -Force
            Write-Host "Stopped $($entry.name) (pid $($entry.pid))."
        }
    }
    if ($state.fhirStopFile) { New-Item -ItemType File -Force $state.fhirStopFile | Out-Null }
    Remove-Item $StateFile -Force
}

if ($Stop) { Stop-Recorded; return }

function Read-DotEnv([string]$Name) {
    $path = Join-Path $Repo '.env'
    if (-not (Test-Path $path)) { return $null }
    foreach ($line in Get-Content $path) {
        if ($line -match "^\s*$Name\s*=\s*(.*?)\s*$") { return $Matches[1].Trim('"').Trim("'") }
    }
    return $null
}

function Invoke-ReadOnlySql([string]$DbName, [string]$Sql) {
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        $out = docker exec -e PGPASSWORD -e 'PGOPTIONS=-c default_transaction_read_only=on' $Container `
            psql -U medinexus -d $DbName -X -A -t -v ON_ERROR_STOP=1 -c $Sql 2>&1 | ForEach-Object { "$_" }
        return @{ Ok = ($LASTEXITCODE -eq 0); Output = ($out -join "`n").Trim() }
    } finally { $ErrorActionPreference = $previous }
}

function Test-PortFree([int]$Port) {
    return -not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

$DbName = @{ test = 'medinexus_test'; dev = 'medinexus_db' }[$Database]
if (-not $Fhir) { $Fhir = @{ test = 'local'; dev = 'kth' }[$Database] }
$processes = New-Object System.Collections.Generic.List[object]
$fhirStopFile = $null
$keepRunning = $false

try {
    # ---------- secrets from .env (never printed) ----------
    $dbPassword = Read-DotEnv 'DB_PASSWORD'
    if (-not $dbPassword) { throw 'DB_PASSWORD is missing in .env. Nothing was started.' }
    # JWT_SECRET: this shell's environment first (so other local tools can share it), then .env, else random.
    $jwtSecret = $env:JWT_SECRET
    if (-not $jwtSecret -or $jwtSecret.Length -lt 32) { $jwtSecret = Read-DotEnv 'JWT_SECRET' }
    $jwtFromEnv = $true
    if (-not $jwtSecret -or $jwtSecret -eq 'CHANGE_ME' -or $jwtSecret.Length -lt 32) {
        $bytes = New-Object byte[] 48
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $jwtSecret = [Convert]::ToBase64String($bytes)
        $jwtFromEnv = $false
    }

    # ---------- guard against the wrong database ----------
    if ($env:DB_URL -and $env:DB_URL -notmatch "/$DbName(\?|$)") {
        throw "DB_URL in this shell points to another database than $DbName. Close the shell or remove DB_URL first."
    }
    Write-Host "Database: $DbName   FHIR: $Fhir"
    if ($Database -eq 'dev' -and -not $Yes) {
        $answer = Read-Host "Start against the DEVELOPMENT database medinexus_db? Type medinexus_db to continue"
        if ($answer -ne 'medinexus_db') { throw 'Not confirmed. Nothing was started.' }
    }
    if ($Database -eq 'test' -and $Fhir -eq 'kth' -and -not $Yes) {
        $answer = Read-Host 'Test data would be written to the shared KTH FHIR server. Type kth to continue'
        if ($answer -ne 'kth') { throw 'Not confirmed. Nothing was started.' }
    }

    $env:PGPASSWORD = $dbPassword
    $state = docker inspect -f '{{.State.Running}}' $Container 2>$null
    if ("$state" -ne 'true') { throw "The PostgreSQL container $Container is not running (infrastructure/database/start-postgres.ps1)." }
    $check = Invoke-ReadOnlySql $DbName ("SELECT current_database() || '|' || coalesce((SELECT string_agg(nspname || '=' || " +
        "pg_get_userbyid(nspowner), ',' ORDER BY nspname) FROM pg_namespace WHERE nspname IN ('identity','clinical','messaging')), '')")
    if (-not $check.Ok) { throw "Cannot read $DbName (does it exist, and is DB_PASSWORD in .env right?)." }
    $expected = "$DbName|clinical=clinical_svc,identity=identity_svc,messaging=messaging_svc"
    if ($check.Output -ne $expected) {
        throw "$DbName does not have the three service schemas with their owners (found: $($check.Output)). Run infrastructure/database/init-schemas.sql first."
    }
    foreach ($schema in 'identity', 'clinical', 'messaging') {
        $flyway = Invoke-ReadOnlySql $DbName ("SELECT CASE WHEN to_regclass('$schema.flyway_schema_history') IS NULL THEN 'none' " +
            "ELSE (SELECT coalesce(max(version), 'none') || CASE WHEN bool_and(success) THEN '' ELSE ' (FAILED)' END FROM $schema.flyway_schema_history) END")
        if ($flyway.Output -match 'FAILED') { throw "Flyway history in $DbName.$schema has a failed migration. Nothing was started." }
        Write-Host "  $schema schema ok, Flyway version: $($flyway.Output)"
    }
    foreach ($name in $Services.Keys) {
        if (-not (Test-PortFree $Services[$name].Port)) { throw "Port $($Services[$name].Port) ($name) is already in use." }
    }

    # ---------- build (once, or with -Build) ----------
    $missing = $Services.Keys | Where-Object { -not (Test-Path (Join-Path $Repo "services\$_\target\runtime-classpath.txt")) }
    if ($Build -or $missing) {
        Write-Host 'Building identity, clinical and messaging (no tests)...'
        Push-Location $Repo
        try {
            & .\mvnw.cmd --batch-mode --no-transfer-progress -q -pl services/identity,services/clinical,services/messaging -am `
                package dependency:build-classpath -DskipTests '-Dmdep.outputFile=target/runtime-classpath.txt' '-Dmdep.includeScope=runtime'
            if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
        } finally { Pop-Location }
    }

    # ---------- environment for the services (this process and its children only) ----------
    $env:DB_URL = "jdbc:postgresql://localhost:5432/$DbName"
    $env:IDENTITY_DB_PASSWORD = $dbPassword
    $env:CLINICAL_DB_PASSWORD = $dbPassword
    $env:MESSAGING_DB_PASSWORD = $dbPassword
    $env:JWT_SECRET = $jwtSecret
    $env:IDENTITY_URL = 'http://localhost:8091'
    $env:CLINICAL_URL = 'http://localhost:8092'
    foreach ($name in 'SERVER_PORT', 'SPRING_DATASOURCE_URL', 'SPRING_DATASOURCE_USERNAME', 'SPRING_DATASOURCE_PASSWORD',
            'SPRING_PROFILES_ACTIVE', 'IDENTITY_DB_USERNAME', 'CLINICAL_DB_USERNAME', 'MESSAGING_DB_USERNAME', 'JWT_COOKIE_SECURE') {
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }

    $logDir = Join-Path $StateDir ('logs\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force $logDir | Out-Null
    function Write-ArgFile([string]$Name, [string[]]$Entries) {
        $path = Join-Path $logDir "$Name.args"
        [IO.File]::WriteAllText($path, '-cp "' + (($Entries -join ';') -replace '\\', '/') + '"', (New-Object Text.UTF8Encoding($false)))
        return $path
    }
    function Get-Classpath([string]$Name) {
        $module = Join-Path $Repo "services\$Name"
        return @((Join-Path $module 'target\classes'), (Get-Content (Join-Path $module 'target\runtime-classpath.txt') -Raw).Trim())
    }

    # ---------- FHIR ----------
    if ($Fhir -eq 'local') {
        $urlFile = Join-Path $logDir 'fhir.url'
        $fhirStopFile = Join-Path $logDir 'fhir.stop'
        $classes = @((Join-Path $Repo 'services\clinical\target\test-classes')) + (Get-Classpath 'clinical')
        $argFile = Write-ArgFile 'fhir' $classes
        $process = Start-Process java -ArgumentList @("@$argFile", (Join-Path $PSScriptRoot 'LocalFhirStub.java'), $urlFile, $fhirStopFile) `
            -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logDir 'fhir.log') -RedirectStandardError (Join-Path $logDir 'fhir.err')
        $processes.Add(@{ name = 'fhir'; pid = $process.Id; process = $process })
        for ($i = 0; $i -lt 120 -and -not (Test-Path $urlFile); $i++) { Start-Sleep -Milliseconds 500 }
        if (-not (Test-Path $urlFile)) { throw 'The local FHIR server did not start (see fhir.err in the log directory).' }
        $env:FHIR_BASE_URL = (Get-Content $urlFile -Raw).Trim()
    } else {
        Remove-Item Env:FHIR_BASE_URL -ErrorAction SilentlyContinue   # Clinical's default: the KTH server
    }

    # ---------- services ----------
    foreach ($name in $Services.Keys) {
        $argFile = Write-ArgFile $name (Get-Classpath $name)
        $process = Start-Process java -ArgumentList @("@$argFile", $Services[$name].Main) -NoNewWindow -PassThru `
            -RedirectStandardOutput (Join-Path $logDir "$name.log") -RedirectStandardError (Join-Path $logDir "$name.err")
        $processes.Add(@{ name = $name; pid = $process.Id; process = $process })
    }
    foreach ($name in $Services.Keys) {
        $entry = $processes | Where-Object { $_.name -eq $name }
        $healthy = $false
        for ($i = 0; $i -lt 120 -and -not $healthy; $i++) {
            if ($entry.process.HasExited) { throw "$name stopped during start-up (see $name.log in $logDir)." }
            try { $healthy = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "http://localhost:$($Services[$name].Port)/actuator/health").StatusCode -eq 200 } catch { }
            if (-not $healthy) { Start-Sleep -Seconds 1 }
        }
        if (-not $healthy) { throw "$name did not become healthy within 2 minutes (see $name.log in $logDir)." }
        Write-Host ("  {0,-9} http://localhost:{1}  healthy" -f $name, $Services[$name].Port)
    }

    Write-Host ''
    Write-Host "All services run against $DbName (FHIR: $Fhir). Logs: $logDir"
    if (-not $jwtFromEnv) { Write-Host 'JWT_SECRET is not set (shell or .env): a random secret is used for this run; sign in again after a restart.' }
    Write-Host 'Start MediPortal: cd MediPortal; npm run dev   ->  http://localhost:5173'

    if ($Detach) {
        New-Item -ItemType Directory -Force $StateDir | Out-Null
        @{ database = $DbName; fhirStopFile = $fhirStopFile; logDir = $logDir
           processes = @($processes | ForEach-Object { @{ name = $_.name; pid = $_.pid } }) } |
            ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 $StateFile
        $keepRunning = $true
        Write-Host 'Detached. Stop with: .\infrastructure\local\start-services.ps1 -Stop'
        return
    }

    Write-Host 'Press Ctrl+C to stop all services.'
    while ($true) {
        $stopped = $processes | Where-Object { $_.process.HasExited } | Select-Object -First 1
        if ($stopped) { Write-Host "$($stopped.name) has stopped (see its log in $logDir); stopping the others."; break }
        Start-Sleep -Seconds 2
    }
}
finally {
    if (-not $keepRunning) {
        foreach ($entry in $processes) {
            if ($entry.name -ne 'fhir' -and -not $entry.process.HasExited) { Stop-Process -Id $entry.pid -Force -ErrorAction SilentlyContinue }
        }
        if ($fhirStopFile) { New-Item -ItemType File -Force $fhirStopFile -ErrorAction SilentlyContinue | Out-Null }
    }
    foreach ($name in $SecretVariables) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    $dbPassword = $null; $jwtSecret = $null
}
