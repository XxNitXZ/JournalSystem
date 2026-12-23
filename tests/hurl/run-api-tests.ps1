# Runs the Hurl API tests (NIT-368) against the local kind cluster. Windows PowerShell 5.1 and PowerShell 7;
# run-api-tests.sh on macOS and Linux.
#
#   .\tests\hurl\run-api-tests.ps1                       every .hurl file (all services and the scenarios)
#   .\tests\hurl\run-api-tests.ps1 search scenarios      only these folders
#
# The test users come from the environment, never from the repository:
#   MEDICORE_DOCTOR_EMAIL   MEDICORE_DOCTOR_PASSWORD
#   MEDICORE_STAFF_EMAIL    MEDICORE_STAFF_PASSWORD
#   MEDICORE_PATIENT_EMAIL  MEDICORE_PATIENT_PASSWORD
#   MEDICORE_PATIENT2_EMAIL MEDICORE_PATIENT2_PASSWORD   (a second linked patient, for "other patient" checks)
# The passwords are those in Keycloak; with-tokens.mjs signs each user in there and gives Hurl the access tokens.
# Missing ones are asked for. They reach Hurl as secrets (HURL_SECRET_*), so Hurl masks them as *** in its output and
# in the HTML report, and they never appear on the command line. The report is written to tests\hurl\report\.

$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$EnvFile = Join-Path $Here 'env\local.env'
$Report = Join-Path $Here 'report'
$Folders = @('identity', 'clinical', 'messaging', 'images', 'search', 'scenarios')

if (-not (Get-Command hurl -ErrorAction SilentlyContinue)) {
    throw 'hurl is not installed (Windows: winget install hurl, or see https://hurl.dev).'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed (needed to sign in at Keycloak).' }

$BaseUrl = (Get-Content $EnvFile | Where-Object { $_ -match '^base_url=' }) -replace '^base_url=', ''
try {
    Invoke-WebRequest -Uri "$BaseUrl/" -UseBasicParsing -TimeoutSec 5 | Out-Null
} catch {
    throw "$BaseUrl does not answer. Start the cluster first: .\k8s\cluster-up.ps1, then .\k8s\deploy.ps1."
}

$Selected = if ($args.Count -gt 0) { $args } else { $Folders }
$Files = @()
foreach ($folder in $Selected) {
    if ($Folders -notcontains $folder) { throw "Unknown folder: $folder. Choose from: $($Folders -join ' ')" }
    # @(...) so an empty folder adds nothing (not $null); -Recurse and FullName sorting match find | sort in the .sh.
    $Files += @(Get-ChildItem -Path (Join-Path $Here $folder) -Filter '*.hurl' -File -Recurse | Sort-Object FullName |
        ForEach-Object { $_.FullName })
}
if ($Files.Count -eq 0) { throw "No .hurl files in: $($Selected -join ' ')" }

foreach ($role in 'DOCTOR', 'STAFF', 'PATIENT', 'PATIENT2') {
    foreach ($field in 'EMAIL', 'PASSWORD') {
        $var = "MEDICORE_${role}_${field}"
        $value = [Environment]::GetEnvironmentVariable($var)
        if (-not $value) {
            if ($field -eq 'PASSWORD') {
                $secure = Read-Host -Prompt $var -AsSecureString
                $value = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
                    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
            } else {
                $value = Read-Host -Prompt $var
            }
            if (-not $value) { throw "$var is empty." }
        }
        [Environment]::SetEnvironmentVariable("HURL_SECRET_$("${role}_${field}".ToLower())", $value, 'Process')
    }
}

# A fresh synthetic patient account per run, for the journal-access scenario (NIT-373): a patient whose access can go
# from requested to approved. Random birth date (1940-1999) and last four digits; MediCore checks only that the first
# eight digits are a real date. The password is a secret like the others.
$birth = (Get-Date -Year (Get-Random -Minimum 1940 -Maximum 2000) -Month (Get-Random -Minimum 1 -Maximum 13) -Day (Get-Random -Minimum 1 -Maximum 29))
$inv = [Globalization.CultureInfo]::InvariantCulture   # Gregorian digits whatever the machine's locale
$last4 = '{0:D4}' -f (Get-Random -Minimum 0 -Maximum 10000)
$env:HURL_VARIABLE_scenario_birth_date = $birth.ToString('yyyy-MM-dd', $inv)
$env:HURL_VARIABLE_scenario_personnummer = $birth.ToString('yyyyMMdd', $inv) + $last4
$env:HURL_VARIABLE_scenario_personnummer_fhir = $birth.ToString('yyyyMMdd', $inv) + '-' + $last4
$env:HURL_VARIABLE_scenario_email = "hurl-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())-$(Get-Random -Maximum 32768)@example.test"
$env:HURL_SECRET_scenario_password = [guid]::NewGuid().ToString('N')

# An image just over the Images service's 10 MiB limit, for the 413 test. Generated, so it is never committed.
$Generated = Join-Path $Here '.generated'
New-Item -ItemType Directory -Force -Path $Generated | Out-Null
[IO.File]::WriteAllBytes((Join-Path $Generated 'too-large.png'), (New-Object byte[] (10MB + 1)))

if (Test-Path $Report) { Remove-Item -Recurse -Force $Report }
Write-Host "==> Running $($Files.Count) Hurl file(s) against $BaseUrl"
& node (Join-Path $Here 'with-tokens.mjs') hurl --test --variables-file $EnvFile --file-root $Here --report-html $Report @Files
$status = $LASTEXITCODE
Write-Host "==> HTML report: $(Join-Path $Report 'index.html')"
exit $status
