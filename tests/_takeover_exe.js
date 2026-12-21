/* 对真 exe 验证「旧构建接管」：捕获 A/B 完整输出与退出码 */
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
function launch(tag) {
  const ch = spawn(EXE, [], { windowsHide: true });
  const log = [];
  ch.stdout.on('data', (d) => log.push(String(d)));
  ch.stderr.on('data', (d) => log.push('ERR:' + d));
  ch.on('exit', (c) => log.push('[[exit code=' + c + ']]'));
  return { ch, tag, log };
}

(async () => {
  console.log('=== step1: exe mtime=now, launch A ===');
  touchExe(0);
  const A = launch('A');
  const up1 = await waitPort(true, 20000);
  console.log('  port80 up after A: ' + up1 + '  A.pid=' + A.ch.pid + ' exited=' + (A.ch.exitCode !== null));
  await new Promise((r) => setTimeout(r, 2500));

  console.log('=== step2: exe mtime=+30s (A stale), launch B ===');
  touchExe(30);
  const B = launch('B');
  await new Promise((r) => setTimeout(r, 14000));

  console.log('  A.exited=' + (A.ch.exitCode !== null) + ' code=' + A.ch.exitCode);
  console.log('  B.exited=' + (B.ch.exitCode !== null) + ' code=' + B.ch.exitCode);
  console.log('  port80 up now: ' + (await waitPort(true, 3000)));
  console.log('--- A log ---'); console.log(A.log.join(''));
  console.log('--- B log ---'); console.log(B.log.join(''));

  try { A.ch.kill(); } catch (e) {}
  try { B.ch.kill(); } catch (e) {}
  touchExe(0);
  process.exit(0);
})();
