// 实时同步端到端验证：管理端经 WebSocket 广播 -> 大屏/选手端实时收到
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9120;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-rt-'));
}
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
      res.on('end', () => {
        let json; try { json = JSON.parse(buf); } catch { json = buf; }
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function waitServer() {
  return new Promise((resolve) => {
    const t = setInterval(async () => {
      try { const r = await req('GET', '/api/admin/status'); if (r.status === 200) { clearInterval(t); resolve(); } }
      catch {}
    }, 500);
  });
}
function openWs(token) {
  const url = token ? `${WS_URL}?token=${token}` : WS_URL;
  const ws = new WebSocket(url);
  ws.received = [];
  ws.on('message', (d) => { try { ws.received.push(JSON.parse(d.toString())); } catch {} });
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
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

    // 1) 初始化管理员拿 token
    const setup = await req('POST', '/api/admin/setup', { username: 'boss', password: 'secret123' });
    ok(setup.status === 200 && setup.json.token, '管理员初始化并获取 token');
    const token = setup.json.token;

    // 2) 大屏客户端（只读，无 token）
    const screen = await openWs();
    // 3) 选手端客户端（只读）
    const player = await openWs();
    // 4) 管理端客户端（带 token，可写）
    const admin = await openWs(token);

    // 注册角色
    admin.send(JSON.stringify({ type: 'register', role: 'admin' }));
    await new Promise((r) => setTimeout(r, 300));

    // 5) 管理端推送 data_updated -> 大屏/选手端应实时收到
    const t = {
      id: 't_rt_1', name: '实时同步测试赛', status: 'running', currentLevel: 3,
      blinds: { sb: 100, bb: 200 }, players: [{ id: 'p1', name: '张三', avatar: '' }],
    };
    admin.send(JSON.stringify({ type: 'data_updated', tournamentId: t.id, data: t }));
    await new Promise((r) => setTimeout(r, 500));

    const screenGot = screen.received.find((m) => m.type === 'data_updated' && m.data && m.data.id === t.id);
    const playerGot = player.received.find((m) => m.type === 'data_updated' && m.data && m.data.id === t.id);
    ok(!!screenGot, '大屏端实时收到 data_updated 广播');
    ok(!!playerGot, '选手端实时收到 data_updated 广播');
    ok(screenGot && screenGot.data.name === t.name, '大屏端收到的比赛名称一致');
    // 服务器已将广播写入镜像：新加入的大屏端 request_state 应能拿到该比赛
    const screen2 = await openWs();
    screen2.send(JSON.stringify({ type: 'request_state' }));
    await new Promise((r) => setTimeout(r, 400));
    const snap = screen2.received.find((m) => m.type === 'state_snapshot' && m._serverMirror);
    ok(snap && Array.isArray(snap.tournaments) && snap.tournaments.some((x) => x.id === t.id), '服务器镜像已保存该比赛（新设备可拉取）');

    // 6) 头像补全：来源端未带头像，服务器转发前按 users 补齐（此处无 users，至少验证字段透传不丢）
    ok(screenGot && Array.isArray(screenGot.data.players), '广播保留选手列表结构');

    // 7) 管理端删除比赛 -> 大屏/选手端立即收到 tournament_deleted
    admin.send(JSON.stringify({ type: 'tournament_deleted', id: t.id }));
    await new Promise((r) => setTimeout(r, 500));
    const screenDel = screen.received.find((m) => m.type === 'tournament_deleted' && m.id === t.id);
    const playerDel = player.received.find((m) => m.type === 'tournament_deleted' && m.id === t.id);
    ok(!!screenDel, '大屏端实时收到 tournament_deleted（删除即时生效）');
    ok(!!playerDel, '选手端实时收到 tournament_deleted（删除即时生效）');

    // 8) 非管理员写操作应被拒绝（即使伪造 register role=admin 也不能升级写权限）
    const fake = await openWs();
    fake.send(JSON.stringify({ type: 'register', role: 'admin' })); // 无 token，authed 仍为 false
    await new Promise((r) => setTimeout(r, 200));
    const before = screen.received.length;
    fake.send(JSON.stringify({ type: 'data_updated', tournamentId: 'x', data: { id: 'x', name: 'fake' } }));
    await new Promise((r) => setTimeout(r, 400));
    const after = screen.received.length;
    ok(after === before, '未鉴权客户端伪造写操作被拒绝（不广播，写权限不可伪造升级）');
    // 该伪造比赛也不应进入服务器镜像
    const screen3 = await openWs();
    screen3.send(JSON.stringify({ type: 'request_state' }));
    await new Promise((r) => setTimeout(r, 400));
    const snap3 = screen3.received.find((m) => m.type === 'state_snapshot' && m._serverMirror);
    ok(snap3 && !(snap3.tournaments || []).some((x) => x.id === 'x'), '伪造比赛未污染服务器镜像');

    // 9) request_state 应收到服务器快照
    screen.send(JSON.stringify({ type: 'request_state' }));
    await new Promise((r) => setTimeout(r, 400));
    ok(screen.received.some((m) => m.type === 'state_snapshot' && m._serverMirror), 'request_state 收到服务器镜像快照');

    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    process.exitCode = fail === 0 ? 0 : 1;
  } catch (e) {
    console.error('测试异常:', e);
    process.exitCode = 2;
  } finally {
    try { srv.kill(); } catch {}
  }
})();
