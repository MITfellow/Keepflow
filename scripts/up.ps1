/**
 * scripts/up.ps1 — local service bring-up (M0 scaffold).
 *
 * AgentStore runs its services inside WSL2 Ubuntu (no Docker on this
 * host — ADR-0003/0004). This script is diagnostic by default: it
 * reports what exists and what WOULD run. Pass -Apply to actually
 * start PostgreSQL inside the distro. Nothing is changed without -Apply.
 *
 * Usage:
 *   powershell -File scripts/up.ps1            # report only
 *   powershell -File scripts/up.ps1 -Apply     # start postgres in WSL
 */
param(
  [switch]$Apply,
  [string]$Distro = "Ubuntu"
)

$ErrorActionPreference = "Continue"

Write-Host "AgentStore services check (distro: $Distro)" -ForegroundColor Cyan

$wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
if (-not $wsl) {
  Write-Host "  [missing] wsl.exe not found. Install WSL2 + Ubuntu first (ADR-0003)." -ForegroundColor Yellow
  exit 0
}
Write-Host "  [ok] wsl.exe present"

$distros = & wsl.exe --list --quiet 2>$null
if ($distros -contains $Distro) {
  Write-Host "  [ok] distro '$Distro' present"
} else {
  Write-Host "  [missing] distro '$Distro' not listed. Available:" -ForegroundColor Yellow
  $distros | ForEach-Object { Write-Host "    - $_" }
  exit 0
}

$pgStatus = & wsl.exe -d $Distro -- bash -lc "service postgresql status 2>&1 | head -3" 2>$null
Write-Host "  postgres: $pgStatus"

if ($Apply) {
  Write-Host "  starting postgres in $Distro ..." -ForegroundColor Cyan
  & wsl.exe -d $Distro -- bash -lc "service postgresql start && service postgresql status | head -3"
} else {
  Write-Host "  (report only — pass -Apply to start PostgreSQL)" -ForegroundColor DarkGray
}

Write-Host "API itself: pnpm --filter @agentstore/api dev  (127.0.0.1:8080)"
Write-Host "Done."
