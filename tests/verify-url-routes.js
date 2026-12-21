/**
 * 全站 URL 路由守卫（静态）
 * ================================================
 * 固化「每个页面一个独立 URL」这一结构，防止后续改动把路由改回「单页 hash / 停在根路径」。
 *
 * 约定（与 docs/产品文档.md §2 一致）：
 *   域名根路径 `/`                  → 选手端；未登录 → /user/login，已登录 → /<账号>/game
 *   /user/login|register|forgot|qrlogin  → 选手端认证页
 *   /<账号>/game|shows|showcase|historys|mine|rank → 选手端账号域独立页面
 *   /admin（登录页 /admin/login）   → 管理后台
 *   /index.html、/admin.html、/console*、/player → 一律不可达
 *
 * 断言分两层：
 *   A. 服务端路由表（server/sync-server.js 的 serveStatic）
 *   B. 前端 SPA 路由（js/player.js 的 parseRoutePath / enterApp / popstate + js/admin.js 的 /admin 归一）
 *
 * 纯静态检查（不启动服务），秒级完成；run-all.sh 亦会调度。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + String(detail).slice(0, 300) : '')); }
}

const server = read('server/sync-server.js');
const player = read('js/player.js');
const admin = read('js/admin.js');

console.log('[A] 服务端路由表（serveStatic）');
ok('后台入口常量为固定 /admin（无随机深路径）',
  /const ADMIN_PATH = '\/admin';/.test(server) && !/ADMIN_ENTRY_PATH|console-xxxxxxxx/.test(server));
ok('后台入口 /admin 归一为 /admin/（相对资源路径才正确）',
  /p === ADMIN_P\)\s*\{[^}]*302[^}]*ADMIN_P \+ '\/'/.test(server));
ok('/admin 与 /admin/* → index.html（后台 SPA）',
  /p === ADMIN_P \+ '\/' \|\| p\.indexOf\(ADMIN_P \+ '\/'\) === 0\) p = '\/index\.html';/.test(server));
ok('域名根路径 → player.html',
  /if \(p === '\/' \|\| p === ''\) p = '\/player\.html';/.test(server));
ok('/user/(login|register|forgot|qrlogin) → player.html',
  /\\\/user\\\/\(login\|register\|forgot\|qrlogin\)/.test(server));
ok('/<账号>/(game|shows|showcase|historys|mine|rank|profile) → player.html',
  /\(game\|shows\|showcase\|historys\|mine\|rank\|profile\)/.test(server));
ok('旧 / 易猜路径一律 404（含 /index.html、/admin.html、/console*、/player）',
  /'\/index\.html'[^\]]*'\/admin\.html'[^\]]*'\/player'\]/.test(server) && /\/\^\\\/console-/.test(server));
ok('二维码：注册 / 扫码登录走独立页面 URL',
  server.includes('/user/register') && server.includes('/user/qrlogin?login='));

console.log('\n[B] 前端 SPA 路由（js/player.js）');
ok('tab ↔ URL 段双向映射齐备',
  /const TAB_PATH = \{[^}]*events: 'game'[^}]*history: 'historys'[^}]*ranking: 'rank'[^}]*mine: 'mine'/.test(player)
  && /const PATH_TAB = \{[^}]*game: 'events'[^}]*shows: 'events'[^}]*historys: 'history'[^}]*rank: 'ranking'[^}]*mine: 'mine'/.test(player));
ok('parseRoutePath 识别 认证页 / 账号域页 / 根路径',
  /function parseRoutePath\(pathname\)/.test(player)
  && /kind: 'auth', auth:/.test(player)
  && /kind: 'account', account:/.test(player)
  && /kind: 'root'/.test(player));
ok('账号段做 URL 编码（特殊字符账号名不破坏路径）',
  /function accountSeg\(\)[\s\S]{0,180}encodeURIComponent/.test(player));
ok('切换 tab 用 pushState 同步 /<账号>/<tab>（可前进后退）',
  /function navToApp\(tab\)[\s\S]{0,260}history\.pushState/.test(player));
ok('浏览器前进 / 后退同步视图（popstate）',
  /function onPopState\(\)/.test(player) && /addEventListener\('popstate', onPopState\)/.test(player));
ok('未登录 → 账号域页带 ?next= 跳登录页',
  /function routeToLoginIfNeeded\(route\)[\s\S]{0,400}\/user\/login\?next=' \+ encodeURIComponent\(next\)/.test(player));
ok('未登录 → 根路径 / 未知路径规范到 /user/login（不滞留在 /）',
  /route\.kind === 'root' \|\| route\.kind === 'unknown'[\s\S]{0,180}'\/user\/login'/.test(player));
ok('登录成功按 ?next= 落对应 tab（resolveNextTab 全覆盖）',
  /function resolveNextTab\(\)/.test(player)
  && (player.match(/enterApp\(resolveNextTab\(\), true\)/g) || []).length >= 4);
ok('认证页之间切换同步 /user/<seg>',
  /function goAuth\(name\)[\s\S]{0,320}'\/user\/' \+ seg/.test(player));

console.log('\n[C] 管理后台（js/admin.js）');
ok('后台登录成功把 /admin/login 归一为 /admin/（刷新不再回到登录子路径）',
  admin.includes("location.pathname.indexOf('/admin/login') === 0") && /history\.replaceState\(\{\}, '', '\/admin\/'\)/.test(admin));
ok('后台版本探测改用当前页地址（写死 /index.html 会 404）',
  admin.includes('location.origin + location.pathname'));

console.log('\n[D] 页面内不得写死旧入口');
ok('player.html 不引用 /index.html',
  !/\/index\.html/.test(read('player.html')));
ok('admin.js 展示的选手端地址为域名根路径（不再 /player.html）',
  !/\/player\.html/.test(admin) && admin.includes("base + '/'"));

console.log(`\n===== URL 路由守卫：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
