/**
 * 退赛规则 端到端测试
 * 覆盖：
 *  1. 距开赛 > 30 分钟：正常退赛退门票（票制）
 *  2. 距开赛不足 30 分钟：禁止退赛，门票不退回
 *  3. 无 startTime 的老数据：可正常退赛（兼容）
 *  4. 比赛已开始（running）：禁止退赛
 *  5. 已暂停（paused）：禁止退赛
 *  6. 被淘汰选手：禁止退赛退费（核心漏洞修复）
 * 运行：PORT=<port> node tests/api-withdraw-rule-test.js
 */
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19094}`;
const WS_URL = (process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 19094}`);

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra).slice(0, 300) : ''); }
}

let ADMIN_TOKEN = null;
async function adminLogin() {
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败');
  console.log('管理员已就绪');
}

async function api(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, {
    headers,
    ...(options || {}),
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new (require('ws'))(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', reject);
  });
}

const wait = ms => new Promise(r => setTimeout(r, ms));

// 构造比赛对象并广播注入镜像
async function injectTournament(ws, t) {
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
  await wait(500);
}

// 从服务器镜像拉取比赛
async function getMirror(tid) {
  const r = await api('/api/tournaments', null, 'GET');
  return r.data.tournaments.find(x => x.id === tid) || null;
}

