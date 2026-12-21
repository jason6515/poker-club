/**
 * 特殊奖品（月赛等文字奖品 · 管理员手动发放）验证
 *  1. 注册 3 名选手
 *  2. 推送一场已结束、配置了特殊奖品的月赛（第 1 名「奖杯+T恤」、第 3 名「纪念徽章」）
 *  3. 结算后 /api/admin/special-prizes/pending 出现 2 条待发放（不自动发放）
 *  4. 选手战绩里带 specialPrize 且 specialPrizeIssued=false
 *  5. 标记已发放后清单减少、战绩标记为已发放
 * 用法: API_BASE=http://127.0.0.1:PORT node tests/verify-special-prizes.js
 */
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19096}`;

let passed = 0, failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail).slice(0, 400) : '')); }
};

let ADMIN_TOKEN = null;
async function api(path, options, token) {
  const headers = { 'Content-Type': 'application/json' };
  const tk = token !== undefined ? token : ADMIN_TOKEN;
  if (tk && path.startsWith('/api/admin/')) headers['x-admin-token'] = tk;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN, r.data);
  if (!ADMIN_TOKEN) { console.log(`\n结果: ${passed} 通过, ${failed} 失败`); process.exitCode = 1; return; }

  const users = [];
  for (let i = 1; i <= 3; i++) {
    r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '奖品牌选手' + i, phone: '1390000030' + i, password: 'abc123', email: `sprize${i}@test.local` }) });
    ok(`注册选手 ${i}`, r.status === 200 && r.data.user && r.data.user.id, r.data);
    if (r.data.user) users.push({ id: r.data.user.id, token: r.data.token });
  }
  if (users.length !== 3) { console.log(`\n结果: ${passed} 通过, ${failed} 失败`); process.exitCode = 1; return; }

  const now = new Date().toISOString();
  const t = {
    id: 't_sp_monthly', name: '特殊奖品月赛', type: 'monthly', status: 'finished',
    tableSize: 9, startingStack: 20000, entryTickets: 0, payoutPlaces: 3,
    payoutTickets: ['0', '0', '0'], payoutMonthlyTickets: ['0', '0', '0'], payoutPoints: ['100', '60', '30'],
    specialPrizes: [{ place: 1, prize: '奖杯 + 纪念 T 恤' }, { place: 3, prize: '纪念徽章' }],
    startTime: now, finishedAt: now,
    players: [
      { id: 'p1', name: '奖品牌选手1', memberId: users[0].id, tableNo: 1, seatNo: 1, stack: 30000, status: 'playing', finishPosition: null, registeredAt: now },
      { id: 'p2', name: '奖品牌选手2', memberId: users[1].id, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: now },
      { id: 'p3', name: '奖品牌选手3', memberId: users[2].id, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: now },
    ],
  };
  r = await api('/api/admin/mirror', { method: 'POST', body: JSON.stringify({ tournaments: [t] }) });
  ok('推送并结算月赛', r.status === 200, r.data);

  // 待发放清单：2 条（第 1 名 + 第 3 名），第 2 名没有配置 → 不出现
  r = await api('/api/admin/special-prizes/pending');
  const pend = r.data.pending || [];
  ok('待发放清单 200', r.status === 200, r.data);
  ok('待发放共 2 条', pend.filter(x => x.tournamentId === 't_sp_monthly').length === 2, pend);
  ok('第 1 名奖品正确', pend.some(x => x.userId === users[0].id && x.prize === '奖杯 + 纪念 T 恤' && x.position === 1), pend);
  ok('未配置名次不产生记录', !pend.some(x => x.userId === users[1].id), pend);

  // 选手战绩：带 specialPrize 且未发放
  r = await api('/api/me/history?season=__all__&token=' + encodeURIComponent(users[0].token));
  const h1 = ((r.data.history) || []).find(x => x && x.tournamentId === 't_sp_monthly');
  ok('冠军战绩含特殊奖品', h1 && h1.specialPrize === '奖杯 + 纪念 T 恤', h1 && h1.specialPrize);
  ok('特殊奖品初始为待发放', h1 && h1.specialPrizeIssued === false, h1 && h1.specialPrizeIssued);

  // 标记已发放
  r = await api('/api/admin/special-prizes/issue', { method: 'POST', body: JSON.stringify({ userId: users[0].id, tournamentId: 't_sp_monthly' }) });
  ok('标记已发放成功', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/admin/special-prizes/pending');
  const pend2 = (r.data.pending || []).filter(x => x.tournamentId === 't_sp_monthly');
  ok('清单减为 1 条', pend2.length === 1, pend2);
  ok('剩下的是第 3 名', pend2[0] && pend2[0].userId === users[2].id, pend2[0]);

  r = await api('/api/me/history?season=__all__&token=' + encodeURIComponent(users[0].token));
  const h2 = ((r.data.history) || []).find(x => x && x.tournamentId === 't_sp_monthly');
  ok('战绩标记为已发放', h2 && h2.specialPrizeIssued === true, h2 && h2.specialPrizeIssued);

  // 重复标记幂等
  r = await api('/api/admin/special-prizes/issue', { method: 'POST', body: JSON.stringify({ userId: users[0].id, tournamentId: 't_sp_monthly' }) });
  ok('重复标记幂等', r.status === 200, r.data);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
})();
