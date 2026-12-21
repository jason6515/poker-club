/**
 *
 * 背景：大屏 renderRewardInfo 的奖励表上界取 max(payoutPlaces, 自定义奖励最大名次)，
 * 因此即使 payoutPlaces=0，只要某名次配了自定义奖励（奖杯/酒水等实体奖品），大屏也会展示。
 * 服务器 recordTournamentHistory 必须与该展示口径一致，否则出现「大屏显示了、选手却没拿到」。
 *
 * 断言矩阵：
 *   A 组 payoutPlaces=0 + 自定义奖励：数字奖励（门票/月票/积分）一律不发；自定义奖励按名次照发。
 *   B 组 payoutPlaces=2 + 自定义奖励配在第 3 名：前 2 名拿数字奖励，第 3 名只拿自定义奖励。
 *   历史快照 standings[].cash 与选手 history[] 两处口径必须一致（共用 computeRewardsForPosition）。
 *
 * 用法: PORT=xxxx node tests/verify-custom-reward-award.js
 */
const WebSocket = require('ws');
const PORT = process.env.PORT || '19096';
const HOST = process.env.BASE_HOST || '127.0.0.1';
const BASE = process.env.API_BASE || `http://${HOST}:${PORT}`;
const WS_URL = process.env.WS_URL || `ws://${HOST}:${PORT}`;

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}

