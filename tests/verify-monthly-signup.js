/**
 * 月赛报名规则验证：月票为硬门槛（必须 1 张），门票按赛事设置可选（可为 0）
 *  1. 注册用户（初始 0 月票）
 *  2. 推送两场月赛镜像：A 场 entryTickets=0；B 场 entryTickets=2
 *  3. A 场无月票报名 → 拒绝（月票不足）
 *  4. 管理员发 1 张月票 → A 场报名成功：月票 -1、实扣门票 0
 *  5. A 场退赛（开赛在 30 分钟以后）→ 月票返还
 *  6. B 场：有月票但无门票 → 拒绝（门票不足）；发 2 张门票后报名成功 → 月票 -1、门票 -2
 * 用法: API_BASE=http://127.0.0.1:PORT node tests/verify-monthly-signup.js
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

const futureIso = (minutes) => new Date(Date.now() + minutes * 60 * 1000).toISOString();

(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN, r.data);
  if (!ADMIN_TOKEN) { console.log(`\n结果: ${passed} 通过, ${failed} 失败`); process.exitCode = 1; return; }

  // 注册选手（初始 0 月票 / 0 门票）
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '月赛选手', phone: '13900000201', password: 'abc123', email: 'monthlysignup1@test.local' }) });
  const utoken = r.data.token, uid = r.data.user && r.data.user.id;
  ok('注册选手成功', r.status === 200 && !!utoken && !!uid, r.data);
  ok('初始月票为 0', r.data.user && r.data.user.monthlyTickets === 0, r.data.user && r.data.user.monthlyTickets);

  // 推送两场月赛镜像（未开赛，可退赛）
  const base = { type: 'monthly', status: 'pending', tableSize: 9, maxPlayers: 90, buyIn: 0, startingStack: 20000, blindStructureName: '标准', payoutPlaces: 3 };
  r = await api('/api/admin/mirror', {
    method: 'POST',
    body: JSON.stringify({
      tournaments: [
        Object.assign({}, base, { id: 't_monthly_free', name: '月赛·免门票场', entryTickets: 0, startTime: futureIso(180), players: [] }),
        Object.assign({}, base, { id: 't_monthly_tk', name: '月赛·需门票场', entryTickets: 2, startTime: futureIso(240), players: [] }),
      ],
    }),
  });
  ok('推送两场月赛镜像', r.status === 200, r.data);

  // ① 无月票 → 拒绝
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_monthly_free' }) });
  ok('无月票报名月赛被拒绝', r.status === 400 && /月票不足/.test(String(r.data.error || '')), r.data);
  ok('拒绝时提示含「月票」', /月票/.test(String(r.data.error || '')), r.data.error);

  // ② 发 1 张月票 → 报名成功，月票 -1，实扣门票 0
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: uid, count: 1, kind: 'monthly' }) });
  ok('管理员发放 1 张月票', r.status === 200, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_monthly_free' }) });
  ok('有月票后报名免门票月赛成功', r.status === 200, r.data);
  ok('报名后月票扣减为 0', r.data.user && r.data.user.monthlyTickets === 0, r.data.user && r.data.user.monthlyTickets);
  ok('支付方式标记为 monthly_ticket', r.data.player && r.data.player.paymentMethod === 'monthly_ticket', r.data.player && r.data.player.paymentMethod);
  ok('免门票场实扣门票为 0', r.data.player && Number(r.data.player.entryTicketsPaid) === 0, r.data.player && r.data.player.entryTicketsPaid);

  // ③ 退赛 → 月票返还
  r = await api('/api/withdraw', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_monthly_free' }) });
  ok('月赛退赛成功', r.status === 200, r.data);
  ok('退赛后月票返还为 1', r.data.user && r.data.user.monthlyTickets === 1, r.data.user && r.data.user.monthlyTickets);

  // ④ 需门票场：有月票无门票 → 拒绝
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_monthly_tk' }) });
  ok('无门票报名需门票月赛被拒绝', r.status === 400 && /门票不足/.test(String(r.data.error || '')), r.data);

  // ⑤ 发 2 张门票 → 报名成功：月票 -1、门票 -2
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: uid, count: 2, kind: 'ticket' }) });
  ok('管理员发放 2 张门票', r.status === 200, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_monthly_tk' }) });
  ok('月票 + 门票齐备后报名成功', r.status === 200, r.data);
  ok('月票再扣 1 张为 0', r.data.user && r.data.user.monthlyTickets === 0, r.data.user && r.data.user.monthlyTickets);
  const st = (r.data.user.storeAssetList || []).reduce((s, x) => s + (Number(x.ticket) || 0), 0);
  ok('门店门票扣减 2 张为 0', st === 0, r.data.user.storeAssetList);
  ok('实扣门票记录为 2', r.data.player && Number(r.data.player.entryTicketsPaid) === 2, r.data.player && r.data.player.entryTicketsPaid);

  // ⑥ 普通赛事（日赛）门票设为 0 = 免费报名：0 门票也能报名，不扣任何资产
  r = await api('/api/admin/mirror', {
    method: 'POST',
    body: JSON.stringify({
      tournaments: [Object.assign({}, base, { id: 't_free_daily', name: '免费日赛', type: 'daily', entryTickets: 0, startTime: futureIso(300), players: [] })],
    }),
  });
  ok('推送 0 门票日赛', r.status === 200, r.data);
  r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: utoken, tournamentId: 't_free_daily' }) });
  ok('0 门票赛事可免费报名成功', r.status === 200, r.data);
  ok('免费报名实扣门票为 0', r.data.player && Number(r.data.player.entryTicketsPaid) === 0, r.data.player && r.data.player.entryTicketsPaid);
  const stFree = (r.data.user.storeAssetList || []).reduce((s, x) => s + (Number(x.ticket) || 0), 0);
  ok('免费报名后门票仍为 0（未被扣成负数）', stFree === 0, r.data.user.storeAssetList);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
})();
