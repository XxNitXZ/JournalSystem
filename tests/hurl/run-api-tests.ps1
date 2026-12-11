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

# An image just over the Images service's 10 MiB limit, for the 413 test. Generated, so it is never committed.
$Generated = Join-Path $Here '.generated'
New-Item -ItemType Directory -Force -Path $Generated | Out-Null
[IO.File]::WriteAllBytes((Join-Path $Generated 'too-large.png'), (New-Object byte[] (10MB + 1)))

if (Test-Path $Report) { Remove-Item -Recurse -Force $Report }
Write-Host "==> Running $($Files.Count) Hurl file(s) against $BaseUrl"
& hurl --test --variables-file $EnvFile --file-root $Here --report-html $Report @Files
$status = $LASTEXITCODE
Write-Host "==> HTML report: $(Join-Path $Report 'index.html')"
exit $status
