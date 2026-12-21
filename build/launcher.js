/**
 * 智竞赛事系统 - 桌面启动器（打包为 PokerClub.exe）
 * ----------------------------------------------------------
 * 职责：
 *  1. 把数据目录指向可写位置（%LOCALAPPDATA%/PokerClub，pkg 快照内只读）
 *  2. 启动内置综合服务器（静态 + REST + WebSocket 实时同步）
 *  3. 自动打开默认浏览器到管理后台
 *  4. 在控制台打印三端访问地址，等待退出
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { exec } = require('child_process');
const { spawn } = require('child_process'); // 用于无窗拉起托盘宿主
// 托盘脚本（tray.ps1 / tray-launch.vbs）以 base64 内嵌，避免 pkg 快照漏打包外部文件
const trayAssets = require('./tray/tray-assets');

// ---- 1. 可写数据目录 ----
function resolveDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  const base =
    process.env.LOCALAPPDATA ||
    process.env.APPDATA ||
    path.join(process.env.USERPROFILE || process.cwd(), 'AppData', 'Local');
  const dir = path.join(base, 'PokerClub', 'data');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    /* 忽略，服务器会自行创建 */
  }
  return dir;
}

const DATA_DIR = resolveDataDir();
process.env.DATA_DIR = DATA_DIR;
// 端口优先级与 sync-server.js 保持一致：环境变量 PORT > 数据目录 config.json 的 httpPort > 80。
// （此前写死 9090 会以「显式指定」压制后台配置的端口，托盘也按 9090 探测 → 服务实际跑在别的端口时菜单全灰。）
if (!process.env.PORT) {
  let cfgPort = 0;
  try {
    const cfgPath = path.join(DATA_DIR, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const n = parseInt(cfg && cfg.httpPort, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 65535) cfgPort = n;
    }
  } catch (e) { /* 读不到就用默认 */ }
  process.env.PORT = String(cfgPort > 0 ? cfgPort : 80);
}
const PORT = process.env.PORT;
__trayLog('启动器启动 pid=' + process.pid + ' exe=' + process.execPath + ' data=' + DATA_DIR + ' port=' + PORT);

// 显式指定静态服务根目录
if (process.pkg && process.pkg.defaultEntrypoint) {
  // pkg 快照模式：entrypoint 在快照内的路径，其上级目录即为项目根
  process.env.WEB_ROOT = path.resolve(path.dirname(process.pkg.defaultEntrypoint), '..');
} else {
  // 源码模式：launcher.js 的上级目录
  process.env.WEB_ROOT = path.resolve(__dirname, '..');
}

// ---- 2. 启动综合服务器 ----
// sync-server.js 在被 require 时即开始监听（端口读取 process.env.PORT）。
// 端口被占用时服务器会自动递增重试，通过 global.__pokerServerReady 回调告知实际端口。
let ready = false;
let _trayChild = null; // 退化路径直启的托盘宿主（走 wscript 时托盘是独立进程，不在此列）

// 管理后台固定入口 /admin（不再随机隐藏）。托盘据此打开后台。
function __adminPath() {
  return '/admin';
}

// 本机优雅停机令牌：只写进 DATA_DIR\runtime.json（不写日志、不给前端），
// 托盘「停止服务器 / 退出」用它调用 /api/internal/stop → 服务先把全部数据落盘再退出。
// （旧实现是 Stop-Process -Force，进程被直接终止，来不及落盘。）
if (!process.env.POKER_STOP_TOKEN) {
  process.env.POKER_STOP_TOKEN = require('crypto').randomBytes(16).toString('hex');
}
const STOP_TOKEN = process.env.POKER_STOP_TOKEN;

