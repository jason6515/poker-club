// r78 回归：账号与登录规则硬化 + 选手档案 UI + SMTP 小眼睛
// ① 登录仅允许 账号/手机号/邮箱 + 密码，以及邮箱验证码；禁用昵称登录
// ② 账号（用户名）：仅字母/数字/符号（禁中文），唯一，注册后不可修改
// ③ 选手档案弹窗卡片化（pp-card 等新结构）
// ④ 邮件服务(SMTP) 授权码可经小眼睛查看（服务端返回已保存 pass）
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// node 可执行文件：托管运行时版本会随环境升级，这里做「存在即用、否则回退自身」解析，避免硬编码路径失效
const _managedNode = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe';
const nodeExe = process.env.POKER_NODE || (fs.existsSync(_managedNode) ? _managedNode : process.execPath);
const PORT = process.env.PORT || 19981;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r78-'));

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pwd), salt, 64).toString('hex');
}
fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ ticketPrice: 100, clubName: '测试俱乐部' }));
fs.writeFileSync(path.join(DATA_DIR, 'admin.json'), JSON.stringify([
  { id: 'a1', username: 'boss', passwordHash: mkHash('boss123'), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false }
]));
fs.writeFileSync(path.join(DATA_DIR, 'users.json'), JSON.stringify([
  { id: 'u1', username: 'alice', nickname: '爱丽丝', phone: '13800000000', email: 'alice@example.com', token: 'utest', passwordHash: mkHash('abc12345'), balance: 0, tickets: 0, monthlyTickets: 0, championCards: 0, memberNo: 123, createdAt: new Date().toISOString(), history: [], invitations: [], transactions: [] }
]));
fs.writeFileSync(path.join(DATA_DIR, 'tournaments.json'), JSON.stringify([]));
fs.writeFileSync(path.join(DATA_DIR, 'member_flows.json'), JSON.stringify([]));

function req(method, p, body, headers) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    try {
      const r = http.request(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, res => {
        let buf = '';
        res.on('data', c => buf += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf || '{}') }); } catch (e) { resolve({ status: res.statusCode, body: buf }); } });
      });
      r.on('error', e => resolve({ status: 'ERR', error: e.code || e.message }));
      if (data) r.write(data);
      r.end();
    } catch (e) { resolve({ status: 'ERR', error: e.message }); }
  });
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}
const readFile = p => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } };
const adminSrc = readFile(path.join(__dirname, '..', 'js/admin.js'));
const playerSrc = readFile(path.join(__dirname, '..', 'js/player.js'));
const srvSrc = readFile(path.join(__dirname, '..', 'server/sync-server.js'));

(async () => {
  const { spawn } = require('child_process');
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/EADDR|Uncaught|SyntaxError/i.test(s)) process.stderr.write('[srv] ' + s); });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('SERVER NOT READY'); srv.kill(); process.exit(3); }

  console.log('\n== ① 登录方式：禁用昵称登录，保留 账号/手机号/邮箱 + 密码 ==');
  const byNick = await req('POST', '/api/login', { account: '爱丽丝', password: 'abc12345' });
  check('昵称登录被拒绝(401)', byNick.status === 401, byNick);
  const byUser = await req('POST', '/api/login', { account: 'alice', password: 'abc12345' });
  check('用户名+密码 登录成功', byUser.status === 200 && byUser.body.ok, byUser);
  const byPhone = await req('POST', '/api/login', { account: '13800000000', password: 'abc12345' });
  check('手机号+密码 登录成功', byPhone.status === 200 && byPhone.body.ok, byPhone);
  const byEmail = await req('POST', '/api/login', { account: 'alice@example.com', password: 'abc12345' });
  check('邮箱+密码 登录成功', byEmail.status === 200 && byEmail.body.ok, byEmail);
  check('服务端 findUserByAccount 已移除昵称匹配', !/u\.nickname\.toLowerCase\(\)\s*===\s*acc/.test(srvSrc) && /u\.phone\s*===\s*acc\s*\|\|\s*u\.username/.test(srvSrc));

  console.log('\n== ② 账号格式/唯一/禁中文 ==');
  const cnReg = await req('POST', '/api/register', { nickname: '张三', username: '张三四', phone: '13700000001', email: 'cn@example.com', code: '000000', password: 'abc12345', password2: 'abc12345' });
  check('中文用户名注册被拒绝(400)', cnReg.status === 400, cnReg);
  const okReg = await req('POST', '/api/register', { nickname: '符号君', username: 'a.b-c_1', phone: '13700000002', email: 'sym@example.com', code: '000000', password: 'abc12345', password2: 'abc12345' });
  // 用户名格式校验在验证码校验之前：只要未被「用户名需…」拦截，即说明符号用户名已通过格式检查。
  // 200 = 邮件服务未配置时注册降级成功；400 且非格式错误 = 邮件就绪时因缺有效验证码中止。两者都算通过。
  check('字母/数字/符号用户名通过格式校验(未被格式拦截)',
    okReg.status === 200 || (okReg.status === 400 && !String(okReg.body.error || '').includes('用户名需')), okReg);
  const dup = await req('POST', '/api/register', { nickname: '重复', username: 'alice', phone: '13700000003', email: 'dup@example.com', code: '000000', password: 'abc12345', password2: 'abc12345' });
  check('重复用户名注册被拒绝(400)', dup.status === 400, dup);
  // 正则含 + 与 * 等元字符，须在字符组内以字面量匹配（用 indexOf 规避 RegExp 转义坑）
  const RE = "[A-Za-z0-9_.\\-!#$%^&*+=]";
  check('客户端 doRegister 校验正则禁中文', playerSrc.indexOf(RE) !== -1);
  check('服务端注册正则禁中文', srvSrc.indexOf(RE) !== -1);

  console.log('\n== ③ 选手档案弹窗卡片化 ==');
  check('showAdminPlayerProfile 使用 pp-card 结构', /pp-card/.test(adminSrc) && /pp-head/.test(adminSrc) && /pp-info/.test(adminSrc));
  check('admin.css 含 pp-* 样式', /pp-avatar/.test(readFile(path.join(__dirname, '..', 'css/admin.css'))));

  console.log('\n== ④ SMTP 授权码小眼睛（服务端返回已保存 pass） ==');
  check('admin.js 含 togglePw 小眼睛函数', /function togglePw\(/.test(adminSrc));
  check('admin.js 邮件密码框含 pw-wrap + pw-eye', /pw-wrap/.test(adminSrc) && /pw-eye/.test(adminSrc) && /togglePw\('email_pass'/.test(adminSrc));
  await req('POST', '/api/admin/email-config', { enabled: true, host: 'smtp.qq.com', port: 465, secure: true, user: 'noreply@qq.com', pass: 'secret123', from: 'noreply@qq.com' }, { 'x-admin-token': 'bosstoken' });
  const ec = await req('GET', '/api/admin/email-config', null, { 'x-admin-token': 'bosstoken' });
  check('GET email-config 返回已保存的授权码(供小眼睛查看)', ec.status === 200 && ec.body.config && ec.body.config.pass === 'secret123', ec.body);

  srv.kill();
  console.log(`\n==== 结果：${pass} 通过 / ${fail} 失败 ====`);
  process.exit(fail ? 1 : 0);
})();
