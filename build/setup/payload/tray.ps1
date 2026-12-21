# PokerClub 托盘宿主
# ------------------------------------------------------------
# 系统托盘图标显示服务器运行状态（绿=运行中 红=已停止 灰=启动中），
# 右键菜单可启动/停止服务器、打开后台/数据/日志目录、开关机自启、退出。
# 服务器以隐藏窗口方式运行，全程不弹 cmd。
# ------------------------------------------------------------
param()
$ErrorActionPreference = 'SilentlyContinue'
# ---------- STA 防御：NotifyIcon / Application.Run 必须在单线程单元运行 ----------
if ($host.Runspace.ApartmentState -ne 'STA') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File `"$PSCommandPath`""
  $psi.WindowStyle = 'Hidden'
  $p = [System.Diagnostics.Process]::Start($psi)
  if ($p) { $p.WaitForExit() }
  exit
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 单实例：已有托盘在跑就直接退出
$script:Mutex = New-Object System.Threading.Mutex($false, 'Global\PokerClubTrayMutex')
if (-not $script:Mutex.WaitOne(0, $false)) { exit 0 }

# 主程序路径：优先用主启动器注入的环境变量（直接双击 exe / 托盘自拉起都指向同一 exe）
# 回退：tray.ps1 放在 PokerClub.exe 同目录、或 PokerClub.exe\tray\ 下时也能自动定位
if ($env:POKER_EXE -and (Test-Path $env:POKER_EXE)) {
  $script:ServerExe = $env:POKER_EXE
  $script:InstallDir = Split-Path -Parent $env:POKER_EXE
} else {
  $script:InstallDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
  $script:ServerExe = Join-Path $script:InstallDir 'PokerClub.exe'
}
# 初始端口：环境变量 > 数据目录 config.json 的 httpPort > 80（与服务器/启动器同优先级，
# 避免 runtime.json 尚未写出时按旧默认端口探测、明明服务在跑却判成「已停止」）
$script:Port = if ($env:POKER_PORT) { $env:POKER_PORT } else {
  $p = 80
  try {
    $cfgPath = Join-Path $env:LOCALAPPDATA 'PokerClub\data\config.json'
    if (Test-Path $cfgPath) {
      $cfg = Get-Content -LiteralPath $cfgPath -Raw -ErrorAction Stop | ConvertFrom-Json
      $n = 0
      if ($cfg -and $cfg.httpPort -and [int]::TryParse([string]$cfg.httpPort, [ref]$n) -and $n -ge 1 -and $n -le 65535) { $p = $n }
    }
  } catch { }
  [string]$p
}
$script:AdminPath = '/admin'  # 后台入口固定 /admin（launcher 也会写进 runtime.json，此处仅为缺省兜底）
$script:Proc = $null
$script:State = 'stopped'   # running | stopped | starting
$script:DataDir = Join-Path $env:LOCALAPPDATA 'PokerClub\data'

function New-DotIcon([string]$rgb) {
  $bmp = New-Object System.Drawing.Bitmap(16, 16)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($rgb))
  $g.FillEllipse($brush, 2, 2, 12, 12)
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(90, 0, 0, 0))
  $g.DrawEllipse($pen, 1, 1, 14, 14)
  $g.Dispose()
  $ico = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $bmp.Dispose()
  return $ico
}
$script:IconRun = New-DotIcon '#22A94F'
$script:IconStop = New-DotIcon '#D84040'
$script:IconWait = New-DotIcon '#9AA4B0'

# 探测本服务器是否在运行（任何 HTTP 响应——含 401——都说明是我们服务在跑）
function Test-ServerUp {
  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$($script:Port)/api/admin/status")
    $req.Timeout = 1200
    $req.ReadWriteTimeout = 1200
    $resp = $req.GetResponse()
    $resp.Close()
    return $true
  } catch {
    if ($_.Exception -and $_.Exception.Response) { return $true }
    # HTTP 探测失败（代理 / 安全策略干扰）→ 用 TCP 层兜底确认端口确实有人监听
    return (Test-PortOpen)
  }
}

# 端口层探测（仅用于自检诊断：HTTP 探测受代理/安全策略影响时，用它确认服务确实在监听）
function Test-PortOpen {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $iar = $c.BeginConnect('127.0.0.1', [int]$script:Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1200, $false)
    if ($ok) { try { $c.EndConnect($iar) } catch { $ok = $false } }
    try { $c.Close() } catch { }
    return [bool]$ok
  } catch { return $false }
}

