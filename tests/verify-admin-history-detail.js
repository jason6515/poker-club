/**
 * 管理后台「选手档案 → 比赛详情」回归守卫
 * ================================================
 * 背景：用户多次反馈「管理员查看选手档案，无法查看选手的比赛详情」。
 * 本测试按管理后台的真实操作路径逐段复现，任何一段断掉都会在这里暴露：
 *
 *   ① 管理员登录 → 注册用户 → 建赛 → 报名 → 结算（写入 history + 结算快照）
 *   ② GET /api/user-profile/<编号>（管理员态）→ recentHistory 必须带
 *      tournamentId / tournamentName / date（前端 onclick 三参数靠它们）
 *   ③ GET /api/tournament-history/<tournamentId> → 必须 200 且带 standings
 *   ④ 旧战绩没有 tournamentId 时：按「赛事名 + 日期」反查必须也 200
 *   ⑤ 连结算快照都没有时（老数据 / 迁移 / 快照被清理）：
 *      用「赛事镜像 + 账号战绩」还原的兜底必须 200 且带 synthesized 标记
 *   ⑥ 前端静态守卫：onclick 三参数、服务端 idUsable 占位过滤、name/date 反查
 *
 * 自带服务器（临时 DATA_DIR + 固定端口），可独立运行；run-all.sh 亦会调度。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT, 10) || 19164;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let WebSocket = null;
try { WebSocket = require('ws'); } catch (e) { /* 环境无 ws 时跳过 WS 相关步骤 */ }

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

