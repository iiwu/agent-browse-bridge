# Run on HP. Tells us why the self-update swap fails there.
$dir = Join-Path $env:LOCALAPPDATA 'agent-bridge'
Write-Host "== processes ==" -ForegroundColor Cyan
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'agent-bridge.exe' } | ForEach-Object { "  pid $($_.ProcessId)  parent $($_.ParentProcessId)  $($_.ExecutablePath)  $($_.CommandLine)" }
Write-Host "== files in $dir ==" -ForegroundColor Cyan
Get-ChildItem $dir -Filter 'agent-bridge.*' | ForEach-Object { "  $($_.Name)  $($_.Length) B  $($_.LastWriteTime)" }
Write-Host "== supervisor.log tail ==" -ForegroundColor Cyan
$log = Join-Path $dir 'logs\supervisor.log'; if (Test-Path $log) { Get-Content $log -Tail 12 | ForEach-Object { "  $_" } } else { "  (no $log)" }
Write-Host "== who holds the exe? (handle.exe from Sysinternals if present; otherwise skip) ==" -ForegroundColor Cyan
$h = Get-Command handle.exe -ErrorAction SilentlyContinue
if ($h) { & $h.exe -accepteula (Join-Path $dir 'agent-bridge.exe') 2>$null | Select-Object -First 8 | ForEach-Object { "  $_" } } else { "  (handle.exe not installed — skip)" }
Write-Host "== Defender exclusions / recent scans on the dir (if visible) ==" -ForegroundColor Cyan
try { $m = Get-MpPreference -ErrorAction Stop; "  exclusion path: $($m.ExclusionPath -join ', ')" } catch { "  (Defender prefs not readable as this user)" }
