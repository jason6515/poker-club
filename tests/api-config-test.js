/**
 * 配置同步链路验证：管理端保存配置 → 服务器存储 → config_updated 广播 → 客户端接收
 * 验证项：
 *  1. 初始化管理员
 *  2. POST /api/admin/config 保存 ticketPrice + clubName
 *  3. GET /api/config 返回最新值
 *  4. WS 客户端收到 config_updated 广播（含新价格与名称）
 *  5. 向后兼容：POST /api/admin/ticket-price 仍可用
 */
const WebSocket = require('ws');
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19096}`;
const WS_URL = process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 19096}`;

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail).slice(0, 300) : '')); }
}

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

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', reject);
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 管理员初始化
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  ok('管理员初始化/登录', !!ADMIN_TOKEN, r.data);

  // 监听 WS 广播（选手端只读角色）
  const playerWs = await connectWS();
  playerWs.send(JSON.stringify({ type: 'register', role: 'player' }));
  const gotConfig = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    playerWs.on('message', (d) => {
      try {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'config_updated') { clearTimeout(timer); resolve(msg); }
      } catch (e) {}
    });
  });

  // 保存配置
  r = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ ticketPrice: 150, clubName: '测试俱乐部' }) });
  ok('POST /api/admin/config 成功', r.status === 200 && r.data.ticketPrice === 150 && r.data.clubName === '测试俱乐部', r.data);

  // 校验非法价格被拒
  r = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ ticketPrice: 0 }) });
  ok('非法价格(0)被拒(400)', r.status === 400, r.data);

  // 读取配置
  r = await api('/api/config');
  ok('GET /api/config 返回新价格与名称', r.status === 200 && r.data.ticketPrice === 150 && r.data.clubName === '测试俱乐部', r.data);

  // WS 广播
  const msg = await gotConfig;
  ok('WS 收到 config_updated 广播', !!msg && msg.config && msg.config.ticketPrice === 150 && msg.config.clubName === '测试俱乐部', msg && msg.config);

  // 仅改价格不覆盖名称
  r = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ ticketPrice: 200 }) });
  ok('仅改价格时名称保留', r.status === 200 && r.data.ticketPrice === 200 && r.data.clubName === '测试俱乐部', r.data);

  // 旧端点兼容
  r = await api('/api/admin/ticket-price', { method: 'POST', body: JSON.stringify({ ticketPrice: 180 }) });
  ok('旧端点 /api/admin/ticket-price 兼容', r.status === 200 && r.data.ticketPrice === 180, r.data);

  playerWs.close();
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
