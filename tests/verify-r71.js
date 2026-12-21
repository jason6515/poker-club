// r71 回归：超管绑定邮箱 500 修复、玩家互可见隐私最小化、新增管理员邮箱、打开报表文件夹
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = process.env.PORT || 19998;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r71-'));

fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
  ticketPrice: 100,
  email: { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: '', pass: '', from: 'noreply@test.local' }
}));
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
async function peek(email) {
  const r = await req('POST', '/api/email/peek-code', { email });
  return r.body.code;
}
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  const { spawn } = require('child_process');
  const nodeExe = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/error|Error|EADDR/i.test(s)) process.stderr.write('[srv] ' + s); });
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('SERVER NOT READY'); srv.kill(); process.exit(3); }

  console.log('\n== 注册两名玩家（用于可见性校验）==');
  let r = await req('POST', '/api/email/send-code', { email: 'a@test.local', purpose: 'register' });
  let code = await peek('a@test.local');
  r = await req('POST', '/api/register', { nickname: 'A', username: 'usera', phone: '13800000001', email: 'a@test.local', code, password: 'abc123', password2: 'abc123' });
  check('A 注册成功 200', r.status === 200, r.body);
  const tokenA = r.body.token;
  const memA = r.body.user.memberNo;

  console.log('\n== 超管绑定邮箱：不带头 token 应 401（而非 500）==');
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss@test.local', adminUsername: 'boss' });
  check('无 token 发码 401（修复前会 500）', r.status === 401, { status: r.status, body: r.body });
  console.log('== 超管绑定邮箱：带头 token 应 200 ==');
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  check('带头 token 发码 200', r.status === 200, r.body);
  code = await peek('boss@test.local');
  r = await req('POST', '/api/admin/bind-email', { username: 'boss', email: 'boss@test.local', code }, { 'x-admin-token': 'bosstoken' });
  check('boss 绑定邮箱 200', r.status === 200 && r.body.admin.email === 'boss@test.local', { status: r.status, body: r.body });

  console.log('\n== 可见性：排行榜不得泄露 email/phone/balance/tickets ==');
  r = await req('GET', '/api/rankings');
  check('rankings 200', r.status === 200, r.body);
  const badRank = (r.body.rankings || []).find(x => x.phone !== undefined || x.balance !== undefined || x.tickets !== undefined || x.monthlyTickets !== undefined || x.email !== undefined);
  check('rankings 无 phone/balance/tickets/email 泄露', !badRank, badRank);
  const sample = (r.body.rankings || [])[0];
  check('rankings 保留 nickname/memberNo/战绩', sample && sample.nickname && sample.memberNo !== undefined && sample.points !== undefined && sample.tier, sample);

  console.log('\n== 可见性：其他玩家档案不得泄露 email/phone/username ==');
  r = await req('GET', '/api/user-profile/' + memA);
  check('user-profile 200', r.status === 200, r.body);
  const u = r.body.user || {};
  check('档案无 email/phone/username', u.email === undefined && u.phone === undefined && u.username === undefined, u);
  check('档案保留 nickname/memberNo/avatar/stats', u.nickname && u.memberNo !== undefined && u.avatar !== undefined && u.stats, u);

  console.log('\n== 新增管理员可带邮箱（可选，未验证）==');
  r = await req('POST', '/api/admin/add', { username: 'mgr', password: 'mgr123', email: 'mgr@test.local' }, { 'x-admin-token': 'bosstoken' });
  check('新增管理员带邮箱 200', r.status === 200 && r.body.admin.email === 'mgr@test.local' && r.body.admin.emailVerified === false, { status: r.status, body: r.body });
  r = await req('POST', '/api/admin/add', { username: 'mgr2', password: 'mgr123', email: 'NOT_AN_EMAIL' }, { 'x-admin-token': 'bosstoken' });
  check('新增管理员邮箱格式非法 400', r.status === 400, { status: r.status, body: r.body });

  console.log('\n== 一键打开报表文件夹（超管）==');
  r = await req('GET', '/api/admin/open-folder?kind=report');
  check('open-folder 无 token 401（需登录）', r.status === 401, { status: r.status, body: r.body });
  r = await req('GET', '/api/admin/open-folder?kind=report', {}, { 'x-admin-token': 'bosstoken' });
  check('open-folder 200 且返回 dir', r.status === 200 && r.body.dir, { status: r.status, body: r.body });

  console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
  srv.kill();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST ERROR', e); process.exit(2); });
