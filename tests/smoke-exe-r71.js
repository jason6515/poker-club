// exe 端到端烟测：验证 r71 两处真 bug 在打包 exe 内不复现
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'dist', 'PokerClub.exe');
const PORT = parseInt(process.env.PORT, 10) || 19122;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-exe-r71-'));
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

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  const { spawn } = require('child_process');
  const srv = spawn(EXE, [], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/error|Error|EADDR/i.test(s)) process.stderr.write('[srv] ' + s); });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('EXE NOT READY'); srv.kill(); process.exit(3); }

  console.log('\n== 超管绑定邮箱：不带头 token 应 401（修复前 exe 内会 500）==');
  let r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss@test.local', adminUsername: 'boss' });
  check('无 token 发码 401（非 500）', r.status === 401, { status: r.status, body: r.body });

  console.log('\n== 超管绑定邮箱：带 token 应 200（exe 内可发送验证码）==');
  r = await req('POST', '/api/email/send-code', { purpose: 'admin-bind', email: 'boss@test.local', adminUsername: 'boss' }, { 'x-admin-token': 'bosstoken' });
  check('带 token 发码 200', r.status === 200, { status: r.status, body: r.body });

  console.log('\n== 一键打开报表文件夹（超管）==');
  r = await req('GET', '/api/admin/open-folder?kind=report');
  check('无 token 401', r.status === 401, { status: r.status });
  r = await req('GET', '/api/admin/open-folder?kind=report', null, { 'x-admin-token': 'bosstoken' });
  check('带 token 200 且返回 dir', r.status === 200 && !!r.body.dir, { status: r.status, body: r.body });

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  srv.kill();
  process.exit(fail ? 1 : 0);
})();
