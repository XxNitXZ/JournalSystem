#Requires -Version 5.1
<#
.SYNOPSIS
    MediCore HTTP regression (NIT-340): the Lab 1 user flows through MediPortal's Vite proxy against Identity, Clinical
    and Messaging running as real processes on medinexus_test with the local FHIR server.

.DESCRIPTION
    1. Checks that the monolith is not running and that the ports are free.
    2. Takes a read-only fingerprint of medinexus_db (row counts, sequences, write counters).
    3. Starts the services with start-services.ps1 -Database test -Fhir local -Detach and checks that each one is a
       running java process listening on its port.
    4. Starts MediPortal's Vite dev server (the same as `npm run dev`) on http://localhost:5173.
    5. Runs http-regression.mjs (synthetic accounts e2e-<run tag>-*@example.test).
    6. Always stops everything, deletes exactly this run's rows from medinexus_test, and checks that medinexus_db
       has not changed.

    Never touches medinexus_db (read-only fingerprint only) and never uses the KTH FHIR server. DB_PASSWORD comes from
    the repository's .env; JWT_SECRET is random for the run. Nothing secret is printed or logged.
    Exit code 0 only if every check passed, the cleanup succeeded and medinexus_db is unchanged; otherwise 1.

.EXAMPLE
    .\infrastructure\local\run-http-regression.ps1
    .\infrastructure\local\run-http-regression.ps1 -Build      # rebuild the services first
#>
param([switch]$Build)

$ErrorActionPreference = 'Stop'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Container = 'medinexus-postgres'
$StateFile = Join-Path $env:LOCALAPPDATA 'MediCore\services.json'
$Ports = @{ identity = 8091; clinical = 8092; messaging = 8093 }
$failures = New-Object System.Collections.Generic.List[string]
$vite = $null
$runTag = -join (1..8 | ForEach-Object { [char](97 + (Get-Random -Maximum 26)) })
$started = $false
$dbPassword = $null

function Invoke-Psql([string]$Database, [string]$Sql, [switch]$ReadOnly) {
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $env:PGPASSWORD = $script:dbPassword   # start-services.ps1 clears it from the environment when it returns
    try {
        $options = @('exec', '-i', '-e', 'PGPASSWORD')
        if ($ReadOnly) { $options += @('-e', 'PGOPTIONS=-c default_transaction_read_only=on') }
        $out = $Sql | & docker @options $Container psql -U medinexus -d $Database -X -A -t -v ON_ERROR_STOP=1 2>&1 | ForEach-Object { "$_" }
        return @{ Ok = ($LASTEXITCODE -eq 0); Output = ($out -join "`n").Trim() }
    } finally { $ErrorActionPreference = $previous }
}

# Row counts, sequence values and write counters of medinexus_db; any write there changes at least one of them.
$FingerprintSql = @'
SELECT current_database() || '|' ||
  (SELECT count(*) FROM public.users) || ',' || (SELECT count(*) FROM public.journal_access_requests) || ',' ||
  (SELECT count(*) FROM public.registered_patients) || ',' || (SELECT count(*) FROM public.messages) || ',' ||
  (SELECT count(*) FROM identity.users) || ',' || (SELECT count(*) FROM identity.journal_access_requests) || ',' ||
  (SELECT count(*) FROM clinical.registered_patients) || ',' || (SELECT count(*) FROM messaging.messages) || '|' ||
  (SELECT string_agg(c.relnamespace::regnamespace::text || '.' || c.relname || '=' ||
     coalesce(pg_sequence_last_value(c.oid)::text, '-'), ',' ORDER BY 1) FROM pg_class c WHERE c.relkind = 'S') || '|' ||
  (SELECT tup_inserted || ',' || tup_updated || ',' || tup_deleted FROM pg_stat_database WHERE datname = 'medinexus_db');
'@

