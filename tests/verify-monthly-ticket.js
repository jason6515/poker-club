/**
 * 验证：周赛/月赛奖励圈发放月票（monthlyTickets / monthlyAwarded）
 * 运行: node tests/verify-monthly-ticket.js  (需先启动服务器)
 */
const WebSocket = require('ws');
const BASE = process.env.API_BASE || 'http://127.0.0.1:9123';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:9123';
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail) : '')); }
}
let ADMIN_TOKEN = null;
async function api(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {}; try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    ws.on('open', () => resolve(ws)); ws.on('error', reject);
  });
}
(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN);

  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '周赛A', phone: '13900000101', password: 'abc123' , email: 'rverifymonthl1@test.local'}) });
  const tokenA = r.data.token, idA = r.data.user.id;
  ok('注册用户', r.status === 200 && tokenA, r.data);
  ok('初始月票为 0', r.data.user.monthlyTickets === 0, r.data.user);

  const ws = await connectWS(ADMIN_TOKEN);
  // 周赛：3 人进圈，门票递减，月票递减，积分递减
  const t = {
    id: 't_weekly01', name: '周赛验证', status: 'finished', currentLevel: 3,
    tableSize: 9, finishedAt: new Date().toISOString(), payoutPlaces: 3,
    payoutTickets: ['2', '1', '0'], payoutMonthlyTickets: ['3', '2', '1'], payoutPoints: ['100', '60', '30'],
    players: [
      { id: 'p1', name: '周赛A', memberId: idA, tableNo: 1, seatNo: 1, stack: 5000, status: 'playing', finishPosition: null, registeredAt: new Date().toISOString() },
      { id: 'p2', name: '乙', memberId: null, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: new Date().toISOString() },
      { id: 'p3', name: '丙', memberId: null, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: new Date().toISOString() },
    ],
    _ts: Date.now() + 1000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
  await sleep(600);

  r = await api('/api/me?token=' + tokenA);
  const u = r.data.user;
  ok('冠军获月票 +3', u.monthlyTickets === 3, { monthlyTickets: u.monthlyTickets, tx: u.transactions });
  const hist = u.history || [];
  ok('历史含月票奖励记录', hist.length === 1 && hist[0].monthlyAwarded === 3, hist[0]);
  ok('历史含门票奖励 2', hist[0] && hist[0].ticketsAwarded === 2, hist[0]);
  ok('历史含积分 100', hist[0] && hist[0].points === 100, hist[0]);
  const hasMonthlyAwardTx = (u.transactions || []).some(x => x.type === 'monthly_ticket_award' && x.ticketCount === 3);
  ok('月票奖励流水已记录', hasMonthlyAwardTx, u.transactions);

  // 历史详情快照也带 cash.monthly
  r = await api('/api/tournament-history/' + t.id);
  const myStanding = (r.data.standings || []).find(s => s.memberId === idA);
  ok('历史详情 cash.monthly=3', myStanding && myStanding.cash && myStanding.cash.monthly === 3, myStanding);

  ws.close();
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
