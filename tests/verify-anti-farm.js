/**
 * 防刷分机制（反作弊）+ 每榜单独立说明 守卫
 *
 * 背景：
 *   ① 刷分风险——极短时间内同时参加多场比赛并拿到名次、单场时长过短、人数过少的比赛，
 *      都不应计入奖励积分（但门票 / 月票 / 冠军卡照发，参赛 / 进圈 / 冠军战绩照常统计）。
 *   ② 每个榜单（内置积分 / 自定义积分独立榜单 / 胜率·进圈·参赛维度榜）的「段位说明」必须各不相同，
 *      且自定义榜单的说明可由管理员自行修改。
 *
 * 断言矩阵：
 *   1. 默认关闭：一切照常结算（回归保护，防误伤）
 *   2. 开启后：时长过短 / 人数过少 / 并发参赛 / 每日夺冠上限 四类拦截各自生效
 *   3. 拦截只针对积分：门票照发、自定义积分不计、历史标记 pointsBlocked
 *   4. 管理后台开关接口（GET/POST /api/admin/anti-farm，含参数夹取）
 *   5. 每榜单说明：GET /api/tier-guide?board= 各不相同；POST /api/admin/board-guides 可自定义 / 恢复默认
 *
 * 用法: API_BASE=http://127.0.0.1:PORT WS_URL=ws://127.0.0.1:PORT node tests/verify-anti-farm.js
 */
const WebSocket = require('ws');
const PORT = process.env.PORT || '19096';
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
async function meOf(token) { return (await api('/api/me?token=' + token)).data.user; }

// 推送一场已结束的比赛（通过多人 WS 镜像）
function pushTournament(ws, t) { ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t })); }