function Start-Server {
  Update-PortFromRuntime   # runtime.json 可能是上次运行留下的旧端口，先对齐再判断
  if (Test-ServerUp) { return }   # 已在运行（含手动启动的实例）直接收编状态
  # TCP 兜底收编：HTTP 探测可能被代理/策略干扰，端口确实开着就不再拉第二个实例
  if (Test-PortOpen) { $script:State = 'running'; return }
  # 另一个实例可能「刚刚」才启动、还在引导中（runtime.json 很新）：
  # 先等它把端口监听起来，避免又拉起一个实例（重复实例会撞端口被顶到别的端口，造成两个进程读写同一份数据）。
  try {
    $rt = Join-Path $script:DataDir 'runtime.json'
    if (Test-Path $rt) {
      $ageSec = ((Get-Date) - (Get-Item $rt).LastWriteTime).TotalSeconds
      if ($ageSec -lt 20) {
        for ($i = 0; $i -lt 6; $i++) {
          Start-Sleep -Milliseconds 700
          if (Test-PortOpen) { Update-PortFromRuntime; $script:State = 'running'; return }
        }
      }
    }
  } catch { }
  $script:State = 'starting'
  $env:POKER_NO_BROWSER = '1'
  $script:Proc = Start-Process -FilePath $script:ServerExe -WorkingDirectory $script:InstallDir -WindowStyle Hidden -PassThru
  Remove-Item Env:POKER_NO_BROWSER -ErrorAction SilentlyContinue
}

function Stop-Server {
  # ① 优先「优雅停机」：让服务器自己把内存数据全量落盘再退出。
  #    （旧实现只有 Stop-Process -Force = TerminateProcess，进程没有任何落盘机会 → 「停止/关机后数据丢失」的根因之一）
  $graceful = $false
  try {
    $rt = Join-Path $script:DataDir 'runtime.json'
    if (Test-Path $rt) {
      $j = Get-Content -LiteralPath $rt -Raw -ErrorAction Stop | ConvertFrom-Json
      $sp = if ($j -and $j.port) { [string]$j.port } else { $script:Port }
      $tok = [string]($j.stopToken)
      if ($tok) {
        Invoke-RestMethod -Uri ("http://127.0.0.1:$sp/api/internal/stop") -Method Post -Headers @{ 'x-stop-token' = $tok } -TimeoutSec 6 | Out-Null
        $graceful = $true
      }
    }
  } catch { $graceful = $false }
  if ($graceful) {
    # 等进程把数据写完自行退出（最多 8 秒），期间不强行结束
    for ($i = 0; $i -lt 16; $i++) {
      Start-Sleep -Milliseconds 500
      if (-not (Test-PortOpen)) { break }
    }
    if (-not (Test-PortOpen)) {
      $script:Proc = $null
      $script:State = 'stopped'
      return
    }
  }
  # ② 兜底：优雅停机不可用时才强杀
  if ($script:Proc -and -not $script:Proc.HasExited) {
    try { $script:Proc.Kill(); $script:Proc.WaitForExit(4000) | Out-Null } catch { }
  }
  # 兜底：按「可执行文件全路径」结束本程序的服务器实例（含用户手动另启的实例；
  # 用 CIM 的 ExecutablePath 匹配，兼容 PokerClub.exe 与控制台变体 PokerClub-debug.exe）。
  try {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $script:ServerExe) } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  } catch { }
  # 再兜底：按「当前监听端口」找占用进程结束（路径匹配失败——如 exe 被移动/改名——时也能停掉）
  try {
    $conns = Get-NetTCPConnection -LocalPort ([int]$script:Port) -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
      $conns | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object {
        $pp = Get-Process -Id $_ -ErrorAction SilentlyContinue
        if ($pp -and $pp.ProcessName -like 'PokerClub*') { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
      }
    }
  } catch { }
  $script:Proc = $null
  $script:State = 'stopped'
}

# 服务器启动后会把「实际监听端口」写进 DATA_DIR\runtime.json（端口被占用时会自动 +1）。
# 托盘每次刷新状态前都读一次，保证「启动/停止/打开后台」用的是真实端口。
function Update-PortFromRuntime {
  try {
    $f = Join-Path $script:DataDir 'runtime.json'
    if (Test-Path $f) {
      $j = Get-Content -LiteralPath $f -Raw -ErrorAction Stop | ConvertFrom-Json
      if ($j -and $j.port) { $script:Port = [string]$j.port }
      if ($j -and $j.adminPath) { $script:AdminPath = [string]$j.adminPath }
    }
  } catch { }
}

