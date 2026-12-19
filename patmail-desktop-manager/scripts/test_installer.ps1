param([switch]$Isolated)

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$installer = (Resolve-Path 'dist\installer\PatmailDesktopManager-Setup-x64.exe').Path
$existing = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{A1C945F0-EA4A-4986-A2ED-36BFC8C8F920}_is1'
if ($Isolated) {
    $existing = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PatmailDesktopManager.IsolatedSmoke_is1'
    if (Test-Path -LiteralPath $existing) { throw 'A previous isolated installer verification is still registered' }
    $iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
    if (-not $iscc) {
        $locations = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe")
        $iscc = $locations | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $iscc) { throw 'Inno Setup 6 is required to compile the isolated installer' }
    $python = (Resolve-Path '.venv\Scripts\python.exe').Path
    $version = & $python -c "import tomllib; print(tomllib.load(open('pyproject.toml', 'rb'))['project']['version'])"
    if ($LASTEXITCODE -ne 0) { throw 'Could not read project version' }
    & $iscc "/DAppVersion=$version" '/DIsolatedSmoke=1' '/Qp' 'installer\patmail.iss'
    if ($LASTEXITCODE -ne 0) { throw 'Isolated installer compilation failed' }
    $installer = (Resolve-Path 'dist\installer\PatmailDesktopManager-IsolatedSmoke.exe').Path
}
if (Test-Path -LiteralPath $existing) { throw 'The installer identity is already present for this account' }
$target = Join-Path ([IO.Path]::GetTempPath()) ('patmail-install-smoke-' + [guid]::NewGuid().ToString('N'))
$log = (Join-Path (Resolve-Path 'build').Path 'installer-smoke.log')
$env:QT_QPA_PLATFORM = 'offscreen'
try {
    $install = Start-Process -FilePath $installer -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOICONS /DIR=`"$target`" /LOG=`"$log`"" -WindowStyle Hidden -PassThru -Wait
    if ($install.ExitCode -ne 0) { throw "Installer returned $($install.ExitCode)" }
    foreach ($name in @('PatmailDesktopManager.exe', 'PatmailNativeHost.exe', 'tools\register.py')) {
        $installed = (Get-FileHash -LiteralPath (Join-Path $target $name)).Hash
        $built = (Get-FileHash -LiteralPath (Join-Path 'dist\package' $name)).Hash
        if ($installed -ne $built) { throw "Installed $name differs from the packaged build" }
    }
    foreach ($file in Get-ChildItem -LiteralPath 'dist\package\extension-release' -File) {
        $installedFile = Join-Path $target ('extension-release\' + $file.Name)
        if ((Get-FileHash -LiteralPath $installedFile).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            throw "Embedded extension release artifact differs: $($file.Name)"
        }
    }
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    $gui = Start-Process -FilePath (Join-Path $target 'PatmailDesktopManager.exe') -ArgumentList '--smoke-test' -WindowStyle Hidden -PassThru -Wait
    $elapsed.Stop()
    if ($gui.ExitCode -ne 0) { throw "Installed GUI smoke test returned $($gui.ExitCode)" }
    "Installed QML startup and clean exit in $($elapsed.ElapsedMilliseconds) ms"
} finally {
    $uninstaller = Join-Path $target 'unins000.exe'
    if (Test-Path -LiteralPath $uninstaller) {
        $removed = Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -WindowStyle Hidden -PassThru -Wait
        if ($removed.ExitCode -ne 0) { throw "Uninstaller returned $($removed.ExitCode)" }
    }
}
if ((Test-Path -LiteralPath $existing) -or (Test-Path -LiteralPath (Join-Path $target 'PatmailDesktopManager.exe'))) {
    throw 'Uninstall left the application or its install registration in place'
}
'Installer, installed executable and uninstall checks passed.'
