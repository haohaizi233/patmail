$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$python = (Resolve-Path '.venv\Scripts\python.exe').Path
$version = & $python -c "import tomllib; print(tomllib.load(open('pyproject.toml', 'rb'))['project']['version'])"
if ($LASTEXITCODE -ne 0) { throw 'Could not read project version' }
$installer = (Resolve-Path -LiteralPath 'dist\installer\PatmailDesktopManager-Setup-x64.exe').Path
$package = (Resolve-Path -LiteralPath 'dist\package').Path
$gui = Join-Path $package 'PatmailDesktopManager.exe'
$hostExe = Join-Path $package 'PatmailNativeHost.exe'
$register = Join-Path $package 'tools\register.py'
foreach ($file in @($gui, $hostExe, $register)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing packaged asset: $file" } }
$release = Join-Path (Resolve-Path -LiteralPath 'dist').Path 'release'
if (Test-Path -LiteralPath $release) { throw 'Release output already exists; use a fresh build output' }
New-Item -ItemType Directory -Path $release | Out-Null
$setup = Join-Path $release 'PatmailDesktopManager-Setup-x64.exe'
$zip = Join-Path $release 'PatmailDesktopManager-x64.zip'
Copy-Item -LiteralPath $installer -Destination $setup
Compress-Archive -Path (Join-Path $package '*') -DestinationPath $zip
$files = @($setup, $zip)
$artifacts = foreach ($file in $files) {
    $item = Get-Item -LiteralPath $file
    [ordered]@{ name = $item.Name; sizeBytes = $item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
}
$manifest = [ordered]@{
    schemaVersion = 1
    productId = 'patmail-desktop-manager'
    version = $version
    platform = 'windows-x64'
    artifacts = @($artifacts)
    authenticode = [ordered]@{
        installer = [string](Get-AuthenticodeSignature -FilePath $setup).Status
        desktop = [string](Get-AuthenticodeSignature -FilePath $gui).Status
        nativeHost = [string](Get-AuthenticodeSignature -FilePath $hostExe).Status
    }
}
$manifestPath = Join-Path $release 'release-manifest.json'
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding utf8
@($files + $manifestPath) | ForEach-Object { '{0}  {1}' -f (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash.ToLowerInvariant(), (Split-Path -Leaf $_) } | Set-Content -Encoding ascii -LiteralPath (Join-Path $release 'checksums.sha256')
Get-ChildItem -LiteralPath $release -File | Select-Object Name, Length
