// 操作日志归属语义 + 充值/兑换与流水账单关联 静态守卫（无需服务器）
//  ① 选手自助操作（改账号名 / 换绑手机邮箱 / 充值 / 兑换）必须记成「用户本人」，不得再被 role 兜底写成「管理员」
//  ② 每个自助路由的日志必须传「用户对象」而非 null（null 会被跳过或写成系统/管理员）
//  ③ 充值到账 / 兑换必须把订单号、渠道、操作人写进流水，供流水 ↔ 订单 ↔ 日志互查
//  ④ 更换邮箱的身份验证必须支持「当前邮箱 / 已绑定手机号」二选一，与更换手机号对齐
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name); }
}
function must(src, re, name) { ok(re.test(src), name); }
function mustNot(src, re, name) { ok(!re.test(src), name); }

// 按 handler 作用域切片：从 `pathname === '<route>'` 到下一个顶层 `if (method ===`
// 铁律：断言「某接口做了 X」必须切作用域，禁止整文件 includes —— 同名字段出现在别的 handler 会喂出假绿
function handlerBody(srv, route) {
  const key = "pathname === '" + route + "'";
  const start = srv.indexOf(key);
  if (start < 0) return '';
  const next = srv.indexOf('if (method ===', start + key.length);
  return srv.slice(start, next < 0 ? srv.length : next);
}

const srv = read('server/sync-server.js');
const admin = read('js/admin.js');
const css = read('css/admin.css');
const cssCommon = read('css/common.css');
const player = read('js/player.js');
const mine = read('wechat-poker/pages/mine/mine.js');
const mineWxml = read('wechat-poker/pages/mine/mine.wxml');

console.log('\n== 服务端：操作人归属判定 ==');
must(srv, /function isUserOperator\(op\)/, '存在 isUserOperator（区分选手本人 / 管理员）');
must(srv, /if \(users\.includes\(op\)\) return true;/, '在 users 数组内即判定为选手本人');
must(srv, /operatorType: userOp \? 'user' : 'admin'/, '日志写入 operatorType 审计字段');
must(srv, /role: userOp \? 'user' : \(operator\.role \|\| 'admin'\)/, '选手操作 role 记 user，不再兜底成 admin');
must(srv, /isSuperAdmin: userOp \? false : !!operator\.isSuperAdmin/, '选手操作绝不带超管标记');
must(srv, /channel: userOp \? playerChannelOf\(meta\.ua\) : meta\.channel/, '选手操作来源标记为选手端（Web/移动端/小程序）');
must(srv, /function playerChannelOf\(ua\)/, '存在 playerChannelOf（按 UA 区分选手端）');
must(srv, /MicroMessenger[\s\S]{0,80}选手端\(小程序\)/, 'UA 含 MicroMessenger → 选手端(小程序)');
must(srv, /operatorType: 'auth'/, '认证事件单列 operatorType=auth');

console.log('\n== 服务端：历史日志启动时归一化（旧版无 operatorType）==');
must(srv, /function normalizeOperationLogOwners/, '存在历史日志归属归一化（启动时执行）');
const nrm = srv.slice(srv.indexOf('function normalizeOperationLogOwners'), srv.indexOf('function normalizeOperationLogOwners') + 900);
must(nrm, /if \(!l \|\| l\.operatorType\) continue;/, '已有显式标记的记录不覆盖');
must(nrm, /if \(!l\.adminId \|\| !userIds\.has\(l\.adminId\)\) continue;/, '仅 adminId 命中注册用户才判为用户本人（管理员/认证事件不动）');
must(nrm, /l\.operatorType = 'user';/, '归一化写入 operatorType=user');
must(nrm, /l\.role = 'user';/, '归一化写入 role=user');
must(nrm, /l\.isSuperAdmin = false;/, '归一化清除超管标记');
must(nrm, /l\.channel = playerChannelOf\(l\.ua \|\| ''\);/, '归一化按 UA 修正来源渠道');
must(nrm, /saveJSON\(OPERATION_LOG_FILE, operationLogs\);/, '归一化结果持久化落盘');

