/**
 * 多管理员管理 + 专业赛事规则 端到端测试
 * 覆盖：
 *  A. 多管理员：setup(owner) → add 普通管理员 → 权限拦截（普通管理员不可 add/remove）
 *     → owner 重置他人密码 → 本人改密码刷新 token → owner 删除管理员 → owner 不可删
 *  B. 报名规则：maxPlayers 满员拒绝 / maxTables 桌满拒绝 / 报名截止分钟 / 迟到注册窗口
 *  C. Rebuy 规则：在赛选手被拒（仅被淘汰）/ 次数上限 / 截止级别 / 正常 Rebuy 恢复参赛
 * 运行：PORT=<port> node tests/api-admin-rules-test.js
 */
const WebSocket = require('ws');
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19095}`;
const WS_URL = process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 19095}`;

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra).slice(0, 300) : ''); }
}

let ADMIN_TOKEN = null;
async function api(path, options, token, extraHeaders) {
  const headers = { 'Content-Type': 'application/json' };
  const tk = token !== undefined ? token : ADMIN_TOKEN;
  if (tk && path.startsWith('/api/admin/')) headers['x-admin-token'] = tk;
  Object.assign(headers, extraHeaders || {});
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', reject);
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

// 以管理员身份注入比赛到服务器镜像
async function injectTournament(ws, t) {
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
  await wait(400);
}
async function getMirror(tid) {
  const r = await api('/api/tournaments', null);
  return r.data.tournaments.find(x => x.id === tid) || null;
}

const mkTournament = (id, extra) => ({
  id, name: '规则测试赛', status: 'pending',
  buyIn: 300, entryFee: 0, startingStack: 10000, tableSize: 9,
  paymentMode: 'both', rebuyEnabled: false, addonEnabled: false,
  players: [], currentLevel: 0, createdAt: new Date().toISOString(),
  _ts: Date.now(), ...extra,
});

async function main() {
  console.log('=== 多管理员 + 赛事规则测试 ===\n');

  // A. 多管理员 ==============
  console.log('--- A1. 初始化超级管理员 ---');
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ok('owner 登录/初始化成功', r.status === 200 && r.data.token, r.data);
  ADMIN_TOKEN = r.data.token;

  console.log('--- A2. 新增管理员 ---');
  // 新增管理员属敏感操作：需先过超管身份验证（邮箱验证码）取得一次性特权票据。
  // 入参校验类用例在校验阶段即返回 400、不触发门禁，故不消耗票据。
  const { superTicketHeaders } = require('./lib-super-auth');
  const shAdd = await superTicketHeaders(BASE, ADMIN_TOKEN);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'm', password: 'manager123' }) });
  ok('用户名过短被拒', r.status === 400);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: '12345' }) });
  ok('密码过短被拒', r.status === 400);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'manager123' }) }, undefined, shAdd);
  ok('新增普通管理员成功', r.status === 200 && r.data.admin.role === 'admin', r.data);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'manager456' }) });
  ok('重复用户名被拒', r.status === 400, r.data);
  r = await api('/api/admin/list');
  ok('列表包含 2 个管理员', r.status === 200 && r.data.admins.length === 2, r.data.admins);

  console.log('--- A3. 普通管理员权限拦截 ---');
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'manager123' }) });
  ok('普通管理员登录成功', r.status === 200 && r.data.role === 'admin', r.data);
  const mgrToken = r.data.token;
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'manager2', password: 'manager123' }) }, mgrToken);
  ok('普通管理员 add 被拒(403)', r.status === 403, r.data);
  r = await api('/api/admin/remove', { method: 'POST', body: JSON.stringify({ username: 'admin' }) }, mgrToken);
  ok('普通管理员 remove 被拒(403)', r.status === 403, r.data);
  r = await api('/api/admin/list', null, mgrToken);
  ok('普通管理员可查看列表', r.status === 200 && r.data.admins.length === 2, r.data);

  console.log('--- A4. 改密码 ---');
  r = await api('/api/admin/change-password', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'newpass123' }) });
  ok('owner 可重置他人密码', r.status === 200, r.data);
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'newpass123' }) });
  ok('新密码可登录', r.status === 200 && r.data.token, r.data);
  const mgrToken2 = r.data.token;
  r = await api('/api/admin/change-password', { method: 'POST', body: JSON.stringify({ username: 'manager1', password: 'selfpass123' }) }, mgrToken2);
  ok('本人改自己密码返回新 token', r.status === 200 && r.data.token, r.data);
  r = await api('/api/admin/verify', null, mgrToken2);
  ok('旧 token 已失效(401)', r.status === 401, r.data);

  console.log('--- A5. 删除管理员 ---');
  r = await api('/api/admin/remove', { method: 'POST', body: JSON.stringify({ username: 'nobody' }) });
  ok('删除不存在管理员被拒', r.status === 400, r.data);
  r = await api('/api/admin/remove', { method: 'POST', body: JSON.stringify({ username: 'admin' }) });
  ok('不能删除当前登录的 owner(400)', r.status === 400 && /当前登录/.test(r.data.error || ''), r.data);
  r = await api('/api/admin/remove', { method: 'POST', body: JSON.stringify({ username: 'manager1' }) });
  ok('owner 删除普通管理员成功', r.status === 200, r.data);
  r = await api('/api/admin/list');
  ok('列表仅剩 1 个管理员（超级管理员）', r.status === 200 && r.data.admins.length === 1 && (r.data.admins[0].role === 'owner' || r.data.admins[0].role === 'superadmin'), r.data.admins);

  // B. 报名规则（票制：报名扣门票） ==============
  console.log('--- B1. 人数上限 ---');
  const ws = await connectWS(ADMIN_TOKEN);
  let uA = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '规则用户A', phone: '13700000001', password: 'abc123' , email: 'rapiadminrule1@test.local'}) });
  let uB = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '规则用户B', phone: '13700000002', password: 'abc123' , email: 'rapiadminrule2@test.local'}) });
  let uC = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '规则用户C', phone: '13700000003', password: 'abc123' , email: 'rapiadminrule3@test.local'}) });
  ok('注册用户A/B/C', uA.status === 200 && uB.status === 200 && uC.status === 200);
  const [tokenA, tokenB, tokenC] = [uA.data.token, uB.data.token, uC.data.token];
  const [idA, idB, idC] = [uA.data.user.id, uB.data.user.id, uC.data.user.id];
  for (const id of [idA, idB, idC]) {
    const rr = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: id, amount: 1000 }) });
    ok('用户充值1000', rr.status === 200 && rr.data.user.balance === 1000, rr.data);
  }
  for (const token of [tokenA, tokenB, tokenC]) {
    const rr = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token, count: 10 }) });
    ok('用户兑换10张门票', rr.status === 200 && rr.data.user.tickets === 10, rr.data);
  }

  const tCap = mkTournament('t_cap', { maxPlayers: 2, entryTickets: 1 });
  await injectTournament(ws, tCap);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_cap' }) });
  ok('A 报名成功（门票10→9）', r.status === 200 && r.data.user.tickets === 9, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_cap' }) });
  ok('B 报名成功（2/2）', r.status === 200, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenC, tournamentId: 't_cap' }) });
  ok('C 报名被拒（人数已满）', r.status === 400 && /人数已满/.test(r.data.error || ''), r.data);

  console.log('--- B2. 桌数上限 ---');
  const tTab = mkTournament('t_tab', { maxTables: 1, tableSize: 2, entryTickets: 1 });
  await injectTournament(ws, tTab);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_tab' }) });
  ok('A 报名成功（1桌）', r.status === 200 && r.data.player.tableNo === 1, r.data.player);
  const seatA = r.data.player.seatNo;
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_tab' }) });
  // 随机抽座：B 与 A 不同座（2 人桌仅有 2 个座位）
  ok('B 报名成功（不同座号）', r.status === 200 && r.data.player.tableNo === 1 && r.data.player.seatNo !== seatA, r.data.player);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenC, tournamentId: 't_tab' }) });
  ok('C 报名被拒（桌数已满）', r.status === 400 && /桌数已满/.test(r.data.error || ''), r.data);

  console.log('--- B3. 报名截止分钟 ---');
  const tDl = mkTournament('t_dl', { startTime: new Date(Date.now() + 10 * 60 * 1000).toISOString(), signupDeadlineMinutes: 30, entryTickets: 1 });
  await injectTournament(ws, tDl);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_dl' }) });
  ok('距开赛10分钟且截止30分钟 → 拒绝', r.status === 400 && /报名已截止/.test(r.data.error || ''), r.data);

  console.log('--- B4. 迟到注册窗口 ---');
  const tLate = mkTournament('t_late', { status: 'running', currentLevel: 0, lateRegLevels: 2, maxPlayers: 5, entryTickets: 1 });
  await injectTournament(ws, tLate);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_late' }) });
  ok('开赛后 Level 0（迟到窗口内）可报名', r.status === 200, r.data);
  const tLate2 = JSON.parse(JSON.stringify(await getMirror('t_late')));
  tLate2.currentLevel = 2;
  tLate2._ts = Date.now() + 5000;
  await injectTournament(ws, tLate2);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_late' }) });
  ok('Level 2（超窗口）报名被拒', r.status === 400 && /已开始/.test(r.data.error || ''), r.data);

  // C. Rebuy 规则（票制：Rebuy 扣门票） ==============
  console.log('--- C0. 补充门票 ---');
  for (const id of [idA, idB]) {
    const rr = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: id, amount: 1000 }) });
    if (rr.status !== 200) console.log('  充值异常', rr.data);
  }
  for (const token of [tokenA, tokenB]) {
    const rr = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token, count: 10 }) });
    if (rr.status !== 200) console.log('  兑换异常', rr.data);
  }

  console.log('--- C1. 仅被淘汰选手可 Rebuy ---');
  const tRb = mkTournament('t_rb', { rebuyEnabled: true, rebuyMaxLevels: 3, rebuyMaxTimes: 2, rebuyAmount: 100, entryTickets: 1, rebuyTickets: 1 });
  await injectTournament(ws, tRb);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_rb' }) });
  ok('A 报名 t_rb', r.status === 200, r.data);
  // 注入：running + A 在赛（playing）→ Rebuy 应被拒
  let m = await getMirror('t_rb');
  let injected = JSON.parse(JSON.stringify(m));
  injected.status = 'running';
  injected.players = (injected.players || []).map(p => p.memberId === idA ? { ...p, status: 'playing' } : p);
  injected._ts = Date.now() + 5000;
  await injectTournament(ws, injected);
  r = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_rb' }) });
  ok('在赛选手 Rebuy 被拒（仅被淘汰）', r.status === 400 && /被淘汰/.test(r.data.error || ''), r.data);

  console.log('--- C2. 正常 Rebuy + 次数上限 ---');
  // A 被淘汰 → 可 Rebuy（第1次）
  injected = JSON.parse(JSON.stringify(await getMirror('t_rb')));
  injected.players = (injected.players || []).map(p => p.memberId === idA ? { ...p, status: 'eliminated' } : p);
  injected._ts = Date.now() + 10000;
  await injectTournament(ws, injected);
  r = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_rb' }) });
  ok('被淘汰选手 Rebuy 成功（第1次）', r.status === 200 && r.data.player.rebuyCount === 1, r.data.player);
  // 再次淘汰 → 第2次 Rebuy
  injected = JSON.parse(JSON.stringify(await getMirror('t_rb')));
  injected.players = (injected.players || []).map(p => p.memberId === idA ? { ...p, status: 'eliminated' } : p);
  injected._ts = Date.now() + 15000;
  await injectTournament(ws, injected);
  r = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_rb' }) });
  ok('第2次 Rebuy 成功', r.status === 200 && r.data.player.rebuyCount === 2, r.data.player);
  // 再淘汰 → 超次数上限被拒
  injected = JSON.parse(JSON.stringify(await getMirror('t_rb')));
  injected.players = (injected.players || []).map(p => p.memberId === idA ? { ...p, status: 'eliminated' } : p);
  injected._ts = Date.now() + 20000;
  await injectTournament(ws, injected);
  r = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_rb' }) });
  ok('第3次 Rebuy 被拒（次数上限 2 次）', r.status === 400 && /次数上限/.test(r.data.error || ''), r.data);

  console.log('--- C3. 截止级别 ---');
  const tRb2 = mkTournament('t_rb2', { rebuyEnabled: true, rebuyMaxLevels: 1, rebuyMaxTimes: 0, rebuyAmount: 100, entryTickets: 1, rebuyTickets: 1 });
  await injectTournament(ws, tRb2);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_rb2' }) });
  ok('B 报名 t_rb2', r.status === 200, r.data);
  let m2 = await getMirror('t_rb2');
  let injected2 = JSON.parse(JSON.stringify(m2));
  injected2.status = 'running';
  injected2.currentLevel = 2; // 已超过 rebuyMaxLevels=1
  injected2.players = (injected2.players || []).map(p => p.memberId === idB ? { ...p, status: 'eliminated' } : p);
  injected2._ts = Date.now() + 5000;
  await injectTournament(ws, injected2);
  r = await api('/api/rebuy', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_rb2' }) });
  ok('超过 Rebuy 截止级别被拒', r.status === 400 && /级别/.test(r.data.error || ''), r.data);

  ws.close();
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
