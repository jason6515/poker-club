// 更换邮箱两步验证链路守卫：
//   ① 已有邮箱时，未验证「当前邮箱」身份一律不允许换绑（服务端强制，非仅前端流程）
//   ② 身份验证码只能发往「当前已绑定邮箱」
//   ③ 验证通过签发一次性票据：换绑必须携带，票据一次性、10 分钟有效、且只能用于签发它的账号
//   ④ 换绑仍需验证「新邮箱」归属；新邮箱被占用时不消耗验证码与票据（可重试）
//   ⑤ 已通过身份验证可直接解绑（无需再收一次码）；首次绑定无需票据
//   ⑥ 换绑/解绑成功后向「原邮箱」发送安全通知
//   ⑦ 管理员侧「我的邮箱」换绑同样受此约束
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PORT || 19156;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-emailchg-'));

fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
  ticketPrice: 100,
  email: { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: '', pass: '', from: 'noreply@test.local' }
}));
const crypto = require('crypto');
function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pwd), salt, 64).toString('hex');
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
const peek = async (email) => (await req('POST', '/api/email/peek-code', { email })).body.code;
const sendCode = (token, email, purpose, headers) => req('POST', '/api/email/send-code', Object.assign({ email, purpose }, token ? { token } : {}), headers);

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  const { spawn } = require('child_process');
  const srv = spawn(process.execPath, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  let serverOut = '';
  srv.stdout.on('data', d => { serverOut += d.toString(); });
  srv.stderr.on('data', d => { const s = d.toString(); serverOut += s; if (/error|Error|EADDR/i.test(s)) process.stderr.write('[srv] ' + s); });
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) { /* retry */ }
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('SERVER NOT READY'); srv.kill(); process.exit(3); }

  // 注册用户 A（邮箱 a@）与 B（邮箱 b@）
  async function register(nick, uname, phone, email) {
    await sendCode(null, email, 'register');
    const code = await peek(email);
    const r = await req('POST', '/api/register', { nickname: nick, username: uname, phone, email, code, password: 'abc123', password2: 'abc123' });
    if (r.status !== 200) throw new Error('注册失败: ' + JSON.stringify(r.body));
    return r.body.token;
  }
  const tokenA = await register('A', 'usera', '13800000001', 'a@test.local');
  const tokenB = await register('B', 'userb', '13800000002', 'b@test.local');

  console.log('\n== ① 已有邮箱时，未验证当前邮箱身份即换绑 → 必须被拒 ==');
  let r = await sendCode(tokenA, 'x1@test.local', 'bind');
  check('新邮箱发码 200', r.status === 200, r.body);
  let code = await peek('x1@test.local');
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'x1@test.local', code });
  check('无票据换绑被拒 400', r.status === 400, { status: r.status, body: r.body });
  check('拒绝原因指向身份验证', /身份验证/.test(String(r.body.error || '')), r.body);
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'x1@test.local', code, changeTicket: 'forged-ticket-xyz' });
  check('伪造票据换绑被拒 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== ② 身份验证码只能发往当前已绑定邮箱 ==');
  r = await sendCode(tokenA, 'x1@test.local', 'bind-old');
  check('bind-old 发往非当前邮箱 400', r.status === 400, { status: r.status, body: r.body });
  r = await sendCode(null, 'a@test.local', 'bind-old');
  check('bind-old 未登录 401', r.status === 401, { status: r.status, body: r.body });

  console.log('\n== ③ 验证当前邮箱身份 → 签发一次性票据 ==');
  r = await sendCode(tokenA, 'a@test.local', 'bind-old');
  check('bind-old 发往当前邮箱 200', r.status === 200, r.body);
  code = await peek('a@test.local');
  r = await req('POST', '/api/me/verify-current-email', { token: tokenA, code: '000000' });
  check('错误身份验证码 400', r.status === 400, { status: r.status, body: r.body });
  r = await req('POST', '/api/me/verify-current-email', { token: tokenA, code });
  check('身份验证成功 200 + 票据', r.status === 200 && !!r.body.changeTicket, { status: r.status, body: r.body });
  const ticketA = r.body.changeTicket;
  check('票据有效期 10 分钟', r.body.expiresIn === 600, r.body);

  console.log('\n== ④ 票据只能用于签发它的账号 ==');
  r = await sendCode(tokenB, 'x2@test.local', 'bind');
  code = await peek('x2@test.local');
  r = await req('POST', '/api/me/bind-email', { token: tokenB, email: 'x2@test.local', code, changeTicket: ticketA });
  check('他人票据换绑被拒 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== ⑤ 新邮箱被占用：不消耗验证码与票据（可重试）==');
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'b@test.local', code: await peek('a@test.local'), changeTicket: ticketA });
  check('换绑到他人邮箱 400（验证码不匹配）', r.status === 400, { status: r.status, body: r.body });
  r = await sendCode(tokenA, 'b@test.local', 'bind');
  check('占用邮箱发码 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== ⑥ 验证新邮箱后换绑成功，且票据一次性 ==');
  r = await sendCode(tokenA, 'new-a@test.local', 'bind');
  check('新邮箱发码 200', r.status === 200, r.body);
  code = await peek('new-a@test.local');
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'new-a@test.local', code, changeTicket: ticketA });
  check('带票据换绑成功 200', r.status === 200 && r.body.user.email === 'new-a@test.local', { status: r.status, body: r.body });
  r = await sendCode(tokenA, 'new2-a@test.local', 'bind');
  code = await peek('new2-a@test.local');
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'new2-a@test.local', code, changeTicket: ticketA });
  check('同一票据二次使用被拒 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== ⑦ 原邮箱收到变更安全通知 ==');
  await new Promise(r => setTimeout(r, 400));
  check('已向原邮箱发送安全通知', /邮箱变更安全通知已发送至原邮箱: a@test\.local/.test(serverOut), serverOut.slice(-300));

  console.log('\n== ⑧ 已验证身份可直接解绑（无需再收码）==');
  r = await sendCode(tokenA, 'new-a@test.local', 'bind-old');
  check('bind-old 200', r.status === 200, r.body);
  code = await peek('new-a@test.local');
  r = await req('POST', '/api/me/verify-current-email', { token: tokenA, code });
  const ticketA2 = r.body.changeTicket;
  check('二次身份验证签发新票据', r.status === 200 && !!ticketA2, r.body);
  r = await req('POST', '/api/me/unbind-email', { token: tokenA, email: 'new-a@test.local', changeTicket: ticketA2 });
  check('持票据解绑成功 200', r.status === 200 && !r.body.user.email, { status: r.status, body: r.body });

  console.log('\n== ⑨ 首次绑定（当前无邮箱）无需票据 ==');
  r = await sendCode(tokenA, 'plain-a@test.local', 'bind');
  code = await peek('plain-a@test.local');
  r = await req('POST', '/api/me/bind-email', { token: tokenA, email: 'plain-a@test.local', code });
  check('首次绑定成功 200', r.status === 200 && r.body.user.email === 'plain-a@test.local', { status: r.status, body: r.body });

  console.log('\n== ⑩ 管理员侧换绑同样必须先验证当前邮箱 ==');
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss1@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  check('管理员首次绑定发码 200', r.status === 200, r.body);
  code = await peek('boss1@test.local');
  r = await req('POST', '/api/admin/bind-email', { username: 'boss', email: 'boss1@test.local', code }, { 'x-admin-token': 'bosstoken' });
  check('管理员首次绑定 200（无需票据）', r.status === 200, { status: r.status, body: r.body });
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss2@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  code = await peek('boss2@test.local');
  r = await req('POST', '/api/admin/bind-email', { username: 'boss', email: 'boss2@test.local', code }, { 'x-admin-token': 'bosstoken' });
  check('管理员未验证当前邮箱即换绑被拒 400', r.status === 400, { status: r.status, body: r.body });
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind-old', email: 'boss1@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  check('管理员身份验证发码 200', r.status === 200, r.body);
  code = await peek('boss1@test.local');
  r = await req('POST', '/api/admin/verify-current-email', { username: 'boss', code }, { 'x-admin-token': 'bosstoken' });
  check('管理员身份验证通过 + 票据', r.status === 200 && !!r.body.changeTicket, { status: r.status, body: r.body });
  const adminTicket = r.body.changeTicket;
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss2@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  code = await peek('boss2@test.local');
  r = await req('POST', '/api/admin/bind-email', { username: 'boss', email: 'boss2@test.local', code, changeTicket: adminTicket }, { 'x-admin-token': 'bosstoken' });
  check('管理员带票据换绑成功 200', r.status === 200 && r.body.admin.email === 'boss2@test.local', { status: r.status, body: r.body });

  console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
  srv.kill();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST ERROR', e); process.exit(2); });
