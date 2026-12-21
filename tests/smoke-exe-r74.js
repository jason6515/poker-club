// exe 端到端烟测：验证 r74 改动在打包 exe 内生效
// ① 管理员看选手档案为全量；② 选手互看为精简；③ SMTP 未配置给出可操作文案
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const EXE = path.join(__dirname, '..', 'dist', 'PokerClub.exe');

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}

function makeDataDir(tag, withEmail) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-exe-r74-' + tag + '-'));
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

async function startExe(dir, port) {
  const { spawn } = require('child_process');
  const srv = spawn(EXE, [], { env: Object.assign({}, process.env, { DATA_DIR: dir, PORT: port }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/EADDR|Uncaught|SyntaxError/i.test(s)) process.stderr.write('[exe] ' + s); });
  BASE = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) return srv; } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  srv.kill();
  throw new Error('EXE NOT READY on ' + port);
}

(async () => {
  console.log('=== exe 烟测（r74）===');
  const portA = parseInt(process.env.PORT, 10) || 19984;
  const exeA = await startExe(makeDataDir('mail', true), portA);

  let r = await req('POST', '/api/email/send-code', { email: 'a@test.local', purpose: 'register' });
  let code = await peek('a@test.local');
  r = await req('POST', '/api/register', { nickname: '玩家A', username: 'usera', phone: '13800000001', email: 'a@test.local', code, password: 'abc123', password2: 'abc123' });
  check('注册成功', r.status === 200, r.body);
  const idA = r.body.user && r.body.user.id;

  r = await req('POST', '/api/email/send-code', { email: 'b@test.local', purpose: 'register' });
  code = await peek('b@test.local');
  r = await req('POST', '/api/register', { nickname: '玩家B', username: 'userb', phone: '13800000002', email: 'b@test.local', code, password: 'abc123', password2: 'abc123' });
  const tokenB = r.body.token;

  r = await req('GET', '/api/user-profile/' + idA, null, { 'x-admin-token': 'bosstoken' });
  const av = r.body.user || {};
  check('exe：管理员可见 email/phone/username', av.email === 'a@test.local' && av.phone === '13800000001' && av.username === 'usera', av);

  r = await req('GET', '/api/user-profile/' + idA + '?token=' + encodeURIComponent(tokenB));
  const pv = r.body.user || {};
  check('exe：选手互看不含 email/phone/username/balance',
    pv.email === undefined && pv.phone === undefined && pv.username === undefined && pv.balance === undefined, pv);
  check('exe：选手互看保留昵称/编号/战绩', pv.nickname === '玩家A' && pv.memberNo !== undefined && !!pv.stats, pv);

  r = await req('POST', '/api/email/send-code', { email: 'a@test.local', purpose: 'login' });
  check('exe：邮箱验证码登录发码 200', r.status === 200, r.body);
  exeA.kill();

  const exeB = await startExe(makeDataDir('nosmtp', false), portA + 1);
  r = await req('POST', '/api/email/send-code', { email: 'x@test.local', purpose: 'register' });
  check('exe：未配置 SMTP 发码 400 且指引 SMTP', r.status === 400 && /邮件服务未配置/.test(r.body.error || '') && /SMTP/.test(r.body.error || ''), r.body);
  exeB.kill();

  console.log(`\n===== exe 烟测：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('烟测异常：', e && e.message); process.exit(2); });
