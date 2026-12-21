# PokerClub 卸载器
# param(-InstallDir <安装目录>)  由 uninstall-launch.vbs 复制到 %TEMP% 后调用
param([string]$InstallDir = '')
$ErrorActionPreference = 'SilentlyContinue'
# ---------- STA 防御：MessageBox 需在单线程单元运行 ----------
if ($host.Runspace.ApartmentState -ne 'STA') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File `"$PSCommandPath`" -InstallDir `"$InstallDir`""
  $psi.WindowStyle = 'Hidden'
  $p = [System.Diagnostics.Process]::Start($psi)
  if ($p) { $p.WaitForExit() }
  exit
}

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSCommandPath }

# 1. 停止服务器与托盘
Get-Process -Name 'PokerClub' -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase) } |
  Stop-Process -Force
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*tray.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# 2. 自启 + 卸载登记 + 快捷方式
Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -ErrorAction SilentlyContinue
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PokerClub' -Recurse -Force
$ws = New-Object -ComObject WScript.Shell
$smDir = Join-Path $ws.SpecialFolders('Programs') 'PokerClub'
if (Test-Path $smDir) { Remove-Item $smDir -Recurse -Force }
$desk = [Environment]::GetFolderPath('Desktop')
if ($desk) {
  $lnkD = Join-Path $desk 'PokerClub.lnk'
  if (Test-Path $lnkD) { Remove-Item $lnkD -Force -ErrorAction SilentlyContinue }
}

# 3. 数据目录不删：保留用户比赛数据（提示位置即可）
$keep = Join-Path $env:LOCALAPPDATA 'PokerClub\data'

# 4. 删除安装目录（重试数次，等进程释放文件锁）
for ($i = 1; $i -le 5; $i++) {
  Remove-Item $InstallDir -Recurse -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path $InstallDir)) { break }
  Start-Sleep -Milliseconds 800
}

$msg = "PokerClub 已卸载。`n`n比赛数据保留在：`n$keep`n（如需彻底清除请手动删除该目录。）"
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.MessageBox]::Show($msg, '卸载 PokerClub') | Out-Null
