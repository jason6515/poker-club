// 断言：局域网/本机任何客户端都无法直接下载服务器数据文件与源码，
//       但前端页面（html/js/css）仍可正常访问。
const http = require('http');

const PORT = parseInt(process.env.PORT, 10) || 9099;
const BASE = process.env.BASE_HOST || '127.0.0.1';

function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: BASE, port: PORT, path: p, timeout: 5000 }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ code: res.statusCode, len: d.length, body: d }));
      res.on('error', reject);
    }).on('error', reject);
  });
}

let pass = 0, fail = 0;
function assert(name, cond) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name); }
}

(async () => {
  console.log('[静态服务安全] BASE=' + BASE + ' PORT=' + PORT);
  // 应被拒绝的敏感路径（无论源码模式还是 DATA_DIR 指向项目内，都不允许下载）
  const denied = [
    '/server/data/admin.json',
    '/server/data/users.json',
    '/server/data/operation_logs.json',
    '/server/data/tournaments.json',
    '/server/data/config.json',
    '/server/sync-server.js',
    '/package.json',
    '/server/../server/data/admin.json', // 目录穿越尝试
    '/.env',
    '/.git/config',
  ];
  for (const p of denied) {
    let code = null, leaked = false;
    try {
      const r = await get(p);
      code = r.code;
      // 任何 200 且正文带 token/hash 都视为泄露
      if (r.code === 200 && /(passwordHash|"token"|"admins"|"users")/.test(r.body)) leaked = true;
    } catch (e) { /* 连接失败也算拦截 */ code = 'ERR'; }
    assert('拒绝 ' + p + ' (得到 ' + code + ')', code !== 200 && !leaked);
  }
  // 应正常下发的页面资源（域名根路径即选手端；认证页 /user/*；账号域页 /<账号>/<tab>；管理后台固定入口 /admin）
  const allowed = [
    '/', '/screen.html', '/player.html', '/js/screen.js', '/css/screen.css',
    '/user/login', '/user/register', '/user/forgot', '/user/qrlogin',
    '/tester/game', '/tester/shows', '/tester/historys', '/tester/mine', '/tester/rank',
  ];
  for (const p of allowed) {
    let code = null;
    try { const r = await get(p); code = r.code; } catch (e) { code = 'ERR'; }
    assert('允许 ' + p + ' (得到 ' + code + ')', code === 200);
  }
  // 管理后台固定入口 /admin（登录页 /admin/login）必须可达；旧/易猜后台路径一律不可达
  for (const p of ['/admin/', '/admin/login']) {
    let code = null;
    try { const r = await get(p); code = r.code; } catch (e) { code = 'ERR'; }
    assert('管理后台入口 ' + p + ' (得到 ' + code + ')', code === 200);
  }
  for (const p of ['/index.html', '/admin.html', '/console', '/console/', '/console.html', '/player']) {
    let code = null;
    try { const r = await get(p); code = r.code; } catch (e) { code = 'ERR'; }
    assert('旧后台路径已隐藏 ' + p + ' (得到 ' + code + ')', code === 404);
  }
  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
