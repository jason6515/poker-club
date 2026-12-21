/* 源码模式验证「旧构建接管」：把 node.exe 的 mtime 当 exe mtime 用
   步骤：1) node mtime=now  → 启动 A  → 等端口
         2) node mtime=+30s → 启动 B  → B 应识别 A 为旧构建并杀掉 A 自己接管   */
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const PORT = 18902;
const DATA = path.join(require('os').tmpdir(), 'poker-takeover-test');
const ENV = Object.assign({}, process.env, {
  PORT: String(PORT), DATA_DIR: DATA,
  POKER_NO_BROWSER: '1', POKER_DISABLE_TRAY: '1',
  POKER_API_KEY_DISABLED: '1', POKER_CONFIG_AUTH_DISABLED: '1',
});

function touchNode(offsetSec) {
  const d = new Date(Date.now() + offsetSec * 1000);
  fs.utimesSync(NODE, d, d);
  console.log('[test] node.exe mtime -> ' + d.toISOString());
}
function waitPort(up, ms) {
  return new Promise((res) => {
    const t0 = Date.now();
    const tick = () => {
      const s = new net.Socket();
      let done = false;
      const fin = (r) => { if (done) return; done = true; try { s.destroy(); } catch (e) {} if (r === up || Date.now() - t0 > ms) res(r); else setTimeout(tick, 300); };
      s.setTimeout(600);
      s.once('connect', () => fin(true));
      s.once('error', () => fin(false));
      s.once('timeout', () => fin(false));
      try { s.connect(PORT, '127.0.0.1'); } catch (e) { fin(false); }
    };
    tick();
  });
}
function launch(tag) {
  const ch = spawn(NODE, [path.join(__dirname, '..', 'build', 'launcher.js')], { env: ENV, cwd: path.join(__dirname, '..') });
  const log = [];
  ch.stdout.on('data', (d) => log.push(String(d)));
  ch.stderr.on('data', (d) => log.push('ERR:' + d));
  ch.on('exit', (c) => log.push('[[exit code=' + c + ']]'));
  return { ch, tag, log };
}

(async () => {
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(DATA, { recursive: true });

  console.log('=== step1: node mtime=now, launch A ===');
  touchNode(0);
  const A = launch('A');
  const up1 = await waitPort(true, 15000);
  console.log('  port up after A: ' + up1 + '  A.pid=' + A.ch.pid + ' A.exited=' + (A.ch.exitCode !== null));

  await new Promise((r) => setTimeout(r, 2000));

  console.log('=== step2: node mtime=+30s (A becomes stale), launch B ===');
  touchNode(30);
  const B = launch('B');
  await new Promise((r) => setTimeout(r, 12000));

  console.log('  A.exited=' + (A.ch.exitCode !== null) + ' code=' + A.ch.exitCode);
  console.log('  B.exited=' + (B.ch.exitCode !== null) + ' code=' + B.ch.exitCode);
  const up2 = await waitPort(true, 3000);
  console.log('  port up after B: ' + up2);

  console.log('--- A log ---'); console.log(A.log.join(''));
  console.log('--- B log ---'); console.log(B.log.join(''));

  try { A.ch.kill(); } catch (e) {}
  try { B.ch.kill(); } catch (e) {}
  touchNode(0);
  process.exit(0);
})();
