/**
 * 账号体系端到端冒烟测试（需先启动服务器，PORT 可用环境变量指定，默认 9090）
 * 覆盖：注册/登录/扫码登录/管理端充值/发门票/选手报名(余额+门票)/退赛退款/管理端代操作
 * 运行：node tests/api-smoke-test.js
 */
const WebSocket = require('ws');
const BASE = 'http://127.0.0.1:' + (process.env.PORT || 9090);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

let ADMIN_TOKEN = null;
async function adminLogin() {
  let r = await api('/api/admin/status', null, 'GET');
  if (r.data.configured) {
    r = await api('/api/admin/login', { username: 'admin', password: 'admin123' });
  } else {
    r = await api('/api/admin/setup', { username: 'admin', password: 'admin123' });
  }
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败: ' + JSON.stringify(r.data));
  console.log('管理员已就绪');
}

async function api(path, body, method) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

(async () => {
  console.log('=== 0. 管理员登录 ===');
  await adminLogin();

  console.log('=== 1. 注册 / 登录 / 会话 ===');
  let r = await api('/api/register', { nickname: '冒烟选手', phone: '13900002222', password: 'abc123' , email: 'rapismoketest1@test.local'});
  ok('注册成功', r.status === 200 && r.data.token, r.data);
  const token = r.data.token;
  const userId = r.data.user.id;
  r = await api('/api/register', { nickname: 'x', phone: '13900002222', password: 'abc123' , email: 'rapismoketest2@test.local'});
  ok('重复手机号被拒绝', r.status === 400 && /已注册/.test(r.data.error));
  r = await api('/api/register', { nickname: 'x', phone: '13900003333', password: '123' , email: 'rapismoketest3@test.local'});
  ok('短密码被拒绝', r.status === 400);
  r = await api('/api/login', { account: '13900002222', password: 'wrong' });
  ok('错误密码 401', r.status === 401);
  r = await api('/api/login', { account: '13900002222', password: 'abc123' });
  ok('昵称登录可用', r.status === 200 && r.data.token, r.data);
  const token2 = r.data.token;
  ok('登录刷新 token（旧 token 失效）', token2 !== token);
  r = await api('/api/me?token=' + encodeURIComponent(token), null, 'GET');
  ok('旧 token 已失效(401)', r.status === 401);
  r = await api('/api/me?token=' + encodeURIComponent(token2), null, 'GET');
  ok('新 token 可用', r.status === 200 && r.data.user.nickname === '冒烟选手');

  console.log('=== 2. 扫码登录 ===');
  r = await api('/api/qr-login/start', {});
  const loginId = r.data.loginId;
  const checkSecret = r.data.checkSecret;
  ok('start 返回二维码内容', r.status === 200 && r.data.qrText.includes('/user/qrlogin?login='), r.data);
  ok('start 下发 checkSecret（仅发起方可见）', !!checkSecret);
  r = await api('/api/qr-login/confirm', { token: token2, loginId });
  ok('手机确认成功', r.status === 200);
  r = await api('/api/qr-login/check', { loginId, checkSecret });
  ok('PC 端拿到 token', r.status === 200 && r.data.status === 'success' && r.data.token === token2);
  r = await api('/api/qr-login/check', { loginId, checkSecret });
  ok('二维码一次性使用', r.status === 200 && r.data.status === 'expired');
  r = await api('/api/qr-login/confirm', { token: token2, loginId });
  ok('重复 confirm 被拒绝', r.status === 400);

  console.log('=== 3. 注入比赛镜像（模拟管理端广播） ===');
  const ws = new WebSocket('ws://127.0.0.1:' + (process.env.PORT || 9090) + '?token=' + encodeURIComponent(ADMIN_TOKEN));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const tournament = {
    id: 't_smoke01', name: '冒烟测试赛', status: 'pending',
    buyIn: 300, entryFee: 0, startingStack: 10000, tableSize: 9,
    entryTickets: 1, rebuyTickets: 1, addonTickets: 1,
    rebuyEnabled: true, rebuyAmount: 300, rebuyMaxLevels: 6,
    addonEnabled: true, addonAmount: 200, addonStack: 8000,
    players: [], currentLevel: 0, createdAt: new Date().toISOString(), _ts: Date.now(),
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: tournament.id, data: tournament }));
  await new Promise(res => setTimeout(res, 500));
  r = await api('/api/tournaments', null, 'GET');
  ok('服务器保存比赛镜像', r.status === 200 && r.data.tournaments.some(t => t.id === 't_smoke01'));

  console.log('=== 4. 无门票报名被拒绝 ===');
  r = await api('/api/signup', { token: token2, tournamentId: 't_smoke01' });
  ok('无门票报名被拒绝', r.status === 400 && /门票不足/.test(r.data.error), r.data);

  console.log('=== 5. 管理端充值 + 余额兑换门票 + 门票报名 ===');
  r = await api('/api/admin/recharge', { userId, amount: 1000, note: '测试充值' });
  ok('充值 1000', r.status === 200 && r.data.user.balance === 1000, r.data);
  r = await api('/api/config', null, 'GET');
  ok('读取门票价格配置', r.status === 200 && r.data.ticketPrice === 100, r.data);
  r = await api('/api/exchange-ticket', { token: token2, count: 3 });
  ok('余额兑换 3 张门票（扣 300）', r.status === 200 && r.data.user.tickets === 3 && r.data.user.balance === 700, r.data);
  r = await api('/api/signup', { token: token2, tournamentId: 't_smoke01' });
  ok('门票报名成功并自动入座', r.status === 200 && r.data.player.tableNo === 1 && r.data.player.seatNo >= 1, r.data);
  ok('报名扣 1 张门票（3→2），余额不变', r.data.user.tickets === 2 && r.data.user.balance === 700, r.data.user);
  r = await api('/api/me?token=' + encodeURIComponent(token2), null, 'GET');
  ok('账户流水含兑换与报名记录', r.data.user.transactions.some(t => t.type === 'ticket_exchange') && r.data.user.transactions.some(t => t.type === 'ticket_use'));

  console.log('=== 6. 门票报名（第二人） ===');
  r = await api('/api/register', { nickname: '门票选手', phone: '13900004444', password: 'abc123' , email: 'rapismoketest4@test.local'});
  const token3 = r.data.token;
  const userId2 = r.data.user.id;
  r = await api('/api/admin/issue-ticket', { userId: userId2, count: 2, note: '发2张门票' });
  ok('发门票 2 张', r.status === 200 && r.data.user.tickets === 2, r.data);
  r = await api('/api/signup', { token: token3, tournamentId: 't_smoke01' });
  ok('门票报名成功（同桌，座位号 1-9）', r.status === 200 && r.data.player.tableNo === 1 && r.data.player.seatNo >= 1 && r.data.player.seatNo <= 9, r.data);
  r = await api('/api/me?token=' + encodeURIComponent(token3), null, 'GET');
  ok('门票扣减为 1', r.data.user.tickets === 1, r.data.user);

  console.log('=== 7. 报名限制 ===');
  r = await api('/api/signup', { token: token2, tournamentId: 't_smoke01' });
  ok('重复报名被拒绝', r.status === 400 && /已报名/.test(r.data.error), r.data);

  console.log('=== 8. 退赛退款（返还门票） ===');
  r = await api('/api/withdraw', { token: token2, tournamentId: 't_smoke01' });
  ok('退赛成功', r.status === 200, r.data);
  ok('门票返还为 3（2+1）', r.data.user.tickets === 3, r.data.user);
  r = await api('/api/tournaments', null, 'GET');
  const t = r.data.tournaments.find(x => x.id === 't_smoke01');
  ok('选手已移除并并桌', !t.players.some(p => p.memberId === userId));
  r = await api('/api/withdraw', { token: token3, tournamentId: 't_smoke01' });
  ok('门票退赛返还', r.status === 200 && r.data.user.tickets === 2, r.data);

  console.log('=== 9. 管理端代操作（报名线上用户，扣门票） ===');
  r = await api('/api/admin/signup', { userId: userId2, tournamentId: 't_smoke01' });
  ok('管理端代报名成功', r.status === 200 && r.data.player, r.data);
  ok('自动扣门票 1（剩1）', r.data.user.tickets === 1, r.data.user);

  console.log('=== 10. 比赛开始后禁止报名 ===');
  // 用全新对象 + 远新于服务器镜像的时间戳发送 running 状态，避免 _ts 竞态
  const runningCopy = JSON.parse(JSON.stringify(tournament));
  runningCopy.status = 'running';
  runningCopy._ts = Date.now() + 10000;
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: runningCopy.id, data: runningCopy }));
  // 轮询确认服务器镜像已生效（最多 3 秒）
  let mirrorRunning = false;
  for (let i = 0; i < 15; i++) {
    await new Promise(res => setTimeout(res, 200));
    r = await api('/api/tournaments', null, 'GET');
    const mirror = r.data.tournaments.find(x => x.id === 't_smoke01');
    if (mirror && mirror.status === 'running') { mirrorRunning = true; break; }
  }
  ok('镜像已更新为 running', mirrorRunning);
  r = await api('/api/register', { nickname: '迟到者', phone: '13900005555', password: 'abc123' , email: 'rapismoketest5@test.local'});
  const token4 = r.data.token;
  await api('/api/admin/issue-ticket', { userId: r.data.user.id, count: 1 });
  r = await api('/api/signup', { token: token4, tournamentId: 't_smoke01' });
  ok('比赛进行中禁止报名', r.status === 400 && /已开始/.test(r.data.error), r.data);

  console.log('=== 11. 用户自助修改密码（第二十三轮） ===');
  r = await api('/api/change-password', { token: token4, oldPassword: 'wrong123', newPassword: 'newpass88' });
  ok('旧密码错误被拒绝(400)', r.status === 400 && /不正确/.test(r.data.error), r.data);
  r = await api('/api/change-password', { token: token4, oldPassword: 'abc123', newPassword: 'newpass88' });
  ok('修改密码成功', r.status === 200, r.data);
  r = await api('/api/me?token=' + encodeURIComponent(token4), null, 'GET');
  ok('旧 token 失效(401)', r.status === 401, r.data);
  r = await api('/api/login', { account: '13900005555', password: 'newpass88' });
  ok('新密码可登录', r.status === 200 && !!r.data.token, r.data);

  ws.close();
  console.log('');
  console.log(`冒烟测试结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试脚本异常:', e); process.exit(1); });
