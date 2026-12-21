# PokerClub 安装向导（WinForms）
# ------------------------------------------------------------
# 由 PokerClub-Setup.exe（pkg）解出 payload 后调用：
#   powershell -File setup-ui.ps1 -Staging <解包目录>
# 职责：选目录 → 停旧实例 → 复制文件 → 开始菜单/自启/卸载登记 → 启动托盘。
# ------------------------------------------------------------
param([string]$Staging = '')
$ErrorActionPreference = 'Stop'
# ---------- STA 防御：WinForms 必须在单线程单元运行，否则 ShowDialog 会静默失败 ----------
if ($host.Runspace.ApartmentState -ne 'STA') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File `"$PSCommandPath`" -Staging `"$Staging`""
  $psi.WindowStyle = 'Hidden'
  $p = [System.Diagnostics.Process]::Start($psi)
  if ($p) { $p.WaitForExit() }
  exit
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 全局兜底：任何未捕获的终止错误都必须「可见」——写日志 + 弹窗提示。
# 此前 Get-InstalledPort 未定义导致脚本秒退（退出码 1），用户侧只看到「双击没反应」。
trap {
  try {
    $msg = '安装程序出错：' + $_.Exception.Message
    $logPath = Join-Path $env:TEMP 'pokerclub-setup-error.log'
    $body = $msg + "`r`n`r`n" + $_.ScriptStackTrace
    [System.IO.File]::WriteAllText($logPath, $body, (New-Object System.Text.UTF8Encoding($false)))
    [System.Windows.Forms.MessageBox]::Show($body + "`r`n`r`n日志：" + $logPath, 'PokerClub 安装程序', 'OK', 'Error') | Out-Null
  } catch { }
  exit 1
}

$DefaultDir = Join-Path $env:LOCALAPPDATA 'PokerClub'

# 读取已安装端口（用于对话框预填），避免「重装即被默认 80 覆盖」导致自定义端口丢失。
# ⚠️ 必须定义在**调用之前**：PowerShell 顺序执行，函数未定义时调用会抛
#    「无法将 Get-InstalledPort 项识别为 cmdlet」，在 $ErrorActionPreference='Stop' 下
#    整个向导立刻退出（退出码 1）→ 表现为「双击安装包完全没反应」。
function Get-InstalledPort {
  try {
    $ep = Join-Path $env:LOCALAPPDATA 'PokerClub\data\config.json'
    if (Test-Path $ep) {
      $ec = Get-Content $ep -Raw -Encoding UTF8 | ConvertFrom-Json
      $n = 0
      if ($ec -and $ec.httpPort -and [int]::TryParse([string]$ec.httpPort, [ref]$n) -and $n -ge 1 -and $n -le 65535) { return [string]$n }
    }
  } catch { }
  return '80'
}

# 服务端口：环境变量 POKER_SETUP_PORT 优先（静默部署用）；否则预填「已安装端口」，
# 避免重装时对话框默认 80 把用户自定义端口悄悄覆盖。仍可在界面里改成别的端口。
$DefaultPort = '80'
try {
  if ($env:POKER_SETUP_PORT) { $DefaultPort = [string]$env:POKER_SETUP_PORT }
  else { $DefaultPort = Get-InstalledPort }
} catch { $DefaultPort = '80' }
$script:Port = $DefaultPort

# ---------- 把服务端口写进数据目录 config.json（首次启动即按该端口监听） ----------
# ⚠️ 兼容性：安装向导运行在 Windows PowerShell 5.1（System32\WindowsPowerShell），
# 该版本 **不支持** ConvertFrom-Json 的 -AsHashtable 参数——此前用它会抛
# 「找不到与参数名称 AsHashtable 匹配的参数」，被 catch 吞掉后把整份 config 当成 {}，
# 最终只写出 {"httpPort":...}，把门票价 / 白名单 / API 密钥 / 报表配置等全部清空（重装即丢设置）。
# 改为 PSCustomObject + Add-Member -Force（5.1 / 7 通用），保留其余配置只改 httpPort。
function Set-ConfigPort([string]$dataDir, [string]$port) {
  try {
    if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
    $cfgPath = Join-Path $dataDir 'config.json'
    $cfg = $null
    if (Test-Path $cfgPath) {
      try {
        $raw = Get-Content $cfgPath -Raw -Encoding UTF8
        if ($raw -and $raw.Trim().Length -gt 0) { $cfg = $raw | ConvertFrom-Json }
      } catch { $cfg = $null }
    }
    if (-not $cfg) { $cfg = New-Object PSObject }
    $cfg | Add-Member -MemberType NoteProperty -Name 'httpPort' -Value ([int]$port) -Force
    # ⚠️ 绝不能用 Out-File -Encoding UTF8：PS 5.1 会写带 BOM 的文件，而服务端 JSON.parse
    #    不吃 BOM → 整份 config.json 读取失败静默退回默认值（自定义端口就这样丢的，表现为
    #    「端口设了却永远是 80」）。必须用 UTF8Encoding($false) 写无 BOM 内容。
    $json = $cfg | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText($cfgPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    return $true
  } catch { return $false }
}

# ---------- 停止已运行实例（安装目录下的服务器 + 托盘宿主） ----------
function Stop-Existing([string]$dir) {
  # ⓿ 先请求「优雅停机」：服务会把自己的内存数据全量落盘再退出。
  #    否则直接强杀 → 最近几分钟的改动丢失，看起来就像「重装后数据回退到之前」。
  try {
    $rt = Join-Path (Join-Path $env:LOCALAPPDATA 'PokerClub\data') 'runtime.json'
    if (Test-Path $rt) {
      $j = Get-Content -LiteralPath $rt -Raw -ErrorAction Stop | ConvertFrom-Json
      $tok = [string]($j.stopToken)
      if ($tok) {
        Invoke-RestMethod -Uri ("http://127.0.0.1:" + [string]$j.port + "/api/internal/stop") -Method Post -Headers @{ 'x-stop-token' = $tok } -TimeoutSec 5 | Out-Null
        Start-Sleep -Milliseconds 900
      }
    }
  } catch { }
  # ① 安装目录内的实例
  foreach ($n in @('PokerClub', 'PokerClub-debug')) {
    Get-Process -Name $n -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase) } |
      Stop-Process -Force -ErrorAction SilentlyContinue
  }
  # ② 托盘宿主（无论装在哪）
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*tray.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # ③ 其它目录里的旧实例（用户以前在别处运行过 / 绿色版残留）：
  #    它们会占着同一个端口，导致新程序启动即退出、用户以为「装了新版却还是老界面」。
  $killed = 0
  foreach ($n in @('PokerClub', 'PokerClub-debug')) {
    Get-Process -Name $n -ErrorAction SilentlyContinue |
      Where-Object { -not ($_.Path -and $_.Path.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase)) } |
      ForEach-Object { try { Stop-Process -Id $_.Id -Force -ErrorAction Stop; $killed++ } catch { } }
  }
  if ($killed -gt 0) { Start-Sleep -Milliseconds 500 }
}

# ---------- 写 URL 快捷方式（.url） ----------
function Write-UrlShortcut([string]$path, [string]$url) {
  $content = "[InternetShortcut]`r`nURL=$url`r`n"
  [System.IO.File]::WriteAllText($path, $content, [System.Text.Encoding]::ASCII)
}

# ---------- 主安装流程 ----------
function Install-App([string]$dir, [bool]$autoStart, [string]$port, [System.Windows.Forms.TextBox]$log) {
  $log.AppendText("安装目录：$dir`r`n")
  $log.AppendText("服务端口：$port（不填默认 80；端口仅在安装时设定，管理后台不再提供端口设置）`r`n")
  $log.AppendText("停止已运行实例…`r`n")
  Stop-Existing $dir
  Start-Sleep -Milliseconds 600

  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $log.AppendText("复制程序文件…`r`n")
  # 等待被杀进程完全释放文件锁
  $maxTry = 5
  for ($i = 1; $i -le $maxTry; $i++) {
    try {
      Copy-Item -Path (Join-Path $Staging 'PokerClub.exe') -Destination (Join-Path $dir 'PokerClub.exe') -Force
      break
    } catch {
      if ($i -eq $maxTry) { throw }
      Start-Sleep -Milliseconds 800
    }
  }
  # 复制校验：必须与安装源完全一致，否则说明旧进程仍占用（用户会遇到「装了新版还是老界面」）
  $srcExe = Join-Path $Staging 'PokerClub.exe'
  $dstExe = Join-Path $dir 'PokerClub.exe'
  $verified = $false
  for ($k = 1; $k -le 10; $k++) {
    try {
      $s1 = (Get-Item $srcExe).Length
      $s2 = (Get-Item $dstExe).Length
      if ($s1 -gt 0 -and $s1 -eq $s2) { $verified = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 300
  }
  if (-not $verified) {
    throw ("程序文件复制未生效（目标可能仍被旧进程占用）：$dstExe`r`n请在任务管理器结束 PokerClub.exe（及托盘）后重新运行安装程序。")
  }
  $log.AppendText("程序文件校验通过（$([Math]::Round(((Get-Item $dstExe).Length / 1MB), 1)) MB）`r`n")

  $trayDir = Join-Path $dir 'tray'
  if (-not (Test-Path $trayDir)) { New-Item -ItemType Directory -Path $trayDir -Force | Out-Null }
  foreach ($f in @('tray.ps1', 'tray-launch.vbs')) {
    Copy-Item -Path (Join-Path $Staging $f) -Destination (Join-Path $trayDir $f) -Force
  }
  foreach ($f in @('uninstall.ps1', 'uninstall-launch.vbs')) {
    Copy-Item -Path (Join-Path $Staging $f) -Destination (Join-Path $dir $f) -Force
  }
  $log.AppendText("创建开始菜单快捷方式…`r`n")
  $ws = New-Object -ComObject WScript.Shell
  $smDir = Join-Path $ws.SpecialFolders('Programs') 'PokerClub'
  if (-not (Test-Path $smDir)) { New-Item -ItemType Directory -Path $smDir -Force | Out-Null }

  # 托盘宿主启动命令：直接由 powershell 隐藏窗口拉起。
  # 不再经由 wscript+vbs 中转——实测该链路在本机拉起的 powershell 会立刻消失（托盘不出现），
  # 而「powershell -WindowStyle Hidden -File tray.ps1」稳定可用且同样无窗口闪现。
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $trayPs1 = Join-Path $trayDir 'tray.ps1'
  $trayArgs = '-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "' + $trayPs1 + '"'

  # 快捷方式属「便利项」：个别 .lnk 可能被外壳/安全软件占用而写不进去，
  # 这种情况下只提示、不中断——程序文件、开机自启与托盘必须照常装好。
  try {
    $lnk1Path = Join-Path $smDir 'PokerClub 服务（托盘）.lnk'
    if (Test-Path $lnk1Path) { Remove-Item $lnk1Path -Force -ErrorAction SilentlyContinue }
    $lnk1 = $ws.CreateShortcut($lnk1Path)
    $lnk1.TargetPath = $psExe
    $lnk1.Arguments = $trayArgs
    $lnk1.WorkingDirectory = $dir
    $lnk1.IconLocation = (Join-Path $dir 'PokerClub.exe') + ',0'
    $lnk1.Description = '启动 PokerClub 服务器与托盘图标'
    $lnk1.Save()
  } catch {
    $log.AppendText("警告：开始菜单「服务（托盘）」快捷方式创建失败（$($_.Exception.Message)），不影响使用。`r`n")
  }

  try {
    # 前台入口（域名根路径）：未登录进登录页 / 已登录进用户中心。
    # 管理后台入口固定为 /admin（登录页 /admin/login），选手端为域名根路径 /，
    # 不在开始菜单留入口，避免外人从快捷方式直达后台登录页；需要时从托盘右键「打开管理后台」进入。
    Write-UrlShortcut (Join-Path $smDir 'PokerClub 选手端.url') "http://127.0.0.1:$($script:Port)/"
    $legacyUrl = Join-Path $smDir 'PokerClub 管理后台.url'
    if (Test-Path $legacyUrl) { Remove-Item $legacyUrl -Force -ErrorAction SilentlyContinue }
  } catch {
    $log.AppendText("警告：开始菜单「选手端」快捷方式创建失败（$($_.Exception.Message)），不影响使用。`r`n")
  }

  try {
    $lnk3Path = Join-Path $smDir '卸载 PokerClub.lnk'
    if (Test-Path $lnk3Path) { Remove-Item $lnk3Path -Force -ErrorAction SilentlyContinue }
    $lnk3 = $ws.CreateShortcut($lnk3Path)
    $lnk3.TargetPath = "$env:SystemRoot\System32\wscript.exe"
    $lnk3.Arguments = "//B `"$dir\uninstall-launch.vbs`""
    $lnk3.WorkingDirectory = $dir
    $lnk3.Description = '卸载 PokerClub'
    $lnk3.Save()
  } catch {
    $log.AppendText("警告：开始菜单「卸载」快捷方式创建失败（$($_.Exception.Message)），不影响使用。`r`n")
  }

  # 桌面快捷方式（便利项：写失败只告警）——「怎么启动」一目了然
  try {
    $desk = [Environment]::GetFolderPath('Desktop')
    if ($desk) {
      $lnkD = Join-Path $desk 'PokerClub.lnk'
      if (Test-Path $lnkD) { Remove-Item $lnkD -Force -ErrorAction SilentlyContinue }
      $s = $ws.CreateShortcut($lnkD)
      $s.TargetPath = $psExe
      $s.Arguments = $trayArgs
      $s.WorkingDirectory = $dir
      $s.IconLocation = (Join-Path $dir 'PokerClub.exe') + ',0'
      $s.Description = '启动 PokerClub（服务器 + 托盘图标）'
      $s.Save()
    }
  } catch {
    $log.AppendText("警告：桌面快捷方式创建失败（$($_.Exception.Message)），不影响使用。`r`n")
  }

  $log.AppendText("登记卸载信息…`r`n")
  try {
    $unkey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PokerClub'
    if (-not (Test-Path $unkey)) { New-Item -Path $unkey -Force | Out-Null }
    $exeSize = [math]::Round((Get-Item (Join-Path $dir 'PokerClub.exe')).Length / 1KB)
    Set-ItemProperty $unkey -Name 'DisplayName' -Value 'PokerClub 德州扑克赛事管理系统'
    Set-ItemProperty $unkey -Name 'DisplayVersion' -Value '1.0.0'
    Set-ItemProperty $unkey -Name 'Publisher' -Value 'PokerClub'
    Set-ItemProperty $unkey -Name 'InstallLocation' -Value $dir
    Set-ItemProperty $unkey -Name 'DisplayIcon' -Value (Join-Path $dir 'PokerClub.exe')
    Set-ItemProperty $unkey -Name 'UninstallString' -Value ("wscript.exe //B `"" + (Join-Path $dir 'uninstall-launch.vbs') + "`"")
    Set-ItemProperty $unkey -Name 'EstimatedSize' -Value $exeSize -Type DWord
    Set-ItemProperty $unkey -Name 'NoModify' -Value 1 -Type DWord
    Set-ItemProperty $unkey -Name 'NoRepair' -Value 1 -Type DWord
  } catch {
    $log.AppendText("警告：卸载登记写入失败（$($_.Exception.Message)），不影响使用。`r`n")
  }

  if ($autoStart) {
    $log.AppendText("设置开机自启…`r`n")
    try {
      Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -Value ($psExe + ' ' + $trayArgs)
    } catch {
      $log.AppendText("警告：开机自启登记失败（$($_.Exception.Message)），可在托盘右键菜单里再开启。`r`n")
    }
  } else {
    Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -ErrorAction SilentlyContinue
  }

  # 服务端口写入 config.json：首次启动即按该端口监听（默认 80）
  $dataDir = Join-Path $env:LOCALAPPDATA 'PokerClub\data'
  if (Set-ConfigPort $dataDir $port) {
    $log.AppendText("服务端口已写入配置（$dataDir\config.json）→ 安装完成即以端口 $port 生效。`r`n")
  } else {
    $log.AppendText("警告：端口写入失败，将使用默认端口 80；可重新运行安装程序指定端口。`r`n")
  }

  $log.AppendText("启动托盘…`r`n")
  try {
    Start-Process -FilePath $psExe -ArgumentList $trayArgs -WindowStyle Hidden
  } catch {
    $log.AppendText("警告：托盘启动失败（$($_.Exception.Message)），可稍后从开始菜单打开。`r`n")
  }
  $log.AppendText("安装完成。托盘图标已在右下角（绿点=运行中）。`r`n")
}

# ---------- 静默安装模式（POKER_SETUP_SILENT=1，供自动化 / 批量部署使用） ----------
# 不弹任何界面：直接按默认目录安装，日志落 %TEMP%\pokerclub-setup-silent.log
if ($env:POKER_SETUP_SILENT -eq '1') {
  $silentDir = if ($env:POKER_SETUP_DIR) { $env:POKER_SETUP_DIR } else { $DefaultDir }
  $silentAuto = ($env:POKER_SETUP_AUTOSTART -ne '0')
  # 静默安装未指定端口时沿用「已安装端口」（而不是硬写 80，避免静默重装把自定义端口改回默认）
  $silentPort = if ($env:POKER_SETUP_PORT) { [string]$env:POKER_SETUP_PORT } else { [string]$script:Port }
  $script:Port = $silentPort
  $silentLog = Join-Path $env:TEMP 'pokerclub-setup-silent.log'
  $rec = New-Object System.Windows.Forms.TextBox
  $rec.Multiline = $true
  try {
    Install-App $silentDir $silentAuto $silentPort $rec
    ($rec.Text + "静默安装完成。`r`n安装目录：$silentDir`r`n") | Out-File -FilePath $silentLog -Encoding UTF8
    exit 0
  } catch {
    ('静默安装失败：' + $_.Exception.Message) | Out-File -FilePath $silentLog -Encoding UTF8
    exit 1
  }
}

# ---------- 界面 ----------
$form = New-Object System.Windows.Forms.Form
$form.Text = 'PokerClub 德州扑克赛事管理系统 - 安装程序'
$form.Size = New-Object System.Drawing.Size(600, 460)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.StartPosition = 'CenterScreen'

$lb1 = New-Object System.Windows.Forms.Label
$lb1.Text = '将安装：PokerClub.exe（服务器）+ 托盘宿主。安装后可从系统托盘查看运行状态、右键启动/停止，全程无命令行窗口。'
$lb1.Location = New-Object System.Drawing.Point(16, 14)
$lb1.Size = New-Object System.Drawing.Size(552, 34)
$form.Controls.Add($lb1)

$lb2 = New-Object System.Windows.Forms.Label
$lb2.Text = '安装目录：'
$lb2.Location = New-Object System.Drawing.Point(16, 56)
$lb2.Size = New-Object System.Drawing.Size(76, 20)
$form.Controls.Add($lb2)

$txtDir = New-Object System.Windows.Forms.TextBox
$txtDir.Text = $DefaultDir
$txtDir.Location = New-Object System.Drawing.Point(94, 53)
$txtDir.Size = New-Object System.Drawing.Size(390, 22)
$form.Controls.Add($txtDir)

$btnBrowse = New-Object System.Windows.Forms.Button
$btnBrowse.Text = '浏览…'
$btnBrowse.Location = New-Object System.Drawing.Point(492, 51)
$btnBrowse.Size = New-Object System.Drawing.Size(76, 25)
$form.Controls.Add($btnBrowse)

$chkAuto = New-Object System.Windows.Forms.CheckBox
$chkAuto.Text = '开机自动启动（随托盘启动服务器）'
$chkAuto.Checked = $true
$chkAuto.Location = New-Object System.Drawing.Point(94, 86)
$chkAuto.Size = New-Object System.Drawing.Size(390, 22)
$form.Controls.Add($chkAuto)

$lbPort = New-Object System.Windows.Forms.Label
$lbPort.Text = '服务端口：'
$lbPort.Location = New-Object System.Drawing.Point(16, 120)
$lbPort.Size = New-Object System.Drawing.Size(76, 20)
$form.Controls.Add($lbPort)

$txtPort = New-Object System.Windows.Forms.TextBox
$txtPort.Text = $DefaultPort
$txtPort.Location = New-Object System.Drawing.Point(94, 117)
$txtPort.Size = New-Object System.Drawing.Size(120, 22)
$form.Controls.Add($txtPort)

# 端口说明（如实描述）：端口仅在安装时写入配置；管理后台不提供端口设置，
# 改端口 = 重新运行安装程序（对话框会自动带入当前已安装端口，不会丢）。
# 两行显式换行 + 够高：WinForms Label 不会自动换行，单行长文会被裁成半句（用户截图里的重叠/残缺就是这么来的）。
$lbPortTip = New-Object System.Windows.Forms.Label
$lbPortTip.Text = "端口仅在安装时设定：留空或填 80，访问无需带端口号。`r`n修改端口请重新运行本安装程序（会自动填入当前端口）。"
$lbPortTip.Location = New-Object System.Drawing.Point(224, 113)
$lbPortTip.Size = New-Object System.Drawing.Size(352, 34)
$lbPortTip.ForeColor = [System.Drawing.Color]::FromArgb(90, 90, 90)
$form.Controls.Add($lbPortTip)

$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Multiline = $true
$txtLog.ReadOnly = $true
$txtLog.ScrollBars = 'Vertical'
$txtLog.Font = New-Object System.Drawing.Font('Consolas', 9)
$txtLog.Location = New-Object System.Drawing.Point(16, 150)
$txtLog.Size = New-Object System.Drawing.Size(552, 198)
$form.Controls.Add($txtLog)

$btnInstall = New-Object System.Windows.Forms.Button
$btnInstall.Text = '安装'
$btnInstall.Location = New-Object System.Drawing.Point(408, 360)
$btnInstall.Size = New-Object System.Drawing.Size(76, 30)
$form.Controls.Add($btnInstall)

$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = '退出'
$btnClose.Location = New-Object System.Drawing.Point(492, 360)
$btnClose.Size = New-Object System.Drawing.Size(76, 30)
$form.Controls.Add($btnClose)

$btnBrowse.add_Click({
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.SelectedPath = $txtDir.Text
  if ($dlg.ShowDialog() -eq 'OK') { $txtDir.Text = $dlg.SelectedPath }
})

$btnInstall.add_Click({
  $dir = $txtDir.Text.Trim()
  if (-not $dir) { [System.Windows.Forms.MessageBox]::Show('请填写安装目录', 'PokerClub 安装程序') | Out-Null; return }
  $port = $txtPort.Text.Trim()
  if (-not $port) { $port = '80' }
  $portNum = 0
  if (-not [int]::TryParse($port, [ref]$portNum) -or $portNum -lt 1 -or $portNum -gt 65535) {
    [System.Windows.Forms.MessageBox]::Show('服务端口需为 1 - 65535 的数字（不填默认 80）', 'PokerClub 安装程序') | Out-Null
    return
  }
  $script:Port = $port
  if ($Staging -and -not (Test-Path (Join-Path $Staging 'PokerClub.exe'))) {
    [System.Windows.Forms.MessageBox]::Show('安装包不完整（缺少 PokerClub.exe），请重新获取安装程序。', 'PokerClub 安装程序') | Out-Null
    return
  }
  $btnInstall.Enabled = $false
  try {
    Install-App $dir ($chkAuto.Checked) $port $txtLog
    [System.Windows.Forms.MessageBox]::Show("安装完成！`n`n托盘图标已启动（右下角，绿点=运行中）。`n双击托盘图标或右键菜单可打开管理后台。", 'PokerClub 安装程序') | Out-Null
    $form.Close()
  } catch {
    $txtLog.AppendText(('安装失败：' + $_.Exception.Message + "`r`n"))
    [System.Windows.Forms.MessageBox]::Show('安装失败：' + $_.Exception.Message, 'PokerClub 安装程序') | Out-Null
    $btnInstall.Enabled = $true
  }
})

$btnClose.add_Click({ $form.Close() })
$form.Add_Shown({ $form.Activate() })
try {
  [System.Windows.Forms.Application]::EnableVisualStyles()
  [void]$form.ShowDialog()
} catch {
  $msg = '安装向导界面启动失败：' + $_.Exception.GetType().FullName + ' - ' + $_.Exception.Message
  try { $msg | Out-File (Join-Path $env:TEMP 'pokerclub-setup-error.log') -Append -Encoding UTF8 } catch { }
  [System.Windows.Forms.MessageBox]::Show($msg, 'PokerClub 安装程序', 'OK', 'Error') | Out-Null
  exit 1
}
