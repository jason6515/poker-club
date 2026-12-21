// r74 回归：
// ① 分级可见——管理员看选手档案为全量，选手互看为精简（不含邮箱/手机/账号名/余额）
// ② 邮箱验证码登录发码可用；SMTP 未配置时返回可操作文案而非 500/静默失败
// ③ 报表「仅保存目录」独立保存：只改 outDir 不丢失 freq/时间/启用等其它设置
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const nodeExe = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}

function makeDataDir(tag, withEmail) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r74-' + tag + '-'));
  const cfg = { ticketPrice: 100 };
  if (withEmail) cfg.email = { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: '', pass: '', from: 'noreply@test.local' };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, 'admin.json'), JSON.stringify([
    { id: 'a1', username: 'boss', passwordHash: mkHash('boss123'), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false }
  ]));
  fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify([]));
  fs.writeFileSync(path.join(dir, 'tournaments.json'), JSON.stringify([]));
  fs.writeFileSync(path.join(dir, 'member_flows.json'), JSON.stringify([]));
  return dir;
}

let BASE = '';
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
  return r.body && r.body.code;
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

async function startServer(dir, port) {
  const { spawn } = require('child_process');
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR: dir, PORT: port }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/EADDR|Uncaught|SyntaxError/i.test(s)) process.stderr.write('[srv] ' + s); });
  const savedBase = BASE;
  BASE = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) return srv; } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  BASE = savedBase;
  srv.kill();
  throw new Error('SERVER NOT READY on ' + port);
}