try {
    # ---------- preconditions ----------
    foreach ($line in Get-Content (Join-Path $Repo '.env')) { if ($line -match '^\s*DB_PASSWORD\s*=\s*(.*?)\s*$') { $script:dbPassword = $Matches[1] } }
    if (-not $dbPassword) { throw 'DB_PASSWORD is missing in .env.' }
    if (@(Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue).Count -gt 0 -or
            "$(docker inspect -f '{{.State.Running}}' medinexus-medicore 2>$null)" -eq 'true') {
        throw 'The monolith is running (port 8080 or container medinexus-medicore); stop it first.'
    }
    if (@(Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue).Count -gt 0) { throw 'Port 5173 is in use.' }
    if (Test-Path $StateFile) { throw "Services started with -Detach are still recorded ($StateFile); stop them with start-services.ps1 -Stop." }
    $before = Invoke-Psql 'medinexus_db' $FingerprintSql -ReadOnly
    if (-not $before.Ok) { throw 'Cannot read medinexus_db for the fingerprint.' }
    Write-Host 'Monolith: stopped. medinexus_db fingerprint taken (read-only).'

    # ---------- services: medinexus_test, local FHIR, one random JWT_SECRET ----------
    $bytes = New-Object byte[] 48
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $jwt = [Convert]::ToBase64String($bytes)
    $env:JWT_SECRET = $jwt
    $startArgs = @{ Database = 'test'; Fhir = 'local'; Detach = $true }
    if ($Build) { $startArgs.Build = $true }
    $started = $true
    & (Join-Path $PSScriptRoot 'start-services.ps1') @startArgs

    $state = Get-Content $StateFile -Raw | ConvertFrom-Json
    if ($state.database -ne 'medinexus_test' -or -not $state.fhirStopFile) { throw 'The services did not start against medinexus_test with the local FHIR server.' }
    foreach ($entry in $state.processes) {
        $process = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
        $ok = $process -and $process.ProcessName -eq 'java'
        if ($Ports.ContainsKey($entry.name)) {
            $owners = @(Get-NetTCPConnection -State Listen -LocalPort $Ports[$entry.name] -ErrorAction SilentlyContinue).OwningProcess
            $ok = $ok -and ($owners -contains $entry.pid)
        }
        Write-Host ("  {0,-9} pid {1,-6} java process{2}: {3}" -f $entry.name, $entry.pid,
            $(if ($Ports.ContainsKey($entry.name)) { " on port $($Ports[$entry.name])" } else { '' }), $(if ($ok) { 'ok' } else { 'NOT OK' }))
        if (-not $ok) { $failures.Add("$($entry.name) is not a running java process on its port") }
    }

    # start-services.ps1 clears its secrets from this process; the flow's operator command and negative tests need them.
    $env:JWT_SECRET = $jwt
    $env:DB_URL = 'jdbc:postgresql://localhost:5432/medinexus_test'
    $env:IDENTITY_DB_PASSWORD = $dbPassword
    $env:CLINICAL_URL = 'http://localhost:8092'
    $env:E2E_RUN_TAG = $runTag

    # ---------- MediPortal (npm run dev) ----------
    $logDir = $state.logDir
    $vite = Start-Process node -ArgumentList @('node_modules/vite/bin/vite.js', '--port', '5173', '--strictPort') `
        -WorkingDirectory (Join-Path $Repo 'MediPortal') -PassThru -NoNewWindow `
        -RedirectStandardOutput (Join-Path $logDir 'mediportal.log') -RedirectStandardError (Join-Path $logDir 'mediportal.err')
    $up = $false
    for ($i = 0; $i -lt 60 -and -not $up; $i++) {
        try { $up = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://localhost:5173/').StatusCode -eq 200 } catch { Start-Sleep -Milliseconds 500 }
    }
    if (-not $up) { throw 'MediPortal (Vite) did not start; see mediportal.err in the log directory.' }
    Write-Host 'MediPortal: http://localhost:5173 (Vite proxy to 8091/8092/8093)'

    # ---------- the flows ----------
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & node (Join-Path $PSScriptRoot 'http-regression.mjs') 2>&1 | ForEach-Object { "$_" }
    $flowExit = $LASTEXITCODE
    $ErrorActionPreference = $previous
    if ($flowExit -ne 0) { $failures.Add("http-regression.mjs failed (exit code $flowExit)") }
}
catch {
    $failures.Add($_.Exception.Message)
}
finally {
    $ErrorActionPreference = 'Continue'
    if ($started) { & (Join-Path $PSScriptRoot 'start-services.ps1') -Stop }
    if ($vite -and -not $vite.HasExited) {
        Get-CimInstance Win32_Process -Filter "ParentProcessId=$($vite.Id)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Stop-Process -Id $vite.Id -Force -ErrorAction SilentlyContinue
    }

    # ---------- delete exactly this run's synthetic rows (medinexus_test only) ----------
    if ($started -and $dbPassword) {
        $cleanup = @'
\set ON_ERROR_STOP on
SELECT current_database() = 'medinexus_test' AS ok \gset
\if :ok
BEGIN;
CREATE TEMP TABLE run_accounts AS SELECT id FROM identity.users WHERE email LIKE 'e2e-__TAG__-%@example.test';
DELETE FROM messaging.messages WHERE sender_id IN (SELECT id FROM run_accounts) OR recipient_id IN (SELECT id FROM run_accounts);
DELETE FROM clinical.registered_patients WHERE registered_by IN (SELECT id FROM run_accounts);
DELETE FROM identity.journal_access_requests WHERE user_id IN (SELECT id FROM run_accounts) OR reviewed_by IN (SELECT id FROM run_accounts);
DELETE FROM identity.users WHERE id IN (SELECT id FROM run_accounts);
COMMIT;
SELECT 'left from this run: ' || (SELECT count(*) FROM identity.users WHERE email LIKE 'e2e-__TAG__-%@example.test');
\else
SELECT 'STOP: not medinexus_test, nothing deleted';
\endif
'@ -replace '__TAG__', $runTag
        $result = Invoke-Psql 'medinexus_test' $cleanup
        if ($result.Ok -and $result.Output -match 'left from this run: 0') { Write-Host "Cleanup: this run's synthetic rows deleted (run tag $runTag)." }
        else { $failures.Add('Cleanup of the synthetic test data failed.') }
    }

    # ---------- medinexus_db must be unchanged ----------
    if ($before -and $before.Ok) {
        $after = Invoke-Psql 'medinexus_db' $FingerprintSql -ReadOnly
        if ($after.Ok -and $after.Output -eq $before.Output) { Write-Host 'medinexus_db: unchanged (row counts, sequences, write counters).' }
        else { $failures.Add('medinexus_db changed during the run, or could not be read.') }
    }

    foreach ($name in 'PGPASSWORD', 'JWT_SECRET', 'DB_URL', 'IDENTITY_DB_PASSWORD', 'CLINICAL_URL', 'E2E_RUN_TAG') {
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }
    $jwt = $null; $dbPassword = $null
}

Write-Host ''
if ($failures.Count -eq 0) {
    Write-Host 'HTTP REGRESSION: PASSED'
    exit 0
}
Write-Host 'HTTP REGRESSION: FAILED'
foreach ($failure in $failures) { Write-Host "  - $failure" }
exit 1