console.log('\n== 服务端：自助路由必须记成用户本人（禁止 null 操作人）==');
const selfRoutes = [
  ['/api/me/rename-username', /logOperation\(me, 'rename_username'/, '修改账号名'],
  ['/api/me/bind-email', /logOperation\(me, 'bind_email'/, '绑定/更换邮箱'],
  ['/api/me/unbind-email', /logOperation\(me, 'unbind_email'/, '解绑邮箱'],
  ['/api/me/bind-phone', /logOperation\(me, 'bind_phone'/, '绑定/更换手机号'],
  ['/api/me/unbind-phone', /logOperation\(me, 'unbind_phone'/, '解绑手机号'],
  ['/api/exchange-ticket', /logOperation\(user, 'exchange_ticket'/, '余额自助兑换'],
  ['/api/recharge/create', /logOperation\(me, 'recharge_create'/, '发起充值'],
];
for (const [route, re, label] of selfRoutes) {
  const body = handlerBody(srv, route);
  ok(body.length > 0, '定位到 handler：' + route);
  must(body, re, label + ' → 日志操作人为用户本人');
  mustNot(body, /logOperation\(\s*null/, label + ' → 不得以 null 作操作人');
}

console.log('\n== 服务端：充值/兑换与流水账单关联 ==');
must(srv, /function rechargeCredit\(order, adminMe\)/, '存在统一到账函数 rechargeCredit');
must(srv, /operator: adminMe \? \(adminMe\.username \+ '（管理员确认）'\) : '用户自助'/, '流水操作人区分「用户自助 / 管理员确认」');
must(srv, /orderId: order\.id, channel: order\.channel \|\| ''/, '充值流水写入订单号与渠道');
must(srv, /logOperation\(adminMe \|\| user, 'recharge_paid'/, '到账日志操作人随确认方变化（用户自助 / 管理员）');
must(srv, /meta: \{ orderId: order\.id, channel: order\.channel/, '到账日志 meta 关联订单号/渠道');
must(srv, /confirmedBy: adminMe \? \(adminMe\.username \+ '（管理员）'\) : '用户自助'/, '到账日志标注实际确认人');
must(handlerBody(srv, '/api/exchange-ticket'), /meta: \{ count: result\.count, cost: result\.cost/, '兑换日志 meta 关联数量/金额');
must(srv, /operator: tx\.operator \|\| flowOperator/, '通用流水写入 operator 字段');
must(srv, /orderId: tx\.orderId \|\| null,\s*\/\/ 关联单据号/, '通用流水写入 orderId 字段');
must(srv, /channel: tx\.channel \|\| null,/, '通用流水写入 channel 字段');
must(srv, /addUserTransaction\(user, \{ type: 'ticket_exchange'[\s\S]{0,220}?operator: '用户自助'/, '兑换流水操作人 = 用户自助');

console.log('\n== 服务端：更换邮箱支持手机验证码（与更换手机号对齐）==');
must(srv, /'verify-for-email': \{ title: '身份验证码'/, '手机验证码用途含 verify-for-email（验证手机号以更换邮箱）');
must(srv, /'verify-for-phone': \{ title: '身份验证码', action: '验证邮箱身份以更换手机号' \}/, '邮箱验证码用途含 verify-for-phone（验证邮箱以更换手机号）');
must(srv, /'admin-verify-for-phone': \{ title: '身份验证码', action: '验证邮箱身份以更换管理员手机号' \}/, '邮箱验证码用途含 admin-verify-for-phone（管理员换手机号用邮箱验证）');
must(srv, /'super-privilege': \{ title: '超管身份验证码'/, '邮箱验证码用途含 super-privilege（超管身份验证，不得落到注册文案）');
must(srv, /PHONE_CODE_PURPOSE[\s\S]{0,900}?verify-for-email/, 'PHONE_CODE_PURPOSE 白名单含 verify-for-email');
const vi = handlerBody(srv, '/api/me/verify-identity');
must(vi, /body\.target === 'phone' \? 'phone' : 'email'/, '统一身份验证端点解析 target');
must(vi, /body\.via === 'phone' \? 'phone' : \(body\.via === 'email' \? 'email' : target\)/, '统一身份验证端点解析 via 渠道');
must(vi, /const purpose = via === target \? 'bind-old' : \(via === 'phone' \? 'verify-for-email' : 'verify-for-phone'\)/, '按 target/via 组合推导验证码用途');
must(vi, /issueChangeTicket\('user', me\.id, target, cur, via\)/, '验证通过签发通用换绑票据（记录 target 与 via）');
must(vi, /尚未绑定\$\{channelLabel\(via\)\}/, '互补渠道未绑定时给出明确拒绝（防越权）');

console.log('\n== 管理后台渲染（admin.js / admin.css）==');
must(admin, /const isUserOp = l\.operatorType === 'user' \|\| l\.role === 'user';/, '列表按 operatorType/role 判定用户操作');
must(admin, /oplog-role user" title="选手本人自助操作（非管理员）">用户</, '列表给用户操作打「用户」标签');
must(admin, /badge-pending" title="选手本人自助操作（非管理员）">用户本人</, '详情弹窗给用户操作标「用户本人」');
must(admin, /操作人（用户本人）/, '详情弹窗字段名区分「操作人（用户本人）」');
must(admin, /'选手端\(小程序\)': '小程序'/, '来源渠道映射含选手端(小程序)');
must(admin, /'选手端\(Web\)': 'Web'/, '来源渠道映射含选手端(Web)');
mustNot(admin, /roleTag[\s\S]{0,120}?超管[\s\S]{0,120}?管理<\/span>';/, '旧的三分支（超管/管理）标签已升级');
must(css, /\.oplog-role\.user\s*\{/, 'CSS 定义 .oplog-role.user');
must(css, /\.oplog-role\.sys\s*\{/, 'CSS 定义 .oplog-role.sys');
// 弹层基础件必须定义在两端都加载的 common.css（曾只写在 player.css → 管理端弹层无样式；
// 且 player.css 中该段注释缺 `/*`，导致 .code-hint 整条规则被浏览器丢弃）
for (const cls of ['.modal-tip', '.field-tip', '.code-row', '.btn-code', '.code-hint']) {
  must(cssCommon, new RegExp(cls.replace('.', '\\.') + '\\s*\\{'), 'common.css 定义 ' + cls + '（两端共用）');
}
// 悬空注释尾检测：逐行跟踪注释状态，只有「不在注释中却遇到 */」才是真缺陷
// （旧启发式「某行以 */ 结尾且该行无 /*」会把所有多行注释的正常收尾误判为缺陷）
function hasDanglingCommentClose(css) {
  const lines = String(css).split('\n');
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let k = 0;
    while (k < line.length) {
      const open = line.indexOf('/*', k);
      const close = line.indexOf('*/', k);
      if (!inComment) {
        // 不在注释里却先遇到 */ —— 游离的注释尾（真缺陷）
        if (close >= 0 && (open < 0 || close < open)) return line.trim() + '（第 ' + (i + 1) + ' 行）';
        if (open < 0) break;
        inComment = true;
        k = open + 2;
      } else {
        if (close < 0) break;
        inComment = false;
        k = close + 2;
      }
    }
  }
  return inComment ? '（文件结束时注释未闭合）' : '';
}
{
  const bad = hasDanglingCommentClose(read('css/player.css'));
  ok(!bad, 'player.css 无悬空注释尾（缺 /* 会吞掉紧随其后的整条规则）' + (bad ? ' → ' + bad : ''));
}
for (const [k, label] of [['recharge_create', '发起充值'], ['recharge_paid', '充值到账'], ['recharge_cancel', '取消充值'], ['exchange_ticket', '兑换门票'], ['bind_phone', '绑定/更换手机号'], ['unbind_phone', '解绑手机号'], ['bind_email', '绑定/更换邮箱'], ['unbind_email', '解绑邮箱'], ['rename_username', '修改账号名'], ['register', '注册账号']]) {
  must(admin, new RegExp(k + ": '[^']+'"), 'OPLOG_ACTION_LABELS 含 ' + k + '（' + label + '）');
}
// 注册与取消充值也必须留痕（此前只有 register-by-phone 别名记了日志，/api/register 与取消订单是盲区）
must(handlerBody(srv, '/api/register'), /logOperation\(r\.user, 'register'/, '/api/register 写入注册审计日志');
must(handlerBody(srv, '/api/recharge/cancel'), /logOperation\(me, 'recharge_cancel'/, '/api/recharge/cancel 写入取消充值审计日志');

console.log('\n== 选手端 UI（web / 小程序）==');
must(player, /purpose: 'verify-for-email'/, 'web 换邮箱可用手机验证码');
must(player, /via-chips/, 'web 换邮箱/换手机号用胶囊选择验证方式（与小程序一致）');
must(player, /function setEmailVia/, 'web 换邮箱可切换验证渠道');
must(player, /function setPhoneVia/, 'web 换手机号可切换验证渠道');
must(player, /id="be_via_box"/, '换邮箱胶囊容器 id 就位');
must(player, /id="bp_via_box"/, '换手机号胶囊容器 id 就位');
must(cssCommon, /\.via-chip\.on\s*\{/, '共用样式定义胶囊选中态');
mustNot(player, /<select[^>]*id="(be|bp)_via"/, '旧的「验证方式」下拉已全部移除');
mustNot(player, /const user = user \|\| \{\};/, 'web 不得残留自引用 TDZ（async 静默 reject 事故锚点）');
mustNot(admin, /type="radio" name="ap_via"/, '管理端换手机号改用胶囊（radio 已移除）');
must(admin, /function adminEmailSetVia/, '管理端换邮箱同样支持双渠道切换');
must(mine, /purpose: 'verify-for-email'/, '小程序换邮箱可用手机验证码');
must(mineWxml, /更换邮箱需先验证身份（可用当前邮箱或已绑定手机号）/, '小程序文案说明二选一');

console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