// 把「实际监听端口 / 进程 / 可执行路径」写入 DATA_DIR\runtime.json，
// 供托盘宿主感知真实端口（端口被占用时服务器会自动 +1，托盘据此仍能启停与打开后台）。
function __writeRuntime(port, starting) {
  try {
    const f = path.join(DATA_DIR, 'runtime.json');
    const obj = {
      port: Number(port) || port,
      pid: process.pid,
      exe: process.execPath,
      adminPath: __adminPath(),
      starting: !!starting,
      stopToken: STOP_TOKEN,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(f, JSON.stringify(obj, null, 2), 'utf8');
    __trayLog('已写入 runtime.json（端口 ' + obj.port + (starting ? '，引导中' : '') + '，后台入口 ' + (obj.adminPath || '未就绪') + '）');
  } catch (e) { /* 运行时信息失败不影响服务 */ }
}

// 托盘拉起的独立诊断日志（同步写盘，任何一步失败都留痕）
// 位置：DATA_DIR/logs/tray-launch.log —— 与控制台日志同目录，便于排障。
function __trayLog(msg) {
  try {
    const dir = path.join(DATA_DIR, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const line = '[' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
      p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '] ' + msg + '\n';
    fs.appendFileSync(path.join(dir, 'tray-launch.log'), line);
  } catch (e) { /* 诊断日志失败不影响任何功能 */ }
}

// 启动失败必须「可见」：exe 是 GUI 子系统（无控制台窗口），任何未捕获异常都表现为
// 「双击后毫无反应」。这里统一写日志 + 弹窗，把真正原因交给用户/技术支持。
function __fatalDialog(title, msg) {
  try {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms;' +
      '[System.Windows.Forms.MessageBox]::Show("' + String(msg).replace(/"/g, "'").replace(/\r?\n/g, ' ').slice(0, 500) +
      '","' + title + '","OK","Error") | Out-Null';
    spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-Command', ps],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  } catch (e) { /* 弹窗失败也不能影响主流程 */ }
}

// 拉起系统托盘宿主（绿色运行状态圆点 + 右键菜单）。
// 直接双击 PokerClub.exe 与安装版（同一 exe）都会走这里，确保两种运行方式都有托盘。
// 托盘脚本内嵌在 trayAssets 中，运行时释放到数据目录再无窗拉起。
function launchTray() {
  if (process.env.POKER_DISABLE_TRAY === '1') { __trayLog('已按 POKER_DISABLE_TRAY=1 跳过托盘'); return; }
  try {
    const trayDir = path.join(DATA_DIR, 'tray');
    fs.mkdirSync(trayDir, { recursive: true });
    const psPath = path.join(trayDir, 'tray.ps1');
    const vbsPath = path.join(trayDir, 'tray-launch.vbs');
    fs.writeFileSync(psPath, Buffer.from(trayAssets.ps1, 'base64').toString('utf8'), 'utf8');
    fs.writeFileSync(vbsPath, Buffer.from(trayAssets.vbs, 'base64').toString('utf8'), 'utf8');
    __trayLog('托盘脚本已释放到 ' + trayDir);
    const env = Object.assign({}, process.env, {
      POKER_EXE: process.execPath, // 告诉托盘脚本主程序在哪
      POKER_PORT: PORT,
    });
    // ⚠️ 两条铁律（都是实测踩出来的）：
    //   1) 绝不能用 detached: true —— Node 会加 DETACHED_PROCESS（无控制台），powershell.exe
    //      在这种环境下立刻自杀（退出码 0、脚本一行不执行、不报错），于是「托盘永远不出现」。
    //   2) 也不要经由系统脚本宿主（wscript + vbs）中转 —— 实测 wscript 会正常退出，但它拉起的
    //      powershell 托盘宿主立刻消失（该链路在本机被安全策略/宿主语义影响，不可靠）。
    // 可靠做法：主程序直接 spawn「非 detached + 隐藏窗口」的 powershell（子进程不随父进程退出而终止），
    // 脚本宿主仅作为最后兜底。
    const envArg = env;
    let launched = false;
    try {
      _trayChild = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden',
        '-File', psPath,
      ], { windowsHide: true, env: envArg, stdio: ['ignore', 'ignore', 'ignore'] });
      __trayLog('直启托盘宿主 pid=' + _trayChild.pid);
      _trayChild.on('error', (e) => {
        const msg = (e && (e.code || e.message)) || e;
        console.error('[!] 托盘启动失败（不影响服务运行）: ' + msg);
        __trayLog('直启 spawn 失败: ' + msg);
      });
      _trayChild.on('exit', (code) => {
        if (code) { console.error('[!] 托盘宿主退出 code=' + code); __trayLog('托盘宿主退出 code=' + code); }
        else __trayLog('托盘宿主正常退出');
        _trayChild = null;
      });
      launched = true;
    } catch (e) {
      console.error('[!] 托盘直启异常: ' + (e && e.message));
      __trayLog('直启抛异常: ' + (e && e.message));
    }
    if (!launched) {
      const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      __trayLog('退化到脚本宿主: ' + wscript);
      try {
        const boot = spawn(wscript, ['//B', vbsPath], { windowsHide: true, env: env, stdio: ['ignore', 'ignore', 'ignore'] });
        __trayLog('已拉起托盘引导器 pid=' + boot.pid);
        boot.on('error', (e) => console.error('[!] 托盘引导启动失败: ' + ((e && (e.code || e.message)) || e)));
        boot.on('exit', (code) => __trayLog('引导器退出 code=' + code));
      } catch (e) {
        console.error('[!] 托盘引导启动异常: ' + (e && e.message));
        __trayLog('引导器抛异常: ' + (e && e.message));
      }
    }
  } catch (e) {
    console.error('[!] 托盘启动失败（不影响服务运行）: ' + (e && e.message));
    __trayLog('托盘启动异常: ' + (e && e.stack || e));
  }
}

function startServer() {
  // 先落一份「正在引导」的运行时信息：托盘据此知道本实例已在启动中，不会重复拉起（避免双实例抢端口）
  __writeRuntime(process.env.PORT || PORT, true);
  global.__pokerServerReady = function (actualPort) {
    ready = true;
    __writeRuntime(actualPort, false);
    banner(actualPort);
    // 托盘宿主/开机自启场景（POKER_NO_BROWSER=1）不自动弹浏览器，用户从托盘菜单进入
    if (process.env.POKER_NO_BROWSER !== '1') setTimeout(() => openBrowser(actualPort), 1200);
  };
  require('../server/sync-server.js');
  launchTray(); // 服务器进程一拉起，托盘也随即出现
  // 兜底：若服务器 5 秒内未回调（异常路径），仍按初始端口打印
  setTimeout(() => { if (!ready) banner(parseInt(process.env.PORT, 10) || PORT); }, 5000);
  // 兜底：20 秒仍未进入监听 → 视为启动失败，写日志并弹窗（否则 GUI 程序表现为「双击没反应」）
  setTimeout(() => {
    if (ready) return;
    const msg = '服务未能在 20 秒内启动（端口 ' + (process.env.PORT || PORT) + '）。\n' +
      '请检查该端口是否被其他程序占用，或查看日志：' + path.join(DATA_DIR, 'logs');
    __trayLog('[FATAL] ' + msg.replace(/\n/g, ' '));
    __fatalDialog('PokerClub 启动失败', msg);
  }, 20000);
}

// 启动前探测端口占用：若已被占用，进一步判断是否为本程序已在运行，
// 避免用户误以为「程序没启动」，也避免无谓地再拉起一个实例。
function probePort(port, cb) {
  const sock = new net.Socket();
  let done = false;
  const finish = (inUse) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} cb(inUse); };
  sock.setTimeout(1000);
  sock.once('connect', () => finish(true));
  sock.once('error', () => finish(false));
  sock.once('timeout', () => finish(false));
  try { sock.connect(port, '127.0.0.1'); } catch (e) { finish(false); }
}

