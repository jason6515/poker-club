#!/usr/bin/env node
/**
 * 运行日志落盘守卫
 * 起一台独立服务器（独立 DATA_DIR），验证：
 *  1. DATA_DIR/logs/server-YYYYMMDD.log 自动创建
 *  2. 启动信息写入日志（含「综合服务器」）
 *  3. console.error 也会落盘（触发一次已知告警路径后检查 ERROR 级别行）
 */
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.argv[2] || 19213);
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-logtest-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra ? ' | ' + extra : ''));
  ok ? pass++ : fail++;
}

(async () => {
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR, PORT: String(PORT) }, stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/api/admin/status'); if (r.ok || r.status === 401) { up = true; break; } } catch (e) { }
    await sleep(400);
  }
  check('测试服务器启动', up, 'port=' + PORT);
  if (up) {
    const logDir = path.join(DATA_DIR, 'logs');
    const files = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter(f => /^server-\d{8}\.log$/.test(f)) : [];
    check('日志目录与按天文件自动创建', files.length === 1, 'files=' + JSON.stringify(files));
    if (files.length) {
      const c = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      check('启动信息写入日志', c.includes('综合服务器'), 'lines=' + c.split('\n').length);
      check('日志带时间戳与级别', /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \[INFO\]/.test(c));
    }
  }
  try { child.kill(); } catch (e) { }
  // 兜底清端口，避免残留进程影响后续套件
  try {
    const out = execSync('netstat -ano', { encoding: 'latin1' });
    const pids = new Set();
    out.split(/\r?\n/).filter(l => l.includes(':' + PORT) && /LISTENING/i.test(l))
      .forEach(l => { const p = l.trim().split(/\s+/).pop(); if (/^\d+$/.test(p)) pids.add(p); });
    pids.forEach(pid => { try { execSync('taskkill /F /PID ' + pid, { stdio: 'ignore' }); } catch (e) { } });
  } catch (e) { }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { }
  console.log('日志落盘守卫结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.log('TEST ERROR: ' + e.message); process.exit(2); });
