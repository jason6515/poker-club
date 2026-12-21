/**
 * 账号体系增强测试：
 * 1. /api/qr/register 返回局域网可访问地址（非 localhost）
 * 2. 注册 → 充值 → 兑换门票 → 报名扣门票 → 比赛结束 → 历史成绩自动记录
 * 3. 历史成绩幂等（重复广播 finished 不重复记录）
 * 4. 本地玩家（memberId null）不记录历史
 */
const WebSocket = require('ws');
const BASE = process.env.API_BASE || 'http://127.0.0.1:19092';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:19092';

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail) : '')); }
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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

(async () => {
  console.log('=== 0. 管理员登录 ===');
  await adminLogin();

  console.log('=== 1. 扫码注册二维码地址 ===');
  let r = await api('/api/qr/register');
  ok('qr/register 返回 host', r.status === 200 && r.data.host, r.data);
  ok('host 非 localhost/127.0.0.1', r.data.host && !/localhost|127\.0\.0\.1/.test(r.data.host), r.data.host);
  ok('registerUrl 指向独立注册页 /user/register', (r.data.registerUrl || '').includes('/user/register'), r.data.registerUrl);
  ok('alternatives 是数组', Array.isArray(r.data.alternatives), r.data);

  const ws = await connectWS(ADMIN_TOKEN);
  console.log('=== 2. 注册用户 A / B ===');
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '历史A', phone: '13700000001', password: 'abc123' , email: 'rapihistoryte1@test.local'}) });
  const tokenA = r.data.token, idA = r.data.user.id;
  ok('注册 A', r.status === 200 && tokenA, r.data);
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '历史B', phone: '13700000002', password: 'abc123' , email: 'rapihistoryte2@test.local'}) });
  const tokenB = r.data.token, idB = r.data.user.id;
  ok('注册 B', r.status === 200 && tokenB, r.data);

  console.log('=== 3. 管理端充值 A ¥1000 / B ¥500 并兑换门票 ===');
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: idA, amount: 1000 }) });
  ok('充值 A', r.status === 200 && r.data.user.balance === 1000, r.data);
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: idB, amount: 500 }) });
  ok('充值 B', r.status === 200 && r.data.user.balance === 500, r.data);
  // 票制：A 兑 9 张（余额 100），B 兑 4 张（余额 100）
  r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: tokenA, count: 9 }) });
  ok('A 兑换9张门票', r.status === 200 && r.data.user.tickets === 9 && r.data.user.balance === 100, r.data);
  r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: tokenB, count: 4 }) });
  ok('B 兑换4张门票', r.status === 200 && r.data.user.tickets === 4 && r.data.user.balance === 100, r.data);

  console.log('=== 4. 创建待开始比赛（4人：A/B + 2 本地玩家） ===');
  const t = {
    id: 't_hist01',
    name: '历史成绩测试赛',
    status: 'pending',
    buyIn: 100, entryFee: 0, startingStack: 10000,
    levelDuration: 900, currentLevel: 0, tableSize: 9,
    rebuyEnabled: true, rebuyAmount: 100, rebuyMaxLevels: 6,
    addonEnabled: true, addonAmount: 100, addonStack: 10000,
    paymentMode: 'ticket', entryTickets: 1,
    players: [
      { id: 'p_local1', name: '本地甲', memberId: null, tableNo: 1, seatNo: 1, stack: 10000, status: 'registered', registeredAt: new Date().toISOString() },
      { id: 'p_local2', name: '本地乙', memberId: null, tableNo: 1, seatNo: 2, stack: 10000, status: 'registered', registeredAt: new Date().toISOString() },
    ],
    _ts: Date.now() + 1000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
  await sleep(500);

  console.log('=== 5. A / B 报名（票制：扣门票） ===');
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenA, tournamentId: 't_hist01' }) });
  ok('A 报名成功且门票 9→8', r.status === 200 && r.data.user.tickets === 8, r.data);
  ok('A 自动入座', r.data.player && r.data.player.tableNo >= 1, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenB, tournamentId: 't_hist01' }) });
  ok('B 报名成功且门票 4→3', r.status === 200 && r.data.user.tickets === 3, r.data);

  console.log('=== 6. 比赛结束（A 冠军、B 亚军） ===');
  const now = new Date().toISOString();
  const finished = {
    id: 't_hist01',
    name: '历史成绩测试赛',
    status: 'finished',
    buyIn: 100, entryFee: 0, startingStack: 10000,
    currentLevel: 3, tableSize: 9, finishedAt: now,
    rebuyAmount: 100, addonAmount: 100,
    players: [
      { id: 'p_local1', name: '本地甲', memberId: null, tableNo: 1, seatNo: 1, stack: 0, status: 'eliminated', finishPosition: 4, registeredAt: new Date().toISOString() },
      { id: 'p_local2', name: '本地乙', memberId: null, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: new Date().toISOString() },
      { id: 'p_unknown', name: '历史A', memberId: idA, tableNo: 1, seatNo: 3, stack: 22000, status: 'playing', finishPosition: null, registeredAt: new Date().toISOString() },
      { id: 'p_unknown2', name: '历史B', memberId: idB, tableNo: 1, seatNo: 4, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: new Date().toISOString() },
    ],
    _ts: Date.now() + 2000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: 't_hist01', data: finished }));
  await sleep(500);

  console.log('=== 7. 验证历史成绩 ===');
  r = await api('/api/me?token=' + tokenA);
  const histA = (r.data.user.history || []);
  ok('A 有 1 条历史', histA.length === 1, histA);
  ok('A 冠军（position 1）', histA[0] && histA[0].position === 1, histA[0]);
  // 4人赛奖池 400，small 结构 [0.5,0.3,0.12,0.08] → 冠军 200
  ok('A 奖金 ¥200', histA[0] && histA[0].prize === 200, histA[0]);
  ok('A 结果含"冠军"', histA[0] && /冠军/.test(histA[0].result), histA[0]);

  r = await api('/api/me?token=' + tokenB);
  const histB = (r.data.user.history || []);
  ok('B 有 1 条历史', histB.length === 1, histB);
  ok('B 亚军（position 2）', histB[0] && histB[0].position === 2, histB[0]);
  ok('B 奖金 ¥120', histB[0] && histB[0].prize === 120, histB[0]);

  console.log('=== 8. 幂等：重复广播 finished 不重复记录 ===');
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: 't_hist01', data: { ...finished, _ts: Date.now() + 3000 } }));
  await sleep(500);
  r = await api('/api/me?token=' + tokenA);
  ok('A 历史仍 1 条（幂等）', (r.data.user.history || []).length === 1, r.data.user.history);

  console.log('=== 9. 流水完整性 ===');
  r = await api('/api/me?token=' + tokenA);
  const txTypes = (r.data.user.transactions || []).map(x => x.type);
  ok('A 有报名流水', txTypes.includes('ticket_use'), txTypes);
  ok('A 有充值流水', txTypes.includes('recharge'), txTypes);

  console.log('=== 10. Rebuy 流水记录（管理员代操作） ===');
  // 构造进行中的比赛镜像，A 已淘汰 → 管理员代 Rebuy → 应产生 rebuy 流水（扣 1 张门票）
  const tRebuy = {
    id: 't_rb01',
    name: 'Rebuy流水验证赛',
    status: 'running',
    currentLevel: 1,
    startedAt: new Date().toISOString(),
    tableSize: 9,
    entryTickets: 1, rebuyTickets: 1, addonTickets: 1,
    rebuyEnabled: true, rebuyMaxLevels: 6, rebuyMaxTimes: 3,
    blindStructure: [{ sb: 50, bb: 100, ante: 100 }],
    blindStructureName: '测试结构',
    startingStack: 10000,
    players: [{
      id: 'p_rb_a', name: '历史A', memberId: idA, tableNo: 1, seatNo: 1,
      stack: 0, status: 'eliminated', rebuyCount: 0, registeredAt: new Date().toISOString(),
    }],
    eliminationOrder: ['p_rb_a'],
    _ts: Date.now() + 5000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: 't_rb01', data: tRebuy }));
  await sleep(400);
  const ticketsBefore = r.data.user.tickets;
  r = await api('/api/admin/rebuy', { method: 'POST', body: JSON.stringify({ userId: idA, tournamentId: 't_rb01' }) });
  ok('管理员代 Rebuy 成功且扣 1 张门票', r.status === 200 && r.data.user.tickets === ticketsBefore - 1, { before: ticketsBefore, after: r.data.user && r.data.user.tickets });
  r = await api('/api/me?token=' + tokenA);
  const txs2 = r.data.user.transactions || [];
  const rebuyTx = txs2.find(x => x.type === 'rebuy');
  ok('Rebuy 流水已记录（-1 张门票）', !!rebuyTx && rebuyTx.ticketCount === -1, rebuyTx);
  ok('Rebuy 流水带比赛名', !!rebuyTx && /Rebuy流水验证赛/.test(rebuyTx.desc || ''), rebuyTx && rebuyTx.desc);

  ws.close();
  console.log('');
  console.log(`结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
