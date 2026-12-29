param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("pre", "window", "post")]
    [string]$Phase,

    [Parameter(Mandatory = $true)]
    [ValidatePattern("^\d{4}-\d{2}-\d{2}$")]
    [string]$WindowDate,

    [Parameter(Mandatory = $true)]
    [string]$PilotUrl,

    [Parameter(Mandatory = $true)]
    [string]$PilotId,

    [Parameter(Mandatory = $true)]
    [string]$PilotAlias,

    [Parameter(Mandatory = $true)]
    [string[]]$ExpectedDevices,

    [Parameter(Mandatory = $true)]
    [string]$PrivateEvidenceDir,

    [int]$MinWindowSamples = 2,
    [int]$MinWindowSpanSec = 1800,
    [int]$MaxWindowGapSec = 3600,
    [string]$SanitizedOut = ""
)

$ErrorActionPreference = "Stop"

if (-not $env:PILOT_READ_TOKEN) {
    Write-Error "PILOT_READ_TOKEN environment variable is required (read-only token; never pass on CLI)."
    exit 2
}

if ($ExpectedDevices.Count -lt 5) {
    Write-Error "At least 5 non-empty distinct device IDs are required for Phase 12.3 pilot observation."
    exit 2
}

$uniqueDevices = $ExpectedDevices | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique
if ($uniqueDevices.Count -ne $ExpectedDevices.Count) {
    Write-Error "ExpectedDevices must be non-empty and mutually distinct."
    exit 2
}

if (-not ($PilotUrl -match "^https://")) {
    Write-Error "PilotUrl must use HTTPS."
    exit 2
}

New-Item -ItemType Directory -Force -Path $PrivateEvidenceDir | Out-Null
$outFile = Join-Path $PrivateEvidenceDir "$PilotId-$WindowDate.json"

$cliArgs = @(
    "deploy/observability/pilot.py",
    "observe-window",
    "--profile", "pilot",
    "--date", $WindowDate,
    "--phase", $Phase,
    "--server-url", $PilotUrl,
    "--pilot-id", $PilotId,
    "--target-alias", $PilotAlias,
    "--min-window-samples", "$MinWindowSamples",
    "--min-window-span-sec", "$MinWindowSpanSec",
    "--max-window-gap-sec", "$MaxWindowGapSec",
    "--out", $outFile
)

foreach ($dev in $uniqueDevices) {
    $cliArgs += @("--expected-device", $dev)
}

if ($SanitizedOut) {
    $cliArgs += @("--sanitized-out", $SanitizedOut)
}

if ($Phase -eq "post") {
    $cliArgs += "--require-field-ok"
}

& python @cliArgs
exit $LASTEXITCODE
