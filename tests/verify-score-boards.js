/**
 * 自定义积分类型（如「大师积分」）+ 独立榜单 守卫
 *
 * 背景：赛事奖励圈支持「带 scoreTypeId 的自定义积分列」，用于生成**独立于内置积分**的榜单；
 *      两者必须严格隔离：自定义积分不进资产台账、不写流水、不影响段位，也不出现在「自定义奖励」里。
 *
 * 断言矩阵：
 *   1. 积分类型可新建 / 重名被拒 / /api/config 下发（供前端渲染榜单切换）
 *   2. 赛事结算：scoreTypeId 列 → history.scores 落账；同一列**不得**再出现在 customRewards
 *   3. /api/rankings?board=<id> 独立榜单排序正确；内置积分榜（默认）完全不受影响
 *   4. 段位恒按内置积分计算（切榜单不改段位）
 *   5. 分赛季：两个赛季的榜单互相独立，__all__ = 终身累计
 *   6. /api/me 下发 scoreView（赛季 + 终身）
 *   7. 停用类型：不再出现在 /api/config 的切换列表中，但历史榜单仍可查询（数据不丢）
 *
 * 用法: API_BASE=http://127.0.0.1:PORT WS_URL=ws://127.0.0.1:PORT node tests/verify-score-boards.js
 */
const WebSocket = require('ws');
const PORT = process.env.PORT || '19097';
const HOST = process.env.BASE_HOST || '127.0.0.1';
const BASE = process.env.API_BASE || `http://${HOST}:${PORT}`;
const WS_URL = process.env.WS_URL || `ws://${HOST}:${PORT}`;

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 400) : '')); }
}
let ADMIN_TOKEN = null;
async function api(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {};
  try { data = await res.json(); } catch (e) { }
  return { status: res.status, data };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}
async function adminLogin() {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败');
}
const RUN = String(Date.now()).slice(-7);
const histOf = (user, tid) => (user.history || []).find(h => h.tournamentId === tid) || null;
const benchOf = (rankings, id) => (rankings || []).find(r => r.memberNo === id) || {};

