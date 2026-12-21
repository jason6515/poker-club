/**
 * 安装端口链路守卫（verify-setup-port.js）
 * 背景：用户反馈「安装程序自定义端口没生效，一直是 80」。
 * 根因：安装向导（PS 5.1）用 Out-File -Encoding UTF8 写 config.json → 带 BOM；
 *       服务端 loadJSON 是 JSON.parse(readFileSync utf8)，不吃 BOM → 整份配置静默失败
 *       → httpPort 丢失 → 回落默认 80（且服务端随后用默认配置覆盖文件，自定义端口彻底消失）。
 * 本测试守住三层修复：
 *   ① 行为：数据目录里放「带 BOM 的 config.json（httpPort=自定义端口）」，服务器必须按该端口监听；
 *   ② 静态：服务端 loadJSON 必须剥离 BOM；
 *   ③ 静态：安装向导写 config.json 必须用无 BOM 的 UTF8Encoding($false)，不得用 Out-File；
 *   ④ 静态：端口提示文案必须如实（后台无端口设置，改端口 = 重跑安装程序）。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

(async () => {
  // ── ① 行为：带 BOM 的 config.json 也要被服务端正确读取并按 httpPort 监听 ──
  console.log('=== 1. 服务端读取带 BOM 的 config.json 并按自定义端口监听 ===');
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-setup-port-'));
  // 复刻 PS 5.1 Out-File -Encoding UTF8 的产物：UTF-8 BOM + JSON
  const cfg = { ticketPrice: 100, httpPort: port };
  fs.writeFileSync(path.join(dataDir, 'config.json'), '\uFEFF' + JSON.stringify(cfg, null, 2), 'utf8');
  // 测试前提（必须在服务器启动前验证：服务一旦运行就会用自己的 saveJSON 重写该文件，BOM 随之消失）
  const raw0 = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  ok('测试前提：config.json 带 BOM 且 httpPort 为自定义端口', raw0.charCodeAt(0) === 0xFEFF && raw0.includes('"httpPort": ' + port));
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'sync-server.js')], {
    env: { ...process.env, DATA_DIR: dataDir, POKER_API_KEY_DISABLED: '1', POKER_CONFIG_AUTH_DISABLED: '1' },
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/api/admin/status');
      if (r.status === 200) { up = true; break; }
    } catch (e) { /* 未就绪 */ }
    await sleep(300);
  }
  ok('带 BOM 的 config.json 被服务端正确解析（未静默退回默认配置）', up, up ? '已监听 ' + port : '40 次探测未就绪');
  ok('服务端按 config.httpPort 监听（而非默认 80）', up);
  try { child.kill(); } catch (e) { /* ignore */ }

  // ── ②③④ 静态守卫 ──
  console.log('=== 2. 静态守卫（服务端 / 安装向导） ===');
  const server = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
  ok('服务端 loadJSON 剥离 BOM（0xFEFF）', /charCodeAt\(0\) === 0xFEFF/.test(server) && /raw\.slice\(1\)/.test(server));

  const setup = fs.readFileSync(path.join(ROOT, 'build', 'setup', 'payload', 'setup-ui.ps1'), 'utf8');
  const setCfg = setup.match(/function Set-ConfigPort[\s\S]*?\n\}/);
  ok('安装向导写 config.json 用无 BOM 的 UTF8Encoding($false)，不再用 Out-File',
    !!setCfg && /UTF8Encoding\(\$false\)/.test(setCfg[0]) && !/Out-File[^\n]*config\.json/i.test(setCfg[0]));
  ok('端口提示文案如实：不承诺「系统设置里修改端口」（后台无此设置）',
    !/系统设置里修改/.test(setup));
  ok('端口提示文案指明改端口要重跑安装程序', /重新运行本安装程序/.test(setup));
  ok('端口提示使用两行显式换行（WinForms Label 不自动换行，防长文被裁）',
    /\`r\`n/.test((setup.match(/\$lbPortTip\.Text = "([^"]*)"/) || [])[1] || ''));

  console.log(`\n===== 安装端口链路守卫：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
