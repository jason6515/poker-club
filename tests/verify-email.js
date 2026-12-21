/**
 * 覆盖：SMTP 配置(read/ready) / 注册校验(邮箱+用户名+验证码) / 邮箱验证码发送与校验 /
 *       邮箱登录 / 找回密码(邮箱验证码) / 用户邮箱通知设置 / 报表邮件收件人 / 订阅任务配置
 * 测试模式：通过 jsonTransport（仅构建不真实发送）验证发送链路；peek-code 读取验证码完成注册。
 * 运行：node tests/verify-email.js   （run-all.sh 会先起独立干净服务器）
 */
const BASE = 'http://127.0.0.1:' + (process.env.PORT || 19095);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

let ADMIN_TOKEN = null;
async function adminLogin() {
  let r = await api('/api/admin/status', null, 'GET');
  if (r.data.configured) {
    r = await api('/api/admin/login', { username: 'admin', password: 'admin123' });
  } else {
    r = await api('/api/admin/setup', { username: 'admin', password: 'admin123' });
  }
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败: ' + JSON.stringify(r.data));
}

async function api(path, body, method) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const uni = () => Math.random().toString(36).slice(2, 8);

(async () => {
  console.log('=== 0. 管理员登录 ===');
  await adminLogin();

  console.log('=== 1. 邮件(SMTP)配置读取与测试模式 ===');
  // 先显式关闭邮件配置，保证后续断言不依赖历史状态
  await api('/api/admin/email-config', { enabled: false, jsonTransport: false, host: '', user: '', pass: '' });
  let r = await api('/api/admin/email-config', null, 'GET');
  ok('email-config GET 正常', r.status === 200 && r.data && r.data.config && r.data.config.enabled === false, r.data);
  ok('未配置时 ready=false', r.data.ready === false);
  r = await api('/api/admin/email-config', { enabled: true, jsonTransport: true, host: 'test.local', port: 25, secure: false, user: 't@t.com', pass: 'x', from: 't@t.com' });
  ok('email-config POST 保存(测试模式)', r.status === 200 && r.data.config.enabled === true && r.data.config.jsonTransport === true, r.data);
  r = await api('/api/admin/email-config', null, 'GET');
  ok('测试模式下 ready=true', r.data.ready === true, r.data);
  // 未配置时发送应失败
  await api('/api/admin/email-config', { enabled: false, jsonTransport: false, host: '', user: '', pass: '' });
  r = await api('/api/email/send-code', { email: 'unconfig_' + uni() + '@example.com', purpose: 'register' });
  ok('SMTP 未启用时发送验证码被拒', r.status === 400 && /未配置/.test(r.data.error), r.data);
  // 重新开启测试模式供后续用例
  await api('/api/admin/email-config', { enabled: true, jsonTransport: true, host: 'test.local', port: 25, secure: false, user: 't@t.com', pass: 'x', from: 't@t.com' });

  console.log('=== 2. 注册校验（用户名 / 邮箱 / 验证码） ===');
  const em1 = 'reg_' + uni() + '@example.com';
  r = await api('/api/register', { nickname: '邮件测试', username: 'u_' + uni(), phone: '138' + Math.floor(10000000 + Math.random() * 89999999), password: 'abc123' });
  ok('缺邮箱被拒绝', r.status === 400 && /邮箱/.test(r.data.error), r.data);
  r = await api('/api/register', { nickname: '邮件测试', username: 'u_' + uni(), phone: '138' + Math.floor(10000000 + Math.random() * 89999999), email: 'not-an-email', password: 'abc123' });
  ok('邮箱格式错误被拒绝', r.status === 400 && /邮箱/.test(r.data.error), r.data);
  r = await api('/api/register', { nickname: '邮件测试', username: 'ab', phone: '138' + Math.floor(10000000 + Math.random() * 89999999), email: em1, password: 'abc123' });
  ok('用户名过短被拒绝', r.status === 400 && /用户名|账号名/.test(r.data.error), r.data);
  r = await api('/api/register', { nickname: '邮件测试', username: 'u_' + uni(), phone: '138' + Math.floor(10000000 + Math.random() * 89999999), email: em1, password: 'abc123' });
  ok('缺验证码被拒绝', r.status === 400 && /验证码/.test(r.data.error), r.data);

  console.log('=== 3. 发送邮箱验证码 + 完成注册 ===');
  r = await api('/api/email/send-code', { email: em1, purpose: 'register' });
  ok('发送注册验证码成功', r.status === 200, r.data);
  r = await api('/api/email/peek-code', { email: em1 });
  ok('测试模式可读取验证码', r.status === 200 && /^\d{6}$/.test(String(r.data.code)), r.data);
  const code1 = r.data.code;
  const username1 = 'u_' + uni();
  const phone1 = '137' + Math.floor(10000000 + Math.random() * 89999999);
  r = await api('/api/register', { nickname: '邮件用户1', username: username1, phone: phone1, email: em1, code: code1, password: 'abc123' });
  ok('带验证码注册成功', r.status === 200 && r.data.token, r.data);
  const tokenU = r.data.token;
  const userU = r.data.user;
  ok('注册后邮箱已验证', userU.emailVerified === true);
  ok('注册后写入 emailNotify 默认', userU.emailNotify && userU.emailNotify.subscribeFreq === 'none' && userU.emailNotify.balanceConsume === false);
  ok('publicUser 返回 email(脱敏无密码)', userU.email === em1 && !('passwordHash' in userU));

  console.log('=== 4. 重复邮箱 / 用户名拒绝 ===');
  const em2 = 'dup_' + uni() + '@example.com';
  await api('/api/email/send-code', { email: em2, purpose: 'register' });
  let pc = (await api('/api/email/peek-code', { email: em2 })).data.code;
  r = await api('/api/register', { nickname: 'x', username: username1, phone: '136' + Math.floor(10000000 + Math.random() * 89999999), email: em2, code: pc, password: 'abc123' });
  // r78 起文案统一为「账号」（该账号已被使用…），故同时接受 用户名/账号 两种措辞
  ok('重复用户名被拒绝', r.status === 400 && /用户名|账号/.test(r.data.error), r.data);
  r = await api('/api/register', { nickname: 'x', username: 'u_' + uni(), phone: '136' + Math.floor(10000000 + Math.random() * 89999999), email: em1, code: pc, password: 'abc123' });
  ok('重复邮箱被拒绝', r.status === 400 && /邮箱/.test(r.data.error), r.data);

  console.log('=== 5. 邮箱 / 用户名登录 ===');
  r = await api('/api/login', { account: em1, password: 'abc123' });
  ok('邮箱登录可用', r.status === 200 && r.data.token, r.data);
  r = await api('/api/login', { account: username1, password: 'abc123' });
  ok('用户名登录可用', r.status === 200 && r.data.token, r.data);

  console.log('=== 6. 找回密码（邮箱验证码） ===');
  r = await api('/api/email/send-code', { email: em1, purpose: 'reset' });
  ok('发送重置验证码成功', r.status === 200, r.data);
  let rc = (await api('/api/email/peek-code', { email: em1 })).data.code;
  r = await api('/api/reset-password', { email: em1, code: '000000', newPassword: 'newpass9' });
  ok('错误验证码被拒', r.status === 400 && /验证码/.test(r.data.error), r.data);
  r = await api('/api/reset-password', { email: em1, code: rc, newPassword: 'newpass9' });
  ok('重置密码成功', r.status === 200, r.data);
  r = await api('/api/login', { account: em1, password: 'abc123' });
  ok('旧密码已失效(401)', r.status === 401, r.data);
  r = await api('/api/login', { account: em1, password: 'newpass9' });
  ok('新密码可登录', r.status === 200 && r.data.token, r.data);

  console.log('=== 7. 用户邮箱通知设置 ===');
  const newTok = (await api('/api/login', { account: em1, password: 'newpass9' })).data.token;
  r = await api('/api/update-email-settings', { token: newTok, balanceConsume: true, subscribeFreq: 'weekly' });
  ok('保存邮箱通知设置成功', r.status === 200 && r.data.user.emailNotify.balanceConsume === true && r.data.user.emailNotify.subscribeFreq === 'weekly', r.data);
  r = await api('/api/update-email-settings', { token: newTok, balanceConsume: false, subscribeFreq: 'monthly' });
  ok('更新订阅频率为每月', r.status === 200 && r.data.user.emailNotify.subscribeFreq === 'monthly', r.data);

  console.log('=== 8. 报表邮件收件人配置（超管） ===');
  r = await api('/api/admin/report-config', null, 'GET');
  ok('report-config 含 emailEnabled/emailTo', r.status === 200 && 'emailEnabled' in r.data.config && 'emailTo' in r.data.config, r.data);
  r = await api('/api/admin/report-config', { enabled: true, freq: 'daily', hour: 23, minute: 30, emailEnabled: true, emailTo: 'boss@club.com, not-an-email, boss2@club.com' });
  ok('保存报表邮件收件人(多地址)', r.status === 200 && r.data.config.emailEnabled === true && r.data.config.emailTo === 'boss@club.com,boss2@club.com', r.data);
  ok('非法邮箱被过滤', r.data.config.emailTo === 'boss@club.com,boss2@club.com', r.data);
  // 收回邮件（避免影响其它用例）
  await api('/api/admin/report-config', { enabled: false, freq: 'daily', hour: 23, minute: 30, emailEnabled: false, emailTo: '' });

  console.log('=== 9. 订阅邮件任务配置（超管） ===');
  r = await api('/api/admin/notify-config', null, 'GET');
  ok('notify-config GET 正常', r.status === 200 && r.data.config && 'freq' in r.data.config, r.data);
  r = await api('/api/admin/notify-config', { enabled: true, freq: 'weekly', hour: 9, minute: 0 });
  ok('保存订阅任务(每周)', r.status === 200 && r.data.config.enabled === true && r.data.config.freq === 'weekly', r.data);

  console.log('=== 10. 余额消费触发即时邮件通知不报错（jsonTransport） ===');
  // 重置密码后旧 token 失效，需重新登录获取新 token
  const freshTok = (await api('/api/login', { account: em1, password: 'newpass9' })).data.token;
  // 充值后让该用户消费（兑换门票），验证 notifyBalanceConsume 不抛异常
  r = await api('/api/admin/recharge', { userId: userU.id, amount: 500, note: '测试充值' });
  ok('充值成功', r.status === 200 && r.data.user.balance === 500, r.data);
  r = await api('/api/exchange-ticket', { token: freshTok, count: 1 });
  ok('兑换门票(消费)不报错', r.status === 200, r.data);

  console.log('');
  console.log(`邮件体系测试结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试脚本异常:', e); process.exit(1); });
