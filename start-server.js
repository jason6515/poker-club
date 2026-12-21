/**
 * 智竞赛事系统 - 源码一键启动器（不打包，直接 node 启动）
 * ----------------------------------------------------------
 * 与 PokerClub.exe 的 build/launcher.js 等效，但运行的是源码 server/sync-server.js：
 *  1. 数据目录默认指向 PokerClub.exe 的同一份数据（%LOCALAPPDATA%/PokerClub/data），
 *     因此本脚本是 exe 的「平替」——不打包也能用同一套真实俱乐部数据。
 *  2. 启动内置综合服务器（静态 + REST + WebSocket 实时同步）。
 *  3. 自动打开默认浏览器到管理后台；打印三端访问地址。
 *  4. 端口被本程序占用时只打开浏览器不重复拉起；被他程序占用时由服务器自动换端口。
 *
 * 用法：
 *   node start-server.js              # 默认端口 9090，使用真实数据
 *   PORT=8080 node start-server.js    # 换端口
 *   DATA_DIR=/tmp/x node start-server.js   # 用独立数据目录（开发/测试，不污染真实数据）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { exec } = require('child_process');

// ---- 1. 可写数据目录（默认与 exe 共享真实数据）----
function resolveDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  const base =
    process.env.LOCALAPPDATA ||
    process.env.APPDATA ||
    path.join(process.env.USERPROFILE || process.cwd(), 'AppData', 'Local');
  const dir = path.join(base, 'PokerClub', 'data');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 服务器会自行创建 */ }
  return dir;
}

const DATA_DIR = resolveDataDir();
process.env.DATA_DIR = DATA_DIR;
if (!process.env.PORT) process.env.PORT = '9090';
const PORT = parseInt(process.env.PORT, 10) || 9090;
// 源码模式：项目根（含 player.html / index.html / js / css）
process.env.WEB_ROOT = path.resolve(__dirname);

// ---- 2. 启动综合服务器 ----
let ready = false;
function startServer() {
  global.__pokerServerReady = function (actualPort) {
    ready = true;
    banner(actualPort);
    setTimeout(() => openBrowser(actualPort), 1200);
  };
  require('./server/sync-server.js');
  setTimeout(() => { if (!ready) banner(PORT); }, 5000);
}

// 等待就绪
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

function isOurServerRunning(port, cb) {
  const req = http.get({ host: '127.0.0.1', port: port, path: '/api/admin/status', timeout: 1500 }, (res) => {
    res.resume();
    cb(res.statusCode === 200);
  });
  req.on('error', () => cb(false));
  req.setTimeout(1500, () => { try { req.destroy(); } catch (e) {} cb(false); });
}

probePort(PORT, (inUse) => {
  if (inUse) {
    console.log('[!] 检测到端口 ' + PORT + ' 已被占用');
    isOurServerRunning(PORT, (ours) => {
      if (ours) {
        console.log('    本服务已在运行，直接打开选手端…');
        openBrowser(PORT);
        console.log('    按回车键退出（不会停止已在运行的服务）…');
        let _exited = false;
        const _e = () => { if (_exited) return; _exited = true; process.exit(0); };
        try {
          process.stdin.resume();
          process.stdin.setEncoding('utf8');
          process.stdin.once('data', _e);
          process.stdin.once('end', _e);
        } catch (e) { /* 无终端交给超时 */ }
        setTimeout(_e, 15000);
        return;
      }
      console.log('    该端口被其他软件占用，服务器将自动更换端口后启动。');
      startServer();
    });
    return;
  }
  startServer();
});

// ---- 3. 打印访问信息 ----
function banner(p) {
  const port = p || PORT;
  const line = '='.repeat(54);
  console.log('\n' + line);
  console.log('  智竞赛事管理系统 已启动（源码模式）');
  console.log(line);
  console.log('  选手端(域名入口):  http://127.0.0.1:' + port + '/');
  console.log('  管理后台(固定)  :  http://127.0.0.1:' + port + '/admin      （登录页 /admin/login）');
  console.log('  大屏展示        :  http://127.0.0.1:' + port + '/screen.html');
  console.log('  数据目录 :  ' + DATA_DIR);
  console.log(line);
  console.log('  局域网内其他设备用本机 IP 替换 127.0.0.1 即可访问');
  console.log('  按 Ctrl+C 退出并停止服务');
  console.log(line + '\n');
}

// ---- 4. 自动打开浏览器（默认打开选手端首页）----
function openBrowser(p) {
  const url = 'http://127.0.0.1:' + (p || PORT) + '/';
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
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => {
  console.error('\n[×] 发生未捕获错误:', err && (err.stack || err.message || String(err)));
  console.error('    服务可能已停止运行，请把以上信息反馈给技术支持');
});
process.on('unhandledRejection', (reason) => {
  console.error('[!] 未处理的 Promise 异常:', reason && (reason.stack || reason.message || String(reason)));
});
