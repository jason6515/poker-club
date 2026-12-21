// 更换邮箱两步验证静态守卫（无需服务器）：
//   ① 服务端必须强制「先验证当前邮箱 → 签发一次性票据 → 换绑时校验票据」，不得允许无票据换绑
//   ② 三个客户端（web 选手端 / web 管理后台 / 微信小程序）都必须走两步，且换绑请求必须携带票据
//   ③ 不得残留旧的一步式换绑入口（sendBindOrUnbindCode 等）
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

const srv = read('server/sync-server.js');
const player = read('js/player.js');
const admin = read('js/admin.js');
const mine = read('wechat-poker/pages/mine/mine.js');
const mineWxml = read('wechat-poker/pages/mine/mine.wxml');

console.log('\n== 服务端：两步强制与票据机制 ==');
must(srv, /'bind-old': \{ title: '更换邮箱身份验证码'/, '新增「更换邮箱身份验证码」用途');
must(srv, /'admin-bind-old'/, '新增管理员身份验证用途');
must(srv, /function issueEmailChangeTicket/, '票据签发函数');
must(srv, /function verifyEmailChangeTicket/, '票据校验函数');
must(srv, /function consumeEmailChangeTicket/, '票据一次性消费函数');
// 票据已通用化：IDENTITY_TICKET_TTL 为唯一来源，EMAIL_CHANGE_TTL 作为兼容别名保持 10 分钟
must(srv, /const IDENTITY_TICKET_TTL = 10 \* 60 \* 1000;/, '票据 10 分钟有效期');
 must(srv, /const EMAIL_CHANGE_TTL = IDENTITY_TICKET_TTL;/, '旧别名 EMAIL_CHANGE_TTL 指向同一有效期');
must(srv, /pathname === '\/api\/me\/verify-current-email'/, '选手端身份验证端点');
must(srv, /pathname === '\/api\/admin\/verify-current-email'/, '管理员身份验证端点');
must(srv, /if \(purpose === 'bind-old'\)[\s\S]{0,400}?me\.email\.toLowerCase\(\) !== email/, 'bind-old 验证码只能发往当前已绑定邮箱');
must(srv, /const replacing = !!me\.email;[\s\S]{0,300}?verifyEmailChangeTicket\(body\.changeTicket, 'user', me\.id, me\.email\)/, '选手换绑（已有邮箱）必须持票据');
must(srv, /verifyEmailChangeTicket\(body\.changeTicket, 'admin', target\.id, oldEmail\)/, '管理员换绑（已有邮箱）必须持票据');
must(srv, /consumed|consumeEmailChangeTicket\(body\.changeTicket\)/, '票据使用后即消费（一次性）');
must(srv, /notifyEmailSecurityChange/, '原邮箱收到变更安全通知');
must(srv, /if \(code\) \{[\s\S]{0,300}?verifyEmailCode\(email, code, 'unbind'\)/, '解绑仍支持「验证码」方式（兼容旧链路）');
must(srv, /verifyEmailChangeTicket\(body\.changeTicket, 'user', me\.id, me\.email\)/, '解绑支持「身份票据」方式');
mustNot(srv, /'bind-old', 'admin-bind', 'admin-unbind'\]/, '验证码用途白名单未漏 bind-old（否则发码被拒）');

console.log('\n== web 选手端（player.js）==');
must(player, /function verifyCurrentEmail/, '存在第一步验证函数');
// 换邮箱的身份验证已与「更换手机号」统一到通用端点：target=email，via 可为 email（当前邮箱）或 phone（已绑定手机号）
must(player, /'\/api\/me\/verify-identity'/, '第一步调用统一身份验证端点（verify-identity）');
must(player, /target: 'email', via/, '换邮箱身份验证声明 target=email + via 渠道');
must(player, /purpose: 'bind-old'/, '邮箱渠道发码用途为 bind-old');
must(player, /purpose: 'verify-for-email'/, '手机渠道发码用途为 verify-for-email');
must(player, /be_via_box/, '存在「当前邮箱 / 已绑定手机号」胶囊二选一容器');
must(player, /class="via-chip/, '验证方式用胶囊（chip）控件，与小程序交互一致（不再用下拉）');
must(player, /setEmailVia\('phone'\)/, '胶囊点击切换验证渠道');
mustNot(player, /<select[^>]*id="be_via"/, '旧的「验证方式」下拉已移除');
must(player, /emailIdentityVia === 'phone' \? '已绑定手机号' : '当前邮箱'/, '第二步回显实际使用的验证渠道');
must(player, /changeTicket: emailChangeTicket/, '换绑携带一次性票据');
must(player, /账号安全，更换邮箱需先验证/, '向导文案说明两步流程');
must(player, /function renderEmailChangeStep2/, '存在第二步渲染函数');
mustNot(player, /function sendBindOrUnbindCode/, '旧的「一步式换绑/解绑」入口已移除');
mustNot(player, /be_bind_btn/, '旧的换绑按钮标记已移除');
ok(/showBindEmailModal,\s*\n\s*sendBindEmailCode,\s*\n\s*doBindEmail,\s*\n\s*sendCurrentEmailCode,\s*\n\s*setEmailVia,\s*\n\s*sendEmailIdentityCode,\s*\n\s*verifyCurrentEmail,\s*\n\s*sendNewEmailCode,\s*\n\s*doChangeEmail,\s*\n\s*doUnbindEmail,/.test(player), '新函数已导出到 PlayerApp（内联 onclick 可调用）');

console.log('\n== web 管理后台（admin.js）==');
must(admin, /purpose: 'admin-bind-old'/, '管理员第一步（邮箱渠道）发码用途为 admin-bind-old');
must(admin, /purpose: 'admin-verify-for-email'/, '管理员第一步（手机号渠道）发码用途为 admin-verify-for-email');
must(admin, /'\/api\/admin\/verify-identity'/, '管理员第一步调用统一身份验证端点（verify-identity）');
must(admin, /target: 'email', via/, '管理员换邮箱身份验证声明 target=email + via 渠道');
must(admin, /aea_via_box/, '管理员端存在「当前邮箱 / 已绑定手机号」胶囊二选一');
must(admin, /function adminEmailSetVia/, '管理员端可切换验证渠道');
must(admin, /async function showBindAdminEmailModal\(username, emailArg, emailVerifiedArg, phoneArg\)/, '管理员换邮箱弹层按 username 自行取权威资料（不依赖调用方传参）');
must(admin, /adminApi\('\/api\/admin\/list'\)[\s\S]{0,240}?rec\.email[\s\S]{0,80}?rec\.phone/, '弹层内部从管理员列表补齐邮箱与手机号');
must(admin, /showBindAdminEmailModal\(me\.username, me\.email \|\| '', !!me\.emailVerified, me\.phone \|\| ''\)/, '侧边栏入口显式传入手机号（曾漏传导致手机号渠道不出现）');
// 所有调用点都必须带上手机号，避免新增入口再漏（两处入口各占一行，便于逐行校验）
(function () {
  const callLines = admin.split('\n').filter(l => /showBindAdminEmailModal\(/.test(l) && !/async function/.test(l));
  ok(callLines.length >= 2, '存在 ≥2 个管理员换邮箱入口（列表行菜单 + 侧边栏）');
  ok(callLines.every(l => /phone/i.test(l)), '每个入口都传入了手机号参数', callLines.map(l => l.trim().slice(0, 90)));
})();
must(admin, /function adminPhoneSetVia/, '管理员换手机号同样可切换验证渠道');
must(admin, /ap_via_box/, '管理员换手机号使用同一套胶囊控件（不再用 radio）');
mustNot(admin, /type="radio" name="ap_via"/, '管理员换手机号的 radio 已移除');
mustNot(admin, /'\/api\/admin\/verify-current-email'/, '不再依赖旧的 verify-current-email 端点');
must(admin, /function renderAdminEmailStep2/, '管理员第二步渲染函数');
must(admin, /更换邮箱（2\/2）/, '管理后台两步向导文案');
must(admin, /if \(adminEmailChangeTicket\) payload\.changeTicket/, '管理员换绑/解绑携带票据');
must(admin, /code-row/, '管理端弹层使用共用验证码行样式（common.css）');

console.log('\n== 微信小程序（mine）==');
must(mine, /purpose: 'bind-old'/, '小程序邮箱渠道发码用途为 bind-old');
must(mine, /purpose: 'verify-for-email'/, '小程序手机渠道发码用途为 verify-for-email');
must(mine, /'\/api\/me\/verify-identity'/, '小程序第一步调用统一身份验证端点');
must(mine, /target: 'email', via/, '小程序换邮箱身份验证声明 target=email + via 渠道');
must(mine, /setEmailVia/, '小程序存在「当前邮箱 / 已绑定手机号」切换');
must(mine, /emailVia: 'email'/, '小程序打开弹层时默认渠道为当前邮箱');
must(mine, /changeTicket: emailTicket/, '小程序换绑携带票据');
must(mine, /emailStep: 2, emailTicket: res\.changeTicket/, '第一步通过后进入第二步并暂存票据');
mustNot(mine, /emailInput: this\.data\.user\.email \|\| ''/, '不再把当前邮箱预填为新邮箱（避免误换绑）');
must(mineWxml, /更换邮箱 1\/2 · 身份验证/, '小程序弹层标题按步显示（1/2 身份验证）');
must(mineWxml, /更换邮箱 2\/2 · 新邮箱/, '小程序弹层标题按步显示（2/2 新邮箱）');
must(mineWxml, /wx:elif="\{\{emailStep===1\}\}"/, '小程序第二步分支存在');
must(mineWxml, /bindtap="verifyIdentity"/, '小程序第一步有「验证身份」按钮');
must(mineWxml, /bindtap="doChangeEmail"/, '小程序第二步有「确认更换」按钮');
must(mineWxml, /data-via="phone"/, '小程序提供「已绑定手机号」验证渠道');

console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
