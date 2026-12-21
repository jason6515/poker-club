/**
 * 守卫：短信（手机验证码）框架 + 手机/邮箱互补验证
 * ---------------------------------------------------------------
 * 覆盖（全部静态断言，无需服务器）：
 *  1) 服务端短信框架：配置项、驱动（mock / webhook / 预留）、验证码存储与限频、发送
 *  2) 与邮箱完全对称的手机验证码链路：注册 / 快速登录 / 重置密码 / 绑定 / 换绑 / 解绑
 *  3) 换绑必须两次验证（一次性票据），且「手机号 ↔ 邮箱」互补
 *  4) 安全底线：不允许把手机号与邮箱同时清空
 *  5) 管理后台：短信服务配置卡 + 两步换手机号 UI
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
const admin = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');

let pass = 0, fail = 0; const fails = [];
const ok = (c, label, extra) => {
  if (c) { pass++; console.log('  \u2713 ' + label); }
  else { fail++; fails.push(label); console.log('  \u2717 ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
};
function fnBody(src, name) {
  const re = new RegExp('(?:^|\\n)(?:async )?function ' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return '';
  const tail = src.slice(m.index);
  const end = tail.search(/\n\}/);
  return end < 0 ? tail : tail.slice(0, end + 2);
}
// 取某个 handler 作用域（从 route 到下一个顶层 if）
function handlerBody(route, next) {
  const i = server.indexOf("pathname === '" + route + "'");
  if (i < 0) return '';
  const j = server.indexOf("if (method === 'POST' && pathname === '" + next + "'", i);
  return server.slice(i, j > 0 ? j : i + 4000);
}

console.log('\n[1] 服务端短信框架：配置 + 驱动');
ok(/const SMS_PROVIDER_TEMPLATES = \[/.test(server) && /key: 'mock'/, '服务商模板数组（mock 打头）');
['yunpian', 'sms253', 'submail', 'luosimao'].forEach(k => ok(new RegExp("key: '" + k + "', label:").test(server), '国内 HTTP 直连服务商模板：' + k));
['aliyun', 'tencent', 'huawei', 'twilio'].forEach(k => ok(new RegExp("key: '" + k + "', label:").test(server), 'SDK 预留服务商模板：' + k));
ok((server.match(/sdk: true/g) || []).length >= 4, 'SDK 服务商标记 sdk:true（接入 SDK 前不可用）');
const sc = fnBody(server, 'smsConfig');
ok(!!sc, '存在 smsConfig()');
ok(/function smsConfig\(\)/.test(server) && /enabled:/.test(sc) && /provider:/.test(sc), 'smsConfig 返回 enabled / provider / p（服务商字段包）');
ok(/key: 'webhookUrl'/.test(server) && /key: 'webhookSecret'/.test(server) && /key: 'webhookHeaders'/.test(server), 'webhook 模板含 地址 / 密钥 / 附加请求头 字段');
ok(/signName/.test(sc) && /templateCode/.test(sc), '配置含签名与模板编号（对接阿里云/腾讯云预留）');
ok(/codeLen/.test(sc) && /ttlSec/.test(sc) && /resendSec/.test(sc), '配置含验证码位数 / 有效期 / 重发间隔');
const ready = fnBody(server, 'isSmsReady');
ok(!!ready && /t\.key === 'mock'\) return true/.test(ready), 'mock 视为就绪（可联调）');
ok(ready.includes("t.key === 'webhook'") && ready.includes('c.p.webhookUrl'), 'webhook 必须填了 http(s) 地址才算就绪');
const send = fnBody(server, 'sendSms');
ok(!!send, '存在 sendSms()');
ok(/SMS·mock/.test(send) && /smsOutbox\.unshift/.test(send), 'mock 驱动：不真实发送、记录模拟发件箱');
const breq = fnBody(server, 'buildSmsRequest');
ok(send.includes('buildSmsRequest') && breq.includes('X-Sign') && breq.includes("createHmac('sha256', String(p.webhookSecret))"), 'webhook 驱动：buildSmsRequest POST JSON + X-Sign HMAC-SHA256');
ok(/AbortController/.test(send) && /15000/.test(send), 'webhook 调用有 15 秒超时保护');
ok(/尚未接入/.test(send), '未接入的服务商给出明确提示（预留扩展点）');

console.log('\n[2] 手机验证码链路（与邮箱对称）');
ok(/const phoneCodes = new Map\(\)/.test(server), '独立的内存验证码存储 phoneCodes');
const issue = fnBody(server, 'issuePhoneCode');
ok(!!issue && /resendSec/.test(issue) && /phoneCodes\.set/.test(issue), '签发：重发限频 + 落库');
ok(/if \(!r\.ok\) return \{ ok: false/.test(issue), '发送失败不占用重发间隔（顺序正确）');
const vp = fnBody(server, 'verifyPhoneCode');
ok(!!vp && /已过期/.test(vp) && /用途不匹配/.test(vp) && /验证码错误/.test(vp), '校验：过期 / 用途 / 错误 三重判定');
ok(/function consumePhoneCode/.test(server), '验证码用后即弃');
ok(/const PHONE_CODE_PURPOSE/.test(server), '用途文案表与邮箱一一对应');
['register', 'reset', 'login', 'bind', 'unbind', 'bind-old', 'verify-for-email', 'admin-bind', 'admin-unbind', 'admin-bind-old']
  .forEach(k => ok(new RegExp("\\b'?" + k + "'?\\s*:").test(server), '短信用途包含 ' + k));
ok(/'verify-for-phone'\s*:/.test(server), '邮件侧新增对称用途 verify-for-phone');
ok(/'admin-verify-for-phone'\s*:/.test(server), '邮件侧新增管理员对称用途 admin-verify-for-phone');
ok(/'super-privilege'\s*:\s*\{\s*title:\s*'超管身份验证码'/.test(server), '邮件侧登记 super-privilege（超管身份验证，避免落到注册文案）');
ok(/'admin-verify-for-email':/.test(server), '短信侧新增管理员对称用途 admin-verify-for-email');

console.log('\n[3] 接口齐备（手机验证码版）');
['/api/phone/send-code', '/api/phone/peek-code', '/api/register-by-phone', '/api/login-phone-code',
  '/api/reset-password-by-phone', '/api/me/verify-identity', '/api/me/bind-phone', '/api/me/unbind-phone',
  '/api/admin/verify-identity', '/api/admin/sms-config', '/api/admin/sms-test'].forEach(r => {
    ok(server.indexOf("pathname === '" + r + "'") >= 0, '存在接口 ' + r);
  });
ok(/if \(purpose === 'register' && findUserByPhone\(phone\)\)/.test(server), '注册用途校验手机号未被占用');
ok(/if \(purpose === 'reset' && !findUserByPhone\(phone\)\)/.test(server), '重置密码用途校验手机号已注册');
ok(/if \(purpose === 'login' && !findUserByPhone\(phone\)\)/.test(server), '登录用途校验手机号已注册');
ok(/const smsReady = isSmsReady\(\);/.test(server) && /if \(smsReady\) \{[\s\S]{0,200}verifyPhoneCode\(phone, body\.phoneCode, 'register'\)/.test(server), '注册：短信未就绪时自动放宽（与邮箱一致）');
ok(/phoneVerified = true;/.test(server) && /phoneVerified,\s*\/\/ 短信就绪且验码成功/.test(server), '注册成功后标记手机号已验证');

console.log('\n[4] 换绑两次验证 + 手机/邮箱互补');
ok(/const changeTickets = new Map\(\)/.test(server), '通用一次性票据 changeTickets（field = email | phone）');
const ict = fnBody(server, 'issueChangeTicket');
ok(/field/.test(ict) && /via/.test(ict) && /expires: now \+ IDENTITY_TICKET_TTL/.test(ict), '票据记录 目标字段 / 验证渠道 / 有效期');
const vct = fnBody(server, 'verifyChangeTicket');
ok(/kind !== kind|rec\.kind !== kind/.test(vct) && /rec\.field !== field/.test(vct) && /rec\.expires < Date.now\(\)/.test(vct),
  '票据校验：主体 / 目标字段 / 过期');
ok(/function issueEmailChangeTicket\(kind, ownerId, email\) \{ return issueChangeTicket/.test(server), '旧邮箱票据接口保留为通用票据的兼容包装');
const vb = handlerBody("/api/me/bind-phone", '/api/me/unbind-phone');
ok(/const replacing = !!me\.phone/.test(vb), '换手机号识别「换绑」场景');
ok(/verifyChangeTicket\(body\.changeTicket, 'user', me\.id, 'phone', me\.phone\)/.test(vb), '换手机号必须持一次性票据（两次验证）');
ok(/consumeChangeTicket\(body\.changeTicket\)/.test(vb), '票据用后即弃');
const vu = handlerBody('/api/me/unbind-phone', '/api/update-email-settings');
ok(/没有任何验证方式，请先绑定邮箱再解绑/.test(vu), '解绑手机号前必须已有邮箱（不允许两者同时为空）');
const vi = handlerBody('/api/me/verify-identity', '/api/me/bind-phone');
ok(/body\.via === 'phone'/.test(vi) && /回退|boundOf|other/.test(vi), '第一步支持指定渠道并在未绑定时自动回退（互补）');
ok(/'verify-for-email'/.test(vi) && /'verify-for-phone'/.test(vi), '互补用途：手机↔邮箱双向');
ok(/issueChangeTicket\('user', me\.id, target, cur, via\)/.test(vi), '票据绑定「更换目标」+「当前值」+「验证渠道」');
const ab = handlerBody('/api/admin/bind-phone', '/api/admin/bind-email');
ok(/isSmsReady\(\)/.test(ab) && /verifyPhoneCode/.test(ab), '管理员绑定手机号：短信就绪时强制验证码');
ok(/verifyChangeTicket\(body\.changeTicket, 'admin', target\.id, 'phone', target\.phone\)/.test(ab), '管理员换手机号同样要求两次验证');
ok(/maskPhone\(/.test(ab), '管理员操作日志只记录掩码手机号');
ok(/notifyPhoneSecurityChange\(/.test(server) && /notifySecurityByEmail\(/.test(server), '换绑/解绑后向原手机号与邮箱发安全提醒');

console.log('\n[5] 管理后台 UI');
ok(/id="smsSection"/.test(admin), '系统设置出现「短信验证码服务」卡片');
ok(/id="smsPanel"/.test(admin) && /function loadSmsPanel/.test(admin), '存在配置面板与加载函数');
ok(/onclick="saveSmsConfig\(\)"/.test(admin) && /onclick="sendSmsTest\((false|true)\)"/.test(admin), '提供「保存」与「发送测试 / dryRun 预览」');
ok(/function onSmsProviderChange/.test(admin), '服务商切换时动态显示 Webhook 配置项');
ok(/模拟发件箱/.test(admin), '模拟模式下回显最近发出的验证码（便于联调）');
ok(/function renderAdminPhoneModal/.test(admin) && /function adminPhoneVerifyIdentity/.test(admin), '两步换手机号弹层与身份验证函数');
ok(/function submitAdminPhone/.test(admin) && /changeTicket: c\.ticket/.test(admin), '保存时携带一次性票据');
ok(/id="ap_via_box"[\s\S]{0,400}?data-via="phone"[\s\S]{0,400}?data-via="email"/.test(admin), '第一步提供「当前手机号 / 已绑定邮箱」两种验证渠道（胶囊点选，与更换邮箱一致）');
ok(/function showBindAdminPhoneModal/.test(admin), '管理列表的「绑定/改绑手机号」入口保留');
ok(/api\/phone\/send-code/.test(admin) && /api\/admin\/verify-identity/.test(admin), 'UI 调用新的手机验证码与身份验证接口');
ok(!/submitBindAdminPhone/.test(admin), '旧的一栏式绑定逻辑已移除（避免绕过两次验证）');
ok(/smsReady/.test(admin), 'UI 依据 smsReady 决定是否要求验证码');

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
if (fail) { console.log('失败项:'); fails.forEach(f => console.log('  - ' + f)); process.exit(1); }
