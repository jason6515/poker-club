// r75 回归：
// ① 提示音可配置并同步到服务器（大屏可能在另一台设备，localStorage 不共享，故走服务器配置）
// ② 备份面板改为一键打开目录 → 后端 open-folder 需支持 kind=backup
// ③ 报表邮件文案「发给老板」已统一为「发给管理员」（源码与文档均无残留）
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const nodeExe = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';
const PORT = process.env.PORT || 19975;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r75-'));

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pwd), salt, 64).toString('hex');
}
fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ ticketPrice: 100, clubName: '测试俱乐部' }));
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
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR, PORT }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/EADDR|Uncaught|SyntaxError/i.test(s)) process.stderr.write('[srv] ' + s); });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { ready = true; break; } } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  if (!ready) { console.error('SERVER NOT READY'); srv.kill(); process.exit(3); }

  console.log('\n== ① 提示音配置：默认值与持久化 ==');
  let r = await req('GET', '/api/config');
  check('默认提示音为 ding', r.body.soundType === 'ding', r.body);

  for (const t of ['ding', 'bell', 'beep', 'chime']) {
    r = await req('POST', '/api/admin/config', { soundType: t }, { 'x-admin-token': 'bosstoken' });
    check(`设置提示音 ${t} → 200`, r.status === 200 && r.body.soundType === t, r.body);
    const g = await req('GET', '/api/config');
    check(`回读 /api/config 得到 ${t}`, g.body.soundType === t, g.body);
  }

  r = await req('POST', '/api/admin/config', { soundType: 'horn' }, { 'x-admin-token': 'bosstoken' });
  check('非法提示音被拒（400）', r.status === 400, r.body);
  r = await req('GET', '/api/config');
  check('非法值不污染已有配置（仍为 chime）', r.body.soundType === 'chime', r.body);

  r = await req('POST', '/api/admin/config', { soundType: 'bell' }, {});
  check('未登录不得改提示音（401）', r.status === 401, r.body);

  console.log('\n== ② 备份面板一键打开目录：后端支持 kind=backup ==');
  r = await req('GET', '/api/admin/open-folder?kind=backup', null, { 'x-admin-token': 'bosstoken' });
  check('open-folder kind=backup → 200 且返回 dir', r.status === 200 && !!r.body.dir, r.body);
  r = await req('GET', '/api/admin/open-folder?kind=report', null, { 'x-admin-token': 'bosstoken' });
  check('open-folder kind=report → 200 且返回 dir', r.status === 200 && !!r.body.dir, r.body);
  r = await req('GET', '/api/admin/open-folder?kind=backup', null, {});
  check('open-folder 未登录 → 401', r.status === 401, r.body);

  console.log('\n== ③ 文案：源码与文档不再出现「发给老板」 ==');
  const readFile = p => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } };
  const targets = ['js/admin.js', 'server/sync-server.js', 'docs/产品文档.md', 'docs/使用手册.md'];
  let dirty = [];
  for (const t of targets) if (/发给老板/.test(readFile(path.join(__dirname, '..', t)))) dirty.push(t);
  check('四处关键文件均无「发给老板」残留', dirty.length === 0, dirty);
  const adminSrc = readFile(path.join(__dirname, '..', 'js/admin.js'));
  check('报表面板文案为「发给管理员」', /定时把报表通过邮件发给管理员（CSV \+ HTML 附件）/.test(adminSrc));
  check('提示音下拉含 铃铛 选项', /铃铛/.test(adminSrc) && /SOUND_TYPE_OPTIONS/.test(adminSrc));

  srv.kill();
  console.log(`\n===== r75 回归：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e && e.message); process.exit(2); });
