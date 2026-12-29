# Construit les moteurs du navigateur intégré et des aperçus Office pour le mode dev (script/fork/dev.ps1).
# Une fois, puis après un changement de ces moteurs. Résultat : packages/desktop/apps/*-engine/target/package.
#   powershell -ExecutionPolicy Bypass -File script/fork/engines.ps1
# Pour le processeur de cette machine (x64 ou ARM).
# Pré-requis : Visual Studio Build Tools (charge de travail C++, avec CMake et Ninja inclus) et Rust.
$ErrorActionPreference = 'Stop'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + $env:Path
$arch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# Environnement C++ de Visual Studio : cl.exe, puis CMake et Ninja livrés avec les Build Tools.
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -products * -latest -requires $(if ($arch -eq 'arm64') { 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' } else { 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' }) -property installationPath
if (-not $vs) { throw 'Visual Studio Build Tools (C++) introuvables' }
$vcvars = if ($arch -eq 'arm64') { 'vcvarsarm64.bat' } else { 'vcvars64.bat' }
cmd /c "`"$vs\VC\Auxiliary\Build\$vcvars`" >nul && set" | ForEach-Object {
  if ($_ -match '^([^=]+)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
}
$cmake = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake"
$env:Path = "$cmake\CMake\bin;$cmake\Ninja;$env:Path"

Set-Location (Join-Path $repo 'packages\desktop')
foreach ($name in 'browser-engine', 'office-engine') {
  Write-Host "=== $name ($(Get-Date -Format HH:mm))"
  pwsh -NoProfile -ExecutionPolicy Bypass -File "apps/$name/scripts/package-windows.ps1" -Arch $arch -Out "$repo\packages\desktop\apps\$name\target\package"
  if ($LASTEXITCODE -ne 0) { throw "Echec de $name" }
}
Write-Host "=== Termine ($(Get-Date -Format HH:mm))"