// 判断占用端口的是否是本程序：**任何 HTTP 响应（含 401 鉴权失败）都说明该端口上跑的就是本服务**
// （与托盘口径一致）。首次实例可能仍在引导中，故最多尝试 2 次，避免误判成「其他软件占用」而自动换端口。
function isOurServerRunning(port, cb, tries) {
  const n = tries || 0;
  let done = false;
  const finish = (ours) => {
    if (done) return;
    done = true;
    if (!ours && n < 1) { setTimeout(() => isOurServerRunning(port, cb, n + 1), 800); return; }
    cb(ours);
  };
  try {
    const req = http.get({ host: '127.0.0.1', port: port, path: '/api/admin/status', timeout: 1500 }, (res) => {
      res.resume();
      finish(true);
    });
    req.on('error', () => finish(false));
    req.setTimeout(1500, () => { try { req.destroy(); } catch (e) { /* ignore */ } finish(false); });
  } catch (e) { finish(false); }
}

// 取「占用某端口的进程」信息（pid / 启动时间 UTC / 可执行路径）：用于判断已运行实例是否为旧构建。
// 用 spawn 直接传参给 powershell（不经 cmd.exe，避免管道符与引号被吞）；路径取 CIM 的 ExecutablePath
// （System.Diagnostics.Process 在 PS5.1 下没有 .Path 属性，踩过坑）。
function getPortOwner(port, cb) {
  const script =
    '$c = Get-NetTCPConnection -LocalPort ' + port + ' -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;' +
    'if ($c) { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess) -ErrorAction SilentlyContinue;' +
    'if ($p) { $u = $p.CreationDate.ToUniversalTime();' +
    "Write-Output ([string]\$p.ProcessId + '|' + \$u.ToString('o') + '|' + \$p.ExecutablePath) } }";
  let ch;
  try {
    ch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) { return cb(null); }
  let out = '';
  ch.stdout.on('data', (d) => { out += String(d); });
  ch.on('error', () => cb(null));
  ch.on('close', () => {
    const m = String(out).trim().match(/^(\d+)\|([^|]+)\|(.+)$/);
    cb(m ? { pid: parseInt(m[1], 10), startUtc: Date.parse(m[2]), path: (m[3] || '').trim() } : null);
  });
}