# 最新一天的服务器日志文件（与控制台 tee 落盘同一份）
function Get-LatestLogFile {
  $ld = Join-Path $script:DataDir 'logs'
  if (-not (Test-Path $ld)) { return $null }
  $f = Get-ChildItem -LiteralPath $ld -Filter 'server-*.log' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($f) { return $f.FullName }
  return $null
}

# 打开「实时控制台日志」窗口：独立 PowerShell 窗口跟随最新日志（关窗不影响主程序）
function Open-LiveLog {
  $log = Get-LatestLogFile
  if (-not $log) {
    if (Test-Path $script:DataDir) { Start-Process explorer.exe $script:DataDir }
    return $null
  }
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $inner = "`$Host.UI.RawUI.WindowTitle='PokerClub 控制台日志（实时）'; Get-Content -LiteralPath '" + $log + "' -Wait -Tail 60 -Encoding UTF8"
  $argStr = '-NoProfile -ExecutionPolicy Bypass -NoExit -Command "' + $inner + '"'
  Start-Process -FilePath $psExe -ArgumentList $argStr
  return $log
}

# 打开选手端（域名入口：未登录进登录页 / 已登录进用户中心）
function Open-Frontend {
  Start-Process "http://127.0.0.1:$($script:Port)/"
}

# 打开管理后台（固定入口 /admin，路径优先取 runtime.json，缺省 /admin；未就绪时退化为前台入口并提示）
function Open-Backend {
  Update-PortFromRuntime
  if ([string]::IsNullOrWhiteSpace($script:AdminPath)) {
    Start-Process "http://127.0.0.1:$($script:Port)/"
    return
  }
  Start-Process "http://127.0.0.1:$($script:Port)$($script:AdminPath)"
}

function Test-AutoStart {
  $v = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -ErrorAction SilentlyContinue
  return ($null -ne $v -and $null -ne $v.PokerClubTray)
}
function Enable-AutoStart {
  # 直接由 powershell 隐藏窗口拉起（不再经 wscript+vbs 中转：实测该链路拉起的宿主会立刻消失）
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $val = $psExe + ' -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "' + $PSCommandPath + '"'
  Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -Value $val
}
function Disable-AutoStart {
  Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'PokerClubTray' -ErrorAction SilentlyContinue
}

# ---------- 自动化验收自检（POKER_TRAY_SELFTEST=1）----------
# 依次走一遍托盘右键菜单背后的全部动作（识别端口 → 启动 → 看实时日志 → 停止），
# 结果写到 %TEMP%\poker-tray-selftest.log。直跑版（带 POKER_EXE）与安装版均可跑。
if ($env:POKER_TRAY_SELFTEST -eq '1') {
  $outFile = Join-Path $env:TEMP 'poker-tray-selftest.log'
  $r = @()
  if ($env:POKER_EXE -and (Test-Path $env:POKER_EXE)) { $r += 'mode=direct（POKER_EXE=' + $env:POKER_EXE + '）' } else { $r += 'mode=installed/autostart（按脚本位置推导）' }
  $r += 'serverExe=' + $script:ServerExe + ' exists=' + (Test-Path $script:ServerExe)
  $r += 'installDir=' + $script:InstallDir
  $r += 'dataDir=' + $script:DataDir
  $r += 'port(env/default)=' + $script:Port
  Update-PortFromRuntime
  $r += 'port(from runtime.json)=' + $script:Port
  $r += 'upBefore: http=' + (Test-ServerUp) + ' tcp=' + (Test-PortOpen)

  $psBefore = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue).Count
  Start-Server
  Start-Sleep -Seconds 7
  Update-PortFromRuntime
  $r += 'afterStart: http=' + (Test-ServerUp) + ' tcp=' + (Test-PortOpen) + ' port=' + $script:Port
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='PokerClub.exe'" -ErrorAction SilentlyContinue) + @(Get-CimInstance Win32_Process -Filter "Name='PokerClub-debug.exe'" -ErrorAction SilentlyContinue)
  $mine = @($procs | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $script:ServerExe) })
  $r += ('serverProcesses total=' + $procs.Count + ' matchingServerExe=' + $mine.Count)

  $log = Get-LatestLogFile
  $r += 'latestLog=' + $log

  $opened = Open-LiveLog
  Start-Sleep -Seconds 3
  $psAfter = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue).Count
  $r += 'openLiveLog returned=' + $opened + '  powershellCount ' + $psBefore + ' -> ' + $psAfter

  Stop-Server
  Start-Sleep -Seconds 3
  $r += 'afterStop: http=' + (Test-ServerUp) + ' tcp=' + (Test-PortOpen)
  $left = @(Get-CimInstance Win32_Process -Filter "Name='PokerClub.exe'" -ErrorAction SilentlyContinue) |
    Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $script:ServerExe) }
  $r += 'leftServerProcesses=' + @($left).Count
  $r += 'autoStartRegistered=' + (Test-AutoStart)

  $r -join "`r`n" | Out-File -FilePath $outFile -Encoding UTF8
  exit 0
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $script:IconWait
$notify.Text = 'PokerClub 启动中…'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miState = $menu.Items.Add('状态：检查中…')
$miState.Enabled = $false
$menu.Items.Add('-') | Out-Null
$miFront = $menu.Items.Add('打开选手端（首页）')
$miOpen = $menu.Items.Add('打开管理后台')
$miStart = $menu.Items.Add('启动服务器')
$miStop = $menu.Items.Add('停止服务器')
$menu.Items.Add('-') | Out-Null
$miLive = $menu.Items.Add('查看控制台日志（实时）')
$miData = $menu.Items.Add('打开数据目录')
$miLogs = $menu.Items.Add('打开日志目录')
$menu.Items.Add('-') | Out-Null
$miAuto = $menu.Items.Add('开机自动启动')
$miAuto.CheckOnClick = $true
$miExit = $menu.Items.Add('退出（停止服务）')
$notify.ContextMenuStrip = $menu

