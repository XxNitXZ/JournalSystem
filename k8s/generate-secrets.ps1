# Writes k8s/secrets.env with random values for the keys of k8s/secrets.env.example (NIT-361). kustomize turns the
# file into the Secret medicore-secrets. The values are never printed.
#
#   .\k8s\generate-secrets.ps1
#
# Never changes a value that is already in the file: the cluster's Postgres keeps the passwords it was first started
# with on its disk, so new values would lock the services out. If the file exists, only keys it lacks are added
# (e.g. IMAGES_DB_PASSWORD, NIT-342); deploy.ps1 then creates the matching database user. Safe to run again.
# To start over completely, delete the cluster (or the Postgres claim) and the file first.
$ErrorActionPreference = 'Stop'

$file = Join-Path $PSScriptRoot 'secrets.env'
$hexKeys = 'POSTGRES_PASSWORD', 'IDENTITY_DB_PASSWORD', 'CLINICAL_DB_PASSWORD', 'MESSAGING_DB_PASSWORD', 'IMAGES_DB_PASSWORD', 'KEYCLOAK_DB_PASSWORD', 'KEYCLOAK_ADMIN_PASSWORD', 'KEYCLOAK_IDENTITY_SECRET'

function New-RandomBytes([int] $count) {
    $bytes = New-Object byte[] $count
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return $bytes
}

function New-Hex([int] $count) { -join ((New-RandomBytes $count) | ForEach-Object { $_.ToString('x2') }) }

$created = -not (Test-Path $file)
$existing = if ($created) { '' } else { [System.IO.File]::ReadAllText($file) }
$present = @{}
foreach ($line in ($existing -split "`r?`n")) {
    if ($line -match '^([A-Z0-9_]+)=') { $present[$Matches[1]] = $true }
}

$lines = @()
foreach ($key in $hexKeys) {
    if (-not $present.ContainsKey($key)) { $lines += "$key=$(New-Hex 24)" }
}
if (-not $present.ContainsKey('JWT_SECRET')) { $lines += "JWT_SECRET=$([Convert]::ToBase64String((New-RandomBytes 48)))" }
$added = ($lines | ForEach-Object { $_.Split('=')[0] }) -join ' '

if ($lines.Count -gt 0) {
    # A last line without a newline would be joined with the first added key.
    $prefix = if ($existing -ne '' -and -not $existing.EndsWith("`n")) { "`n" } else { '' }
    # Plain ASCII with LF line endings, so kustomize reads the same values as the bash version produces.
    [System.IO.File]::AppendAllText($file, $prefix + ($lines -join "`n") + "`n", [System.Text.Encoding]::ASCII)
}

if ($created) { Write-Host "Wrote k8s/secrets.env with keys: $added" }
elseif ($lines.Count -gt 0) { Write-Host "k8s/secrets.env: added missing keys: $added (existing values unchanged)" }
else { Write-Host 'k8s/secrets.env: all keys present; nothing changed.' }
