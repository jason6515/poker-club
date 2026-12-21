#!/usr/bin/env node
/**
 * 全量回归（Node 版，等价 tests/run-all.sh）
 * 用途：本机 Git Bash 缺 coreutils（grep/mv/mktemp/curl…）时仍能跑完整回归。
 * 套件清单直接从 tests/run-all.sh 解析，保持单一数据源、不会漂移。
 *   node tests/run-all-node.js [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19095);
const SH = fs.readFileSync(path.join(__dirname, 'run-all.sh'), 'utf8');
process.env.POKER_API_KEY_DISABLED = process.env.POKER_API_KEY_DISABLED || '1'; // 与 run-all.sh 一致：回归关闭强制鉴权
process.env.POKER_CONFIG_AUTH_DISABLED = process.env.POKER_CONFIG_AUTH_DISABLED || '1'; // 回归放开「功能开关类」二次验证门禁（见 run-all.sh 注释）

function killPort(port) {
  let out = '';
  try { out = execSync('netstat -ano', { encoding: 'latin1' }); } catch (e) { return; }
  const pids = new Set();
  out.split(/\r?\n/).filter(l => l.includes(':' + port) && /LISTENING/i.test(l))
    .forEach(l => { const p = l.trim().split(/\s+/).pop(); if (/^\d+$/.test(p)) pids.add(p); });
  pids.forEach(pid => { try { execSync('taskkill /F /PID ' + pid, { stdio: 'ignore' }); } catch (e) { /* 已退出 */ } });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok || r.status === 401) return true; } catch (e) { /* 未就绪 */ }
    await sleep(400);
  }
  return false;
}
async function startServer(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-test-'));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, PORT: String(port) }, stdio: 'ignore',
  });
  const ok = await waitHttp('http://127.0.0.1:' + port + '/api/admin/status', 25000);
  if (!ok) { console.log('!! 服务器启动失败 port=' + port); killPort(port); return null; }
  return child;
}
function stopServer(child) { if (child) { try { child.kill(); } catch (e) { /* ignore */ } } }

// —— 从 run-all.sh 解析套件清单（单一数据源） ——
// 每个循环 = 「文件清单」+「循环体」，按循环体里的寻址方式（BASE_HOST / API_BASE / 自带端口）分组
const LOOPS = [...SH.matchAll(/for (suite|entry) in \\\n([\s\S]*?);\s*do([\s\S]*?)done/g)].map(m => ({
  kind: m[1], files: [...m[2].matchAll(/"([\w.-]+\.js)(?::(\d+))?"/g)].map(x => ({ file: x[1], port: x[2] ? Number(x[2]) : 0 })), body: m[3],
}));
const A_FRESH = (LOOPS.find(l => l.body.includes('BASE_HOST')) || { files: [] }).files.map(f => f.file);
const B_API = (LOOPS.find(l => l.body.includes('API_BASE')) || { files: [] }).files.map(f => f.file);
const C_SELF = ((LOOPS.find(l => l.kind === 'entry') || { files: [] }).files).filter(f => f.port);
const D_PLAIN = [...SH.matchAll(/run_suite "([\w.-]+)" node (tests\/[\w.-]+\.js)([^\n]*)/g)]
  .map(m => ({ name: m[1], file: m[2], extra: m[3].trim() }))
  .filter(x => !x.name.startsWith('verify-exe-build'));

let failTotal = 0;
function runSuite(label, args, env) {
  console.log('\n########## ' + label + ' ##########');
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...(env || {}) }, stdio: 'inherit' });
  if (r.status !== 0) { console.log('>>> ' + label + ' 失败 (exit ' + r.status + ')'); failTotal++; }
}

(async () => {
  console.log(`全量回归（Node 版）port=${PORT} · 需独立服务器 ${A_FRESH.length + B_API.length} 套 · 自带服务器 ${C_SELF.length} 套 · 免服务器 ${D_PLAIN.length} 套`);

  for (const file of A_FRESH) {
    killPort(PORT);
    const srv = await startServer(PORT);
    if (!srv) { failTotal++; continue; }
    runSuite(file, ['tests/' + file], { PORT: String(PORT), BASE_HOST: '127.0.0.1' });
    stopServer(srv); killPort(PORT);
  }
  for (const file of B_API) {
    killPort(PORT);
    const srv = await startServer(PORT);
    if (!srv) { failTotal++; continue; }
    runSuite(file, ['tests/' + file], { API_BASE: 'http://127.0.0.1:' + PORT, WS_URL: 'ws://127.0.0.1:' + PORT });
    stopServer(srv); killPort(PORT);
  }
  for (const { file, port } of C_SELF) {
    killPort(port);
    runSuite(file, ['tests/' + file], {});
    killPort(port);
  }
  for (const { name, file } of D_PLAIN) runSuite(name, [file], {});

  // 打包产物验收（存在 exe 才跑）
  const exePort = PORT + 5;
  killPort(exePort);
  const exe = 'dist/PokerClub.exe';
  console.log('\n########## verify-exe-build.js ##########');
  if (fs.existsSync(path.join(ROOT, exe))) runSuite('verify-exe-build.js', ['tests/verify-exe-build.js', exe, String(exePort)], {});
  else console.log('  (跳过：' + exe + ' 不存在)');
  killPort(exePort);

  console.log('\n==========================================');
  console.log(failTotal === 0 ? '全部测试通过 ✅' : `存在 ${failTotal} 个失败套件 ❌`);
  console.log('==========================================');
  process.exit(failTotal);
})();
