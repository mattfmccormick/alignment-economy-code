param([int]$processId, [string]$out)
trap { Set-Content $out "error: $($_.Exception.Message)"; exit 1 }
# Reads what another console window shows (read-only), for example a node,
# wallet or miner window that stopped: attach to its console, open its screen
# buffer, copy the characters out to a file. Run it in a hidden PowerShell of
# its own, since it detaches from the console it was started in:
#
#   Start-Process powershell -WindowStyle Hidden -Wait -ArgumentList '-NoProfile',
#     '-ExecutionPolicy', 'Bypass', '-File', '.\scripts\ops\read-window.ps1', <window id>, <out file>
Add-Type -Namespace RC -Name K -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p);
[DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern System.IntPtr CreateFileW(string n, uint a, uint s, System.IntPtr sa, uint c, uint f, System.IntPtr t);
[StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
[StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short L; public short T; public short R; public short B; }
[StructLayout(LayoutKind.Sequential)] public struct INFO { public COORD Size; public COORD Cursor; public ushort Attr; public SMALL_RECT Window; public COORD Max; }
[DllImport("kernel32.dll")] public static extern bool GetConsoleScreenBufferInfo(System.IntPtr h, out INFO i);
[DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool ReadConsoleOutputCharacterW(System.IntPtr h, System.Text.StringBuilder b, uint len, COORD at, out uint read);
'@
[void][RC.K]::FreeConsole()
if (-not [RC.K]::AttachConsole($processId)) { Set-Content $out "could not attach to $processId"; exit 1 }
$h = [RC.K]::CreateFileW('CONOUT$', [uint32]3221225472, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
$info = New-Object RC.K+INFO
[void][RC.K]::GetConsoleScreenBufferInfo($h, [ref]$info)
$w = $info.Size.X
$lines = for ($y = 0; $y -le $info.Cursor.Y; $y++) {
  $sb = New-Object System.Text.StringBuilder $w
  $at = New-Object RC.K+COORD; $at.X = 0; $at.Y = $y
  $n = 0; [void][RC.K]::ReadConsoleOutputCharacterW($h, $sb, $w, $at, [ref]$n)
  $sb.ToString().TrimEnd()
}
Set-Content -Encoding utf8 $out ($lines | Where-Object { $_ })

