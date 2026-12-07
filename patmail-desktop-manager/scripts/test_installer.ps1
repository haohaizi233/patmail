$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$installer = (Resolve-Path 'dist\installer\PatmailDesktopManager-Setup-x64.exe').Path
$existing = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{A1C945F0-EA4A-4986-A2ED-36BFC8C8F920}_is1'
if (Test-Path -LiteralPath $existing) { throw 'An installed Patmail Desktop Manager already exists for this account' }
$target = Join-Path ([IO.Path]::GetTempPath()) ('patmail-install-smoke-' + [guid]::NewGuid().ToString('N'))
$log = (Join-Path (Resolve-Path 'build').Path 'installer-smoke.log')
$env:QT_QPA_PLATFORM = 'offscreen'
try {
    $install = Start-Process -FilePath $installer -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOICONS /DIR=`"$target`" /LOG=`"$log`"" -WindowStyle Hidden -PassThru -Wait
    if ($install.ExitCode -ne 0) { throw "Installer returned $($install.ExitCode)" }
    foreach ($name in @('PatmailDesktopManager.exe', 'PatmailNativeHost.exe')) {
        $installed = (Get-FileHash -LiteralPath (Join-Path $target $name)).Hash
        $built = (Get-FileHash -LiteralPath (Join-Path 'dist\package' $name)).Hash
        if ($installed -ne $built) { throw "Installed $name differs from the packaged build" }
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