(async () => {
  console.log('=== 0. 管理员登录 + 赛季准备 ===');
  await adminLogin();
  const ws = await connectWS(ADMIN_TOKEN);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const sNow = { id: 'sea_now', name: '本赛季', startAt: iso(now - 30 * 864e5), endAt: iso(now + 30 * 864e5) };
  const sOld = { id: 'sea_old', name: '上赛季', startAt: iso(now - 400 * 864e5), endAt: iso(now - 370 * 864e5) };
  let r = await api('/api/admin/seasons', { method: 'POST', body: JSON.stringify({ seasons: [sNow, sOld], defaultSeasonId: 'sea_now' }) });
  ok('赛季配置写入成功', r.status === 200, r.data);

  console.log('=== 1. 积分类型（大师积分） ===');
  r = await api('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name: '大师积分', icon: '👑', color: '#b07cff' }) });
  const ST = r.data.scoreType && r.data.scoreType.id;
  ok('新增积分类型成功且 id 形如 s_xxx', r.status === 200 && /^s_[A-Za-z0-9_-]{2,40}$/.test(ST || ''), r.data);
  r = await api('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name: '大师积分' }) });
  ok('同名类型被拒（避免出现两个同名榜单）', r.status === 400, r.data);
  r = await api('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name: '' }) });
  ok('空名称被拒', r.status === 400, r.data);
  r = await api('/api/config');
  ok('/api/config 下发 scoreTypes（选手端渲染榜单切换）',
    (r.data.scoreTypes || []).some(t => t.id === ST && t.name === '大师积分'), r.data.scoreTypes);

  console.log('=== 2. 注册选手 + 建两场赛事（本赛季 / 上赛季） ===');
  const users = [];
  for (let i = 0; i < 3; i++) {
    const rr = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ nickname: '榜' + 'ABC'[i], phone: '13700000' + (100 + i), password: 'abc123', email: `sb${RUN}${i}@test.local` }),
    });
    if (!rr.data.token) throw new Error('注册失败: ' + JSON.stringify(rr.data));
    users.push({ token: rr.data.token, id: rr.data.user.id, memberNo: rr.data.user.memberNo, name: '榜' + 'ABC'[i] });
  }
  ok('三位选手注册成功', users.length === 3);

  const mkPlayers = () => ([
    { id: 'p_a', name: users[0].name, memberId: users[0].id, tableNo: 1, seatNo: 1, stack: 30000, status: 'playing', finishPosition: null, registeredAt: iso(now) },
    { id: 'p_b', name: users[1].name, memberId: users[1].id, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: iso(now) },
    { id: 'p_c', name: users[2].name, memberId: users[2].id, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: iso(now) },
  ]);
  const mkT = (id, finishedAt, masterVals) => ({
    id, name: '大师积分赛 ' + id, type: 'daily', status: 'finished',
    buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000, currentLevel: 3, tableSize: 9,
    finishedAt, paymentMode: 'ticket', entryTickets: 1,
    payoutPlaces: 3, payoutTickets: [3, 2, 1], payoutMonthlyTickets: [0, 0, 0], payoutPoints: [10, 5, 1],
    // 自定义积分列（带 scoreTypeId）+ 一个普通自定义奖励列（不带）——两者必须分流
    customRewards: [
      { id: 'cr_master', name: '大师积分', scoreTypeId: ST, values: masterVals },
      { id: 'cr_cup', name: '冠军奖杯', values: [1, 0, 0] },
    ],
    players: mkPlayers(), _ts: Date.now() + 1000,
  });
  const TID_NOW = 't_sb_now', TID_OLD = 't_sb_old';
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_NOW, data: mkT(TID_NOW, iso(now), [100, 60, 30]) }));
  await sleep(500);
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID_OLD, data: mkT(TID_OLD, iso(now - 385 * 864e5), [50, 0, 0]) }));
  await sleep(700);

  const me = [];
  for (const u of users) { const rr = await api('/api/me?token=' + u.token); me.push(rr.data.user); }
  const hN = me.map(u => histOf(u, TID_NOW));
  const hO = me.map(u => histOf(u, TID_OLD));
  ok('本赛季赛事三人历史已生成', hN.every(Boolean), hN.map(h => !!h));
  ok('上赛季赛事三人历史已生成', hO.every(Boolean), hO.map(h => !!h));

  console.log('=== 3. 落账：scores 记录 / 不混入 customRewards ===');
  ok('冠军 history.scores 记 100', hN[0] && hN[0].scores && hN[0].scores[ST] === 100, hN[0] && hN[0].scores);
  ok('第2名 history.scores 记 60', hN[1] && hN[1].scores && hN[1].scores[ST] === 60, hN[1] && hN[1].scores);
  ok('第3名 history.scores 记 30', hN[2] && hN[2].scores && hN[2].scores[ST] === 30, hN[2] && hN[2].scores);
  ok('上赛季只有冠军拿 50', hO[0] && hO[0].scores && hO[0].scores[ST] === 50 && !(hO[1] && hO[1].scores && hO[1].scores[ST]), hO.map(h => h && h.scores));
  ok('自定义积分列不出现在 customRewards（不与自定义奖励混淆）',
    hN[0] && (hN[0].customRewards || []).every(c => c.name !== '大师积分'), hN[0] && hN[0].customRewards);
  ok('普通自定义奖励列照常发放（冠军奖杯×1）',
    hN[0] && (hN[0].customRewards || []).some(c => c.name === '冠军奖杯' && c.value === 1), hN[0] && hN[0].customRewards);
  ok('内置积分照常记账（冠军 10）', hN[0] && hN[0].points === 10, hN[0] && hN[0].points);
  const txTypes = (me[0].transactions || []).map(x => x.type);
  ok('自定义积分不写资产流水', txTypes.filter(t => t === 'score_award').length === 0, txTypes.slice(-5));

  console.log('=== 4. 独立榜单（分赛季） ===');
  r = await api('/api/rankings?board=' + ST + '&season=sea_now');
  let rank = r.data.rankings || [];
  ok('榜单元信息正确（board/boardName）', r.data.board === ST && rank.length && rank[0].boardName === '大师积分', { board: r.data.board, n: rank.length });
  ok('本赛季大师榜按自定义积分降序（100/60/30）',
    rank.length >= 3 && rank[0].points === 100 && rank[1].points === 60 && rank[2].points === 30, rank.slice(0, 3).map(x => x.points));
  ok('本赛季大师榜终身累计 = 赛季内 + 上赛季（冠军 150）', rank[0].lifetimePoints === 150, rank[0].lifetimePoints);
  ok('大师榜同时给出内置积分（10/5/1），两者不混淆',
    rank[0].builtinPoints === 10 && rank[1].builtinPoints === 5 && rank[2].builtinPoints === 1, rank.slice(0, 3).map(x => x.builtinPoints));
  ok('大师榜不下发（不会）影响默认积分榜：scoreTypes 里没有内置积分重复项',
    (r.data.boards || []).filter(b => b.id === 'points').length === 1, r.data.boards);

  r = await api('/api/rankings?season=sea_now');
  const pts = r.data.rankings || [];
  ok('默认积分榜不受大师积分影响（仍是 10/5/1）',
    pts.length >= 3 && pts[0].points === 10 && pts[1].points === 5 && pts[2].points === 1, pts.slice(0, 3).map(x => x.points));
  ok('默认积分榜 board=points', r.data.board === 'points', r.data.board);

  console.log('=== 5. 段位不受榜单切换影响 ===');
  const tierPts = benchOf(pts, users[0].memberNo).tier;
  const tierMaster = benchOf(rank, users[0].memberNo).tier;
  ok('切到大师榜后段位不变（段位恒按内置积分）',
    JSON.stringify(tierPts) === JSON.stringify(tierMaster), { tierPts, tierMaster });

  console.log('=== 6. 终身累计口径 + /api/me scoreView ===');
  r = await api('/api/rankings?board=' + ST + '&season=__all__');
  const all = (r.data.rankings || []).find(x => x.memberNo === users[0].memberNo) || {};
  ok('__all__ 下大师榜冠军 = 150（100+50）', all.points === 150, all.points);
  const sv = me[0].scoreView || {};
  ok('/api/me 下发 scoreView（赛季 100 / 终身 150）',
    sv.season && sv.season[ST] === 100 && sv.lifetime && sv.lifetime[ST] === 150, sv);

  console.log('=== 6.5 维度榜（胜率 / 进圈 / 参赛） ===');
  // 第 4 位选手：只参赛、不进圈 —— 用来把「参赛 / 进圈 / 胜率 / 积分」四个榜单的差异拉出来
  const r4 = await api('/api/register', {
    method: 'POST',
    body: JSON.stringify({ nickname: '榜D', phone: '13700000399', password: 'abc123', email: `sb${RUN}d@test.local` }),
  });
  const u4 = { token: r4.data.token, id: r4.data.user.id, memberNo: r4.data.user.memberNo, name: '榜D' };
  ok('第四位选手注册成功', !!u4.token, r4.data);

  const TID_MET = 't_sb_met';
  const mkMetPlayers = () => ([
    { id: 'p_a', name: users[0].name, memberId: users[0].id, tableNo: 1, seatNo: 1, stack: 0, status: 'eliminated', finishPosition: 1, registeredAt: iso(now) },
    { id: 'p_b', name: users[1].name, memberId: users[1].id, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, registeredAt: iso(now) },
    { id: 'p_c', name: users[2].name, memberId: users[2].id, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: iso(now) },
    { id: 'p_d', name: u4.name, memberId: u4.id, tableNo: 2, seatNo: 1, stack: 0, status: 'eliminated', finishPosition: 4, registeredAt: iso(now) },
  ]);
  ws.send(JSON.stringify({
    type: 'data_updated', tournamentId: TID_MET, data: {
      id: TID_MET, name: '维度榜赛事', type: 'daily', status: 'finished',
      buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000, currentLevel: 3, tableSize: 9,
      finishedAt: iso(now), paymentMode: 'ticket', entryTickets: 1,
      payoutPlaces: 3, payoutTickets: [3, 2, 1], payoutMonthlyTickets: [0, 0, 0], payoutPoints: [10, 5, 1],
      customRewards: [], players: mkMetPlayers(), _ts: Date.now() + 2000,
    },
  }));
  await sleep(800);
  const me4 = (await api('/api/me?token=' + u4.token)).data.user;
  ok('第四位选手历史已生成且未进圈',
    !!histOf(me4, TID_MET) && histOf(me4, TID_MET).cashed === false, histOf(me4, TID_MET));

  // —— 胜率榜（冠军场次 ÷ 参赛场次）——
  r = await api('/api/rankings?board=winrate&season=sea_now');
  const wrBoard = r.data.rankings || [];
  const cashRankA = await api('/api/rankings?season=sea_now');
  ok('胜率榜元信息（board/boardName/boardUnit）',
    r.data.board === 'winrate' && r.data.boardName === '胜率' && r.data.boardUnit === '%',
    { b: r.data.board, n: r.data.boardName, u: r.data.boardUnit });
  ok('胜率榜按胜率降序（两冠全胜 = 100% 居首）',
    wrBoard.length >= 4 && wrBoard[0].memberNo === users[0].memberNo && wrBoard[0].points === 100,
    wrBoard.slice(0, 3).map(x => ({ n: x.nickname, p: x.points })));
  ok('维度榜也给出 winRate / cashRate 明细',
    typeof wrBoard[0].winRate === 'number' && typeof wrBoard[0].cashRate === 'number', wrBoard[0]);

  // —— 进圈榜（进圈场次）——
  r = await api('/api/rankings?board=cashes&season=sea_now');
  const cashBoard = r.data.rankings || [];
  const cashD = cashBoard.find(x => x.memberNo === u4.memberNo) || {};
  ok('进圈榜元信息（名称/单位）', r.data.boardName === '进圈' && r.data.boardUnit === '次', { n: r.data.boardName, u: r.data.boardUnit });
  ok('进圈榜：名次内选手各 2 次，未进圈者垫底',
    cashBoard[0].points === 2 && cashD.cashes === 0 && cashD.rank === cashBoard.length,
    { top: cashBoard[0].points, dRank: cashD.rank, n: cashBoard.length });

  // —— 参赛榜（参赛场次）——
  r = await api('/api/rankings?board=participations&season=sea_now');
  const partBoard = r.data.rankings || [];
  const partD = partBoard.find(x => x.memberNo === u4.memberNo) || {};
  ok('参赛榜元信息（名称/单位）', r.data.boardName === '参赛' && r.data.boardUnit === '场', { n: r.data.boardName, u: r.data.boardUnit });
  ok('参赛榜：打满 2 场的居前，仅 1 场者垫底',
    partBoard[0].points === 2 && partD.participations === 1 && partD.rank === partBoard.length,
    { top: partBoard[0].points, dRank: partD.rank });

  // —— 维度榜同样不污染积分 / 段位，且切换清单完整 ——
  const wrA = benchOf(wrBoard, users[0].memberNo);
  const ptA = benchOf(cashRankA.data.rankings, users[0].memberNo);
  ok('切维度榜后段位不变（段位恒按内置积分）',
    JSON.stringify(wrA.tier) === JSON.stringify(ptA.tier), { wr: wrA.tier, pt: ptA.tier });
  ok('维度榜保留内置积分原始值（不混淆为榜单值）',
    typeof wrA.builtinPoints === 'number' && typeof wrA.scorePoints === 'number' && wrA.builtinPoints === ptA.builtinPoints,
    { builtin: wrA.builtinPoints, scorePoints: wrA.scorePoints });
  ok('榜单清单含三个维度榜（前端切换器可渲染）',
    ['winrate', 'cashes', 'participations'].every(k => (r.data.boards || []).some(b => b.id === k && b.metric === true)),
    (r.data.boards || []).map(b => b.id));
  ok('未知维度榜 id 安全回落内置积分榜',
    (await api('/api/rankings?board=winrateX&season=sea_now')).data.board === 'points');

  console.log('=== 7. 停用类型：切换列表移除，历史榜单仍可查 ===');
  r = await api('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ id: ST, name: '大师积分', archived: true }) });
  ok('停用成功', r.status === 200 && r.data.scoreType && r.data.scoreType.archived === true, r.data);
  r = await api('/api/config');
  ok('停用后 /api/config 不再下发（前端切换列表移除）', !(r.data.scoreTypes || []).some(t => t.id === ST), r.data.scoreTypes);
  r = await api('/api/rankings?board=' + ST + '&season=__all__');
  ok('停用后历史榜单仍可查询（数据不丢）', r.status === 200 && (r.data.rankings || []).some(x => x.points === 150), r.data.board);
  r = await api('/api/rankings?board=no_such_type');
  ok('未知榜单 id 安全回落到内置积分榜', r.status === 200 && r.data.board === 'points', r.data.board);

  console.log('=== 8. 每个榜单可单独设置默认赛季（config.boardSeasons）===');
  r = await api('/api/admin/board-seasons');
  ok('榜单清单含 内置积分 / 自定义积分 / 三个维度榜',
    ['points', ST, 'winrate', 'cashes', 'participations'].every(id => (r.data.boards || []).some(b => b.id === id)),
    (r.data.boards || []).map(b => b.id));
  r = await api('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: 'winrate', seasonId: 'sea_old' }) });
  ok('单独设置「胜率」榜默认赛季成功', r.status === 200 && r.data.boardSeasons.winrate === 'sea_old', r.data.boardSeasons);
  r = await api('/api/rankings?board=winrate');
  ok('不带 season 时胜率榜用自己配置的赛季',
    r.data.seasonId === 'sea_old' && r.data.boardSeasonDefault === 'sea_old', { s: r.data.seasonId, d: r.data.boardSeasonDefault });
  r = await api('/api/rankings?board=points');
  ok('未配置的榜单回落全局默认赛季', r.data.seasonId === 'sea_now', r.data.seasonId);
  r = await api('/api/rankings?board=winrate&season=sea_now');
  ok('显式传 season 时以参数为准（覆盖榜单默认）', r.data.seasonId === 'sea_now', r.data.seasonId);
  r = await api('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ all: '__all__' }) });
  ok('一键把全部榜单套用同一赛季', r.status === 200 && (r.data.affected || []).length >= 5, r.data);
  r = await api('/api/rankings?board=cashes');
  ok('维度榜跟随一键统一结果', r.data.seasonId === '__all__', r.data.seasonId);
  r = await api('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: 'points', seasonId: 'sea_zzz' }) });
  ok('不存在的赛季被拒（400）', r.status === 400, r.data);
  r = await api('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: 'no_such_board', seasonId: '' }) });
  ok('未知榜单被拒（400）', r.status === 400, r.data);
  r = await api('/api/admin/board-seasons', { method: 'POST', body: JSON.stringify({ board: 'winrate', seasonId: '' }) });
  r = await api('/api/rankings?board=winrate');
  ok('清空单个榜单配置后回落全局默认', r.data.seasonId === 'sea_now', r.data.seasonId);

  try { ws.close(); } catch (e) { }
  console.log(`\n===== 自定义积分独立榜单：${passed} 通过 / ${failed} 失败 =====`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
