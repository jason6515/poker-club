/**
 * 管理员登录门禁 端到端测试
 * 覆盖：
 *  1. 首次 status → 未配置；弱校验 setup 被拒；正式 setup → 返回 token
 *  2. 重复 setup 被拒；未带 token 访问管理接口 → 401
 *  3. login 错误密码 → 401；正确登录刷新 token（旧 token 失效）
 *  4. verify 校验 token 有效性；带 token 管理接口正常
 *  5. WS：非管理员广播写操作被拒（镜像不变）；管理员广播写操作生效
 *  6. logout 后 token 全部失效
 * 运行：PORT=19094 node tests/api-admin-auth-test.js
 */
const WebSocket = require('ws');
const BASE = `http://127.0.0.1:${process.env.PORT || 19094}`;
const WS_URL = `ws://127.0.0.1:${process.env.PORT || 19094}`;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  -> ' + JSON.stringify(extra).slice(0, 200) : '')); }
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

const wait = ms => new Promise(r => setTimeout(r, ms));

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', reject);
  });
}

(async () => {
  console.log('=== 管理员登录门禁测试 ===\n');

  console.log('--- 1. 初始化 ---');
  let r = await api('/api/admin/status');
  ok('初始未配置管理员', r.status === 200 && r.data.configured === false, r.data);

  r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'a', password: 'admin123' }) });
  ok('用户名过短被拒', r.status === 400);
  r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: '12345' }) });
  ok('密码过短被拒', r.status === 400);

  r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ok('setup 成功返回 token', r.status === 200 && r.data.token, r.data);
  const setupToken = r.data.token;
  ADMIN_TOKEN = setupToken;

  r = await api('/api/admin/status');
  ok('已配置管理员', r.status === 200 && r.data.configured === true, r.data);
  r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin2', password: 'admin123' }) });
  ok('重复 setup 被拒', r.status === 400, r.data);

  console.log('--- 2. 鉴权拦截 ---');
  r = await api('/api/admin/users', null, null);
  ok('未带 token 访问管理接口 401', r.status === 401, r.data);
  r = await api('/api/admin/users', null, 'bad_token_xxx');
  ok('错误 token 访问管理接口 401', r.status === 401, r.data);

  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
  ok('错误密码 401', r.status === 401, r.data);
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'nobody', password: 'admin123' }) });
  ok('错误用户名 401', r.status === 401, r.data);

  console.log('--- 3. 登录刷新 token ---');
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ok('登录成功返回新 token', r.status === 200 && r.data.token, r.data);
  const loginToken = r.data.token;
  ADMIN_TOKEN = loginToken;
  ok('新 token 与 setup token 不同（旧会话失效）', loginToken !== setupToken);

  r = await api('/api/admin/verify', null, setupToken);
  ok('旧 setup token 已失效(401)', r.status === 401, r.data);
  r = await api('/api/admin/verify', null, loginToken);
  ok('verify 新 token 有效', r.status === 200 && r.data.username === 'admin', r.data);
  r = await api('/api/admin/users');
  ok('带 token 访问管理接口 200', r.status === 200 && Array.isArray(r.data.users), r.data);

  console.log('--- 4. WS 写操作鉴权 ---');
  const fakeT = { id: 't_admin01', name: '鉴权测试赛', status: 'pending', players: [], createdAt: new Date().toISOString(), _ts: Date.now() };
  // 非管理员连接（无 token）广播 data_updated → 不应写入镜像
  const anonWs = await connectWS(null);
  anonWs.send(JSON.stringify({ type: 'data_updated', data: fakeT }));
  await wait(500);
  r = await api('/api/tournaments');
  ok('匿名 WS 写操作被拒绝（镜像无此比赛）', r.status === 200 && !r.data.tournaments.some(t => t.id === 't_admin01'), r.data.tournaments.map(t => t.id));
  anonWs.close();

  // 管理员连接广播 data_updated → 应写入镜像
  const adminWs = await connectWS(loginToken);
  adminWs.send(JSON.stringify({ type: 'data_updated', data: fakeT }));
  await wait(500);
  r = await api('/api/tournaments');
  ok('管理员 WS 写操作生效（镜像含此比赛）', r.status === 200 && r.data.tournaments.some(t => t.id === 't_admin01'), r.data.tournaments.map(t => t.id));
  adminWs.close();

  console.log('--- 5. 退出登录 ---');
  r = await api('/api/admin/logout', { method: 'POST' });
  ok('logout 成功', r.status === 200, r.data);
  r = await api('/api/admin/verify', null, loginToken);
  ok('logout 后 token 失效(401)', r.status === 401, r.data);
  r = await api('/api/admin/users', null, loginToken);
  ok('logout 后管理接口拒绝(401)', r.status === 401, r.data);

  console.log('');
  console.log(`管理员鉴权测试结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('测试异常:', e.message);
  process.exit(1);
});