$miFront.add_Click({ Update-PortFromRuntime; Open-Frontend })
$miOpen.add_Click({ Update-PortFromRuntime; Open-Backend })
$miStart.add_Click({ Start-Server })
$miStop.add_Click({ Stop-Server })
$miLive.add_Click({ Open-LiveLog | Out-Null })
$miData.add_Click({
  if (Test-Path $script:DataDir) { Start-Process explorer.exe $script:DataDir }
  else { Start-Process explorer.exe (Split-Path $script:DataDir) }
})
$miLogs.add_Click({
  $ld = Join-Path $script:DataDir 'logs'
  if (Test-Path $ld) { Start-Process explorer.exe $ld } else { Start-Process explorer.exe $script:DataDir }
})
$miAuto.add_Click({
  if ($miAuto.Checked) { Enable-AutoStart } else { Disable-AutoStart }
})
$miExit.add_Click({
  Stop-Server
  $notify.Visible = $false
  try { $script:Mutex.ReleaseMutex() } catch { }
  [System.Windows.Forms.Application]::Exit()
})
# 双击图标 = 打开管理后台
$notify.add_Click({
  if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Update-PortFromRuntime
    Open-Backend
  }
})

# 状态轮询：2s 一次，同时刷新菜单可用性
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({
  try {
    Update-PortFromRuntime      # 先对齐真实端口，再判断状态（服务器自动换端口也能正确识别）
    $up = Test-ServerUp
    if ($up) { $script:State = 'running' } elseif ($script:State -eq 'starting') { $script:State = 'starting' } else { $script:State = 'stopped' }
    if ($script:Proc -and $script:Proc.HasExited) { $script:Proc = $null }
    if ($script:State -eq 'running') {
      $notify.Icon = $script:IconRun
      $notify.Text = "PokerClub 运行中（端口 $($script:Port)）"
      $miState.Text = "状态：运行中（端口 $($script:Port)）"
    } elseif ($script:State -eq 'starting') {
      $notify.Icon = $script:IconWait
      $notify.Text = 'PokerClub 启动中…'
      $miState.Text = '状态：启动中…'
    } else {
      $notify.Icon = $script:IconStop
      $notify.Text = 'PokerClub 已停止'
      $miState.Text = '状态：已停止'
    }
    $miStart.Enabled = (-not $up)
    $miStop.Enabled = $up
    $miAuto.Checked = Test-AutoStart
  } catch {
    # 任何轮询异常都不打断菜单可用性更新（否则会出现「启动/停止都灰着点不动」的假死）
    try { $miStart.Enabled = $true; $miStop.Enabled = $true } catch { }
  }
})
$timer.Start()

Start-Server | Out-Null   # 托盘拉起即随附启动服务器
try {
  [System.Windows.Forms.Application]::Run()
} catch {
  try { ('托盘宿主异常退出：' + $_.Exception.GetType().FullName + ' - ' + $_.Exception.Message) | Out-File (Join-Path $env:TEMP 'pokerclub-tray-error.log') -Append -Encoding UTF8 } catch { }
  exit 1
}
