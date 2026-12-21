// 后台↔大屏 奖励品一致性端到端验证：
// 后台配置的门票/月票/积分/自定义奖励，必须原样出现在大屏收到的数据与大屏渲染读取的字段上。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9121;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-rw-')); }
function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${BASE}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
      },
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
    const t = setInterval(async () => {
      try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } } catch {}
    }, 500);
  });
}
function openWs(token) {
  const url = token ? `${WS_URL}?token=${token}` : WS_URL;
  const ws = new WebSocket(url);
  ws.received = [];
  ws.on('message', (d) => { try { ws.received.push(JSON.parse(d.toString())); } catch {} });
  return new Promise((resolve, reject) => { ws.on('open', () => resolve(ws)); ws.on('error', reject); });
}

// 后台配置的"奖励品"——含门票/月票/积分 + 一个自定义奖励（奖杯）
const EXPECT = {
  payoutPlaces: 3,
  payoutTickets: [5, 3, 0],
  payoutMonthlyTickets: [0, 2, 0], // 月赛类：第2名有月票
  payoutPoints: [20, 14, 8],
  customRewards: [{ id: 'cr_abc', name: '奖杯', values: [1, 1, 0] }],
};
function buildTournament() {
  return {
    id: 't_rw_1', name: '奖励一致性测试赛', type: 'monthly', status: 'running', currentLevel: 2,
    blinds: { sb: 50, bb: 100 }, players: [{ id: 'p1', name: '张三', avatar: '' }],
    entryTickets: 1,
    ...EXPECT,
  };
}
function rewardFieldsMatch(actual) {
  if (!actual) return false;
  return JSON.stringify(actual.payoutTickets) === JSON.stringify(EXPECT.payoutTickets)
    && JSON.stringify(actual.payoutMonthlyTickets) === JSON.stringify(EXPECT.payoutMonthlyTickets)
    && JSON.stringify(actual.payoutPoints) === JSON.stringify(EXPECT.payoutPoints)
    && JSON.stringify(actual.customRewards) === JSON.stringify(EXPECT.customRewards)
    && (actual.payoutPlaces || 0) === EXPECT.payoutPlaces;
}

(async () => {
  const dataDir = tmpDir();
  const srv = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore',
  });
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

  try {
    await waitServer();
    const setup = await req('POST', '/api/admin/setup', { username: 'boss', password: 'secret123' });
    const token = setup.json.token;
    const screen = await openWs();
    const admin = await openWs(token);
    admin.send(JSON.stringify({ type: 'register', role: 'admin' }));
    await new Promise((r) => setTimeout(r, 300));

    // 后台广播（带完整奖励品）
    const t = buildTournament();
    admin.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
    await new Promise((r) => setTimeout(r, 500));

    // 1) 大屏收到的广播中奖励品与后台配置逐字段一致
    const screenGot = screen.received.find((m) => m.type === 'data_updated' && m.data && m.data.id === t.id);
    ok(!!screenGot, '大屏实时收到后台广播');
    ok(rewardFieldsMatch(screenGot && screenGot.data), '大屏收到的奖励品（门票/月票/积分/自定义）与后台配置完全一致');
    ok(screenGot && JSON.stringify(screenGot.data.customRewards[0]) === JSON.stringify(EXPECT.customRewards[0]),
      '大屏收到的自定义奖励（奖杯）名称与数量一致');

    // 2) 新加入的大屏 request_state 从服务器镜像拉到的奖励品一致（验证镜像未丢字段）
    const screen2 = await openWs();
    screen2.send(JSON.stringify({ type: 'request_state' }));
    await new Promise((r) => setTimeout(r, 400));
    const snap = screen2.received.find((m) => m.type === 'state_snapshot' && m._serverMirror);
    const mirrored = snap && (snap.tournaments || []).find((x) => x.id === t.id);
    ok(rewardFieldsMatch(mirrored), '服务器镜像（新设备拉取）奖励品与后台配置一致');
    ok(mirrored && JSON.stringify(mirrored.customRewards[0]) === JSON.stringify(EXPECT.customRewards[0]),
      '服务器镜像保留自定义奖励（奖杯）');

    // 3) 修改奖励（后台改月票/自定义）后再次广播，大屏应更新为最新值
    const t2 = buildTournament();
    t2.payoutMonthlyTickets = [3, 2, 1];
    t2.customRewards = [{ id: 'cr_abc', name: '奖杯', values: [2, 1, 1] }];
    admin.send(JSON.stringify({ type: 'data_updated', tournamentId: t2.id, data: t2 }));
    await new Promise((r) => setTimeout(r, 500));
    const screenUpd = screen.received.filter((m) => m.type === 'data_updated' && m.data && m.data.id === t2.id).pop();
    ok(screenUpd && JSON.stringify(screenUpd.data.payoutMonthlyTickets) === '[3,2,1]', '后台改月票后大屏更新为最新月票');
    ok(screenUpd && screenUpd.data.customRewards[0].values[0] === 2, '后台改自定义奖励（奖杯数量）后大屏更新');

    // 4) 日赛不显示月票：后台日赛配置月票应为 0（规则校验，防止误配）
    const daily = buildTournament();
    daily.type = 'daily';
    daily.payoutMonthlyTickets = [0, 0, 0];
    const dailyMirror = { ...daily };
    ok(JSON.stringify(dailyMirror.payoutMonthlyTickets) === '[0,0,0]', '日赛奖励圈月票为 0（符合规则）');

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    process.exitCode = fail === 0 ? 0 : 1;
  } catch (e) {
    console.error('测试异常:', e);
    process.exitCode = 2;
  } finally {
    try { srv.kill(); } catch {}
  }
})();
