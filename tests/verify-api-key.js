/**
 * API Key 网关端到端验证
 * ------------------------------------------------------------------
 * 启动一个隔离数据目录的服务器实例（POKER_API_KEY 已设置），验证：
 *   1) /api/* 无 key → 401；带正确 key → 200/正常
 *   2) WebSocket 无 key → 握手被拒；带 ?apikey= → 成功连接
 *   3) 网页 HTML 被注入 window.__POKER_API_KEY__
 *   4) 未配置 key → 服务器自动生成并强制鉴权（本地局域网同样拦截无 key 请求）
 * 使用 ws 库作为客户端（已随项目安装）。
 */
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'PokerClub.exe');
const SERVER_ARGS = [];
const TESTDATA = path.join(ROOT, '_testdata_apikey');
const PORT = 9097;
const KEY = 'test-api-key-123456';

function httpReq(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const to = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('ws timeout')); }, 4000);
    ws.on('open', () => { clearTimeout(to); resolve(true); try { ws.close(); } catch (e) {} });
    ws.on('error', (e) => { clearTimeout(to); reject(e); });
    ws.on('unexpected-response', (req, res) => { clearTimeout(to); reject(new Error('http ' + res.statusCode)); });
  });
}

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.log('  ✗ ' + msg); }
}

async function main() {
  // 准备隔离数据目录（复制当前 AppData 配置，仅改 apiKey 场景用环境变量覆盖）
  fs.rmSync(TESTDATA, { recursive: true, force: true });
  fs.mkdirSync(TESTDATA, { recursive: true });
  const appData = path.join(process.env.LOCALAPPDATA || '', 'PokerClub', 'data');
  if (fs.existsSync(appData)) {
    for (const f of fs.readdirSync(appData)) {
      if (f.endsWith('.json')) fs.copyFileSync(path.join(appData, f), path.join(TESTDATA, f));
    }
  }

  // 启动隔离实例（带 POKER_API_KEY）
  const child = spawn(EXE, SERVER_ARGS, {
    cwd: path.dirname(EXE),
    env: Object.assign({}, process.env, { DATA_DIR: TESTDATA, PORT: String(PORT), POKER_API_KEY: KEY }),
    stdio: 'ignore',
  });

  // 等待端口就绪
  const base = `http://127.0.0.1:${PORT}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/player.html' });
      if (r.status === 200) { ready = true; break; }
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!ready) { console.error('服务器未启动'); child.kill('SIGKILL'); process.exit(1); }

  console.log('=== 场景 A：已配置 API Key（公网模式）===');
  // 1) 无 key → 401
  let r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/api/config' });
  assert(r.status === 401, '/api/config 无 key → 401 (实际 ' + r.status + ')');

  // 2) 错误 key → 401
  r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/api/config', headers: { 'X-API-Key': 'wrong' } });
  assert(r.status === 401, '/api/config 错误 key → 401 (实际 ' + r.status + ')');

  // 3) 正确 key → 200
  r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/api/config', headers: { 'X-API-Key': KEY } });
  assert(r.status === 200, '/api/config 正确 key → 200 (实际 ' + r.status + ')');

  // 4) 正确 key（查询参数形式）→ 200
  r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/api/config?apikey=' + encodeURIComponent(KEY) });
  assert(r.status === 200, '/api/config?apikey= → 200 (实际 ' + r.status + ')');

  // 5) HTML 注入 __POKER_API_KEY__
  r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/player.html' });
  const injected = r.body.indexOf('window.__POKER_API_KEY__') >= 0 && r.body.indexOf(JSON.stringify(KEY)) >= 0;
  assert(injected, 'player.html 已注入 window.__POKER_API_KEY__');

  // 6) WS 无 key → 拒绝
  let wsOk = false;
  try { wsOk = await wsConnect(`ws://127.0.0.1:${PORT}/`); } catch (e) { wsOk = false; }
  assert(!wsOk, 'WS 无 key → 握手被拒');

  // 7) WS 带 ?apikey= → 成功
  wsOk = false;
  try { wsOk = await wsConnect(`ws://127.0.0.1:${PORT}/?apikey=${encodeURIComponent(KEY)}`); } catch (e) { wsOk = false; }
  assert(wsOk, 'WS ?apikey= → 连接成功');

  // 8) admin api-key 端点（无 admin token）→ 401
  r = await httpReq({ method: 'GET', host: '127.0.0.1', port: PORT, path: '/api/admin/api-key', headers: { 'X-API-Key': KEY } });
  assert(r.status === 401, '/api/admin/api-key 无 admin token → 401 (实际 ' + r.status + ')');

  // 场景 B：未配置 key → 服务器自动生成并强制鉴权（本地局域网也加密钥）
  console.log('=== 场景 B：未配置 key（自动生成并强制鉴权）===');
  // 用干净数据目录（删除 config.json，确保无 apiKey 触发自动生成）
  fs.rmSync(TESTDATA, { recursive: true, force: true });
  fs.mkdirSync(TESTDATA, { recursive: true });
  const cfgFile = path.join(TESTDATA, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ clubName: '测试', ticketPrice: 100 }));
  const AUTO_PORT = PORT + 1;
  const child2 = spawn(EXE, SERVER_ARGS, {
    cwd: path.dirname(EXE),
    env: Object.assign({}, process.env, { DATA_DIR: TESTDATA, PORT: String(AUTO_PORT) }),
    stdio: 'ignore',
  });
  let ready2 = false;
  for (let i = 0; i < 40; i++) {
    try {
      const rr = await httpReq({ method: 'GET', host: '127.0.0.1', port: AUTO_PORT, path: '/player.html' });
      if (rr.status === 200) { ready2 = true; break; }
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  if (ready2) {
    // 自动生成后：无 key → 401（强制鉴权，本地局域网同样拦截）
    r = await httpReq({ method: 'GET', host: '127.0.0.1', port: AUTO_PORT, path: '/api/config' });
    assert(r.status === 401, '自动生成模式：无 key → 401（本地局域网强制鉴权，实际 ' + r.status + ')');
    // 读取自动生成的 key
    let autoKey = '';
    try { autoKey = (JSON.parse(fs.readFileSync(cfgFile, 'utf8')).apiKey || ''); } catch (e) {}
    assert(!!autoKey, '已自动生成并持久化 API Key 到 config.json');
    // 用自动 key → 200
    if (autoKey) {
      r = await httpReq({ method: 'GET', host: '127.0.0.1', port: AUTO_PORT, path: '/api/config', headers: { 'X-API-Key': autoKey } });
      assert(r.status === 200, '自动生成模式：带自动 key → 200 (实际 ' + r.status + ')');
      let wsOk2 = false;
      try { wsOk2 = await wsConnect(`ws://127.0.0.1:${AUTO_PORT}/?apikey=${encodeURIComponent(autoKey)}`); } catch (e) {}
      assert(wsOk2, '自动生成模式：WS ?apikey= → 连接成功');
    }
  } else {
    assert(false, '自动生成模式实例启动失败');
  }
  child2.kill('SIGKILL');

  child.kill('SIGKILL');
  fs.rmSync(TESTDATA, { recursive: true, force: true });

  console.log(`\n结果：通过 ${passed} / 失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
