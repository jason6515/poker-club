// r76 回归：
// ① 选手端编辑资料头像上传 UI 优化（pickAvatarFile / clearAvatar 已导出到 PlayerApp）
// ② 会员管理卡片化（本地会员 / 注册用户 改为 .member-card 网格，筛选改为按卡片文本）
// ③ 提示音扩充至 9 种（叮叮叮/铃铛/滴滴/钟声/叮咚/警报/木琴/布谷/警笛）——服务端白名单放行 + 客户端音效函数齐全
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const nodeExe = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';
const PORT = process.env.PORT || 19976;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r76-'));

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

const readFile = p => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } };
const playerSrc = readFile(path.join(__dirname, '..', 'js/player.js'));
const adminSrc = readFile(path.join(__dirname, '..', 'js/admin.js'));
const screenSrc = readFile(path.join(__dirname, '..', 'js/screen.js'));
const ALL_SOUNDS = ['ding', 'bell', 'beep', 'chime', 'dingdong', 'alarm', 'marimba', 'coo', 'siren'];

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

  console.log('\n== ① 选手端头像上传 UI 优化 ==');
  check('PlayerApp 导出 pickAvatarFile', /pickAvatarFile/.test(playerSrc) && /window\.PlayerApp = PlayerApp/.test(playerSrc));
  check('PlayerApp 导出 clearAvatar', /clearAvatar/.test(playerSrc));
  check('编辑资料含圆形预览 avatarDrop', /avatar-uploader-preview/.test(playerSrc));
  check('头像上传按钮文案存在', /上传图片头像/.test(playerSrc));
  check('player.css 含 .avatar-uploader 样式', /\.avatar-uploader\b/.test(readFile(path.join(__dirname, '..', 'css/player.css'))));

  console.log('\n== ② 会员管理卡片化 ==');
  check('本地会员容器改为 #localMemberGrid', /id="localMemberGrid"/.test(adminSrc));
  check('注册用户容器改为 #srvUsersGrid', /id="srvUsersGrid"/.test(adminSrc));
  check('存在 memberCardHtml 渲染函数', /function memberCardHtml/.test(adminSrc));
  check('筛选改为按 .member-card 文本过滤', /#localMemberGrid \.member-card/.test(adminSrc) && /#srvUsersGrid \.member-card/.test(adminSrc));
  check('admin.css 含 .member-card / .member-grid 样式', /\.member-grid\b/.test(readFile(path.join(__dirname, '..', 'css/admin.css'))) && /\.member-card\b/.test(readFile(path.join(__dirname, '..', 'css/admin.css'))));
  check('旧宽表表头已移除（无 #localMemberTable）', !/localMemberTable/.test(adminSrc));

  console.log('\n== ③ 提示音扩充至 9 种 ==');
  check('SOUND_TYPE_OPTIONS 含 9 个选项', (adminSrc.match(/\['(ding|bell|beep|chime|dingdong|alarm|marimba|coo|siren)'/g) || []).length === 9, (adminSrc.match(/\['(ding|bell|beep|chime|dingdong|alarm|marimba|coo|siren)'/g) || []).length);
  // 客户端音效函数齐全（ding 走兜底 else/playDing，其余各有显式分支）
  for (const t of ALL_SOUNDS) {
    if (t === 'ding') {
      check('screen.js ding 兜底函数 playDing 存在', /function playDing\(ctx\)/.test(screenSrc));
      check('admin.js ding 兜底分支存在', /else\s*\{\s*\/\/\s*叮叮叮/.test(adminSrc));
    } else {
      check(`screen.js 支持 ${t}`, new RegExp("type === '" + t + "'").test(screenSrc));
      check(`admin.js playReminderSound 支持 ${t}`, new RegExp("t === '" + t + "'").test(adminSrc));
    }
  }
  // 服务端白名单放行 9 种 + 拒绝非法
  let r = await req('GET', '/api/config');
  check('默认提示音为 ding', r.body.soundType === 'ding', r.body);
  for (const t of ALL_SOUNDS) {
    r = await req('POST', '/api/admin/config', { soundType: t }, { 'x-admin-token': 'bosstoken' });
    check(`服务端接受 ${t} → 200 并回写`, r.status === 200 && r.body.soundType === t, r.body);
    const g = await req('GET', '/api/config');
    check(`回读 /api/config 得到 ${t}`, g.body.soundType === t, g.body);
  }
  r = await req('POST', '/api/admin/config', { soundType: 'horn' }, { 'x-admin-token': 'bosstoken' });
  check('非法提示音被拒（400）', r.status === 400, r.body);

  srv.kill();
  console.log(`\n===== r76 回归：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e && e.message); process.exit(2); });
