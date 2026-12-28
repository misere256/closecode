# Lance CloseCode en mode dev : plugins JS rechargés à chaud, serveur TypeScript du dépôt exécuté par Bun,
# recompilation Rust incrémentale. Les options de packages/desktop/scripts/dev-fast.ps1 passent telles quelles.
#   powershell -ExecutionPolicy Bypass -File script/fork/dev.ps1
# Pré-requis : bun install à la racine ; pour le navigateur intégré et les aperçus Office, script/fork/engines.ps1.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# Un terminal ouvert par le CloseCode installé en hérite le dossier : le mode dev garde les siens.
Remove-Item Env:CLOSECODE_HOME -ErrorAction SilentlyContinue

# L'app lance le serveur du dépôt (packages/cli) ; ce serveur, de version "local", s'enregistre dans
# service-local.json, que l'app ne lit qu'avec ce canal.
$env:OPENCODE_DESKTOP_CLI_DEV = Join-Path $repo 'packages\cli'
$env:OPENCODE_DESKTOP_SERVER_CHANNEL = 'local'
# Titre de la fenêtre de la build de dev (la build d'installation dit « CloseCode »).
$env:OPENCODE_RUNE_WINDOW_TITLE = 'CloseCode Dev'

Set-Location (Join-Path $repo 'packages\desktop')

# Bac à sable Windows des commandes de l'agent (apps/sandbox) et contrôle de l'ordinateur (apps/computer), copiés hors
# du dépôt : lancés depuis un dossier d'intégrité basse, ils auraient ce niveau. Le serveur les trouve par ces variables.
cargo build -q -p closecode-sandbox -p closecode-computer
if ($LASTEXITCODE -eq 0) {
  $sandboxDir = Join-Path $env:LOCALAPPDATA 'Temp\closecode-dev'
  New-Item -ItemType Directory -Force $sandboxDir | Out-Null
  Copy-Item 'target\debug\closecode-sandbox.exe' $sandboxDir -Force
  $env:OPENCODE_SANDBOX_BIN = Join-Path $sandboxDir 'closecode-sandbox.exe'
  # Un contrôle en cours garde l'ancien fichier ouvert : il servira encore cette fois.
  Copy-Item 'target\debug\closecode-computer.exe' $sandboxDir -Force -ErrorAction SilentlyContinue
  $env:OPENCODE_COMPUTER_BIN = Join-Path $sandboxDir 'closecode-computer.exe'
}

# Le service des terminaux, copié hors du dépôt pour la même raison : à ce niveau, il ne peut pas créer son dossier.
$pty = Get-ChildItem (Join-Path $repo 'node_modules\.bun\@opencode+pty-win32-x64@*\node_modules\@opencode\pty-win32-x64\bin\opencode-pty.exe') -ErrorAction SilentlyContinue | Select-Object -Last 1
if ($pty) {
  $ptyDir = Join-Path $env:LOCALAPPDATA 'Temp\closecode-dev'
  New-Item -ItemType Directory -Force $ptyDir | Out-Null
  # Un terminal ouvert garde l'ancien fichier : il servira encore cette fois.
  Copy-Item $pty.FullName $ptyDir -Force -ErrorAction SilentlyContinue
  $env:OPENCODE_PTY_BIN = Join-Path $ptyDir 'opencode-pty.exe'
}

# Moteurs du navigateur intégré (port 47981) et des aperçus Office (port 47982) construits par engines.ps1 :
# une build de dev les télécharge depuis ces serveurs locaux.
$engines = @()
foreach ($e in @(@{ Dir = 'apps\browser-engine'; Port = 47981 }, @{ Dir = 'apps\office-engine'; Port = 47982 })) {
  $pkg = Join-Path $e.Dir 'target\package'
  if ((Test-Path "$pkg\index.json") -and -not (Get-NetTCPConnection -LocalPort $e.Port -State Listen -ErrorAction SilentlyContinue)) {
    $env:PORT = $e.Port
    $engines += Start-Process bun -ArgumentList "$($e.Dir)\scripts\serve.ts", $pkg, $e.Port -WindowStyle Hidden -PassThru
  }
}
Remove-Item Env:PORT -ErrorAction SilentlyContinue

# Aperçus Office compilés dès que leur moteur existe.
[string[]]$devArgs = $args
if (($devArgs -notcontains '-Office') -and (Test-Path 'apps\office-engine\target\package\index.json')) { $devArgs = @('-Office') + $devArgs }
try {
  pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/dev-fast.ps1 @devArgs
} finally {
  $engines | ForEach-Object { Stop-Process -Id $_.Id -ErrorAction SilentlyContinue }
}
