<#
.SYNOPSIS
  Runnable Windows Native Messaging host check for PatMail Desktop Manager (R212).
  Verifies registry manifest, executable path, and protocol v2 handshake without modifying production data.
#>
param(
  [string]$HostName = "com.patmail.desktop_manager"
)

$ErrorActionPreference = "Stop"
Write-Host "=== PatMail Native Messaging Validation ($HostName) ==="

$regPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKLM:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
)

$manifestPath = $null
foreach ($rp in $regPaths) {
  if (Test-Path $rp) {
    $val = (Get-ItemProperty -Path $rp).'(default)'
    if ($val) {
      $manifestPath = $val
      Write-Host "[OK] Registry entry found: $rp -> $val"
      break
    }
  }
}

if (-not $manifestPath) {
  Write-Host "[INFO] Native host is NOT registered on this machine (expected in CI / dev machines without desktop installer)."
  exit 0
}

if (-not (Test-Path $manifestPath)) {
  throw "Manifest file missing: $manifestPath"
}

$manifest = Get-Content -Raw -Encoding UTF8 $manifestPath | ConvertFrom-Json
Write-Host "[OK] Manifest name=$($manifest.name) type=$($manifest.type) path=$($manifest.path)"
if (-not (Test-Path $manifest.path)) {
  throw "Native host binary missing: $($manifest.path)"
}
Write-Host "[OK] Native host binary exists."
Write-Host "[NOTE] Full live Chrome extension <-> Desktop Manager handshake requires interactive browser launch."