(async () => {
  console.log('=== 0. 管理员登录 + 赛季准备 ===');
  await adminLogin();
  const ws = await connectWS(ADMIN_TOKEN);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  await api('/api/admin/seasons', { method: 'POST', body: JSON.stringify({ seasons: [{ id: 'sea_now', name: '本赛季', startAt: iso(now - 30 * 864e5), endAt: iso(now + 30 * 864e5) }], defaultSeasonId: 'sea_now' }) });
  ok('管理员就绪', !!ADMIN_TOKEN);

  console.log('=== 1. 注册选手 + 准备赛事工厂 ===');
  const users = [];
  for (let i = 0; i < 5; i++) {
    const rr = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ nickname: '防' + 'ABCDE'[i], phone: '139' + String(10000000 + i), password: 'abc123', email: `af${RUN}${i}@test.local` }),
    });
    if (!rr.data.token) throw new Error('注册失败: ' + JSON.stringify(rr.data));
    users.push({ token: rr.data.token, id: rr.data.user.id, name: '防' + 'ABCDE'[i] });
  }
  ok('5 位选手注册成功', users.length === 5);

  // 建一场比赛：可指定时长 / 参赛人数 / 结束时间
  const mkPlayers = (n) => users.slice(0, n).map((u, i) => ({
    id: 'p' + i, name: u.name, memberId: u.id, tableNo: 1, seatNo: i + 1,
    stack: i === 0 ? 30000 : 0, status: i === 0 ? 'playing' : 'eliminated',
    finishPosition: i === 0 ? null : i + 1, registeredAt: iso(now - 7200e3), rebuyCount: 0, addonCount: 0,
  }));
  const mkT = (id, opts) => {
    const o = opts || {};
    const dur = o.durationMinutes == null ? 180 : o.durationMinutes;
    const end = o.endAt || now;
    return {
      id, name: '防刷分测试赛 ' + id, type: o.type || 'daily', status: 'finished',
      buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000, currentLevel: 3, tableSize: 9,
      startedAt: iso(end - dur * 60000), finishedAt: iso(end),
      startTime: iso(end - dur * 60000), createdAt: iso(end - dur * 60000 - 60000),
      paymentMode: 'ticket', entryTickets: 1,
      payoutPlaces: 3, payoutTickets: [3, 2, 1], payoutMonthlyTickets: [0, 0, 0], payoutPoints: [60, 40, 20],
      customRewards: [], players: mkPlayers(o.players == null ? 3 : o.players), _ts: Date.now() + 1000,
    };
  };

  console.log('=== 2. 默认关闭：一切照常（回归保护）===');
  let r = await api('/api/admin/anti-farm');
  ok('GET /api/admin/anti-farm 默认关闭', r.status === 200 && r.data.config && r.data.config.enabled === false, r.data);
  ok('接口同时下发规则说明（后台直接展示）', Array.isArray(r.data.rules) && r.data.rules.length >= 4, r.data.rules);
  const T_OFF = 't_af_off';
  pushTournament(ws, mkT(T_OFF, { durationMinutes: 3, players: 3 }));   // 故意「过快」，但开关关闭
  await sleep(800);
  let u0 = await meOf(users[0].token);
  const hOff = histOf(u0, T_OFF);
  ok('关闭状态下：过快比赛照常结算积分', hOff && hOff.points === 60 && !hOff.pointsBlocked, hOff && hOff.points);

  console.log('=== 3. 开启防刷分：时长过短被拦截 ===');
  r = await api('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify({ enabled: true, windowMinutes: 30, maxConcurrent: 2, minDurationMinutes: 10, minPlayers: 3, maxWinsPerDay: 0 }) });
  ok('开启防刷分成功（首次开启免二次验证）', r.status === 200 && r.data.config.enabled === true, r.data);
  const T_SHORT = 't_af_short';
  pushTournament(ws, mkT(T_SHORT, { durationMinutes: 3, players: 3 }));
  await sleep(800);
  u0 = await meOf(users[0].token);
  const hShort = histOf(u0, T_SHORT);
  ok('时长过短：积分被拦截（points=0）', hShort && hShort.points === 0, hShort && hShort.points);
  ok('时长过短：历史写入 pointsBlocked 与原因',
    hShort && hShort.pointsBlocked && (hShort.pointsBlocked.reasons || []).some(x => x.indexOf('时长') >= 0), hShort && hShort.pointsBlocked);
  ok('拦截只针对积分：门票奖励照发', hShort && hShort.ticketsAwarded === 3, hShort && hShort.ticketsAwarded);
  ok('拦截不影响战绩：名次 / 进圈照常记录', hShort && hShort.position === 1 && hShort.cashed === true, hShort && { p: hShort.position, c: hShort.cashed });

  console.log('=== 4. 人数过少被拦截 ===');
  const T_FEW = 't_af_few';
  // 时长足够（30 分钟）、但只有 2 人参赛
  pushTournament(ws, mkT(T_FEW, { durationMinutes: 30, players: 2, endAt: now + 3600e3 }));
  await sleep(800);
  u0 = await meOf(users[0].token);
  const hFew = histOf(u0, T_FEW);
  ok('人数过少：积分被拦截', hFew && hFew.points === 0 && hFew.pointsBlocked, hFew && hFew.points);
  ok('人数过少：原因是「参赛人数」',
    hFew && (hFew.pointsBlocked.reasons || []).some(x => x.indexOf('人参赛') >= 0), hFew && hFew.pointsBlocked);

  console.log('=== 5. 时间窗内并发参赛过多被拦截 ===');
  // 同一时间窗内（"结束时间"彼此相差 < 30 分钟）连续推 3 场（maxConcurrent=2）
  const base = now + 7200e3;
  const ids = ['t_af_c1', 't_af_c2', 't_af_c3'];
  for (let i = 0; i < ids.length; i++) {
    pushTournament(ws, mkT(ids[i], { durationMinutes: 60, players: 3, endAt: base + i * 60000 }));
    await sleep(700);
  }
  u0 = await meOf(users[0].token);
  const hc = ids.map(id => histOf(u0, id));
  const blockedCount = hc.filter(h => h && h.pointsBlocked).length;
  // maxConcurrent=2 → 前 2 场正常计积分，第 3 场（超出的那一场）被拦截
  ok('并发参赛：前 2 场照常计积分', hc[0] && hc[0].points === 60 && !hc[0].pointsBlocked && hc[1] && hc[1].points === 60 && !hc[1].pointsBlocked,
    hc.map(h => h && h.points));
  ok('并发参赛：窗口内超出的第 3 场被拦截（恰 1 场）', blockedCount === 1 && hc[2] && hc[2].points === 0, hc.map(h => h && h.points));
  ok('并发参赛：原因是「同时参加」',
    hc.some(h => h && h.pointsBlocked && (h.pointsBlocked.reasons || []).some(x => x.indexOf('同时参加') >= 0)),
    hc.map(h => h && h.pointsBlocked && h.pointsBlocked.reasons));

  console.log('=== 6. 24 小时内夺冠次数上限 ===');
  await api('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify({ enabled: true, windowMinutes: 0, maxConcurrent: 0, minDurationMinutes: 0, minPlayers: 0, maxWinsPerDay: 1 }) });
  const wbase = now + 5 * 864e5; // 远离上面的时间窗，避免相互干扰
  pushTournament(ws, mkT('t_af_w1', { durationMinutes: 120, players: 3, endAt: wbase }));
  await sleep(800);
  pushTournament(ws, mkT('t_af_w2', { durationMinutes: 120, players: 3, endAt: wbase + 2 * 3600e3 }));
  await sleep(800);
  u0 = await meOf(users[0].token);
  const hw1 = histOf(u0, 't_af_w1'), hw2 = histOf(u0, 't_af_w2');
  ok('每日夺冠：第 1 个冠军照常计积分', hw1 && hw1.points === 60 && !hw1.pointsBlocked, hw1 && hw1.points);
  ok('每日夺冠：超过上限的冠军不计积分', hw2 && hw2.points === 0 && hw2.pointsBlocked, hw2 && hw2.points);
  ok('每日夺冠：原因是「夺冠」',
    hw2 && (hw2.pointsBlocked.reasons || []).some(x => x.indexOf('夺冠') >= 0), hw2 && hw2.pointsBlocked);

  console.log('=== 7. 自定义积分（独立榜单）同样被拦截 ===');
  r = await api('/api/admin/score-types', { method: 'POST', body: JSON.stringify({ name: '大师分', icon: '🎖' }) });
  const ST = r.data.scoreType.id;
  await api('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify({ enabled: true, windowMinutes: 0, maxConcurrent: 0, minDurationMinutes: 60, minPlayers: 0, maxWinsPerDay: 0 }) });
  const T_SC = 't_af_score';
  const tSc = mkT(T_SC, { durationMinutes: 3, players: 3, endAt: now + 9 * 864e5 });
  tSc.customRewards = [{ id: 'cr_m', name: '大师分', scoreTypeId: ST, values: [50, 30, 10] }];
  pushTournament(ws, tSc);
  await sleep(800);
  u0 = await meOf(users[0].token);
  const hSc = histOf(u0, T_SC);
  ok('被拦截时自定义积分也不计入独立榜单', hSc && !(hSc.scores && hSc.scores[ST]), hSc && hSc.scores);
  r = await api('/api/rankings?board=' + ST + '&season=sea_now');
  const meRow = (r.data.rankings || []).find(x => x.id === users[0].id) || {};
  ok('独立榜单上该选手此项为 0', (meRow.points || 0) === 0, meRow.points);

  console.log('=== 8. 管理后台开关接口（参数夹取与鉴权）===');
  r = await api('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify({ enabled: true, windowMinutes: -5, maxConcurrent: 9999, minDurationMinutes: 'x', minPlayers: 3, maxWinsPerDay: 0 }) });
  ok('越界参数被夹取到合法范围', r.status === 200 && r.data.config.windowMinutes === 0 && r.data.config.maxConcurrent <= 100, r.data.config);
  const saved = ADMIN_TOKEN; ADMIN_TOKEN = null;
  r = await api('/api/admin/anti-farm');
  ok('未登录不可读取防刷分配置', r.status === 401, r.data);
  ADMIN_TOKEN = saved;

  console.log('=== 9. 每榜单独立「段位说明」 ===');
  const boardIds = ['points', 'winrate', 'cashes', 'participations', ST];
  const guides = {};
  for (const b of boardIds) {
    const gr = await api('/api/tier-guide?board=' + encodeURIComponent(b));
    guides[b] = gr.data;
    ok(`GET /api/tier-guide?board=${b} 返回说明与段位表`, gr.status === 200 && !!gr.data.intro && Array.isArray(gr.data.tiers), gr.data && gr.data.board);
  }
  const intros = boardIds.map(b => guides[b].intro);
  ok('各榜单说明文案互不相同', new Set(intros).size === intros.length, intros);
  // 每个榜单都有自己的称号阶梯（主题各不相同，且都为本榜评级依据）
  const firstNames = boardIds.map(b => (guides[b].tiers[0] || {}).name);
  ok('各榜单称号阶梯互不相同（积分/胜率/进圈/参赛/独立榜单各一套）',
    new Set(firstNames).size === firstNames.length, firstNames);
  ok('胜率榜称号为竞技趣称阶梯（围观群众 → 赌桌之神）',
    guides.winrate.tiers[0].name === '围观群众' && guides.winrate.tiers[guides.winrate.tiers.length - 1].name === '赌桌之神', guides.winrate.tiers.map(t => t.name));
  ok('进圈榜 / 参赛榜各自一套（钱圈 / 牌桌资历）',
    guides.cashes.tiers.some(t => t.name === '钱圈霸主') && guides.participations.tiers.some(t => t.name === '传奇牌手'), { c: guides.cashes.tiers.map(t => t.name), p: guides.participations.tiers.map(t => t.name) });
  ok('每个榜单都标明称号依据（boardTierBasis）',
    ['points', 'winrate', 'cashes', 'participations'].every(b => !!guides[b].boardTierBasis), boardIds.map(b => guides[b].boardTierBasis));
  ok('接口同时下发账户段位表（积分口径）作对照', Array.isArray(guides.winrate.accountTiers) && guides.winrate.accountTiers.length >= 5);
  ok('进圈 / 参赛 / 独立榜单默认门槛与积分榜一致（0/20/60/150/300/600/1200）',
    [guides.cashes.tiers, guides.participations.tiers].every(arr => arr.length === 7 && arr[1].min === 20 && arr[6].min === 1200),
    { c: guides.cashes.tiers.map(t => t.min), p: guides.participations.tiers.map(t => t.min) });
  ok('自定义积分榜说明里点明「独立榜单 / 不影响段位」',
    /独立榜单/.test(guides[ST].intro) && /段位/.test(guides[ST].intro), guides[ST].intro);

  // 自定义榜单的说明可自行修改
  r = await api('/api/admin/board-guides', { method: 'POST', body: JSON.stringify({
    board: ST,
    intro: '**大师分** 只在大师赛发放，**不影响段位**。',
    tiers: [{ icon: '🥇', name: '大师', min: 100, desc: '累计 100 分' }, { icon: '🎖', name: '宗师', min: 300, desc: '累计 300 分' }],
  }) });
  ok('POST /api/admin/board-guides 自定义成功', r.status === 200, r.data);
  r = await api('/api/tier-guide?board=' + ST);
  ok('自定义说明与称号已生效', /大师分/.test(r.data.intro) && r.data.tiers.length === 2 && r.data.tiers[0].name === '大师', r.data);
  ok('自定义后 source=custom', r.data.source === 'custom', r.data.source);
  r = await api('/api/admin/board-guides');
  ok('GET /api/admin/board-guides 下发全部榜单及是否已自定义',
    (r.data.boards || []).length >= 5 && (r.data.boards || []).some(b => b.id === ST && b.customized === true), r.data.boards && r.data.boards.length);
  // 恢复默认
  r = await api('/api/admin/board-guides', { method: 'POST', body: JSON.stringify({ board: ST, reset: true }) });
  r = await api('/api/tier-guide?board=' + ST);
  ok('恢复默认后回到内置文案', r.data.source === 'builtin' && !/大师分 只在大师赛/.test(r.data.intro), r.data.source);
  r = await api('/api/admin/board-guides', { method: 'POST', body: JSON.stringify({ board: 'no_such', intro: 'x' }) });
  ok('未知榜单被拒（400）', r.status === 400, r.data);

  console.log('=== 10. 大师赛类型 ===');
  r = await api('/api/admin/mirror', { method: 'POST', body: JSON.stringify({ tournaments: [mkT('t_af_master', { durationMinutes: 180, players: 3, endAt: now + 12 * 864e5, type: 'master' })] }) });
  await sleep(600);
  u0 = await meOf(users[0].token);
  const hM = histOf(u0, 't_af_master');
  ok('大师赛（type=master）可正常结算', !!hM, hM);

  // 收尾：关闭防刷分，避免影响后续套件（本就独立数据目录，稳妥起见）
  await api('/api/admin/anti-farm', { method: 'POST', body: JSON.stringify({ enabled: false }) });
  try { ws.close(); } catch (e) { }
  console.log(`\n===== 防刷分 + 榜单说明：${passed} 通过 / ${failed} 失败 =====`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
