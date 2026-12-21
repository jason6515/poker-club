/**
 * 分赛季积分排名 回归守卫
 * ================================================
 * 覆盖：
 *   1. 赛季 CRUD：GET/POST /api/admin/seasons（含校验：结束须晚于开始、id 唯一、名称必填）
 *   2. 归属解析：结算/查榜按「比赛结束时间 finishedAt」归集；未打标存量按日期实时解析
 *   3. 排行榜赛季过滤：?season=<id> 只统计该赛季积分；?season=__all__ 或缺省=终身累计
 *   4. 段位不跟赛季走：tier 始终由「终身累计积分」推导（赛季视图下 points 变而 tier 不变）
 *   5. 迁移：POST 赛季配置后，存量未打标的 history 自动回填 seasonId（写成 disk 可验）
 *   6. 双端同函数体：store.js 与 sync-server.js 均定义 resolveSeasonByDate / resolveActiveSeason
 *
 * 自带服务器（临时 DATA_DIR + 固定端口），可独立运行；run-all.sh 亦会调度。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19160', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-season-')); }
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

// S1 = 2026 春季（1-3月）；S2 = 2026 夏季（4-6月）
const SEASONS = [
  { id: 'S1', name: '2026 春季赛', startAt: '2026-01-01T00:00:00.000Z', endAt: '2026-03-31T23:59:59.000Z', note: '', archived: false },
  { id: 'S2', name: '2026 夏季赛', startAt: '2026-04-01T00:00:00.000Z', endAt: '2026-06-30T23:59:59.000Z', note: '', archived: false },
];
// u1：S1 得 100（已打标），S2 得 10（未打标，靠 finishedAt 实时解析）；终身 110
//     —— 用于验证「段位跟赛季走」：S2 赛季 10 分 → 慈善鱼宝，而终身 110 分 → 避饵醒鱼，二者不同
// u2：S1 得 300（已打标）；终身 300 → 避饵醒鱼
const USERS = [
  {
    id: 'u_seed1', nickname: '甲选手', memberNo: 1, disabled: false, championCards: 0,
    history: [
      { tournamentId: 't1', tournamentName: '春季1', tournamentType: 'daily', finishedAt: '2026-02-01T12:00:00.000Z', date: '2026-02-01T12:00:00.000Z', position: 1, points: 100, cashed: true, seasonId: 'S1' },
      { tournamentId: 't2', tournamentName: '夏季1', tournamentType: 'daily', finishedAt: '2026-05-01T12:00:00.000Z', date: '2026-05-01T12:00:00.000Z', position: 2, points: 10, cashed: true },
    ],
  },
  {
    id: 'u_seed2', nickname: '乙选手', memberNo: 2, disabled: false, championCards: 0,
    history: [
      { tournamentId: 't3', tournamentName: '春季2', tournamentType: 'daily', finishedAt: '2026-02-15T12:00:00.000Z', date: '2026-02-15T12:00:00.000Z', position: 1, points: 300, cashed: true, seasonId: 'S1' },
    ],
  },
  // u3：新注册、无任何战绩 —— 用于验证「新用户也进榜（0 分排末尾）」
  {
    id: 'u_seed3', nickname: '丙选手（新注册）', memberNo: 3, disabled: false, championCards: 0,
    history: [],
  },
];

function findUser(json, id) { return (json.rankings || []).find(r => r.id === id); }

(async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ticketPrice: 100, apiKey: '', seasons: SEASONS, defaultSeasonId: 'S2' }));
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify(USERS));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT,
    // POKER_API_KEY_DISABLED=1：回归专用开关，避免未配置密钥时自动生成并强制鉴权导致 401
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), POKER_API_KEY_DISABLED: '1' },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitServer();

    console.log('=== 1. 赛季列表读取（GET /api/admin/seasons）===');
    let s = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = s.json.token;
    ok('管理员初始化成功', !!token, s.json);
    s = await req('GET', '/api/admin/seasons', null, token);
    ok('GET /api/admin/seasons 返回 200', s.status === 200, s.status);
    ok('返回 2 个预置赛季', (s.json.seasons || []).length === 2, (s.json.seasons || []).length);
    ok('defaultSeasonId = S2', s.json.defaultSeasonId === 'S2', s.json.defaultSeasonId);

    console.log('=== 2. 排行榜按赛季过滤（/api/rankings?season=）===');
    s = await req('GET', '/api/rankings?season=S1');
    let u1 = findUser(s.json, 'u_seed1'), u2 = findUser(s.json, 'u_seed2');
    ok('S1 视图：乙选手积分 300', u2 && u2.points === 300, u2 && u2.points);
    ok('S1 视图：甲选手仅计 S1 的 100（不含未打标的 S2 10）', u1 && u1.points === 100, u1 && u1.points);
    ok('S1 视图：按积分排序 乙(300) 在 甲(100) 之前', (s.json.rankings || []).findIndex(r => r.id === 'u_seed2') < (s.json.rankings || []).findIndex(r => r.id === 'u_seed1'));
    // 新口径：新注册 / 0 参赛用户也进榜（0 分排末尾），不再整批剔除
    const u3s1 = findUser(s.json, 'u_seed3');
    ok('S1 视图：新注册用户丙也在榜（0 分 / 0 参赛，排在末尾）', !!u3s1 && u3s1.points === 0 && u3s1.participations === 0,
      u3s1 && { points: u3s1.points, participations: u3s1.participations });
    ok('S1 视图：0 分用户排在有战绩用户之后', !!u3s1 && (s.json.rankings || []).findIndex(r => r.id === 'u_seed3') > (s.json.rankings || []).findIndex(r => r.id === 'u_seed1'));

    s = await req('GET', '/api/rankings?season=S2');
    u1 = findUser(s.json, 'u_seed1');
    ok('S2 视图：甲选手 10（未打标条目按 finishedAt 实时归入 S2）', u1 && u1.points === 10, u1 && u1.points);
    const u2s2 = findUser(s.json, 'u_seed2');
    ok('S2 视图：乙选手无 S2 战绩 → 仍在榜但 0 分', !!u2s2 && u2s2.points === 0 && u2s2.participations === 0,
      u2s2 && { points: u2s2.points, participations: u2s2.participations });
    ok('S2 视图：新注册用户丙也在榜（0 分）', !!findUser(s.json, 'u_seed3'));

    console.log('=== 3. 段位跟着赛季走（tier 按所选赛季积分）===');
    s = await req('GET', '/api/rankings?season=S2');
    u1 = findUser(s.json, 'u_seed1');
    ok('S2 视图甲选手：赛季积分 10，终身积分 110', u1 && u1.points === 10 && u1.lifetimePoints === 110, u1 && [u1.points, u1.lifetimePoints]);
    ok('S2 视图甲选手：段位按本赛季 10 → 慈善鱼宝（≠ 终身段位）', u1 && u1.tier && u1.tier.tierName === '慈善鱼宝', u1 && u1.tier && u1.tier.tierName);
    s = await req('GET', '/api/rankings?season=S1');
    u1 = findUser(s.json, 'u_seed1');
    ok('S1 视图甲选手：段位按 S1 积分 100 → 避饵醒鱼', u1 && u1.tier && u1.tier.tierName === '避饵醒鱼', u1 && u1.tier && u1.tier.tierName);
    u2 = findUser(s.json, 'u_seed2');
    ok('S1 视图乙选手：段位按 S1 积分 300 → 收网渔枭', u2 && u2.tier && u2.tier.tierName === '收网渔枭', u2 && u2.tier && u2.tier.tierName);

    console.log('=== 4. 缺省 = 最新赛季；?season=__all__ = 终身累计 ===');
    s = await req('GET', '/api/rankings');
    ok('缺省视图回传 seasonId = 最新赛季 S2', s.json.seasonId === 'S2', s.json.seasonId);
    u1 = findUser(s.json, 'u_seed1');
    ok('缺省视图：甲选手为 S2 赛季积分 10', u1 && u1.points === 10, u1 && u1.points);
    s = await req('GET', '/api/rankings?season=__all__');
    u2 = findUser(s.json, 'u_seed2');
    ok('__all__ 视图：乙选手终身 300', u2 && u2.points === 300, u2 && u2.points);
    u1 = findUser(s.json, 'u_seed1');
    ok('__all__ 视图：甲选手终身 110 → 段位按终身 避饵醒鱼', u1 && u1.points === 110 && u1.tier && u1.tier.tierName === '避饵醒鱼', u1 && [u1.points, u1.tier && u1.tier.tierName]);

    console.log('=== 5. 合并榜（/api/admin/rankings-all?season=）===');
    s = await req('GET', '/api/admin/rankings-all?season=S1', null, token);
    ok('合并榜 S1 返回 200', s.status === 200, s.status);
    u2 = findUser(s.json, 'u_seed2');
    ok('合并榜 S1：乙选手 300', u2 && u2.points === 300, u2 && u2.points);

    console.log('=== 6. 校验与迁移 ===');
    let bad = await req('POST', '/api/admin/seasons', { seasons: [{ id: 'X', name: '倒排', startAt: '2026-06-01T00:00:00.000Z', endAt: '2026-05-01T00:00:00.000Z' }] }, token);
    ok('结束早于开始 → 400', bad.status === 400, bad.status);
    bad = await req('POST', '/api/admin/seasons', { seasons: [{ id: 'X', startAt: '2026-06-01T00:00:00.000Z', endAt: '2026-07-01T00:00:00.000Z' }] }, token);
    ok('缺名称 → 400', bad.status === 400, bad.status);
    bad = await req('POST', '/api/admin/seasons', { seasons: [SEASONS[0], SEASONS[0]] }, token);
    ok('id 重复 → 400', bad.status === 400, bad.status);

    // 合法提交（含新赛季 S3）→ 触发迁移：甲选手 t2（未打标）应被回填 seasonId=S2
    const after = await req('POST', '/api/admin/seasons', {
      seasons: SEASONS.concat([{ id: 'S3', name: '2026 秋季赛', startAt: '2026-07-01T00:00:00.000Z', endAt: '2026-09-30T23:59:59.000Z' }]),
      defaultSeasonId: 'S3',
    }, token);
    ok('合法提交赛季配置 → 200', after.status === 200, after.status);
    ok('新赛季 S3 已写入', (after.json.seasons || []).some(x => x.id === 'S3'), (after.json.seasons || []).map(x => x.id));
    ok('defaultSeasonId 更新为 S3', after.json.defaultSeasonId === 'S3', after.json.defaultSeasonId);

    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8'));
    const pu1 = persisted.find(u => u.id === 'u_seed1');
    const t2 = pu1 && (pu1.history || []).find(h => h.tournamentId === 't2');
    ok('迁移：未打标的 t2 已被回填 seasonId=S2', t2 && t2.seasonId === 'S2', t2 && t2.seasonId);

    console.log('=== 7. 双端同函数体（静态）===');
    const storeSrc = fs.readFileSync(path.join(ROOT, 'js', 'store.js'), 'utf8');
    const srvSrc = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');
    ok('store.js 定义 resolveSeasonByDate(ts, seasons, defaultSeasonId)', /function resolveSeasonByDate\(ts, seasons, defaultSeasonId\)/.test(storeSrc));
    ok('sync-server.js 定义 resolveSeasonByDate(ts, seasons, defaultSeasonId)', /function resolveSeasonByDate\(ts, seasons, defaultSeasonId\)/.test(srvSrc));
    ok('store.js 定义 resolveActiveSeason(now, seasons, defaultSeasonId)', /function resolveActiveSeason\(now, seasons, defaultSeasonId\)/.test(storeSrc));
    ok('sync-server.js 定义 resolveActiveSeason(now, seasons, defaultSeasonId)', /function resolveActiveSeason\(now, seasons, defaultSeasonId\)/.test(srvSrc));
    ok('结算打标：store.js history 含 seasonId 字段', /seasonId:\s*resolveSeasonByDate\(t\.finishedAt/.test(storeSrc));
    ok('结算打标：sync-server.js history 含 seasonId 字段', /seasonId:\s*resolveSeasonByDate\(t\.finishedAt/.test(srvSrc));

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
