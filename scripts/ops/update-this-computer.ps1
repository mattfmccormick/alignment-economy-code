# Update Matt's main computer to the newest code on GitHub without pausing the
# network: signs the node off properly (Ctrl+C), copies the database and the
# settings, git pull, then starts start-home-network.cmd from the Windows
# desktop (so the windows do not belong to whatever ran this), which builds and
# opens the node and the wallet again. Waits until this computer votes.
#
#   & .\scripts\ops\update-this-computer.ps1 -windows <node>, <wallet> -label <what-changed>
#
# The two numbers are the process ids of the node and wallet windows
# (PowerShell processes whose command line holds their WindowTitle), node
# first. The miner app is now part of the wallet. A computer started before
# that may still have the old miner app's window open (port 5174): give its id
# as a third number, or leave it out and it is found by its title. Either way
# it is closed and not opened again. It stops before touching anything if the
# windows are not the network's, if something else holds port 5174, or if
# stopping this computer would leave too few computers signing.
param([int[]]$windows, [string]$label = 'update')
$repo = 'C:\Users\Mattf\alignment-economy-code'
$config = Join-Path $repo 'ae-node\node-config.family.json'
if ($windows.Count -lt 2 -or $windows.Count -gt 3) { "STOP: give the node and wallet window ids (and the old miner app window's, if you know it)"; exit 1 }
foreach ($w in $windows) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$w"
  if (-not $p -or $p.CommandLine -notmatch 'WindowTitle') { "STOP: window $w is not the network's any more; nothing was stopped"; exit 1 }
}
# An old miner app window still open holds port 5174, and start-home-network.cmd
# will not build while it does. Walk up from the program on that port to its
# window: one of the given windows, or one titled 'Miner app'.
$listening = (Get-NetTCPConnection -State Listen -LocalPort 5174 -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1
if ($listening) {
  $oldMiner = $null; $id = $listening
  foreach ($i in 1..8) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if (-not $p) { break }
    if ($windows -contains $p.ProcessId -or $p.CommandLine -match "WindowTitle='Miner app") { $oldMiner = [int]$p.ProcessId; break }
    $id = $p.ParentProcessId
  }
  if (-not $oldMiner) { 'STOP: something that is not the old miner app window uses port 5174; nothing was stopped'; exit 1 }
  if ($windows -notcontains $oldMiner) { "the old miner app window ($oldMiner) is still open; it is closed with the others"; $windows += $oldMiner }
}
$node = (Get-NetTCPConnection -State Listen -LocalPort 3000).OwningProcess | Select-Object -First 1
if ((Get-CimInstance Win32_Process -Filter "ProcessId=$node").ParentProcessId -ne $windows[0]) { 'STOP: the node is not in the node window; nothing was stopped'; exit 1 }
$settings = Get-Content -Raw $config | ConvertFrom-Json
if ($settings.dbPath -ne './data/ae-family-3.db') { 'STOP: the settings file is not the one expected; nothing was stopped'; exit 1 }
$seat = (Invoke-RestMethod -TimeoutSec 5 http://127.0.0.1:3000/api/v1/node/seat).data
if ($seat.onDuty.voting - 1 -lt $seat.onDuty.needed) { "STOP: only $($seat.onDuty.voting) computers are signing; stopping this one would pause the network"; exit 1 }

$ctrlC = @"
Add-Type -Namespace W -Name C -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p); [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool a); [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);'
[void][W.C]::FreeConsole(); if (-not [W.C]::AttachConsole($node)) { exit 1 }
[void][W.C]::SetConsoleCtrlHandler([IntPtr]::Zero, `$true); [void][W.C]::GenerateConsoleCtrlEvent(0, 0); Start-Sleep 1
"@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($ctrlC))
$t = Get-Date; "asking the node to sign off at $($t.ToLongTimeString())"
Start-Process powershell -ArgumentList '-NoProfile', '-EncodedCommand', $enc -WindowStyle Hidden -Wait
while ((Get-Process -Id $node -ErrorAction SilentlyContinue) -and ((Get-Date) - $t).TotalSeconds -lt 60) { Start-Sleep -Milliseconds 200 }
if (Get-Process -Id $node -ErrorAction SilentlyContinue) { 'STOP: the node has not stopped after 60 s; left as it is'; exit 1 }
"node stopped after $([int]((Get-Date) - $t).TotalSeconds) s"
foreach ($w in $windows) { taskkill /PID $w /T /F 2>$null | Out-Null }
# 5174 (the old miner app) must be free too, or start-home-network.cmd will not build.
while (Get-NetTCPConnection -State Listen -LocalPort 3000, 9000, 5173, 5174 -ErrorAction SilentlyContinue) { if (((Get-Date) - $t).TotalSeconds -gt 90) { 'STOP: a port is still in use'; exit 1 }; Start-Sleep -Milliseconds 200 }

# A copy of the database and the settings before anything changes.
$data = Join-Path $repo 'ae-node\data'
$backup = Join-Path $data ("backup-before-$label-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory $backup | Out-Null
foreach ($f in 'ae-family-3.db', 'ae-family-3.db-wal', 'ae-family-3.db-shm', 'ae-family-3-evidence.db', 'ae-family-3-evidence.db-wal', 'ae-family-3-evidence.db-shm') {
  $src = Join-Path $data $f
  if (Test-Path $src) { Copy-Item $src $backup }
}
Copy-Item $config $backup
$copied = (Get-ChildItem $backup | Measure-Object Length -Sum)
"database and settings copied to $backup ($($copied.Count) files, $([int]($copied.Sum / 1KB)) KB)"
if (-not (Test-Path (Join-Path $backup 'ae-family-3.db'))) { 'STOP: the copy is missing; nothing was started'; exit 1 }

# The new code.
Push-Location $repo
git pull --ff-only origin main 2>&1 | ForEach-Object { "git: $_" }
$head = git log --oneline -1
Pop-Location
"code now at: $head"

# Through the Windows desktop, so that the network does not belong to this app.
$h = 0
$desktop = (New-Object -ComObject Shell.Application).Windows().FindWindowSW(0, 0, 8, [ref]$h, 1)
$desktop.Document.Application.ShellExecute("$repo\start-home-network.cmd", '', $repo, 'open', 1)
$end = (Get-Date).AddSeconds(900); $s = $null; $seat = $null
do {
  Start-Sleep 2
  $s = try { Invoke-RestMethod -TimeoutSec 3 http://127.0.0.1:3000/api/v1/status } catch { $null }
  $seat = try { (Invoke-RestMethod -TimeoutSec 3 http://127.0.0.1:3000/api/v1/node/seat).data } catch { $null }
} until (($s.chain.state -eq 'running' -and $s.network.peers -ge 3 -and $seat.activity -eq 'voting') -or (Get-Date) -gt $end)
"after $([int]((Get-Date) - $t).TotalSeconds) s: block $($s.chain.blockHeight), $($s.chain.state), $($s.network.peers) peers, this computer: $($seat.activity), signing: $($seat.onDuty.voting)"
$list = try { Invoke-RestMethod -TimeoutSec 5 'http://127.0.0.1:3000/api/v1/accounts?limit=1' } catch { $null }
"account list answers: $([bool]$list.success), total $($list.data.total)"
"port 5173 (the wallet) listening: $([bool](Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue))"
"rules: software $($s.rules.software), chain switched to: $($s.rules.chain), switch: $($s.rules.upgrade.state) ($($s.rules.upgrade.outdated) of $($s.rules.upgrade.computers) computers on duty still on the old version)"