(async () => {
  // 阶段一：带邮件测试模式的服务（可见性 + 邮箱登录） =========
  const dirA = makeDataDir('mail', true);
  const portA = process.env.PORT || 19974;
  const srvA = await startServer(dirA, portA);

  console.log('\n== 准备：注册 A、B 两名玩家 ==');
  let r = await req('POST', '/api/email/send-code', { email: 'a@test.local', purpose: 'register' });
  let code = await peek('a@test.local');
  r = await req('POST', '/api/register', { nickname: '玩家A', username: 'usera', phone: '13800000001', email: 'a@test.local', code, password: 'abc123', password2: 'abc123' });
  check('A 注册成功', r.status === 200, r.body);
  const idA = r.body.user && r.body.user.id;
  const tokenA = r.body.token;

  r = await req('POST', '/api/email/send-code', { email: 'b@test.local', purpose: 'register' });
  code = await peek('b@test.local');
  r = await req('POST', '/api/register', { nickname: '玩家B', username: 'userb', phone: '13800000002', email: 'b@test.local', code, password: 'abc123', password2: 'abc123' });
  check('B 注册成功', r.status === 200, r.body);
  const tokenB = r.body.token;

  console.log('\n== ① 管理员看选手档案：应为全量（含邮箱/手机/账号名/余额）==');
  r = await req('GET', '/api/user-profile/' + idA, null, { 'x-admin-token': 'bosstoken' });
  check('管理员查看档案 200', r.status === 200, r.body);
  const adminView = r.body.user || {};
  check('管理员可见 email', adminView.email === 'a@test.local', adminView.email);
  check('管理员可见 phone', adminView.phone === '13800000001', adminView.phone);
  check('管理员可见 username（账号名）', adminView.username === 'usera', adminView.username);
  check('管理员可见 balance', adminView.balance !== undefined, adminView.balance);
  check('管理员可见 战绩字段', !!adminView.stats && adminView.stats.points !== undefined, adminView.stats);
  check('全量视图不含密码哈希', adminView.passwordHash === undefined && adminView.token === undefined);

  console.log('\n== ② 选手互看：应为精简（不含邮箱/手机/账号名/余额）==');
  r = await req('GET', '/api/user-profile/' + idA + '?token=' + encodeURIComponent(tokenB));
  check('选手 B 查看 A 档案 200', r.status === 200, r.body);
  const peerView = r.body.user || {};
  check('选手互看不含 email', peerView.email === undefined, peerView.email);
  check('选手互看不含 phone', peerView.phone === undefined, peerView.phone);
  check('选手互看不含 username', peerView.username === undefined, peerView.username);
  check('选手互看不含 balance', peerView.balance === undefined, peerView.balance);
  check('选手互看保留 头像/昵称/编号', peerView.nickname === '玩家A' && peerView.memberNo !== undefined && peerView.avatar !== undefined, peerView);
  check('选手互看保留 战绩（用户要求战绩仍可见）', !!peerView.stats && peerView.stats.points !== undefined, peerView.stats);
  check('选手互看保留 最近战绩列表', Array.isArray(r.body.recentHistory), r.body.recentHistory);

  console.log('\n== ③ 本人看自己：应为全量 ==');
  r = await req('GET', '/api/user-profile/' + idA + '?token=' + encodeURIComponent(tokenA));
  const selfView = r.body.user || {};
  check('本人可见 email/phone/username', selfView.email === 'a@test.local' && selfView.phone === '13800000001' && selfView.username === 'usera', selfView);

  console.log('\n== ④ 排行榜不泄露敏感字段 ==');
  r = await req('GET', '/api/rankings');
  const bad = (r.body.rankings || []).find(x => x.phone !== undefined || x.email !== undefined || x.balance !== undefined || x.tickets !== undefined || x.username !== undefined);
  check('rankings 无 phone/email/balance/tickets/username', !bad, bad);

  console.log('\n== ⑤ 邮箱验证码登录：发码 + 登录 ==');
  r = await req('POST', '/api/email/send-code', { email: 'a@test.local', purpose: 'login' });
  check('登录发码 200', r.status === 200, r.body);
  code = await peek('a@test.local');
  r = await req('POST', '/api/email/send-code', { email: 'nobody@test.local', purpose: 'login' });
  check('未注册邮箱登录发码 400（明确提示）', r.status === 400 && /未注册/.test(r.body.error || ''), r.body);
  r = await req('POST', '/api/login-email-code', { email: 'a@test.local', code });
  check('邮箱验证码登录成功并拿到 token', r.status === 200 && !!r.body.token, r.body);

  console.log('\n== ⑥ 报表「仅保存目录」不覆盖其它设置 ==');
  r = await req('POST', '/api/admin/report-config', { config: { enabled: true, freq: 'weekly', hour: 23, minute: 30, weekDay: 2, outDir: 'D:\\from-a' } }, { 'x-admin-token': 'bosstoken' });
  check('写入报表配置 200', r.status === 200, r.body);
  r = await req('GET', '/api/admin/report-config', null, { 'x-admin-token': 'bosstoken' });
  check('回读 outDir 正确', (r.body.config || {}).outDir === 'D:\\from-a', r.body.config);
  check('回读 freq 正确', (r.body.config || {}).freq === 'weekly', r.body.config);
  // 模拟「仅保存目录」：读取完整配置 → 只改 outDir → 回写
  const cfg = Object.assign({}, r.body.config || {});
  cfg.outDir = 'D:\\only-dir';
  r = await req('POST', '/api/admin/report-config', { config: cfg }, { 'x-admin-token': 'bosstoken' });
  check('仅改目录回写 200', r.status === 200, r.body);
  r = await req('GET', '/api/admin/report-config', null, { 'x-admin-token': 'bosstoken' });
  const c2 = r.body.config || {};
  check('目录已更新为 D:\\only-dir', c2.outDir === 'D:\\only-dir', c2);
  check('freq 未被覆盖（仍 weekly）', c2.freq === 'weekly', c2);
  check('启用状态未被覆盖（仍 true）', c2.enabled === true, c2);
  check('weekDay 未被覆盖（仍 2）', c2.weekDay === 2, c2);

  srvA.kill();

  // 阶段二：未配置 SMTP 的服务（应给出可操作文案） =========
  console.log('\n== ⑦ SMTP 未配置：发码应返回 400 且给出可操作指引 ==');
  const dirB = makeDataDir('nosmtp', false);
  const portB = (Number(process.env.PORT) || 19974) + 1;
  const srvB = await startServer(dirB, portB);
  r = await req('POST', '/api/email/send-code', { email: 'x@test.local', purpose: 'register' });
  check('未配置 SMTP 发码 400（非 500）', r.status === 400, { status: r.status, body: r.body });
  check('错误文案含「邮件服务未配置」', /邮件服务未配置/.test(r.body.error || ''), r.body.error);
  check('错误文案指引到 SMTP 配置', /SMTP/.test(r.body.error || ''), r.body.error);
  srvB.kill();

  console.log(`\n===== r74 回归：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e && e.message); process.exit(2); });