let ADMIN_TOKEN = null;
async function api(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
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
async function adminLogin() {
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败');
}
// 取某选手在某场比赛的历史条目
function histOf(user, tid) {
  return (user.history || []).find(h => h.tournamentId === tid) || null;
}
// 把 customRewards 数组转成 { 名称: 数量 } 便于断言
function customMap(list) {
  const m = {};
  (list || []).forEach(c => { m[c.name] = c.value; });
  return m;
}

(async () => {
  console.log('=== 0. 管理员登录 ===');
  await adminLogin();
  const ws = await connectWS(ADMIN_TOKEN);

  console.log('=== 1. 注册三位线上选手 ===');
  const users = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ nickname: '奖励' + 'ABC'[i], phone: '1360000000' + (i + 1), password: 'abc123' , email: 'rw' + (i + 1) + '@test.local'}),
    });
    if (!r.data.token) throw new Error('注册失败: ' + JSON.stringify(r.data));
    users.push({ token: r.data.token, id: r.data.user.id, name: '奖励' + 'ABC'[i] });
  }
  ok('三位选手注册成功', users.length === 3 && users.every(u => u.id && u.token));
  ok('初始门票/月票均为 0', await (async () => {
    const r = await api('/api/me?token=' + users[0].token);
    return (r.data.user.tickets || 0) === 0 && (r.data.user.monthlyTickets || 0) === 0;
  })());

  // 构造比赛：A 存活夺冠、B 第 2、C 第 3
  const mkPlayers = () => ([
    { id: 'p_a', name: users[0].name, memberId: users[0].id, tableNo: 1, seatNo: 1, stack: 30000, status: 'playing', finishPosition: null, registeredAt: new Date().toISOString() },
    { id: 'p_b', name: users[1].name, memberId: users[1].id, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: new Date().toISOString() },
    { id: 'p_c', name: users[2].name, memberId: users[2].id, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: new Date().toISOString() },
  ]);

  // A 组：payoutPlaces = 0，但配置了自定义奖励 =========
  console.log('=== 2. A 组：奖励圈=0 + 自定义奖励（数字奖励不得发放，自定义奖励必须发放） ===');
  const TID_A = 't_cr_zero';
  const tA = {
    id: TID_A, name: '自定义奖励解耦赛A', type: 'daily', status: 'finished',
    buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000,
    currentLevel: 3, tableSize: 9, finishedAt: new Date().toISOString(),
    paymentMode: 'ticket', entryTickets: 1,
    // 奖励圈为 0：数字奖励数组即使有值也不应发放
    payoutPlaces: 0,
    payoutTickets: [5, 3, 1],
    payoutMonthlyTickets: [2, 1, 0],
    payoutPoints: [100, 60, 30],
    // 自定义奖励：第 1 名拿奖杯×1 + 威士忌×2，第 2 名拿威士忌×1，第 3 名无
    customRewards: [
      { id: 'cr1', name: '冠军奖杯', values: [1, 0, 0] },
      { id: 'cr2', name: '威士忌', values: [2, 1, 0] },
    ],
    players: mkPlayers(),
    _ts: Date.now() + 1000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_A, data: tA }));
  await sleep(600);

  let rA = await api('/api/me?token=' + users[0].token);
  let rB = await api('/api/me?token=' + users[1].token);
  let rC = await api('/api/me?token=' + users[2].token);
  const hA = histOf(rA.data.user, TID_A);
  const hB = histOf(rB.data.user, TID_A);
  const hC = histOf(rC.data.user, TID_A);

  ok('A 组三人均已生成历史条目', !!hA && !!hB && !!hC, { hA: !!hA, hB: !!hB, hC: !!hC });
  ok('A 组冠军名次为 1', hA && hA.position === 1, hA && hA.position);
  ok('A 组冠军门票奖励为 0（奖励圈=0 不发）', hA && hA.ticketsAwarded === 0, hA && hA.ticketsAwarded);
  ok('A 组冠军月票奖励为 0（奖励圈=0 不发）', hA && hA.monthlyAwarded === 0, hA && hA.monthlyAwarded);
  ok('A 组冠军积分为 0（奖励圈=0 不发）', hA && hA.points === 0, hA && hA.points);
  ok('A 组冠军自定义奖励含 2 项', hA && Array.isArray(hA.customRewards) && hA.customRewards.length === 2, hA && hA.customRewards);
  const cmA = customMap(hA && hA.customRewards);
  ok('A 组冠军获得 冠军奖杯×1', cmA['冠军奖杯'] === 1, cmA);
  ok('A 组冠军获得 威士忌×2', cmA['威士忌'] === 2, cmA);
  const cmB = customMap(hB && hB.customRewards);
  ok('A 组第2名仅获得 威士忌×1', hB && hB.customRewards.length === 1 && cmB['威士忌'] === 1, hB && hB.customRewards);
  ok('A 组第2名无奖杯', cmB['冠军奖杯'] === undefined, cmB);
  ok('A 组第3名无自定义奖励（该名次值为 0）', hC && Array.isArray(hC.customRewards) && hC.customRewards.length === 0, hC && hC.customRewards);
  ok('A 组第3名 cashed=false', hC && hC.cashed === false, hC && hC.cashed);

  ok('A 组结算后冠军门票余额仍为 0（实体奖品不进数字余额）', (rA.data.user.tickets || 0) === 0, rA.data.user.tickets);
  ok('A 组结算后冠军月票余额仍为 0', (rA.data.user.monthlyTickets || 0) === 0, rA.data.user.monthlyTickets);
  const txA = (rA.data.user.transactions || []).map(x => x.type);
  ok('A 组无 ticket_award 流水', !txA.includes('ticket_award'), txA);
  ok('A 组无 monthly_ticket_award 流水', !txA.includes('monthly_ticket_award'), txA);
  ok('A 组冠军统计积分为 0', (rA.data.user.stats || {}).points === 0, rA.data.user.stats);

  console.log('=== 3. A 组历史快照 standings.cash 与选手历史口径一致 ===');
  let snap = await api('/api/tournament-history/' + TID_A);
  ok('A 组历史快照可读取', snap.status === 200 && Array.isArray(snap.data.standings), snap.status);
  const sA = (snap.data.standings || []).find(s => s.position === 1);
  const sB = (snap.data.standings || []).find(s => s.position === 2);
  const sC = (snap.data.standings || []).find(s => s.position === 3);
  ok('快照第1名 cash 不为 null（有自定义奖励即应保留）', sA && sA.cash !== null && sA.cash !== undefined, sA && sA.cash);
  ok('快照第1名 cash.tickets/monthly/points 均为 0', sA && sA.cash && sA.cash.tickets === 0 && sA.cash.monthly === 0 && sA.cash.points === 0, sA && sA.cash);
  ok('快照第1名 cash.custom 含 2 项', sA && sA.cash && Array.isArray(sA.cash.custom) && sA.cash.custom.length === 2, sA && sA.cash && sA.cash.custom);
  ok('快照第1名 cash.custom 与选手历史 customRewards 完全一致',
    sA && sA.cash && JSON.stringify(customMap(sA.cash.custom)) === JSON.stringify(cmA), { snap: sA && sA.cash && customMap(sA.cash.custom), hist: cmA });
  ok('快照第2名 cash.custom 含 1 项', sB && sB.cash && sB.cash.custom.length === 1, sB && sB.cash);
  ok('快照第3名 cash 为 null（既不在奖励圈也无自定义奖励）', sC && sC.cash === null, sC && sC.cash);

  console.log('=== 4. A 组幂等：重复广播 finished 不重复发奖 ===');
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_A, data: { ...tA, _ts: Date.now() + 2000 } }));
  await sleep(500);
  rA = await api('/api/me?token=' + users[0].token);
  ok('A 组冠军历史仍只有 1 条', (rA.data.user.history || []).filter(h => h.tournamentId === TID_A).length === 1, (rA.data.user.history || []).length);
  ok('A 组冠军自定义奖励未翻倍', customMap(histOf(rA.data.user, TID_A).customRewards)['威士忌'] === 2, histOf(rA.data.user, TID_A).customRewards);

  // B 组：payoutPlaces = 2，自定义奖励配在圈外第 3 名 =========
  console.log('=== 5. B 组：奖励圈=2 + 自定义奖励配在第3名（圈内发数字，圈外仅发自定义） ===');
  const TID_B = 't_cr_mixed';
  const tB = {
    id: TID_B, name: '自定义奖励解耦赛B', type: 'weekly', status: 'finished',
    buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000,
    currentLevel: 5, tableSize: 9, finishedAt: new Date().toISOString(),
    paymentMode: 'ticket', entryTickets: 1,
    payoutPlaces: 2,
    payoutTickets: [3, 2, 1],
    payoutMonthlyTickets: [1, 0, 0],
    payoutPoints: [50, 30, 10],
    // 自定义奖励只配第 3 名（奖励圈之外）
    customRewards: [{ id: 'cr3', name: '纪念徽章', values: [0, 0, 1] }],
    players: mkPlayers(),
    _ts: Date.now() + 3000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_B, data: tB }));
  await sleep(600);

  rA = await api('/api/me?token=' + users[0].token);
  rB = await api('/api/me?token=' + users[1].token);
  rC = await api('/api/me?token=' + users[2].token);
  const bA = histOf(rA.data.user, TID_B);
  const bB = histOf(rB.data.user, TID_B);
  const bC = histOf(rC.data.user, TID_B);

  ok('B 组冠军门票奖励 3', bA && bA.ticketsAwarded === 3, bA && bA.ticketsAwarded);
  ok('B 组冠军月票奖励 1', bA && bA.monthlyAwarded === 1, bA && bA.monthlyAwarded);
  ok('B 组冠军积分 50', bA && bA.points === 50, bA && bA.points);
  ok('B 组冠军无自定义奖励（第1名值为 0）', bA && bA.customRewards.length === 0, bA && bA.customRewards);
  ok('B 组冠军 cashed=true', bA && bA.cashed === true, bA && bA.cashed);
  ok('B 组第2名门票奖励 2 / 积分 30 / 月票 0', bB && bB.ticketsAwarded === 2 && bB.points === 30 && bB.monthlyAwarded === 0, bB);
  ok('B 组第3名门票奖励 0（圈外不发数字奖励）', bC && bC.ticketsAwarded === 0, bC && bC.ticketsAwarded);
  ok('B 组第3名积分 0（圈外不发数字奖励）', bC && bC.points === 0, bC && bC.points);
  ok('B 组第3名获得 纪念徽章×1（自定义奖励与奖励圈解耦）',
    bC && bC.customRewards.length === 1 && customMap(bC.customRewards)['纪念徽章'] === 1, bC && bC.customRewards);
  ok('B 组第3名 cashed=false（自定义奖励不算进圈）', bC && bC.cashed === false, bC && bC.cashed);

  ok('B 组结算后冠军门票余额为 3', (rA.data.user.tickets || 0) === 3, rA.data.user.tickets);
  ok('B 组结算后冠军月票余额为 1', (rA.data.user.monthlyTickets || 0) === 1, rA.data.user.monthlyTickets);
  ok('B 组结算后第3名门票余额仍为 0', (rC.data.user.tickets || 0) === 0, rC.data.user.tickets);
  const txA2 = (rA.data.user.transactions || []);
  const awardTx = txA2.find(x => x.type === 'ticket_award');
  const mAwardTx = txA2.find(x => x.type === 'monthly_ticket_award');
  ok('B 组产生 ticket_award 流水（+3 张）', !!awardTx && awardTx.ticketCount === 3, awardTx);
  ok('B 组产生 monthly_ticket_award 流水（+1 张）', !!mAwardTx && mAwardTx.ticketCount === 1, mAwardTx);
  ok('B 组冠军统计积分累计为 50', (rA.data.user.stats || {}).points === 50, rA.data.user.stats);

  console.log('=== 6. B 组历史快照 standings.cash 校验 ===');
  snap = await api('/api/tournament-history/' + TID_B);
  const bs1 = (snap.data.standings || []).find(s => s.position === 1);
  const bs3 = (snap.data.standings || []).find(s => s.position === 3);
  ok('B 组快照第1名 cash.tickets=3 / monthly=1 / points=50',
    bs1 && bs1.cash && bs1.cash.tickets === 3 && bs1.cash.monthly === 1 && bs1.cash.points === 50, bs1 && bs1.cash);
  ok('B 组快照第1名 cash.custom 为空数组', bs1 && bs1.cash && Array.isArray(bs1.cash.custom) && bs1.cash.custom.length === 0, bs1 && bs1.cash);
  ok('B 组快照第3名 cash 不为 null（有自定义奖励）', bs3 && bs3.cash !== null && bs3.cash !== undefined, bs3 && bs3.cash);
  ok('B 组快照第3名 cash 数字奖励全为 0',
    bs3 && bs3.cash && bs3.cash.tickets === 0 && bs3.cash.monthly === 0 && bs3.cash.points === 0, bs3 && bs3.cash);
  ok('B 组快照第3名 cash.custom 含 纪念徽章×1',
    bs3 && bs3.cash && customMap(bs3.cash.custom)['纪念徽章'] === 1, bs3 && bs3.cash && bs3.cash.custom);
  ok('B 组快照保留 customRewards 配置（供历史详情重绘奖励表）',
    Array.isArray(snap.data.tournament.customRewards) && snap.data.tournament.customRewards.length === 1, snap.data.tournament && snap.data.tournament.customRewards);
  ok('B 组快照保留 payoutPlaces=2', snap.data.tournament && snap.data.tournament.payoutPlaces === 2, snap.data.tournament && snap.data.tournament.payoutPlaces);

  // C 组：无任何奖励配置 → cash 必须为 null，不得凭空产生空对象 =========
  console.log('=== 7. C 组：无奖励配置时 cash 必须为 null ===');
  const TID_C = 't_cr_none';
  const tC = {
    id: TID_C, name: '无奖励赛C', type: 'entertainment', status: 'finished',
    buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 5000,
    currentLevel: 2, tableSize: 9, finishedAt: new Date().toISOString(),
    paymentMode: 'ticket', entryTickets: 1,
    payoutPlaces: 0, payoutTickets: [], payoutMonthlyTickets: [], payoutPoints: [], customRewards: [],
    players: mkPlayers(),
    _ts: Date.now() + 4000,
  };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_C, data: tC }));
  await sleep(600);
  rA = await api('/api/me?token=' + users[0].token);
  const cA = histOf(rA.data.user, TID_C);
  ok('C 组仍生成历史条目（参赛记录不丢）', !!cA, cA);
  ok('C 组自定义奖励为空数组', cA && Array.isArray(cA.customRewards) && cA.customRewards.length === 0, cA && cA.customRewards);
  ok('C 组各项奖励均为 0', cA && cA.ticketsAwarded === 0 && cA.monthlyAwarded === 0 && cA.points === 0, cA);
  snap = await api('/api/tournament-history/' + TID_C);
  const allNull = (snap.data.standings || []).every(s => s.cash === null);
  ok('C 组快照所有名次 cash 均为 null', allNull, (snap.data.standings || []).map(s => s.cash));
  ok('C 组结算后冠军门票余额未变（仍为 3）', (rA.data.user.tickets || 0) === 3, rA.data.user.tickets);

  console.log('=== 8. 服务器发奖与快照共用同一计算函数（静态防回归） ===');
  const fs = require('fs');
  const path = require('path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server', 'sync-server.js'), 'utf8');
  ok('存在统一奖励计算函数 computeRewardsForPosition', /computeRewardsForPosition\s*=\s*\(position\)\s*=>/.test(srv));
  const callCount = (srv.match(/computeRewardsForPosition\(/g) || []).length;
  ok('computeRewardsForPosition 至少被调用 2 次（发奖 + 快照）', callCount >= 2, callCount);
  ok('自定义奖励计算不再被 inPayout 门控',
    !/inPayout\s*&&\s*Array\.isArray\(t\.customRewards\)/.test(srv));
  ok('快照 cash 条件已覆盖「仅有自定义奖励」场景',
    /cash:\s*\(r\.inPayout\s*\|\|\s*r\.custom\.length\)/.test(srv));

  ws.close();
  console.log('');
  console.log(`结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
