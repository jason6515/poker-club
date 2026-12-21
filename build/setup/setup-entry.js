/**
 * PokerClub 安装程序入口（pkg 打包为 PokerClub-Setup.exe，GUI 子系统，无控制台窗口）
 * ----------------------------------------------------------
 * 职责：把内嵌 payload（PokerClub.exe / 托盘 / 安装·卸载脚本）解到临时目录，
 *       然后无窗拉起 PowerShell 安装向导（WinForms）。
 * 关键修复：改为「直接 spawn 非 detached 的隐藏窗口 powershell 运行向导」。
 *           此前带 detached:true，会被 Windows 置为 DETACHED_PROCESS（无控制台），powershell
 *           立刻自杀（退出码 0、脚本一行不执行）→「双击安装包没有任何反应」。
 *           （也试过用 wscript+vbs 中转，同样会被拉起的 powershell 秒退，故不用。）
 *           子进程的所有输出/错误都落盘到临时日志，便于排查。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PAYLOAD = [
  'PokerClub.exe',
  'tray.ps1',
  'tray-launch.vbs',
  'setup-ui.ps1',
  'uninstall.ps1',
  'uninstall-launch.vbs',
];

function fail(msg) {
  // GUI 子系统无控制台：把错误写到临时日志，并尝试弹窗告知
  try { fs.writeFileSync(path.join(os.tmpdir(), 'pokerclub-setup-error.log'), String(msg)); } catch (e) {}
  try {
    const cp = require('child_process');
    const ps = '$mb=[System.Windows.Forms.MessageBox];Add-Type -AssemblyName System.Windows.Forms;$mb::Show("安装程序初始化失败：' +
      String(msg).replace(/"/g, "'").slice(0, 400) + '","PokerClub 安装程序","OK","Error")';
    cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true });
  } catch (e) {}
  process.exit(1);
}

try {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'pokerclub-setup-'));
  const logPath = path.join(staging, 'setup-launch.log');
  fs.writeFileSync(logPath, 'PokerClub 安装程序：正在准备安装文件…\n');
  for (const f of PAYLOAD) {
    fs.writeFileSync(path.join(staging, f), fs.readFileSync(path.join(__dirname, 'payload', f)));
    fs.appendFileSync(logPath, '  ok  ' + f + '\n');
  }
  // 冒烟自检：POKER_SETUP_SMOKE=1 时只验证 payload 解包完整性，不弹向导（打包流水线用）
  if (process.env.POKER_SETUP_SMOKE === '1') {
    let ok = true;
    for (const f of PAYLOAD) {
      const p = path.join(staging, f);
      const size = fs.existsSync(p) ? fs.statSync(p).size : -1;
      const good = size > 0;
      if (!good) ok = false;
      console.log((good ? '  ok  ' : '  MISS ') + f + ' (' + size + ' bytes)');
    }
    console.log(ok ? 'SETUP_SMOKE_PASS' : 'SETUP_SMOKE_FAIL');
    process.exit(ok ? 0 : 1);
  }
  fs.appendFileSync(logPath, '正在启动安装向导…\n');
  // ⚠️ 两条实测铁律（否则表现为「双击安装包没有任何反应」）：
  //   1) 不能用 detached: true —— Node 会加 DETACHED_PROCESS（无控制台），powershell.exe 立刻自杀
  //      （退出码 0、一行脚本都不执行），向导永远不出现。
  //   2) 也不要经由系统脚本宿主（wscript + vbs）中转 —— 实测 wscript 正常退出，但它拉起的
  //      powershell 向导会立刻消失，同样什么都不发生。
  // 可靠做法：直接 spawn「非 detached + 隐藏窗口」的 powershell 运行向导；父进程等待向导退出，
  // 另加 60s 守护超时（超时后父进程先退出，向导作为独立进程继续运行，不受影响）。
  const setupUi = path.join(staging, 'setup-ui.ps1');
  const child = spawn('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden',
    '-File', setupUi, '-Staging', staging,
  ], {
    stdio: ['ignore', fs.openSync(logPath, 'a'), fs.openSync(logPath, 'a')],
    windowsHide: true,
  });
  fs.appendFileSync(logPath, '向导进程 pid=' + child.pid + '\n');
  child.on('error', (e) => fail('启动安装向导失败：' + e.message));
  child.on('exit', (code) => {
    fs.appendFileSync(logPath, '安装向导已退出（code=' + code + '），安装程序结束。\n');
    process.exit(code || 0);
  });
  // 兜底：若向导 60s 内未退出（用户还在选目录/点安装），也结束父进程，向导继续独立运行
  setTimeout(() => { fs.appendFileSync(logPath, '（父进程 60s 守护超时，先行退出，向导继续运行）\n'); process.exit(0); }, 60000);
} catch (e) {
  fail('安装程序初始化失败：' + (e && e.message));
}
