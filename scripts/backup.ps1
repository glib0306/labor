# ILWMS encrypted database backup (SRS 9.7).
# Schedule daily, for example:
#   schtasks /Create /TN "ILWMS Backup" /SC DAILY /ST 01:30 /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\path\to\labor\scripts\backup.ps1"
# Verify a file:   .\backup.ps1 -Verify <file>
# Restore a file:  .\backup.ps1 -Restore <file>   (asks for confirmation; replaces the database)
param([string]$Verify, [string]$Restore)
$ErrorActionPreference = 'Stop'
$backend = Join-Path $PSScriptRoot '..\backend'
Push-Location $backend
try {
  $entry = if (Test-Path 'dist\src\ops\backup.js') { @('node', 'dist\src\ops\backup.js') } else { @('npx', 'ts-node', '--transpile-only', 'src\ops\backup.ts') }
  if ($Restore) {
    $answer = Read-Host "This replaces the current ILWMS database with $Restore. Type RESTORE to continue"
    if ($answer -ne 'RESTORE') { Write-Host 'Cancelled.'; exit 1 }
    & $entry[0] $entry[1..($entry.Length - 1)] restore $Restore --yes
  } elseif ($Verify) {
    & $entry[0] $entry[1..($entry.Length - 1)] --verify $Verify
  } else {
    & $entry[0] $entry[1..($entry.Length - 1)]
  }
  exit $LASTEXITCODE
} finally { Pop-Location }
