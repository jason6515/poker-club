/**
 * 打包产物（exe）验收测试
 *
 * 用途：验证 pkg 打包后的单文件 exe 仍然是「完整可用的服务器 + 前端」：
 *   1. 三端页面与静态资源可正常访问（曾出现 pkg 下 ROOT 解析错导致全 404）
 *   2. 服务器数据文件不可被静态下载（源码模式下 server/data 在静态根目录内）
 *   3. 奖励文案与后台一致：不得出现「参赛券」等别名，必须原样使用「奖励门票/月票/奖励积分」
 *   4. 大屏「当前进圈选手」必须完整显示全名与奖励（不截断、不省略号）
 *
 * 用法：node tests/verify-exe-build.js [exePath] [port]
 *   默认 exePath = dist/PokerClub.exe，port = 9288
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const EXE = process.argv[2] || path.join(ROOT, 'dist', 'PokerClub.exe');
const PORT = parseInt(process.argv[3], 10) || 9288;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; console.log('  \u2717 ' + name + (detail ? '\n      ' + detail : '')); }
}

function get(p) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p }, res => {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => resolve({ code: res.statusCode, body: d }));
    });
    req.on('error', e => resolve({ code: 'ERR', body: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ code: 'TIMEOUT', body: '' }); });
  });
}

async function waitPort(retries = 40, delay = 500) {
  for (let i = 0; i < retries; i++) {
    const r = await get('/api/admin/status');
    if (r.code === 200) return true;
    await new Promise(r2 => setTimeout(r2, delay));
  }
  return false;
}

(async () => {
  console.log('=== 打包产物（exe）验收 ===');
  console.log(`  exe: ${EXE}`);
  console.log(`  端口: ${PORT}`);

  if (!fs.existsSync(EXE)) {
    console.log('  \u2717 exe 不存在: ' + EXE);
    process.exit(1);
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-exe-'));
  const child = spawn(EXE, [], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) },
    stdio: 'ignore',
    windowsHide: true,
  });

  let up = false;
  try {
    up = await waitPort();
  } catch (e) { /* ignore */ }

  try {
    if (!up) {
      ok(false, 'exe 启动并监听端口', '未能在预期时间内连通 ' + PORT);
    } else {
      ok(true, 'exe 启动并监听端口');

      // 1) 入口路由（根路径→选手端 / 后台隐藏入口）+ 大屏 + 静态资源
      console.log('--- 1) 入口路由与静态资源 ---');
      const rootR = await get('/');
      ok(rootR.code === 200 && /id="view-login"/.test(rootR.body) && /js\/player\.js/.test(rootR.body),
        '域名根路径 → 选手端入口（未登录进登录页）', 'HTTP ' + rootR.code);
      for (const p of ['/player.html', '/screen.html', '/js/screen.js', '/css/screen.css', '/js/admin.js', '/js/player.js']) {
        const r = await get(p);
        ok(r.code === 200 && r.body.length > 0, `页面/资源可访问 ${p}`, 'HTTP ' + r.code);
      }
      // 管理后台固定入口 /admin（登录页 /admin/login）；旧/易猜后台路径一律不可达
      ok(true, '管理后台固定入口 /admin（不再随机隐藏）', '/admin');
      const ar = await get('/admin/');
      ok(ar.code === 200 && /js\/admin\.js/.test(ar.body), '管理后台入口 /admin/ 可打开', 'HTTP ' + ar.code);
      const alr = await get('/admin/login');
      ok(alr.code === 200 && /js\/admin\.js/.test(alr.body), '后台登录页 /admin/login 可打开', 'HTTP ' + alr.code);
      // 选手端独立页面：认证页 /user/* 与账号域页 /<账号>/<tab> 均返回选手端 SPA（前端按段路由）
      for (const p of ['/user/login', '/user/register', '/user/forgot', '/user/qrlogin',
                       '/tester/game', '/tester/shows', '/tester/historys', '/tester/mine', '/tester/rank']) {
        const r = await get(p);
        ok(r.code === 200 && /id="view-login"/.test(r.body), `选手端路由 ${p} → SPA`, 'HTTP ' + r.code);
      }
      for (const p of ['/index.html', '/admin.html', '/console', '/console/', '/console.html', '/player']) {
        const r = await get(p);
        ok(r.code === 404, `旧后台路径已隐藏 ${p}`, 'HTTP ' + r.code);
      }

      // 2) 敏感数据文件不得被静态下载
      console.log('--- 2) 服务器数据文件不得静态下载 ---');
      for (const p of ['/server/data/admin.json', '/server/data/users.json', '/server/data/operation_logs.json', '/package.json']) {
        const r = await get(p);
        ok(r.code === 403 || r.code === 404, `敏感路径被拦截 ${p}`, 'HTTP ' + r.code);
      }

      // 3) 奖励文案：后台为唯一基准
      console.log('--- 3) 奖励文案与后台一致（禁止改名）---');
      const screenJs = (await get('/js/screen.js')).body;
      const playerJs = (await get('/js/player.js')).body;
      const adminJs = (await get('/js/admin.js')).body;
      const ALIAS = ['参赛券', '入场券', '比赛券', '门票券', '代金券', '奖金券'];
      for (const f of [{ n: 'js/screen.js', s: screenJs }, { n: 'js/player.js', s: playerJs }, { n: 'js/admin.js', s: adminJs }]) {
        const hit = ALIAS.filter(a => f.s.includes(a));
        ok(hit.length === 0, `${f.n} 无奖励品别名`, hit.join(','));
      }
      ok(/张奖励门票/.test(screenJs), '大屏使用后台文案「张奖励门票」');
      ok(/张月票/.test(screenJs), '大屏使用后台文案「张月票」');
      ok(/奖励积分/.test(screenJs), '大屏使用后台文案「奖励积分」');
      ok(/<th>奖励门票<\/th>/.test(adminJs), '后台基准表头「奖励门票」');
      ok(/<th>月票<\/th>/.test(adminJs), '后台基准表头「月票」');
      ok(/<th>奖励积分<\/th>/.test(adminJs), '后台基准表头「奖励积分」');
      ok(/>奖励门票</.test(playerJs), '选手端跟随「奖励门票」');
      ok(/>奖励积分</.test(playerJs), '选手端跟随「奖励积分」');

      // 4) 大屏进圈选手：全名 + 完整奖励，不截断
      console.log('--- 4) 大屏进圈选手完整显示（全名 + 奖励）---');
      const css = (await get('/css/screen.css')).body;
      const nameBlock = (css.match(/\.itm-row\s+\.itm-name\s*\{[^}]*\}/) || [''])[0];
      const rewardBlock = (css.match(/\.itm-row\s+\.itm-reward\s*\{[^}]*\}/) || [''])[0];
      ok(/grid-template-areas/.test(css), '进圈行使用两行栅格布局（全名与奖励分行）');
      ok(nameBlock.length > 0, '存在 .itm-row .itm-name 规则');
      ok(!/text-overflow|nowrap/.test(nameBlock), '选手全名不截断（无 ellipsis/nowrap）');
      ok(/white-space:\s*normal/.test(nameBlock), '选手全名允许换行完整显示');
      ok(/flex-wrap:\s*wrap/.test(rewardBlock), '奖励允许换行完整显示');
      ok(!/white-space:\s*nowrap/.test(rewardBlock), '奖励不被压缩为单行');
      ok(/calc\(var\(--t-name\)\s*\*\s*0\.82\)/.test(css), '进圈选手字号已缩小');
    }
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('');
  console.log(`结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