const _PROBE_PORT = parseInt(PORT, 10) || 80;
probePort(_PROBE_PORT, (inUse) => {
  if (inUse) {
    console.log('[!] 检测到端口 ' + _PROBE_PORT + ' 已被占用');
    isOurServerRunning(_PROBE_PORT, (ours) => {
      if (ours) {
        // 「已在本运行」的标准收尾：打开选手端入口并确保托盘在（这就是「双击即用」的预期行为）
        const finishAlreadyRunning = () => {
          console.log('    本程序已在运行，正在打开选手端 http://127.0.0.1:' + _PROBE_PORT + '/');
          console.log('    管理后台（/admin）：http://127.0.0.1:' + _PROBE_PORT + (__adminPath() || '/'));
          console.log('    如需重启：从托盘右键「停止服务器」后再启动，或用任务管理器结束 PokerClub.exe');
          launchTray(); // 托盘已在跑时会被互斥锁挡掉，不会重复
          if (process.env.POKER_NO_BROWSER !== '1') setTimeout(() => openBrowser(_PROBE_PORT), 300);
          // 有控制台（如 PokerClub-debug.exe）时留时间看信息；无窗口时尽快收工，避免留下“假进程”
          if (process.stdout.isTTY) {
            let _exited = false;
            const _e = () => { if (_exited) return; _exited = true; process.exit(0); };
            try {
              process.stdin.resume();
              process.stdin.setEncoding('utf8');
              process.stdin.once('data', _e);
              process.stdin.once('end', _e);
            } catch (e) { /* 无终端交给超时 */ }
            setTimeout(_e, 15000);
          } else {
            setTimeout(() => process.exit(0), 1200);
          }
        };
        // 旧构建接管：若占用端口的实例启动于「当前 exe 最后修改」之前，说明用户已更新程序但旧进程
        // 仍在跑旧快照代码 —— 此时双击新版只会被单实例逻辑挡掉（浏览器打开的是旧版，表现为「没反应」）。
        // 停掉旧实例并用当前版本接管，保证「双击新版 = 新版生效」。
        getPortOwner(_PROBE_PORT, (owner) => {
          let exeMtime = 0;
          try { exeMtime = fs.statSync(process.execPath).mtime.getTime(); } catch (e) { /* 取不到就不接管 */ }
          const sameExe = !owner || !owner.path || owner.path.toLowerCase() === String(process.execPath).toLowerCase();
          const staleGap = exeMtime - (owner ? owner.startUtc : 0);
          if (owner && owner.pid && owner.pid !== process.pid && sameExe && exeMtime > 0 && staleGap > 5000) {
            console.log('    检测到旧版本实例（pid ' + owner.pid + '，启动于当前程序更新之前），正在停并用新版本接管…');
            exec('taskkill /PID ' + owner.pid + ' /F', () => {
              setTimeout(() => {
                probePort(_PROBE_PORT, (stillInUse) => {
                  if (stillInUse) { console.log('    旧实例未能退出，仍按「已运行」处理'); finishAlreadyRunning(); return; }
                  startServer();
                });
              }, 1200);
            });
            return;
          }
          finishAlreadyRunning();
        });
        return;
      }
      console.log('    该端口被其他软件占用，将尝试自动更换端口启动；或设置环境变量 PORT 换端口。');
      startServer();
    });
    return;
  }
  startServer();
});

