# Writes k8s/secrets.env with new random values for every key in k8s/secrets.env.example (NIT-361). kustomize turns
# the file into the Secret medicore-secrets. The values are never printed.
#
#   .\k8s\generate-secrets.ps1
#
# Refuses to overwrite an existing file: the cluster's Postgres keeps the passwords it was first started with on its
# disk, so new values would lock the services out. To start over, delete the cluster (or the Postgres claim) and the
# file first.
$ErrorActionPreference = 'Stop'

$file = Join-Path $PSScriptRoot 'secrets.env'
if (Test-Path $file) {
    throw 'k8s/secrets.env already exists; not overwriting it (see the comment at the top of this script).'
}

function New-RandomBytes([int] $count) {
    $bytes = New-Object byte[] $count
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return $bytes
}

function New-Hex([int] $count) { -join ((New-RandomBytes $count) | ForEach-Object { $_.ToString('x2') }) }

$lines = @()
foreach ($key in 'POSTGRES_PASSWORD', 'IDENTITY_DB_PASSWORD', 'CLINICAL_DB_PASSWORD', 'MESSAGING_DB_PASSWORD') {
    $lines += "$key=$(New-Hex 24)"
}
$lines += "JWT_SECRET=$([Convert]::ToBase64String((New-RandomBytes 48)))"

# Plain ASCII with LF line endings, so kustomize reads the same values as the bash version produces.
[System.IO.File]::WriteAllText($file, (($lines -join "`n") + "`n"), [System.Text.Encoding]::ASCII)

Write-Host "Wrote k8s/secrets.env with keys: $(($lines | ForEach-Object { $_.Split('=')[0] }) -join ' ')"
