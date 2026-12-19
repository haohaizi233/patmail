param([switch]$DevelopmentSigning)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$python = (Resolve-Path -LiteralPath '.venv\Scripts\python.exe').Path

# A development environment may have been installed with .[dev], without .[build].
# Always provision the declared build extra in the same interpreter used for packaging.
& $python -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('PyInstaller') else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Host 'PyInstaller is missing; installing desktop build dependencies (.[build])...'
    & $python -m pip install -e '.[build]'
    if ($LASTEXITCODE -ne 0) {
        throw 'Could not install desktop build dependencies. Check pip index/network access, then run .venv\Scripts\python.exe -m pip install -e ".[build]" from patmail-desktop-manager.'
    }
}
& $python -m PyInstaller --version
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller is installed but cannot run. Repair .[build] in the desktop virtual environment.' }

$version = & $python -c "import tomllib; print(tomllib.load(open('pyproject.toml', 'rb'))['project']['version'])"
if ($LASTEXITCODE -ne 0) { throw 'Could not read project version' }

& $python -m PyInstaller --noconfirm --clean --windowed --name PatmailDesktopManager --icon installer/patmail.ico --paths src --exclude-module mypy --copy-metadata patmail-desktop-manager --add-data 'src/patmail_desktop/presentation/qml;patmail_desktop/presentation/qml' src/patmail_desktop/__main__.py
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller failed' }
& $python -m PyInstaller --noconfirm --clean --console --onefile --name PatmailNativeHost --distpath dist\native-host --workpath build\native-host --paths src native_host\main.py
if ($LASTEXITCODE -ne 0) { throw 'Native host PyInstaller build failed' }

$dist = (Resolve-Path -LiteralPath 'dist').Path
$package = Join-Path $dist 'package'
if (Test-Path -LiteralPath $package) {
    $packageItem = Get-Item -LiteralPath $package
    if ($packageItem.FullName -ne $package -or $packageItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Unexpected package output path'
    }
    Remove-Item -LiteralPath $package -Recurse -Force
}
New-Item -ItemType Directory -Path $package | Out-Null
Copy-Item dist\PatmailDesktopManager\* $package -Recurse
Copy-Item dist\native-host\PatmailNativeHost.exe $package
New-Item -ItemType Directory -Path (Join-Path $package 'tools') | Out-Null
Copy-Item native_host\register.py (Join-Path $package 'tools\register.py')
$bundleArgs = @('-m', 'scripts.prepare_bundle', '--dist', (Resolve-Path -LiteralPath '..\patmail-extension\dist').Path, '--output', (Join-Path $package 'extension-release'))
if ($DevelopmentSigning) { $bundleArgs += '--development-signing' }
& $python @bundleArgs
if ($LASTEXITCODE -ne 0) { throw 'Signed extension bundle failed' }

$env:QT_QPA_PLATFORM = 'offscreen'
$smoke = Start-Process -FilePath (Join-Path $package 'PatmailDesktopManager.exe') -ArgumentList '--smoke-test' -WindowStyle Hidden -PassThru -Wait
if ($smoke.ExitCode -ne 0) { throw "Packaged GUI smoke test exited $($smoke.ExitCode)" }

$iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
if (-not $iscc -and (Test-Path "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe")) {
    $iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
}
if (-not $iscc -and (Test-Path "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe")) {
    $iscc = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
}
if (-not $iscc) { throw 'Inno Setup 6 ISCC.exe is required' }
& $iscc "/DAppVersion=$version" installer\patmail.iss
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup failed' }
