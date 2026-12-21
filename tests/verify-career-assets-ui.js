/**
 * 赛事统计「剩余资产」列 + 选手档案体验 守卫（静态检查，无需服务器）
 *
 * 背景（用户反馈）：
 *   ① 后台「赛事统计 → 选手战绩排行」的「剩余门票 / 剩余月票」永远是「-」——
 *      客户端早已按 u.tickets / u.monthlyTickets 取值，但 /api/rankings 从未下发这两个字段，
 *      且渲染用 `a.tickets || '-'`，导致 0 也被显示成「-」。
 *   ② 「选手管理」点开选手昵称提示「用户不存在」——比赛名单里的 memberId 失效
 *      （账号被删除后重新注册 / 数据迁移，旧 id 已不存在），缺少手机号兜底与自愈。
 *   ③ 战绩排行列多，PC 端出现左右滑动。
 *
 * 本测试用静态断言固化上述修复，防止回归。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch (e) { return ''; } };

let pass = 0, fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
};

const server = read('server/sync-server.js');
const admin = read('js/admin.js');
const css = read('css/admin.css');

// 取某个 handler 的函数体（从 `pathname === '<route>'` 那行到下一个顶层 if）。
// 必须按 handler 作用域断言：曾出现字段写进了 /api/admin/rankings-all、而 /api/rankings 漏掉，
// 整文件 includes 检查会误判通过（用户实际界面仍全靠「-」/0）。
function handlerBody(src, route) {
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex(l => l.includes("pathname === '" + route + "'"));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  if \(method ===/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}
const rankingsBody = handlerBody(server, '/api/rankings');
ok(rankingsBody.length > 0, '可定位 /api/rankings handler 作用域');
ok(!/rankings-all/.test(rankingsBody), '/api/rankings 作用域未误取到 rankings-all');

console.log('=== 1. /api/rankings 下发账号实时资产（剩余门票/月票/冠军卡）===');
ok(/tickets:\s*u\.tickets\s*\|\|\s*0/.test(rankingsBody), '/api/rankings 下发 tickets（剩余门票）');
ok(/monthlyTickets:\s*u\.monthlyTickets\s*\|\|\s*0/.test(rankingsBody), '/api/rankings 下发 monthlyTickets（剩余月票）');
ok(/championCards:\s*u\.championCards\s*\|\|\s*0/.test(rankingsBody), '/api/rankings 下发 championCards（剩余冠军卡）');

console.log('=== 2. 选手档案：memberId 失效时按手机号兜底（管理员）+ 名单自愈 ===');
ok(/adminMe\s*&&\s*\/\^\\d\{6,20\}\$\/\.test\(memberNoOrId\)/.test(server), '服务端：管理员可用手机号匹配账号');
ok(/String\(u\.phone \|\| ''\)\.trim\(\) === memberNoOrId/.test(server), '服务端：手机号匹配按归一化后比较');
ok(/async function showAdminPlayerProfile\(memberNoOrId, fallbackKeys\)/.test(admin), '前端：档案查询支持兜底键');
ok(/async function openPlayerRosterProfile\(tid, pid\)/.test(admin), '前端：选手管理档案入口支持异步兜底');
ok(/if \(phone\) keys\.push\(phone\)/.test(admin), '前端：名单手机号作为兜底查询键');
ok(/Store\.updatePlayer\(tid, pid, \{ memberId: resolvedId \}\)/.test(admin), '前端：找回后回写正确 memberId（自愈）');
ok(/t\.status !== 'finished'/.test(admin), '前端：已结束比赛不改名单（保护结算快照）');

console.log('=== 3. 「剩余」列显示真实数值（0 不再显示为 -）===');
const NUM_HELPER = "const num = (v) => a.kind === 'anon' ? '-' : (Number(v) || 0)";
const OLD_TICKETS = "${a.tickets || '-'}";
const OLD_MONTHLY = "${a.monthly || '-'}";
ok(admin.includes(NUM_HELPER), '行渲染使用 num() 统一口径');
ok(!admin.includes(OLD_TICKETS) && !admin.includes(OLD_MONTHLY), '剩余门票/月票列不再用 `|| "-"` 吞掉 0');
ok(/srv\.forEach\(u => \{\s*\n\s*put\('srv:' \+ u\.id, mk\('srv:' \+ u\.id, \{[\s\S]{0,200}tickets: u\.tickets \|\| 0, monthly: u\.monthlyTickets \|\| 0/.test(admin),
  '线上账号行映射 tickets / monthly');

console.log('=== 4. 战绩排行表：表头单行 + 固定列宽自适应 ===');
ok(/#careerTable \{ table-layout: fixed; width: 100%; min-width: 1080px; \}/.test(css), '固定布局 + min-width 1080px（桌面宽度铺满无滚动，更窄由容器滚动兜底）');
ok(/#careerTable th \{ white-space: nowrap;/.test(css), '表头一律单行不折行');
ok(/#careerTable th:nth-child\(3\)[^}]*width: 12\.5%/.test(css), '昵称/手机号列 12.5%');
ok(/#careerTable th:nth-child\(2\)[^}]*width: 8%/.test(css), '编号列 8%（保证 #00000001 单行）');
ok(/#careerTable th:nth-child\(n\+4\):nth-child\(-n\+10\)[^}]*width: 4\.85%/.test(css), '7 个短数字列 4.85%');
ok(/#careerTable th:nth-child\(n\+11\):nth-child\(-n\+16\)[^}]*width: 5\.8%/.test(css), '6 个长表头列（奖励/剩余）5.8%');
ok(!admin.includes('th-l2') && !css.includes('th-l2'), '两行表头样式（.th-l2）已彻底移除');
ok(/<th class="t-num">剩余门票<\/th>/.test(admin) && /<th class="t-num">剩余冠军卡<\/th>/.test(admin), '「剩余门票 / 剩余冠军卡」为单行完整表头');
ok(/<th class="t-num">\$\{colPfx\}冠军<\/th>/.test(admin), '保留 ${colPfx}冠军 列（与 colPfx 守卫兼容）');

console.log('=== 5. 选手档案 UI：口径 pill 保留总计/本赛季两分区文案 ===');
ok(/pp-pill-season/.test(admin), '本赛季分区使用金色口径 pill');
ok(/pp-pill-total/.test(admin), '总计分区使用口径 pill');
ok(/class="pp-assets"/.test(admin) && /assetCell\('邀请函'/.test(admin), '资产区与邀请函保留（兼容既有守卫）');
ok(/总参赛/.test(admin) && /赛季参赛/.test(admin), '保留「总参赛 / 赛季参赛」两行文案');

console.log('');
console.log('结果: ' + pass + ' 通过, ' + fail + ' 失败');
if (fail > 0) process.exit(1);
console.log('赛事统计剩余资产 + 选手档案体验 ✅');
