// r77 回归：
// ① 会员管理撤销卡片化，恢复「一行一条」表格列表；姓名单元格两行（昵称在上、账号/编号在下）
// ② 选手端「我的」页展示登录账号名（@账号），与后台账号字段联动
// ③ 选手管理「姓名」列统一为「昵称」（表格列头 / 添加·编辑弹窗 / 结算·排行·奖励表 / CSV 表头）
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const nodeExe = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe';
const PORT = process.env.PORT || 19977;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r77-'));

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pwd), salt, 64).toString('hex');
}
fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ ticketPrice: 100, clubName: '测试俱乐部' }));
fs.writeFileSync(path.join(DATA_DIR, 'admin.json'), JSON.stringify([
  { id: 'a1', username: 'boss', passwordHash: mkHash('boss123'), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false }
]));
fs.writeFileSync(path.join(DATA_DIR, 'users.json'), JSON.stringify([
  { id: 'u1', username: 'testacct', nickname: '测试昵称', phone: '13800000000', token: 'utest', passwordHash: mkHash('abc12345'), balance: 0, tickets: 0, monthlyTickets: 0, championCards: 0, memberNo: 123, createdAt: new Date().toISOString(), history: [], invitations: [], transactions: [] }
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
const playerSrc = readFile(path.join(__dirname, '..', 'js/player.js'));
const adminSrc = readFile(path.join(__dirname, '..', 'js/admin.js'));
const playerCss = readFile(path.join(__dirname, '..', 'css/player.css'));
const adminCss = readFile(path.join(__dirname, '..', 'css/admin.css'));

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

  console.log('\n== ① 会员管理：撤销卡片化，恢复一行一条表格 ==');
  check('memberRowHtml 已定义', /function memberRowHtml/.test(adminSrc));
  check('已移除 memberCardHtml', !/memberCardHtml/.test(adminSrc));
  check('已移除 member-grid 网格', !/\.member-grid\b/.test(adminCss) && !/class="member-grid"/.test(adminSrc));
  check('本地会员容器 #localMemberGrid 为 tbody', /<tbody id="localMemberGrid">/.test(adminSrc));
  check('注册用户容器 #srvUsersGrid 为 tbody', /<tbody id="srvUsersGrid">/.test(adminSrc));
  check('筛选按 .member-row 文本过滤', /#localMemberGrid \.member-row/.test(adminSrc) && /#srvUsersGrid \.member-row/.test(adminSrc));
  check('CSS 含两行姓名样式 .mn-top/.mn-sub', /\.mn-top\b/.test(adminCss) && /\.mn-sub\b/.test(adminCss));
  check('CSS 含 .member-name-cell 行布局', /\.member-name-cell\b/.test(adminCss));

  console.log('\n== ② 我的页面展示账号名 ==');
  check('mine 头部含 mine-account 账号名行', /mine-account/.test(playerSrc));
  check('账号名显示 @user.username', /账号名：<code>@\$\{escapeHtml\(user\.username/.test(playerSrc));
  check('player.css 含 .mine-account 样式', /\.mine-account\b/.test(playerCss));

  console.log('\n== ③ 选手管理「姓名」统一为「昵称」 ==');
  check('选手管理表格列头改为 昵称', /<th>昵称<\/th>/m.test(adminSrc.replace(/桌号.*?座位.*?/, m => m)) && /<th>桌号<\/th><th>座位<\/th><th>昵称<\/th>/.test(adminSrc));
  check('添加选手弹窗标签改为 昵称', /<label class="form-label">昵称<\/label>/.test(adminSrc));
  check('编辑选手弹窗标签改为 昵称', (adminSrc.match(/<label class="form-label">昵称<\/label>/g) || []).length >= 2);
  check('请输入昵称 校验提示', /请输入昵称/.test(adminSrc));
  check('结算/排行表头 昵称', /<th>头像<\/th><th>昵称<\/th>/.test(adminSrc) && /<th>名次<\/th><th>昵称<\/th><th>桌位<\/th><th>筹码<\/th><th>Rebuy\/Addon<\/th><th>状态<\/th><th>奖励<\/th>/.test(adminSrc));
  check('奖励明细表头 昵称', /<tr><th>名次<\/th><th>昵称<\/th><th>桌位<\/th><th>筹码<\/th><th>Rebuy\/Addon<\/th><th>状态<\/th><th>奖励门票<\/th>/.test(adminSrc));
  check('CSV 表头 昵称', /'名次', '昵称', '电话'/.test(adminSrc));
  check('批量导入提示 昵称', /每行输入一位选手昵称/.test(adminSrc));
  check('会员管理（本地会员）仍保留独立 姓名/昵称 字段', /<label class="form-label">姓名<\/label>/.test(adminSrc) && /昵称 \(选填\)/.test(adminSrc));

  console.log('\n== ④ 服务端 /api/me 返回账号名 ==');
  const me = await req('GET', '/api/me?token=utest');
  check('/api/me 返回 username 字段', me.status === 200 && me.body.ok && me.body.user && me.body.user.username === 'testacct', me.body);
  check('/api/me 返回 nickname', me.body.user && me.body.user.nickname === '测试昵称', me.body);

  srv.kill();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