async function main() {
  console.log('=== 退赛规则测试 ===\n');
  await adminLogin();

  // 准备 -------
  console.log('--- 1. 准备账号（票制：充值后兑换门票） ---');
  let r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '退赛用户A', phone: '13600000001', password: 'abc123' , email: 'rapiwithdrawr1@test.local'}) });
  ok('注册用户A', r.status === 200 && r.data.user.id, r.data);
  const userA = r.data.user, tokenA = r.data.token;
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '退赛用户B', phone: '13600000002', password: 'abc123' , email: 'rapiwithdrawr2@test.local'}) });
  ok('注册用户B', r.status === 200 && r.data.user.id, r.data);
  const userB = r.data.user, tokenB = r.data.token;
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: userA.id, amount: 1000 }) });
  ok('用户A充值1000', r.status === 200 && r.data.user.balance === 1000, r.data);
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: userB.id, amount: 1000 }) });
  ok('用户B充值1000', r.status === 200, r.data);
  // 票制：报名扣门票。各兑换 10 张（100×10=1000，余额归零）
  r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: tokenA, count: 10 }) });
  ok('A兑换10张门票', r.status === 200 && r.data.user.tickets === 10, r.data);
  r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: tokenB, count: 10 }) });
  ok('B兑换10张门票', r.status === 200 && r.data.user.tickets === 10, r.data);

  const ws = await connectWS(ADMIN_TOKEN);
  const mkTournament = (id, extra) => ({
    id, name: '退赛规则赛', status: 'pending',
    buyIn: 300, entryFee: 0, startingStack: 10000, tableSize: 9,
    paymentMode: 'ticket', rebuyEnabled: false, addonEnabled: false,
    entryTickets: 1, rebuyTickets: 1, addonTickets: 1,
    players: [], currentLevel: 0, createdAt: new Date().toISOString(),
    _ts: Date.now(), ...extra,
  });

  // 2. 正常退赛（距开赛 > 30 分钟） -------
  console.log('--- 2. 距开赛超过30分钟可退赛 ---');
  const t1 = mkTournament('t_wd1', { startTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
  await injectTournament(ws, t1);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd1' }) });
  ok('A报名成功（门票10→9）', r.status === 200 && r.data.user.tickets === 9, r.data);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd1' }) });
  ok('A退赛成功', r.status === 200, r.data);
  ok('门票退回（9→10）', r.status === 200 && r.data.user.tickets === 10, r.data.user);

  // 3. 距开赛不足 30 分钟禁止退赛 -------
  console.log('--- 3. 距开赛不足30分钟禁止退赛 ---');
  const t2 = mkTournament('t_wd2', { startTime: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
  await injectTournament(ws, t2);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd2' }) });
  ok('A报名成功（门票10→9）', r.status === 200 && r.data.user.tickets === 9, r.data);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd2' }) });
  ok('退赛被拒(400)', r.status === 400, r.data);
  ok('错误提示含"30 分钟"', /30 分钟/.test(r.data.error || ''), r.data);
  r = await api('/api/me?token=' + tokenA, null, 'GET');
  ok('门票未退回（仍9）', r.data.user.tickets === 9, r.data.user);

  // 4. 无 startTime 老数据兼容 -------
  console.log('--- 4. 无开赛时间（老数据）可正常退赛 ---');
  const t3 = mkTournament('t_wd3', {});
  await injectTournament(ws, t3);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd3' }) });
  ok('A报名成功（门票9→8）', r.status === 200 && r.data.user.tickets === 8, r.data);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd3' }) });
  ok('退赛成功（兼容）', r.status === 200 && r.data.user.tickets === 9, r.data);

  // 5. 比赛已开始（running）禁止退赛 -------
  console.log('--- 5. 比赛已开始禁止退赛 ---');
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd1' }) });
  ok('A重新报名t_wd1（门票9→8）', r.status === 200 && r.data.user.tickets === 8, r.data);
  const t1m = await getMirror('t_wd1');
  const t1running = JSON.parse(JSON.stringify(t1m));
  t1running.status = 'running';
  t1running.players = (t1running.players || []).map(p => ({ ...p, status: 'playing' }));
  t1running._ts = Date.now() + 5000;
  await injectTournament(ws, t1running);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd1' }) });
  ok('running 状态退赛被拒(400)', r.status === 400, r.data);
  ok('错误提示含"已开始"', /已开始/.test(r.data.error || ''), r.data);
  r = await api('/api/me?token=' + tokenA, null, 'GET');
  ok('门票未退回（仍8）', r.data.user.tickets === 8, r.data.user);

  // 6. 已暂停（paused）禁止退赛 -------
  console.log('--- 6. 暂停状态禁止退赛 ---');
  const t1paused = JSON.parse(JSON.stringify(t1running));
  t1paused.status = 'paused';
  t1paused._ts = Date.now() + 10000;
  await injectTournament(ws, t1paused);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_wd1' }) });
  ok('paused 状态退赛被拒(400)', r.status === 400 && /已开始/.test(r.data.error || ''), r.data);

  // 7. 被淘汰选手禁止退赛退款（核心修复） -------
  console.log('--- 7. 被淘汰选手禁止退赛退款 ---');
  const t4 = mkTournament('t_wd4', { startTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
  await injectTournament(ws, t4);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_wd4' }) });
  ok('B报名成功（门票10→9）', r.status === 200 && r.data.user.tickets === 9, r.data);
  const t4m = await getMirror('t_wd4');
  const t4running = JSON.parse(JSON.stringify(t4m));
  t4running.status = 'running';
  t4running.players = (t4running.players || []).map(p => p.memberId === userB.id ? { ...p, status: 'eliminated' } : p);
  t4running._ts = Date.now() + 5000;
  await injectTournament(ws, t4running);
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_wd4' }) });
  ok('被淘汰选手退赛被拒(400)', r.status === 400, r.data);
  ok('错误提示含"淘汰"', /淘汰/.test(r.data.error || ''), r.data);
  r = await api('/api/me?token=' + tokenB, null, 'GET');
  ok('被淘汰退赛不退还门票（仍9）', r.data.user.tickets === 9, r.data.user);

  // 8. 管理端代退同样受限 -------
  console.log('--- 8. 管理端代退同样受限 ---');
  r = await api('/api/admin/withdraw', { method: 'POST', body: JSON.stringify({ userId: userB.id, tournamentId: 't_wd4' }) });
  ok('管理端对已淘汰选手退赛也被拒', r.status === 400 && /淘汰/.test(r.data.error || ''), r.data);

  ws.close();

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
