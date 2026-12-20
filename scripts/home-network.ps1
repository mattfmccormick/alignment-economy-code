# Start this computer's part of a home network: the node, the wallet and the miner
# app, each in its own window, then both pages in the browser. Started by
# start-home-network.cmd (double-click).
#
# The first time, and whenever there is a new network, it finds genesis.json in
# your Downloads folder and writes this computer's settings. Every network gets its
# own database, so an old one is never opened with a new genesis file. After a
# git pull it installs and builds what changed.
#
#   -SetupOnly    write the settings, start nothing
#   -BuildOnly    write the settings and build, start nothing
#   -From <dir>   look for genesis.json here instead of in Downloads
#   -Seed <addr>  the address of a computer already on the network (asked for otherwise)
#   -Technical    show the technical log in the windows instead of plain English
param([switch]$SetupOnly, [switch]$BuildOnly, [switch]$Technical, [string]$From = "$HOME\Downloads", [string]$Seed, [string]$Root = (Split-Path $PSScriptRoot))
$ErrorActionPreference = 'Stop'
$node = Join-Path $Root 'ae-node'
$genesis = Join-Path $node 'testnet\family\genesis.json'
$config = Join-Path $node 'node-config.family.json'

function Read-Network([string]$file) {
  try { $g = Get-Content -Raw -Encoding UTF8 $file | ConvertFrom-Json } catch { return $null }
  if ($g.version -eq 2 -and $g.networkId -match '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$' -and $g.accounts) { return $g }
  return $null
}

# The newest genesis file in Downloads ("genesis (1).json" when there was one already).
$found = Get-ChildItem -Path $From -Filter 'genesis*.json' -File -ErrorAction SilentlyContinue | Where-Object { Read-Network $_.FullName } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$have = if (Test-Path $genesis) { Read-Network $genesis } else { $null }
if ($found) {
  $new = Read-Network $found.FullName
  # An older file left in Downloads must not take this computer back to an old network.
  $take = -not $have
  if ($have -and $new.genesisTimestamp -gt $have.genesisTimestamp) {
    Write-Host "This computer is on the network '$($have.networkId)'. $($found.FullName) is a newer one, '$($new.networkId)'."
    $take = (Read-Host 'Change to the newer one? (y/n)') -match '^\s*y'
  }
  if ($take) {
    New-Item -ItemType Directory -Force (Split-Path $genesis) | Out-Null
    Copy-Item $found.FullName $genesis -Force
    Write-Host "Using the network '$($new.networkId)' from $($found.FullName)"
    $have = $new
  }
}
if (-not $have) {
  Write-Host "There is no genesis.json yet. Download it from the email to $From, then start this again."
  exit 1
}

$database = "./data/$($have.networkId).db"
$settings = if (Test-Path $config) { Get-Content -Raw $config | ConvertFrom-Json } else { $null }
if (-not $settings -or $settings.dbPath -ne $database) {
  # The addresses stay the same when the network is a new one.
  $seeds = @(if ($settings) { $settings.seedNodes | Where-Object { $_.host } })
  if ($Seed) { $seeds = @([pscustomobject]@{ host = $Seed; port = 9000 }) }
  if ($seeds.Count -eq 0) {
    $answer = Read-Host 'Address of a computer that is already on the network (for example 192.168.1.20)'
    if ($answer.Trim()) { $seeds = @([pscustomobject]@{ host = $answer.Trim(); port = 9000 }) }
  }
  $new = [ordered]@{ genesisConfigPath = './testnet/family/genesis.json'; dbPath = $database; seedNodes = $seeds; blockIntervalMs = 10000 }
  [IO.File]::WriteAllText($config, ($new | ConvertTo-Json -Depth 4))
  Write-Host "Settings written: network '$($have.networkId)', database $database"
}
if ($SetupOnly) { exit 0 }

function Test-Port([int]$port) { [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) }

# Build when the code is newer than the last build. The stamp is written last, so
# a build that was broken off is done again.
$stamp = Join-Path $node 'dist\.built'
$sources = foreach ($p in 'sdk', 'ae-node', 'ae-app', 'ae-miner') { Get-Item (Join-Path $Root "$p\package-lock.json"), (Join-Path $Root "$p\package.json") -ErrorAction SilentlyContinue }
$sources = @($sources) + @(Get-ChildItem -Recurse -File (Join-Path $Root 'sdk\src'), (Join-Path $node 'src'))
$newest = ($sources | Measure-Object LastWriteTimeUtc -Maximum).Maximum
if (-not (Test-Path $stamp) -or (Get-Item $stamp).LastWriteTimeUtc -lt $newest) {
  if ((Test-Port 3000) -or (Test-Port 5173) -or (Test-Port 5174)) {
    Write-Host 'There is newer code to build, but the old one is still running. Press Ctrl+C in the node window, close the wallet and miner app windows, then start this again.'
    exit 1
  }
  Write-Host 'Installing and building. This takes a few minutes the first time...'
  foreach ($step in @('sdk', 'ci'), @('sdk', 'run', 'build'), @('ae-node', 'ci'), @('ae-node', 'run', 'build'), @('ae-app', 'ci'), @('ae-miner', 'ci')) {
    Push-Location (Join-Path $Root $step[0])
    & npm.cmd @($step[1..($step.Count - 1)]) --no-fund --no-audit --loglevel=error
    $failed = $LASTEXITCODE -ne 0
    Pop-Location
    if ($failed) { Write-Host "That did not work: npm $($step[1..9] -join ' ') in $($step[0])"; exit 1 }
  }
  Set-Content $stamp (Get-Date -Format o)
}
if ($BuildOnly) { exit 0 }

function Open-Window([string]$folder, [string]$title, [string]$command) {
  Start-Process powershell -WorkingDirectory (Join-Path $Root $folder) -ArgumentList '-NoExit', '-Command', "`$Host.UI.RawUI.WindowTitle='$title'; $command"
}
$runNode = 'node dist/node/cli.js --config=./node-config.family.json'
$runWallet = $runMiner = 'npm.cmd run dev -- --strictPort'
if (-not $Technical) {
  $runNode = "`$env:AE_LOG_STYLE='plain'; $runNode"
  $runWallet = 'node ../scripts/app-window.mjs Wallet 5173'
  $runMiner = "node ../scripts/app-window.mjs 'Miner app' 5174"
}
if (-not (Test-Port 3000)) { Open-Window 'ae-node' 'Node - press Ctrl+C here before you turn this computer off' $runNode }
if (-not (Test-Port 5173)) { Open-Window 'ae-app' 'Wallet - keep this window open' $runWallet }
if (-not (Test-Port 5174)) { Open-Window 'ae-miner' 'Miner app - keep this window open' $runMiner }
foreach ($url in 'http://127.0.0.1:3000/api/v1/status', 'http://localhost:5173', 'http://localhost:5174') {
  foreach ($i in 1..60) { try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $url; break } catch { Start-Sleep 1 } }
}
Start-Process 'http://localhost:5173'
Start-Process 'http://localhost:5174'
