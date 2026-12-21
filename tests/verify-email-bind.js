// r70 复现脚本：用合成数据（无真实 PII）校验邮箱绑定/解绑/碰撞/登录四条链路
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PORT || 19999;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r70-'));

// 预置 config：开启 jsonTransport 测试模式（仅构建邮件不真发，可用 peek-code 读码）
fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
  ticketPrice: 100,
  email: { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: '', pass: '', from: 'noreply@test.local' }
}));

// 预置一个超管（用于后续需要管理员的操作），密码用真实 scrypt 哈希
const crypto = require('crypto');
function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}
fs.writeFileSync(path.join(DATA_DIR, 'admin.json'), JSON.stringify([
  { id: 'a1', username: 'boss', passwordHash: mkHash('boss123'), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false }
]));
fs.writeFileSync(path.join(DATA_DIR, 'users.json'), JSON.stringify([]));
fs.writeFileSync(path.join(DATA_DIR, 'tournaments.json'), JSON.stringify([]));
fs.writeFileSync(path.join(DATA_DIR, 'member_flows.json'), JSON.stringify([]));

function req(method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf || '{}') }); } catch (e) { resolve({ status: res.statusCode, body: buf }); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
async function peek(email) {
  const r = await req('POST', '/api/email/peek-code', { email });
  return r.body.code;
}
async function sendCode(token, email, purpose) {
  return req('POST', '/api/email/send-code', { token, email, purpose });
}
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  // 启动服务器（源码，非 exe）
  const { spawn } = require('child_process');
  const nodeExe = process.execPath;
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/error|Error|EADDR/i.test(s)) process.stderr.write('[srv] ' + s); });
  // 轮询直到服务就绪
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('SERVER NOT READY'); srv.kill(); process.exit(3); }

  console.log('\n== 注册用户 A 与 B（各自验证邮箱）==');
  // A
  let r = await sendCode(null, 'a@test.local', 'register');
  check('A 注册发码 200', r.status === 200, r.body);
  let code = await peek('a@test.local');
  r = await req('POST', '/api/register', { nickname: 'A', username: 'usera', phone: '13800000001', email: 'a@test.local', code, password: 'abc123', password2: 'abc123' });
  check('A 注册成功 200', r.status === 200, r.body);
  const tokenA = r.body.token;

  // B
  r = await sendCode(null, 'b@test.local', 'register');
  check('B 注册发码 200', r.status === 200, r.body);
  code = await peek('b@test.local');
  r = await req('POST', '/api/register', { nickname: 'B', username: 'userb', phone: '13800000002', email: 'b@test.local', code, password: 'abc123', password2: 'abc123' });
  check('B 注册成功 200', r.status === 200, r.body);
  const tokenB = r.body.token;

  console.log('\n== 绑定邮箱：B 尝试绑定已被 A 占用的 a@test.local（应 400）==');
  r = await sendCode(tokenB, 'a@test.local', 'bind');
  check('B 撞 A 邮箱发码 400', r.status === 400, { status: r.status, body: r.body });
  // 即便绕过发码直接调用 bind-email 也应被拦
  code = '000000';
  r = await req('POST', '/api/me/bind-email', { token: tokenB, email: 'a@test.local', code });
  check('B 撞 A 邮箱 bind 端点 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== 换绑邮箱：B 先验证「当前邮箱 b@」身份 → 再验证新邮箱 c@（应 200）==');
  r = await sendCode(tokenB, 'b@test.local', 'bind-old');
  check('B 换绑身份验证发码 200', r.status === 200, r.body);
  code = await peek('b@test.local');
  r = await req('POST', '/api/me/verify-current-email', { token: tokenB, code });
  check('B 身份验证通过并拿到一次性票据', r.status === 200 && !!r.body.changeTicket, { status: r.status, body: r.body });
  const changeTicketB = r.body.changeTicket;
  // 新邮箱验证码
  r = await sendCode(tokenB, 'c@test.local', 'bind');
  check('B 新邮箱发码 200', r.status === 200, r.body);
  code = await peek('c@test.local');
  // 未带票据的换绑必须被拒（两步验证不可被绕过）
  r = await req('POST', '/api/me/bind-email', { token: tokenB, email: 'c@test.local', code });
  check('B 无票据换绑被拒 400', r.status === 400, { status: r.status, body: r.body });
  r = await req('POST', '/api/me/bind-email', { token: tokenB, email: 'c@test.local', code, changeTicket: changeTicketB });
  check('B 带票据换绑 200', r.status === 200 && r.body.user.email === 'c@test.local', { status: r.status, body: r.body });

  console.log('\n== 解绑邮箱：B 解绑（需验证码，应 200）==');
  r = await sendCode(tokenB, 'c@test.local', 'unbind');
  check('B 解绑发码 200', r.status === 200, r.body);
  code = await peek('c@test.local');
  r = await req('POST', '/api/me/unbind-email', { token: tokenB, email: 'c@test.local', code });
  check('B 解绑 200', r.status === 200 && !r.body.user.email, { status: r.status, body: r.body });

  console.log('\n== 邮箱验证码登录：B 重新绑定后登录（应 200）==');
  r = await sendCode(tokenB, 'b@test.local', 'bind'); // 重新绑回 b
  code = await peek('b@test.local');
  await req('POST', '/api/me/bind-email', { token: tokenB, email: 'b@test.local', code });
  r = await sendCode(null, 'b@test.local', 'login');
  check('B 邮箱登录发码 200', r.status === 200, r.body);
  code = await peek('b@test.local');
  r = await req('POST', '/api/login-email-code', { email: 'b@test.local', code });
  check('B 邮箱验证码登录 200', r.status === 200 && r.body.token, { status: r.status, body: r.body });

  console.log('\n== 管理员邮箱：boss 绑定邮箱并用工号邮箱登录（应 200）==');
  // 先发码（admin-bind 需要管理员 token 头）
  r = await sendCode(null, 'boss@test.local', 'admin-bind');
  // send-code 不带 x-admin-token 会 401，这里显式带头
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  check('boss 绑定邮箱发码 200', r.status === 200, r.body);
  code = await peek('boss@test.local');
  r = await req('POST', '/api/admin/bind-email', { username: 'boss', email: 'boss@test.local', code }, { 'x-admin-token': 'bosstoken' });
  check('boss 绑定邮箱 200', r.status === 200 && r.body.admin.email === 'boss@test.local', { status: r.status, body: r.body });
  // 用邮箱 + 密码登录后台
  r = await req('POST', '/api/admin/login', { username: 'boss@test.local', password: 'boss123' });
  check('boss 邮箱+密码登录后台 200', r.status === 200 && r.body.token, { status: r.status, body: r.body });

  console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
  srv.kill();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST ERROR', e); process.exit(2); });
