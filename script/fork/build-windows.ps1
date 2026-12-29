# CloseCode (see FORK.md): builds the Windows installer.
#
#   powershell -ExecutionPolicy Bypass -File script/fork/build-windows.ps1 [-Out dist/fork] [-Version 0.1.0] [-SkipWeb] [-SkipServer] [-Fast]
#
# For this machine's processor, x64 or ARM.
#
# 1. Compiles the server (packages/cli) for this machine into a single opencode.exe. It carries
#    the fork's core changes, so the app must run it rather than OpenCode's published CLI.
# 2. Packages the desktop app (packages/desktop/apps/installer/scripts/package.ps1) with the fork's
#    own name, bundle id and URL scheme, so it installs beside an official OpenCode instead of over
#    it, and with the server from step 1 bundled as opencode-cli.exe.
#
# The page the iPhone opens (packages/desktop/apps/web) is built first and embedded in the server; -SkipWeb embeds the
# last one built, and -SkipServer packages the last server built. -Fast compiles the app with
# thin LTO (cargo's release-thin): far quicker, for an app a little slower and larger. The in-app browser and Office engines ship in the installer when script/fork/engines.ps1 built them.
#
# An installed CloseCode keeps everything under %LOCALAPPDATA%\Programs\CloseCode (program), %LOCALAPPDATA%\opencode-server
# (sessions, accounts, settings), %LOCALAPPDATA%\CloseCode (engines, caches, logs) and %APPDATA%\CloseCode (windows, tabs,
# drafts): apps/desktop/src/workspace/system/dirs.rs.
#
# Requires Bun, Rust (rustup, toolchain from packages/desktop/rust-toolchain.toml) and the Visual
# Studio C++ build tools. Paths in this repository can exceed Windows' 260-character limit: build
# from a short path (a short clone path, or `subst X: <repo>` and run from X:\).

param(
    [string] $Out = 'dist/fork',
    [string] $Version = '0.1.0',
    [string] $Name = 'CloseCode',
    [string] $BundleId = 'dev.closecode.desktop',
    [string] $UrlScheme = 'closecode',
    [string] $Homepage = 'https://github.com/misere256/closecode',
    [switch] $SkipWeb,
    [switch] $SkipServer,
    [switch] $Fast
)

$ErrorActionPreference = 'Stop'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + $env:Path
$arch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
$root = Resolve-Path (Join-Path $PSScriptRoot '../..')
$outDir = Join-Path $root $Out
New-Item -ItemType Directory -Force $outDir | Out-Null

if (-not $SkipWeb) {
    Write-Host "== Building the web page ($(Get-Date -Format HH:mm))"
    Push-Location (Join-Path $root 'packages/desktop')
    try {
        # The fork's plugins and languages put the module a little over OpenCode's own size budget.
        if (-not $env:WASM_BUDGET_RAW_MB) { $env:WASM_BUDGET_RAW_MB = '36' }
        pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/web.ps1 -NoServe
        if ($LASTEXITCODE -ne 0) { throw 'building the web page failed' }
    } finally {
        Pop-Location
    }
}

$env:OPENCODE_VERSION = $Version
# Otherwise the branch's name: another registration file and database than the app reads.
$env:OPENCODE_CHANNEL = 'local'
if (-not $SkipServer) {
    Write-Host "== Building the server ($(Get-Date -Format HH:mm))"
    Push-Location (Join-Path $root 'packages/cli')
    try {
        bun run script/build.ts --single
        if ($LASTEXITCODE -ne 0) { throw 'building packages/cli failed' }
    } finally {
        Pop-Location
    }
}
$cli = Get-ChildItem -Path (Join-Path $root 'packages/cli/dist') -Recurse -Filter 'opencode.exe' |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $cli) { throw 'no opencode.exe under packages/cli/dist' }
Write-Host "server: $($cli.FullName)"

Write-Host "== Packaging the desktop app ($(Get-Date -Format HH:mm))"
$env:OPENCODE_RUNE_VERSION = $Version
# A channel other than stable, beta or dev: no OpenCode release feed, no official defaults.
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'local'
$env:OPENCODE_RUNE_WINDOW_TITLE = $Name
$env:OPENCODE_RUNE_BUNDLE_ID = $BundleId
$env:OPENCODE_RUNE_URL_SCHEME = $UrlScheme
$env:OPENCODE_RUNE_SERVICE_FILE = 'service-local.json'
$env:OPENCODE_RUNE_PUBLISHER = $Name
$env:OPENCODE_RUNE_HOMEPAGE = $Homepage
$engines = @()
foreach ($engine in 'browser', 'office') {
    $package = Join-Path $root "packages/desktop/apps/$engine-engine/target/package"
    if (-not (Test-Path (Join-Path $package 'index.json'))) {
        Write-Warning "no $engine engine: run script/fork/engines.ps1 first to ship it"
        continue
    }
    $engines += "$engine=$package"
    $sha256 = (Get-Content -Raw (Join-Path $package 'index.json') | ConvertFrom-Json).release.targets."windows-$arch".sha256
    Set-Item "env:OPENCODE_$($engine.ToUpperInvariant())_ENGINE_SOURCE" "app:engines/$engine/index.json"
    Set-Item "env:OPENCODE_$($engine.ToUpperInvariant())_ENGINE_TRUST" "sha256:$sha256"
}
$env:CLOSECODE_ENGINES = $engines -join ';'
$env:OPENCODE_FORK_CLI = $cli.FullName
$env:OPENCODE_FORK_CLI_VERSION = $Version
# In a repository folder a sandbox marked low integrity, the build scripts cannot write to the user's own temporary folder.
$env:TEMP = $env:TMP = (New-Item -ItemType Directory -Force (Join-Path $root 'packages/desktop/target/tmp')).FullName
Push-Location (Join-Path $root 'packages/desktop')
try {
    & (Join-Path $root 'packages/desktop/apps/installer/scripts/package.ps1') -Out $outDir -NoPgo -Profile $(if ($Fast) { 'release-thin' } else { 'release' })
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
