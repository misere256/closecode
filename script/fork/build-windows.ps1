# Fork (see FORK.md): builds the fork's Windows installer.
#
#   powershell -ExecutionPolicy Bypass -File script/fork/build-windows.ps1 [-Out dist/fork] [-Version 0.1.0]
#
# 1. Compiles the server (packages/cli) for this machine into a single opencode.exe. It carries
#    the fork's core changes, so the app must run it rather than OpenCode's published CLI.
# 2. Packages the desktop app (packages/desktop/apps/installer/scripts/package.ps1) with the fork's
#    own name, bundle id and URL scheme, so it installs beside an official OpenCode instead of over
#    it, and with the server from step 1 bundled as opencode-cli.exe.
#
# Requires Bun, Rust (rustup, toolchain from packages/desktop/rust-toolchain.toml) and the Visual
# Studio C++ build tools. Paths in this repository can exceed Windows' 260-character limit: build
# from a short path (a short clone path, or `subst X: <repo>` and run from X:\).

param(
    [string] $Out = 'dist/fork',
    [string] $Version = '0.1.0',
    [string] $Name = 'opencode_fork',
    [string] $BundleId = 'dev.opencodefork.desktop',
    [string] $UrlScheme = 'opencode-fork'
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '../..')
$outDir = Join-Path $root $Out
New-Item -ItemType Directory -Force $outDir | Out-Null

Write-Host '== Building the server (packages/cli)'
Push-Location (Join-Path $root 'packages/cli')
try {
    $env:OPENCODE_VERSION = $Version
    bun run script/build.ts --single --skip-web-ui
    if ($LASTEXITCODE -ne 0) { throw 'building packages/cli failed' }
} finally {
    Pop-Location
}
$cli = Get-ChildItem -Path (Join-Path $root 'packages/cli/dist') -Recurse -Filter 'opencode.exe' |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $cli) { throw 'no opencode.exe under packages/cli/dist' }
Write-Host "server: $($cli.FullName)"

Write-Host '== Packaging the desktop app'
$env:OPENCODE_RUNE_VERSION = $Version
# A channel other than stable, beta or dev: no OpenCode release feed, no official defaults.
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'local'
$env:OPENCODE_RUNE_WINDOW_TITLE = $Name
$env:OPENCODE_RUNE_BUNDLE_ID = $BundleId
$env:OPENCODE_RUNE_URL_SCHEME = $UrlScheme
$env:OPENCODE_FORK_CLI = $cli.FullName
$env:OPENCODE_FORK_CLI_VERSION = $Version
Push-Location (Join-Path $root 'packages/desktop')
try {
    & (Join-Path $root 'packages/desktop/apps/installer/scripts/package.ps1') -Out $outDir -NoPgo
    if (-not $?) { throw 'packaging the desktop app failed' }
} finally {
    Pop-Location
}
# package.ps1 names its files OpenCode-Rune-*: give them the fork's name.
Get-ChildItem -LiteralPath $outDir -Filter "OpenCode-Rune-$Version-*" | ForEach-Object {
    $target = Join-Path $outDir ($_.Name -replace '^OpenCode-Rune-', "$Name-")
    Move-Item -LiteralPath $_.FullName -Destination $target -Force
}
Write-Host "Installer and archives: $outDir"
