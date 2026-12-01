# Copies the test data from your local Postgres (the medinexus-postgres container) into the cluster's Postgres
# (NIT-361). Same behaviour as load-test-data.sh; see that file for the details.
#
#   .\k8s\load-test-data.ps1
#
# The local database owner's password is asked for, unless $env:LOCAL_DB_PASSWORD is set.
param(
    [string] $LocalContainer = 'medinexus-postgres',
    [string] $LocalDb = 'medinexus_db',
    [string] $LocalUser = 'medinexus',
    [string] $Namespace = 'medicore'
)
$ErrorActionPreference = 'Stop'

$tables = 'identity.users', 'identity.journal_access_requests', 'clinical.registered_patients', 'messaging.messages'

function Get-ClusterCount([string] $table) {
    $out = kubectl -n $Namespace exec postgres-0 -- psql -v ON_ERROR_STOP=1 -U medinexus -d medinexus_db -At -c "SELECT count(*) FROM $table"
    if ($LASTEXITCODE -ne 0) {
        throw "Can't read $table in the cluster. Have all services started there once (kubectl -n $Namespace get pods)?"
    }
    return "$out".Trim()
}

Write-Host "Checking the cluster's tables..."
foreach ($table in $tables) {
    $rows = Get-ClusterCount $table
    if ($rows -ne '0') {
        throw "$table in the cluster already has $rows rows; nothing was copied. Load into a fresh cluster database."
    }
}

$hadPassword = [bool] $env:LOCAL_DB_PASSWORD
if (-not $hadPassword) {
    $secure = Read-Host "Password of $LocalUser in the local database" -AsSecureString
    $env:LOCAL_DB_PASSWORD = [System.Net.NetworkCredential]::new('', $secure).Password
}

try {
    Write-Host "Copying rows from $LocalContainer/$LocalDb into the cluster..."
    # The pipe runs in cmd, not PowerShell: PowerShell 5.1 re-encodes text piped between programs, which could change
    # names with å, ä or ö. PGPASSWORD reaches docker through the environment, never through the command line.
    $env:PGPASSWORD = $env:LOCAL_DB_PASSWORD
    $dump = "docker exec -e PGPASSWORD $LocalContainer pg_dump -U $LocalUser -d $LocalDb --data-only --disable-triggers " +
        "--no-owner --no-privileges --schema=identity --schema=clinical --schema=messaging " +
        "--exclude-table=*.flyway_schema_history"
    $load = "kubectl -n $Namespace exec -i postgres-0 -- psql -v ON_ERROR_STOP=1 -U medinexus -d medinexus_db --quiet --single-transaction"
    cmd /c "$dump | $load > NUL"
    if ($LASTEXITCODE -ne 0) { throw "The copy failed (exit code $LASTEXITCODE); the cluster's tables were left unchanged." }
}
finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    if (-not $hadPassword) { Remove-Item Env:LOCAL_DB_PASSWORD -ErrorAction SilentlyContinue }
}

Write-Host 'Done. Rows in the cluster now:'
foreach ($table in $tables) { Write-Host "  ${table}: $(Get-ClusterCount $table)" }