// ---- 3. 打印访问信息 ----
function banner(p) {
  const port = p || PORT;
  const ap = __adminPath();
  const line = '='.repeat(54);
  console.log('\n' + line);
  console.log('  智竞赛事管理系统 已启动');
  console.log(line);
  console.log('  选手端(域名入口) :  http://127.0.0.1:' + port + '/');
  console.log('  管理后台        :  http://127.0.0.1:' + port + '/admin      （登录页 /admin/login）');
  console.log('  大屏展示         :  http://127.0.0.1:' + port + '/screen.html');
  console.log('  数据目录         :  ' + DATA_DIR);
  console.log(line);
  console.log('  局域网内其他设备用本机 IP 替换 127.0.0.1 即可访问');
  console.log('  ※ 管理后台固定入口 /admin（登录页 /admin/login）');
  console.log('  按 Ctrl+C 退出并停止服务');
  console.log(line + '\n');
}

// ---- 4. 自动打开浏览器（默认打开选手端入口：未登录进登录页 / 已登录进用户中心）----
function openBrowser(p, which) {
  const port = p || PORT;
  // which='admin' 时打开隐藏后台入口（托盘菜单用），默认打开前台选手端
  const suffix = which === 'admin' ? (__adminPath() || '/') : '/';
  const url = 'http://127.0.0.1:' + port + suffix;
  const cmd =
    process.platform === 'win32'
      ? 'start "" "' + url + '"'
      : process.platform === 'darwin'
      ? 'open "' + url + '"'
      : 'xdg-open "' + url + '"';
  exec(cmd, (err) => {
    if (err) console.log('（未能自动打开浏览器，请手动访问上面的地址）');
  });
}

// ---- 5. 优雅退出 ----
function shutdown() {
  console.log('\n正在停止服务…');
  if (_trayChild) { try { _trayChild.kill(); } catch (e) {} _trayChild = null; }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// 异常兜底：出错时保留诊断信息，避免窗口一闪而过无法排查「连不上服务器」
process.on('uncaughtException', (err) => {
  const detail = (err && (err.stack || err.message || String(err))) || String(err);
  console.error('\n[×] 发生未捕获错误:', detail);
  console.error('    服务可能已停止运行，请把以上信息反馈给技术支持');
  __trayLog('[FATAL] 未捕获错误: ' + String(detail).replace(/\n/g, ' | '));
  // 启动阶段就崩（还没进入监听）→ 弹窗告知，否则用户只看到「双击没反应」
  if (!ready) __fatalDialog('PokerClub 启动失败', '启动过程中发生错误：\n' + detail + '\n\n日志：' + path.join(DATA_DIR, 'logs'));
});
process.on('unhandledRejection', (reason) => {
  const detail = (reason && (reason.stack || reason.message || String(reason))) || String(reason);
  console.error('[!] 未处理的 Promise 异常:', detail);
  __trayLog('[WARN] 未处理的 Promise 异常: ' + String(detail).replace(/\n/g, ' | '));
});
