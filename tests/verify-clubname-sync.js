/**
 *
 * 场景：管理端在「系统设置」修改俱乐部名称 → POST /api/admin/config →
 *        服务器广播 config_updated（WS）→ 大屏（screen 角色）/ 选手端（player 角色）均收到并带新 clubName。
 *
 * 断言：
 *  1. 修改后 GET /api/config 返回最新 clubName。
 *  2. 服务器对「大屏（带 admin token 的 WS）」与「选手端（无 token 的 WS）」都广播 config_updated。
 *  3. 两份广播 payload 的 clubName 与设置值完全一致（三端同源，无一端拿旧名/空名）。
 *  4. 连续改两次（含中文/特殊字符）都正确同步（防止编码或缓存导致的旧值残留）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19130', 10);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-cn-')); }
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
// 极简 WS 客户端：收集收到的所有消息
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

(async () => {
  const dataDir = tmpDir();
  const child = spawn('node', ['server/sync-server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  try {
    await waitServer();

    // 初始化管理员
    let r = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = r.json.token;
    ok('管理员初始化成功', !!token, r.json);

    // 1) 初始俱乐部名（默认）
    r = await req('GET', '/api/config');
    const initialName = (r.json.config && r.json.config.clubName) || '';
    ok('可读取初始俱乐部名', typeof initialName === 'string', r.json);

    // 大屏（带 admin token 的 WS，注册为 admin 角色）与选手端（无 token 的 WS，注册为 player 角色）同时连接
    const screen = await wsCollect(token);
    const player = await wsCollect(null);

    console.log('=== 第一次修改：中文 + 特殊字符 ===');
    const NEW1 = '中科网络竞技俱乐部 ★';
    r = await req('POST', '/api/admin/config', { clubName: NEW1 }, token);
    ok('设置俱乐部名返回 200', r.status === 200, r.json);
    await sleep(600);

    // 2) GET /api/config 返回最新名（扁平结构：{ clubName, ticketPrice }）
    r = await req('GET', '/api/config');
    ok('GET /api/config 返回最新俱乐部名', r.json && r.json.clubName === NEW1, r.json);

    // 3) 两份 WS 都收到 config_updated，且 clubName 一致
    const screenCfg = screen.msgs.filter(m => m.type === 'config_updated').pop();
    const playerCfg = player.msgs.filter(m => m.type === 'config_updated').pop();
    ok('大屏收到 config_updated 广播', !!screenCfg, screen.msgs.map(m => m.type));
    ok('选手端收到 config_updated 广播', !!playerCfg, player.msgs.map(m => m.type));
    ok('大屏广播 clubName 与设置值一致', screenCfg && screenCfg.config && screenCfg.config.clubName === NEW1, screenCfg);
    ok('选手端广播 clubName 与设置值一致', playerCfg && playerCfg.config && playerCfg.config.clubName === NEW1, playerCfg);
    ok('大屏与选手端收到的 clubName 同源（互相等价）', screenCfg && playerCfg && screenCfg.clubName === playerCfg.clubName, { s: screenCfg && screenCfg.config && screenCfg.config.clubName, p: playerCfg && playerCfg.config && playerCfg.config.clubName });
    ok('广播中 clubName 非旧名残留', screenCfg && screenCfg.config && screenCfg.config.clubName !== initialName, { new: NEW1, got: screenCfg && screenCfg.config && screenCfg.config.clubName, initial: initialName });

    console.log('=== 第二次修改：再次变更，验证无旧值缓存 ===');
    const NEW2 = 'Poker Club 职业联赛';
    r = await req('POST', '/api/admin/config', { clubName: NEW2 }, token);
    ok('第二次设置返回 200', r.status === 200, r.json);
    await sleep(600);
    r = await req('GET', '/api/config');
    ok('GET /api/config 返回第二次新名', r.json && r.json.clubName === NEW2, r.json);
    const screenCfg2 = screen.msgs.filter(m => m.type === 'config_updated').pop();
    const playerCfg2 = player.msgs.filter(m => m.type === 'config_updated').pop();
    ok('大屏第二次广播为最新名（非第一次残留）', screenCfg2 && screenCfg2.config && screenCfg2.config.clubName === NEW2, screenCfg2);
    ok('选手端第二次广播为最新名（非第一次残留）', playerCfg2 && playerCfg2.config && playerCfg2.config.clubName === NEW2, playerCfg2);
    ok('两客户端第二次 clubName 仍一致', screenCfg2 && playerCfg2 && screenCfg2.clubName === playerCfg2.clubName, { s: screenCfg2 && screenCfg2.config && screenCfg2.config.clubName, p: playerCfg2 && playerCfg2.config && playerCfg2.config.clubName });

    // 关闭 WS
    try { screen.ws.close(); player.ws.close(); } catch (e) {}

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
