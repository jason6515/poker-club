/* 反向验证：当前构建已在运行时，再次双击不应杀它（只开浏览器后退出） */
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');

const EXE = 'D:\\WeChat-Apps\\Poker\\dist\\PokerClub-debug.exe';
const PORT = 80;
function touchExe(offsetSec) {
  const d = new Date(Date.now() + offsetSec * 1000);
  fs.utimesSync(EXE, d, d);
  console.log('[test] exe mtime -> ' + d.toISOString());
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
function launch() {
  const ch = spawn(EXE, [], { windowsHide: true });
  const log = [];
  ch.stdout.on('data', (d) => log.push(String(d)));
  ch.on('exit', (c) => log.push('[[exit code=' + c + ']]'));
  return { ch, log };
}

(async () => {
  console.log('=== launch A (current build) ===');
  touchExe(-60);                      // exe 比 A 旧 → A 是「当前构建」
  const A = launch();
  console.log('  port up: ' + (await waitPort(true, 20000)) + ' A.pid=' + A.ch.pid);
  await new Promise((r) => setTimeout(r, 2500));

  console.log('=== double-click again (exe still older than A) ===');
  const B = launch();
  await new Promise((r) => setTimeout(r, 8000));
  console.log('  A.exited=' + (A.ch.exitCode !== null) + ' (期望 false = 未被杀)');
  console.log('  B.exited=' + (B.ch.exitCode !== null) + ' (期望 true = 开浏览器后退出)');
  console.log('  port up: ' + (await waitPort(true, 3000)));
  console.log('--- B log (应无「旧版本实例」字样) ---');
  console.log(B.log.join('').split('\n').slice(0, 6).join('\n'));
  try { A.ch.kill(); } catch (e) {}
  try { B.ch.kill(); } catch (e) {}
  touchExe(0);
  process.exit(0);
})();
