/**
 *
 * 这一轮把前面各维度（奖励字段、状态文案、流水标签、进圈口径、自定义奖励解耦、
 * 类型标签）的「单维专项」收敛为一个整合型运行时断言：用真实服务器起一场含
 * 自定义奖励 + 月票 + 娱乐赛类型（entertainment_squid）的 finished 比赛，经管理端
 * admin-WS 推送后，断言以下四方在同一比赛对象上的关键字段字节一致：
 *
 *   ① 管理端发出的 data_updated.data（源头真相）
 *   ② 大屏 WS 收到的 data_updated.data（带 admin token，注册为 screen/admin 角色）
 *   ③ 选手端 WS 收到的 data_updated.data（无 token，注册为 player 角色）
 *   ④ 服务器镜像：GET /api/tournaments（实时镜像）与 GET /api/tournament-history/:id（持久化快照）
 *
 * 同时覆盖第二条广播链路 state_snapshot（大屏/选手端均收到 tournaments 数组且一致），
 * 以及发奖口径：冠军的月票/自定义奖励在 /api/me 历史与历史快照 standings.cash 两处一致。
 *
 * 用法: PORT=xxxx node tests/verify-trio-sync.js  （默认 19131）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19131', 10);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-trio-')); }
function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { 'x-admin-token': token } : {}) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => { let j; try { j = JSON.parse(buf); } catch { j = buf; } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function waitServer() {
  return new Promise((resolve) => {
    const t = setInterval(async () => { try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } } catch (e) {} }, 400);
    setTimeout(() => { clearInterval(t); resolve(); }, 15000);
  });
}
// 收集某 WS 收到的所有消息（按 type 过滤取最后一条）
function wsCollect(token) {
  return new Promise((resolve, reject) => {
    const WebSocket = require('ws');
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const msgs = [];
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('message', (d) => { try { msgs.push(JSON.parse(d.toString())); } catch (e) {} });
    ws.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function lastOf(msgs, type, tid) {
  return msgs.filter(m => m.type === type && (tid === undefined || m.tournamentId === tid || (m.data && m.data.id === tid))).pop() || null;
}
// 抽取比赛对象中用于跨端比对的「权威字段集合」（奖励口径 + 类型 + 状态 + 选手状态）
function rewardShape(t) {
  if (!t) return null;
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    payoutPlaces: t.payoutPlaces,
    payoutMonthlyTickets: t.payoutMonthlyTickets,
    payoutTickets: t.payoutTickets,
    payoutPoints: t.payoutPoints,
    customRewards: (t.customRewards || []).map(c => ({ id: c.id, name: c.name, values: c.values })),
    players: (t.players || []).map(p => ({ id: p.id, status: p.status, finishPosition: p.finishPosition, stack: p.stack, avatar: p.avatar || '' })),
  };
}
function customMap(list) {
  const m = {};
  (list || []).forEach(c => { m[c.name] = c.value; });
  return m;
}

(async () => {
  const dataDir = tmpDir();
  const child = spawn('node', ['server/sync-server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  try {
    await waitServer();

    // 0) 管理员初始化
    let r = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = r.json.token;
    ok('管理员初始化成功', !!token, r.json);

    // 1) 注册三名线上选手（用于发奖口径校验）
    // r78：注册改为「用户名 + 手机号 + 昵称 + 邮箱 + 邮箱验证码 + 密码」，故先配 jsonTransport 测试邮件，再走验证码。
    r = await req('POST', '/api/admin/email-config', { enabled: true, jsonTransport: true, host: 'smtp.example.com', port: 465, secure: true, user: 'test@example.com', pass: 'x', from: 'test@example.com' }, token);
    if (!r.json.ok) throw new Error('邮件测试模式配置失败: ' + JSON.stringify(r.json));
    const users = [];
    for (let i = 0; i < 3; i++) {
      const email = `trio${i + 1}@example.com`;
      r = await req('POST', '/api/email/send-code', { email, purpose: 'register' });
      if (r.status !== 200) throw new Error('发送验证码失败: ' + JSON.stringify(r.json));
      let code = null;
      for (let k = 0; k < 20 && !code; k++) {
        const pe = await req('POST', '/api/email/peek-code', { email });
        if (pe.status === 200 && pe.json && pe.json.code) code = pe.json.code; else await sleep(150);
      }
      if (!code) throw new Error('读取验证码失败: ' + email);
      r = await req('POST', '/api/register', { username: 'trio' + (i + 1), nickname: '三端' + '甲乙丙'[i], phone: '1370000000' + (i + 1), email, code, password: 'abc123' });
      if (!r.json.token) throw new Error('注册失败: ' + JSON.stringify(r.json));
      users.push({ token: r.json.token, id: r.json.user.id, name: '三端' + '甲乙丙'[i] });
    }
    ok('三名线上选手注册成功', users.length === 3 && users.every(u => u.id && u.token));

    // 2) 三端同时连接：adminWs（写源）/ screenWs（带 token，读）/ playerWs（无 token，读）
    const adminWs = (await wsCollect(token)).ws;
    const screen = await wsCollect(token);   // 大屏：带 admin token 的连接，服务器按 admin 角色鉴权可读
    const player = await wsCollect(null);    // 选手端：无 token，纯只读
    // 注册展示角色（仅用于信息展示，不影响鉴权/广播）
    screen.ws.send(JSON.stringify({ type: 'register', role: 'screen' }));
    player.ws.send(JSON.stringify({ type: 'register', role: 'player' }));
    await sleep(300);

    // 3) 构造一场娱乐赛（含自定义奖励 + 月票 + 进圈）
    const TID = 't_trio_sync';
    const mkPlayers = () => ([
      { id: 'p_jia', name: users[0].name, memberId: users[0].id, tableNo: 1, seatNo: 1, stack: 50000, status: 'playing', finishPosition: null, avatar: '', registeredAt: new Date().toISOString() },
      { id: 'p_yi', name: users[1].name, memberId: users[1].id, tableNo: 1, seatNo: 2, stack: 0, status: 'eliminated', finishPosition: 2, avatar: '', registeredAt: new Date().toISOString() },
      { id: 'p_bing', name: users[2].name, memberId: users[2].id, tableNo: 1, seatNo: 3, stack: 0, status: 'eliminated', finishPosition: 3, avatar: '', registeredAt: new Date().toISOString() },
    ]);
    const tObj = {
      id: TID, name: '鱿鱼娱乐总决赛', type: 'entertainment_squid', status: 'finished',
      buyIn: 0, entryFee: 0, guarantee: 0, startingStack: 10000,
      currentLevel: 4, tableSize: 9, finishedAt: new Date().toISOString(),
      paymentMode: 'ticket', entryTickets: 1,
      payoutPlaces: 3,
      payoutTickets: [3, 2, 1],
      payoutMonthlyTickets: [2, 1, 1],
      payoutPoints: [80, 50, 30],
      customRewards: [
        { id: 'cr_squid', name: '鱿鱼玩偶', values: [1, 0, 0] },
        { id: 'cr_medal', name: '纪念章', values: [0, 1, 0] },
      ],
      players: mkPlayers(),
      _ts: Date.now() + 1000,
    };

    console.log('=== A. data_updated 链路：管理端推送 → 大屏/选手端/服务器镜像 三方一致 ===');
    adminWs.send(JSON.stringify({ type: 'data_updated', tournamentId: TID, data: tObj }));
    await sleep(700);

    // 捕获三方收到的比赛对象
    const screenMsg = lastOf(screen.msgs, 'data_updated', TID);
    const playerMsg = lastOf(player.msgs, 'data_updated', TID);
    ok('大屏收到 data_updated 广播', !!screenMsg, screen.msgs.map(m => m.type));
    ok('选手端收到 data_updated 广播', !!playerMsg, player.msgs.map(m => m.type));

    // ① 大屏与选手端收到的 data_updated 整包字节一致（服务器广播序列化一次、角色无差别转发）
    ok('大屏与选手端收到的 data_updated 整包字节一致',
      screenMsg && playerMsg && JSON.stringify(screenMsg) === JSON.stringify(playerMsg),
      { s: screenMsg && JSON.stringify(screenMsg).length, p: playerMsg && JSON.stringify(playerMsg).length });

    // ② 大屏与选手端比赛对象权威字段一致（奖励/类型/状态/选手状态完全同源）
    const sShape = rewardShape(screenMsg && screenMsg.data);
    const pShape = rewardShape(playerMsg && playerMsg.data);
    ok('大屏与选手端比赛对象权威字段一致', sShape && pShape && JSON.stringify(sShape) === JSON.stringify(pShape), { s: sShape, p: pShape });

    // ③ 比赛对象含完整奖励字段，未被广播裁剪
    ok('广播比赛对象含 payoutPlaces', sShape && sShape.payoutPlaces === 3, sShape);
    ok('广播比赛对象含 payoutMonthlyTickets', sShape && JSON.stringify(sShape.payoutMonthlyTickets) === JSON.stringify([2, 1, 1]), sShape);
    ok('广播比赛对象含 customRewards（2 项）', sShape && sShape.customRewards.length === 2, sShape);
    ok('广播比赛对象 type=entertainment_squid', sShape && sShape.type === 'entertainment_squid', sShape);
    ok('广播比赛对象 status=finished', sShape && sShape.status === 'finished', sShape);

    // ④ 服务器实时镜像（GET /api/tournaments）与 WS 广播数据一致
    r = await req('GET', '/api/tournaments');
    const mirror = (r.json.tournaments || []).find(t => t.id === TID) || null;
    ok('服务器镜像 GET /api/tournaments 存在该比赛', !!mirror, r.json);
    const mShape = rewardShape(mirror);
    ok('服务器镜像与 WS 广播（大屏）权威字段一致',
      sShape && mShape && JSON.stringify(sShape) === JSON.stringify(mShape), { s: sShape, m: mShape });

    // ⑤ 选手端 WS 收到的玩家状态与镜像一致（防止某端拿到旧/空 status）
    const pPlayer = (pShape && pShape.players) || [];
    const mPlayer = (mShape && mShape.players) || [];
    ok('选手端 WS 与镜像 玩家 status 一致',
      pPlayer.length === 3 && mPlayer.length === 3 &&
      pPlayer.every(pp => { const mm = mPlayer.find(x => x.id === pp.id); return mm && mm.status === pp.status; }),
      { p: pPlayer.map(x => x.status), m: mPlayer.map(x => x.status) });

    console.log('=== B. 持久化快照（GET /api/tournament-history/:id）奖励口径与 WS 一致 ===');
    r = await req('GET', '/api/tournament-history/' + TID);
    ok('历史快照可读取（200）', r.status === 200 && Array.isArray(r.json.standings), r.status);
    const snapTour = r.json.tournament || null;
    const tShape = rewardShape(snapTour);
    ok('历史快照 tournament 保留 payoutPlaces', tShape && tShape.payoutPlaces === 3, tShape);
    ok('历史快照 tournament 保留 payoutMonthlyTickets', tShape && JSON.stringify(tShape.payoutMonthlyTickets) === JSON.stringify([2, 1, 1]), tShape);
    ok('历史快照 tournament 保留 customRewards（2 项）', tShape && tShape.customRewards.length === 2, tShape);
    ok('历史快照 tournament type 与广播一致', tShape && tShape.type === 'entertainment_squid', tShape);
    ok('历史快照 tournament 权威字段与 WS 广播一致',
      sShape && tShape && JSON.stringify(sShape) === JSON.stringify(tShape), { s: sShape, t: tShape });

    // ⑥ 发奖口径：冠军（甲）月票=2、自定义奖励含「鱿鱼玩偶×1」，且 /api/me 历史与快照 standings.cash 两处一致
    r = await req('GET', '/api/me?token=' + users[0].token);
    const histJia = (r.json.user.history || []).find(h => h.tournamentId === TID) || null;
    ok('冠军（甲）历史条目存在', !!histJia, histJia);
    ok('冠军月票奖励 = 2', histJia && histJia.monthlyAwarded === 2, histJia && histJia.monthlyAwarded);
    ok('冠军门票奖励 = 3', histJia && histJia.ticketsAwarded === 3, histJia && histJia.ticketsAwarded);
    ok('冠军自定义奖励含 鱿鱼玩偶×1', histJia && customMap(histJia.customRewards)['鱿鱼玩偶'] === 1, histJia && histJia.customRewards);
    ok('冠军结算后月票余额 = 2', (r.json.user.monthlyTickets || 0) === 2, r.json.user.monthlyTickets);

    const histSnap = await req('GET', '/api/tournament-history/' + TID);
    const cash1 = ((histSnap.json.standings || []).find(s => s.position === 1) || {}).cash;
    ok('历史快照 standings[1].cash.monthly = 2', cash1 && cash1.monthly === 2, cash1);
    ok('历史快照 standings[1].cash.custom 含 鱿鱼玩偶×1',
      cash1 && cash1.custom && customMap(cash1.custom)['鱿鱼玩偶'] === 1, cash1 && cash1.custom);
    ok('/api/me 月票与历史快照 cash.monthly 一致', histJia && cash1 && histJia.monthlyAwarded === cash1.monthly, { me: histJia && histJia.monthlyAwarded, snap: cash1 && cash1.monthly });

    // ⑦ 第2名（乙）自定义奖励为「纪念章×1」、无鱿鱼玩偶（自定义奖励按名次映射正确）
    r = await req('GET', '/api/me?token=' + users[1].token);
    const histYi = (r.json.user.history || []).find(h => h.tournamentId === TID) || null;
    ok('第2名（乙）自定义奖励含 纪念章×1', histYi && customMap(histYi.customRewards)['纪念章'] === 1, histYi && histYi.customRewards);
    ok('第2名（乙）无 鱿鱼玩偶', histYi && customMap(histYi.customRewards)['鱿鱼玩偶'] === undefined, histYi && histYi.customRewards);

    console.log('=== C. state_snapshot 链路：大屏/选手端均收到 tournaments 数组且一致 ===');
    adminWs.send(JSON.stringify({ type: 'state_snapshot', tournaments: [tObj], activeId: TID }));
    await sleep(500);
    const screenSnap = lastOf(screen.msgs, 'state_snapshot');
    const playerSnap = lastOf(player.msgs, 'state_snapshot');
    ok('大屏收到 state_snapshot', !!screenSnap, screen.msgs.map(m => m.type));
    ok('选手端收到 state_snapshot', !!playerSnap, player.msgs.map(m => m.type));
    const sSnapShape = rewardShape(screenSnap && screenSnap.tournaments && screenSnap.tournaments[0]);
    const pSnapShape = rewardShape(playerSnap && playerSnap.tournaments && playerSnap.tournaments[0]);
    ok('大屏与选手端 state_snapshot 内比赛权威字段一致',
      sSnapShape && pSnapShape && JSON.stringify(sSnapShape) === JSON.stringify(pSnapShape), { s: sSnapShape, p: pSnapShape });
    ok('state_snapshot 比赛保留 customRewards', sSnapShape && sSnapShape.customRewards.length === 2, sSnapShape);

    // 关闭 WS
    try { adminWs.close(); screen.ws.close(); player.ws.close(); } catch (e) {}

    console.log('');
    console.log(`结果: ${pass} 通过, ${fail} 失败`);
    process.exitCode = fail === 0 ? 0 : 1;
  } catch (e) {
    console.error('测试异常:', e);
    process.exitCode = 2;
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
})();
