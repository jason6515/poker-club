// 运行: node tests/verify-r73.js [port]
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = parseInt(process.argv[2], 10) || 19997;
const BASE = `http://127.0.0.1:${PORT}`;
const NODE = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 240) : ''); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
function staticHas(file, needles) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  return needles.every(n => src.includes(n));
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r73-'));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    ticketPrice: 100,
    email: { enabled: true, jsonTransport: true, host: '', port: 465, secure: true, user: '', pass: '', from: 'noreply@test.local' }
  }));
  fs.writeFileSync(path.join(dataDir, 'admin.json'), JSON.stringify([
    { id: 'a1', username: 'boss', passwordHash: (() => { const c = require('crypto'); const s = c.randomBytes(16).toString('hex'); return s + ':' + c.scryptSync('boss123', s, 64).toString('hex'); })(), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false }
  ]));
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify([]));
  fs.writeFileSync(path.join(dataDir, 'tournaments.json'), JSON.stringify([]));

  const srv = spawn(NODE, ['server/sync-server.js'], { cwd: ROOT, env: Object.assign({}, process.env, { DATA_DIR: dataDir, PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  srv.stderr.on('data', d => { const s = d.toString(); if (/error|Error|EADDR/i.test(s)) process.stderr.write('[srv] ' + s); });

  let ready = false;
  for (let i = 0; i < 40; i++) { try { const r = await req('GET', '/api/tournaments'); if (r.status === 200) { ready = true; break; } } catch (e) {} await sleep(250); }
  ok('服务器启动就绪', ready);
  if (!ready) { srv.kill(); process.exit(3); }

  console.log('\n== A. 邮箱验证码登录（第七十三轮 Bug 修复）==');
  // 注册并自动验证邮箱
  let r = await req('POST', '/api/email/send-code', { email: 'login@test.local', purpose: 'register' });
  if (r.status !== 200) console.log('  [debug send-code]', r.status, JSON.stringify(r.body), r.error);
  ok('注册发码 200', r.status === 200, r.body);
  let code = await peek('login@test.local');
  r = await req('POST', '/api/register', { nickname: '登录者', username: 'loginuser', phone: '13900000111', email: 'login@test.local', code, password: 'abc123', password2: 'abc123' });
  ok('注册成功且邮箱已验证', r.status === 200 && r.body.user && r.body.user.emailVerified === true, r.body && r.body.user);

  // 已注册邮箱可发登录码
  r = await req('POST', '/api/email/send-code', { email: 'login@test.local', purpose: 'login' });
  ok('已注册邮箱发登录码 200', r.status === 200, r.body);
  code = await peek('login@test.local');
  r = await req('POST', '/api/login-email-code', { email: 'login@test.local', code });
  ok('邮箱验证码登录 200 且返回 token', r.status === 200 && r.body.ok && !!r.body.token, r.body);

  // 未注册邮箱发登录码应 400
  r = await req('POST', '/api/email/send-code', { email: 'nobody@test.local', purpose: 'login' });
  ok('未注册邮箱发登录码 400（防爆破）', r.status === 400, r.body);

  console.log('\n== B. 俱乐部信息独立保存（不耦合本机同步/声音设置）==');
  r = await req('POST', '/api/admin/config', { ticketPrice: 150, clubName: '测试俱乐部' }, { 'x-admin-token': 'bosstoken' });
  ok('俱乐部信息保存 200', r.status === 200, r.body);
  r = await req('GET', '/api/config');
  ok('clubName 已持久化', r.status === 200 && (r.body.clubName === '测试俱乐部' || (r.body.config && r.body.config.clubName === '测试俱乐部')), r.body);
  // 仅校验服务器侧配置端点存在且接受独立字段（前端 saveClubInfo 仅调用此端点）
  r = await req('POST', '/api/admin/config', { clubName: 'ABC 智竞俱乐部' }, { 'x-admin-token': 'bosstoken' });
  ok('仅传 clubName 也成功（字段独立）', r.status === 200, r.body);

  console.log('\n== C. 隐私最小化回归（管理员可见全量 / 玩家互不可见敏感字段）==');
  let rc = await req('POST', '/api/email/send-code', { email: 'privacy@test.local', purpose: 'register' });
  ok('隐私测试用户发码 200', rc.status === 200, rc.body);
  let pcode = await peek('privacy@test.local');
  const regA = await req('POST', '/api/register', { nickname: '隐私甲', username: 'privacyA', phone: '13900000222', email: 'privacy@test.local', code: pcode, password: 'abc123', password2: 'abc123' });
  ok('隐私测试用户注册 200', regA.status === 200 && regA.body.user, regA.body);
  const memA = regA.body.user.memberNo;
  const tokenA = regA.body.token;
  r = await req('GET', '/api/rankings');
  const badRank = (r.body.rankings || []).find(x => x.phone !== undefined || x.balance !== undefined || x.tickets !== undefined || x.email !== undefined);
  ok('rankings 无 phone/balance/tickets/email 泄露', !badRank, badRank);
  r = await req('GET', '/api/user-profile/' + memA);
  const u = r.body.user || {};
  ok('其他玩家档案无 email/phone/username', u.email === undefined && u.phone === undefined && u.username === undefined, u);
  ok('其他玩家档案保留 nickname/memberNo/avatar', u.nickname && u.memberNo !== undefined && u.avatar !== undefined, u);
  // 管理员视图应可见全量（超管接口）
  r = await req('GET', '/api/admin/users', null, { 'x-admin-token': 'bosstoken' });
  const adminUser = (r.body.users || []).find(x => x.memberNo === memA);
  ok('管理员可见用户全量信息（phone/email/username）', r.status === 200 && adminUser && adminUser.phone === '13900000222' && adminUser.email === 'privacy@test.local' && adminUser.username === 'privacyA', adminUser && { phone: adminUser.phone, email: adminUser.email, username: adminUser.username });

  console.log('\n== D. 备份 / 报表「保存目录」独立保存（outDir 持久化）==');
  r = await req('POST', '/api/admin/backup-config', { config: { freq: 'daily', hour: 23, minute: 0, enabled: false, outDir: 'D:\\mybackups', keep: 10 } }, { 'x-admin-token': 'bosstoken' });
  ok('备份目录保存 200 且 outDir 持久化', r.status === 200 && r.body.config && r.body.config.outDir === 'D:\\mybackups', r.body);
  r = await req('POST', '/api/admin/report-config', { config: { freq: 'daily', hour: 23, minute: 30, enabled: false, outDir: 'D:\\myreports' } }, { 'x-admin-token': 'bosstoken' });
  ok('报表目录保存 200 且 outDir 持久化', r.status === 200 && r.body.config && r.body.config.outDir === 'D:\\myreports', r.body);
  r = await req('GET', '/api/admin/backup-config', null, { 'x-admin-token': 'bosstoken' });
  ok('备份目录可回读', r.status === 200 && (r.body.config && r.body.config.outDir) === 'D:\\mybackups', r.body);

  console.log('\n== E. 前端导出 / 按钮存在性（静态断言，无浏览器）==');
  ok('player.js 导出 sendLoginEmailCode', staticHas('js/player.js', ['sendLoginEmailCode', 'sendLoginEmailCode,']));
  ok('player.js 导出 doLoginEmailCode', staticHas('js/player.js', ['doLoginEmailCode', 'doLoginEmailCode,']));
  ok('admin.js 含 保存俱乐部信息 按钮与 saveClubInfo', staticHas('js/admin.js', ['保存俱乐部信息', 'async function saveClubInfo']));
  ok('admin.js 含 试听提醒声音 与 testSoundAlert/playReminderSound', staticHas('js/admin.js', ['试听提醒声音', 'function testSoundAlert', 'function playReminderSound']));
  ok('admin.js 含 保存目录 按钮', staticHas('js/admin.js', ['保存目录']));
  ok('screen.js 含 最后 5 秒 urgent-final + ding 声音', staticHas('js/screen.js', ['urgent-final', "playSound('ding')", 'lastDingSecond']));
  ok('screen.css 含 urgent-final + shake 动画', staticHas('css/screen.css', ['.timer-display.urgent-final', '@keyframes shake']));

  srv.kill();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('TEST ERROR', e); process.exit(2); });