let ADMIN_TOKEN = '';
async function api(p, options) {
  const headers = { 'Content-Type': 'application/json' };
  // 与管理后台 adminApi 一致：x-admin-token 对所有 /api/ 路径生效
  // （/api/user-profile 靠它判定「管理员查看」，从而返回完整档案与最近战绩）
  if (ADMIN_TOKEN && p.startsWith('/api/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + p, { headers, ...(options || {}) });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-hist-detail-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'sync-server.js')], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1', POKER_CONFIG_AUTH_DISABLED: '1' },
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await api('/api/admin/status'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(300);
  }
  if (!up) { console.error('服务器启动失败'); try { child.kill(); } catch (e) {} process.exit(3); }

  try {
    // ── ① 初始化管理员 + 注册用户 + 建赛报名结算 ──
    console.log('=== 1. 管理员与用户就绪，跑完一场比赛 ===');
    let r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'boss', password: 'boss123' }) });
    ADMIN_TOKEN = r.data.token;
    ok('管理员初始化', r.status === 200 && !!ADMIN_TOKEN, r.data);

    r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '档案选手', phone: '13700000901', password: 'abc123', email: 'profiledetail@test.local' }) });
    const tokenU = r.data.token, uid = r.data.user.id, memberNo = r.data.user.memberNo;
    ok('注册用户', r.status === 200 && !!tokenU, r.data);

    r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: uid, amount: 500 }) });
    r = await api('/api/exchange-ticket', { method: 'POST', body: JSON.stringify({ token: tokenU, count: 5 }) });
    ok('兑换门票', r.status === 200, r.data);

    let ws = null;
    if (WebSocket) ws = await new Promise((resolve, reject) => {
      const w = new WebSocket(WS_URL + '?token=' + encodeURIComponent(ADMIN_TOKEN));
      w.on('open', () => resolve(w));
      w.on('error', reject);
    });
    const TID = 't_prof_detail_1';
    const TNAME = '档案详情测试赛';
    const startedAt = new Date().toISOString();
    const t = {
      id: TID, name: TNAME, status: 'pending', type: 'daily',
      buyIn: 100, entryFee: 0, startingStack: 10000, levelDuration: 900, currentLevel: 0, tableSize: 9,
      paymentMode: 'ticket', entryTickets: 1, startedAt,
      // _ts 是镜像的「后修改者胜」版本号：服务端 upsertMirror 会丢弃 remoteTs < localTs 的消息
      // （选手报名/退赛/rebuy 都会让服务端 bump _ts）。前端 store.js 一直会带，测试也必须带。
      _ts: Date.now() + 1000,
      players: [{ id: 'pl1', name: '本地甲', memberId: null, tableNo: 1, seatNo: 1, stack: 10000, status: 'registered', registeredAt: startedAt }],
    };
    if (ws) ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID, data: t }));
    await sleep(500);

    r = await api('/api/signup', { method: 'POST', body: JSON.stringify({ token: tokenU, tournamentId: TID }) });
    ok('用户报名', r.status === 200, r.data);

    const finishedAt = new Date().toISOString();
    const fin = Object.assign({}, t, {
      status: 'finished', finishedAt, currentLevel: 4, _ts: Date.now() + 2000,
      players: [
        { id: 'pl1', name: '本地甲', memberId: null, tableNo: 1, seatNo: 1, stack: 0, status: 'eliminated', finishPosition: 3, registeredAt: startedAt },
        { id: 'pu1', name: '档案选手', memberId: uid, tableNo: 1, seatNo: 2, stack: 30000, status: 'registered', finishPosition: 1, registeredAt: startedAt },
      ],
      payoutPlaces: 2,
    });
    if (ws) ws.send(JSON.stringify({ type: 'data_updated', tournamentId: TID, data: fin }));
    await sleep(1200);

    // ── ② 选手档案接口：recentHistory 必须带前端 onclick 需要的三个参数 ──
    console.log('=== 2. 选手档案：最近战绩字段完整性 ===');
    r = await api('/api/user-profile/' + encodeURIComponent(String(memberNo)));
    ok('按会员编号取档案 200', r.status === 200, r.data);
    const hist = r.data.recentHistory || [];
    ok('canViewHistory=true（管理员态）', r.data.canViewHistory === true, r.data.canViewHistory);
    ok('最近战绩有记录', hist.length >= 1, hist.length);
    const rec = hist[0] || {};
    ok('记录带 tournamentId（onclick 第一参）', !!rec.tournamentId, rec.tournamentId);
    ok('记录带 tournamentName（反查用）', !!rec.tournamentName, rec.tournamentName);
    ok('记录带 date（反查用）', !!rec.date, rec.date);
    ok('记录带 position / totalPlayers', rec.position === 1 && (rec.totalPlayers || 0) >= 2, rec);

    // ── ③ 按 tournamentId 取比赛详情 ──
    console.log('=== 3. 按 tournamentId 看比赛详情 ===');
    r = await api('/api/tournament-history/' + encodeURIComponent(rec.tournamentId));
    ok('详情 200', r.status === 200, r.data);
    ok('详情含 standings', Array.isArray(r.data.standings) && r.data.standings.length >= 2, r.data.standings && r.data.standings.length);
    ok('详情含 tournament 头', !!(r.data.tournament && r.data.tournament.name === TNAME), r.data.tournament && r.data.tournament.name);
    ok('standings 有名次与选手名', (r.data.standings || []).every(s => s.position && s.name), r.data.standings);
    // 后台「比赛详情」已升级为完整明细（与选手端一致），依赖快照里的筹码 / Rebuy / Addon / 状态与赛事统计字段
    ok('standings 带筹码/Rebuy/Addon/状态（后台完整明细依赖）',
      (r.data.standings || []).every(s => 'stack' in s && 'rebuyCount' in s && 'addonCount' in s && 'status' in s), r.data.standings);
    ok('stats 带总人数/剩余/Rebuy/Addon（后台统计卡依赖）',
      !!(r.data.stats && 'totalPlayers' in r.data.stats && 'remainingPlayers' in r.data.stats && 'rebuyCount' in r.data.stats && 'addonCount' in r.data.stats), r.data.stats);
    // 快照固化的比赛规则字段（后台「完整比赛详情」的规则卡与盲注表依赖）
    const snapTour = r.data.tournament || {};
    ok('快照含规则字段（级别时长/盲注结构/Rebuy/Addon 窗口/人数上限）',
      'levelDuration' in snapTour && Array.isArray(snapTour.blindStructure)
      && 'rebuyEnabled' in snapTour && 'rebuyMaxLevels' in snapTour && 'rebuyMaxTimes' in snapTour
      && 'addonEnabled' in snapTour && 'addonMaxLevels' in snapTour && 'addonMaxTimes' in snapTour
      && 'maxPlayers' in snapTour && 'signupDeadlineMinutes' in snapTour && 'lateRegLevels' in snapTour,
      Object.keys(snapTour).filter(k => /level|blind|rebuy|addon|max|signup|late|break|payment/i.test(k)));

    // ── ④ 旧战绩无 tournamentId：按「赛事名 + 日期」反查 ──
    console.log('=== 4. 无 id 时按「赛事名 + 日期」反查 ===');
    r = await api('/api/tournament-history/by-name?name=' + encodeURIComponent(TNAME) + '&date=' + encodeURIComponent(String(rec.date).slice(0, 10)));
    ok('by-name 反查 200', r.status === 200, r.data);
    ok('by-name 反查到同一场', !!(r.data.tournament && r.data.tournament.id === TID), r.data.tournament && r.data.tournament.id);

    // ── ⑤ 连快照都没有：兜底还原（老数据 / 迁移 / 快照被清理） ──
    console.log('=== 5. 无结算快照时的兜底还原 ===');
    // 同时抹掉「结算快照」与「赛事镜像」：服务端启动时会拿 tournaments 补记快照，
    // 只删快照的话重启后又被重建，永远测不到兜底分支。
    const histFile = path.join(dataDir, 'tournament_history.json');
    const toursFile = path.join(dataDir, 'tournaments.json');
    if (fs.existsSync(histFile) && fs.existsSync(toursFile)) {
      const all = JSON.parse(fs.readFileSync(histFile, 'utf8'));
      delete all[TID];
      fs.writeFileSync(histFile, JSON.stringify(all));
      const tours = JSON.parse(fs.readFileSync(toursFile, 'utf8')).filter(x => x && x.id !== TID);
      fs.writeFileSync(toursFile, JSON.stringify(tours));
      // 重启服务器让内存里的快照也消失（与「迁移到新服务器」同构）。
      // 必须等旧进程真正退出再起新的，否则端口还被旧实例占着，请求打到的还是带快照的旧进程。
      try { if (ws) ws.close(); } catch (e) {}
      await new Promise((res) => {
        const done = () => res();
        child.once('exit', done);
        try { child.kill(); } catch (e) { done(); }
        setTimeout(done, 3000); // 兜底：进程异常也不卡死用例
      });
      await sleep(500);
      const child2 = spawn(process.execPath, [path.join(ROOT, 'server', 'sync-server.js')], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1', POKER_CONFIG_AUTH_DISABLED: '1' },
        stdio: 'ignore',
      });
      for (let i = 0; i < 40; i++) {
        try { const rr = await api('/api/admin/status'); if (rr.status === 200) break; } catch (e) {}
        await sleep(300);
      }
      r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'boss', password: 'boss123' }) });
      ADMIN_TOKEN = r.data.token;
      r = await api('/api/tournament-history/' + encodeURIComponent(TID));
      ok('快照缺失仍返回 200（不再是 404）', r.status === 200, r.data);
      ok('兜底标注 synthesized', r.data.synthesized === true, r.data.synthesized);
      ok('兜底按账号战绩还原名次表（只含注册用户，本地选手无账号战绩）',
        Array.isArray(r.data.standings) && r.data.standings.length >= 1
        && r.data.standings[0].position === 1 && /档案选手/.test(r.data.standings[0].name || ''),
        r.data.standings);
      ok('兜底 header 用赛事镜像补名称', !!(r.data.tournament && r.data.tournament.name === TNAME), r.data.tournament);
      // 兜底路径也要下发规则字段（报名/Rebuy 门票、桌容量、起始筹码、奖励圈），否则后台「比赛规则/奖励圈配置」区块全空
      ok('兜底 tournament 带规则字段（门票/桌容量/奖励圈）',
        !!(r.data.tournament && r.data.tournament.entryTickets !== undefined
          && r.data.tournament.tableSize !== undefined && r.data.tournament.startingStack !== undefined
          && r.data.tournament.payoutPlaces !== undefined), r.data.tournament);
      try { child2.kill(); } catch (e) {}
    } else {
      ok(' tournament_history.json 存在（用例前提）', false, 'missing');
    }

    // ── ⑥ 前端静态守卫 ──
    console.log('=== 6. 前端静态守卫 ===');
    const admin = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
    ok('onclick 传齐 tournamentId / tournamentName / date 三参',
      /showAdminHistoryDetail\('\$\{escapeAttr\(rec\.tournamentId \|\| ''\)\}','\$\{escapeAttr\(rec\.tournamentName \|\| ''\)\}','\$\{escapeAttr\(rec\.date \|\| ''\)\}'\)/.test(admin));
    ok('前端把 id/name/date 一起传给接口（含 by-name 占位）',
      /encodeURIComponent\(cleanId \|\| 'by-name'\)/.test(admin)
      && /'name=' \+ encodeURIComponent\(nm\)/.test(admin)
      && /'date=' \+ encodeURIComponent\(String\(date\)\.slice\(0, 10\)\)/.test(admin));
    ok('无 id 也无名称时明确提示而非静默失败', /该场次缺少比赛编号与名称/.test(admin));
    ok('前端详情含盲注结构级别表与规则卡区块',
      /🃏 盲注结构/.test(admin) && /📋 比赛规则/.test(admin) && /Rebuy 窗口/.test(admin) && /Addon 窗口/.test(admin));
    const server = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
    ok('服务端占位 id 一律视为无 id（idUsable）', /const idUsable = \(v\) =>/.test(server));
    ok('服务端按 name+date 反查快照', /url\.searchParams\.get\('name'\)/.test(server) && /url\.searchParams\.get\('date'\)/.test(server));
    ok('服务端无快照时兜底还原（synthesized）', /synthesized/.test(server) && /既无结算快照/.test(server));
    // 系统奖励为门票/月票/积分，无现金奖金：后台不得展示「奖金/奖池」
    // （快照里的 stats.prizePool / standings[].prize 只是按买入折算的内部参考值，展示会误导）
    {
      const m = admin.match(/async function showAdminHistoryDetail[\s\S]*?\n\}/);
      const fn = m ? m[0] : '';
      ok('后台比赛详情不展示奖金/奖池（无现金奖金体系）', !!fn && !/奖金|奖池/.test(fn));
    }
    ok('单场明细统计/CSV 无奖金(¥)列', !admin.includes('奖金(¥)'));
    // 防「算了但不插入」事故：规则/奖励圈区块必须出现在弹窗正文 bodyHtml 里（曾出现死代码导致详情永远不全）
    {
      const m = admin.match(/async function showAdminHistoryDetail[\s\S]*?\n\}/);
      const fn = m ? m[0] : '';
      ok('比赛规则与奖励圈配置区块已插入弹窗正文', !!fn
        && /\$\{rulesHtml\}/.test(fn) && /\$\{payoutHtml\}/.test(fn)
        && /const bodyHtml = `[\s\S]*?\$\{rulesHtml\}[\s\S]*?\$\{payoutHtml\}/.test(fn));
    }
    ok('统计卡在无 stats 时按名次表现场汇总 Rebuy/Addon（兜底路径降级）',
      /standings\.reduce\(\(a, s\) => a \+ \(s\.rebuyCount \|\| 0\), 0\)/.test(admin));

    console.log(`\n===== 选手档案比赛详情：${pass} 通过 / ${fail} 失败 =====`);
  } finally {
    try { child.kill(); } catch (e) {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
