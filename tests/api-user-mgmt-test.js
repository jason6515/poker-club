/**
 * 用户管理 + 删除同步 端到端测试
 * 覆盖：
 *  1. 注册用户 → 管理员禁用 → 登录被拦截(403) → 现有 token 失效(401/403)
 *  2. 管理员启用 → 恢复正常登录
 *  3. 管理员删除用户 → 账号彻底移除
 *  4. WS 广播 tournament_deleted → 服务器镜像删除对应比赛
 *  5. HTTP /api/admin/mirror 带 deletedIds → 镜像删除
 *  6. state_snapshot 对齐清理：镜像中多余的比赛被清理
 * 运行：PORT=19093 node tests/api-user-mgmt-test.js
 */
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19093}`;
const WS_URL = (process.env.WS_URL || `ws://127.0.0.1:${process.env.PORT || 19093}`);

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra).slice(0, 200) : ''); }
}

let ADMIN_TOKEN = null;
async function adminLogin() {
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  if (!ADMIN_TOKEN) throw new Error('管理员初始化失败');
  console.log('管理员已就绪');
}

async function api(path, options, token, extraHeaders) {
  const headers = { 'Content-Type': 'application/json' };
  const tk = token !== undefined ? token : ADMIN_TOKEN;
  if (tk && path.startsWith('/api/admin/')) headers['x-admin-token'] = tk;
  Object.assign(headers, extraHeaders || {});
  const res = await fetch(BASE + path, {
    headers,
    ...(options || {}),
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

function connectWS(token) {
  return new Promise((resolve, reject) => {
    const ws = new (require('ws'))(WS_URL + (token ? '?token=' + encodeURIComponent(token) : ''));
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', reject);
  });
}

const wait = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('=== 用户管理 + 删除同步 测试 ===\n');
  await adminLogin();

  // 1. 注册两个用户
  console.log('--- 1. 注册 ---');
  let r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '用户A', phone: '13700000001', password: 'abc123' , email: 'rapiusermgmtt1@test.local'}) });
  ok('注册用户A', r.status === 200 && r.data.user.id, r.data);
  const userA = r.data.user;
  const tokenA = r.data.token;

  // 2. 管理员禁用用户A
  console.log('--- 2. 禁用 ---');
  r = await api('/api/admin/set-user-status', { method: 'POST', body: JSON.stringify({ userId: userA.id, disabled: true }) });
  ok('管理员禁用用户A', r.status === 200 && r.data.disabled === true, r.data);

  // 3. 禁用后登录被拦截
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: '13700000001', password: 'abc123' }) });
  ok('禁用后登录被拦截(403)', r.status === 403, r.data);

  // 4. 禁用后旧 token 失效
  r = await api('/api/me?token=' + tokenA);
  ok('禁用后旧 token 失效(401或403)', r.status === 401 || r.status === 403, r.data);

  // 5. 管理员启用
  r = await api('/api/admin/set-user-status', { method: 'POST', body: JSON.stringify({ userId: userA.id, disabled: false }) });
  ok('管理员启用用户A', r.status === 200 && r.data.disabled === false, r.data);

  // 6. 启用后正常登录
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: '13700000001', password: 'abc123' }) });
  ok('启用后登录成功', r.status === 200 && !!r.data.token, r.data);
  const tokenA2 = r.data.token;
  r = await api('/api/me?token=' + tokenA2);
  ok('启用后 /api/me 正常', r.status === 200 && r.data.user.id === userA.id, r.data);

  // 7. 删除用户
  console.log('--- 3. 删除用户 ---');
  r = await api('/api/admin/delete-user', { method: 'POST', body: JSON.stringify({ userId: userA.id }) });
  ok('管理员删除用户A', r.status === 200, r.data);
  r = await api('/api/admin/users');
  ok('用户A已从列表移除', r.status === 200 && !r.data.users.some(u => u.id === userA.id), r.data);
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: '13700000001', password: 'abc123' }) });
  ok('删除后无法登录(401)', r.status === 401, r.data);

  // 8b. 普通管理员不能禁用/删除用户
  console.log('--- 3b. 普通管理员权限 ---');
  // 新增管理员属敏感操作：需先通过超管身份验证（邮箱/手机验证码）取得一次性特权票据
  const { obtainSuperTicket } = require('./lib-super-auth');
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'mgr', password: 'pass123456' }) });
  ok('未验证超管身份新增管理员被拒(needSuperAuth)', r.status === 403 && r.data.needSuperAuth === true, r.data);
  const superTicket = await obtainSuperTicket(BASE, ADMIN_TOKEN);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'mgr', password: 'pass123456' }) }, undefined, { 'x-super-ticket': superTicket });
  ok('超管（已验证身份）新增普通管理员', r.status === 200, r.data);
  // obtainSuperTicket 会临时开启邮件服务（用于收码）；恢复关闭，否则后续注册会被强制要求邮箱验证码
  await api('/api/admin/email-config', { method: 'POST', body: JSON.stringify({ enabled: false }) });
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'mgr', password: 'pass123456' }) });
  ok('普通管理员可登录', r.status === 200 && r.data.isSuperAdmin === false, r.data);
  const mgrToken = r.data.token;
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '用户B', phone: '13700000002', password: 'abc123' , email: 'rapiusermgmtt2@test.local'}) });
  ok('注册用户B', r.status === 200, r.data);
  const userB = r.data.user;
  r = await api('/api/admin/set-user-status', { method: 'POST', body: JSON.stringify({ userId: userB.id, disabled: true }) }, mgrToken);
  ok('普通管理员禁用用户被拒(403)', r.status === 403, r.data);
  r = await api('/api/admin/delete-user', { method: 'POST', body: JSON.stringify({ userId: userB.id }) }, mgrToken);
  ok('普通管理员删除用户被拒(403)', r.status === 403, r.data);
  // 超管仍可禁用
  r = await api('/api/admin/set-user-status', { method: 'POST', body: JSON.stringify({ userId: userB.id, disabled: true }) });
  ok('超管仍可禁用用户B', r.status === 200 && r.data.disabled === true, r.data);
  r = await api('/api/admin/delete-user', { method: 'POST', body: JSON.stringify({ userId: userB.id }) });
  ok('超管仍可删除用户B', r.status === 200, r.data);

  // 8. 删除同步：WS 广播 tournament_deleted
  console.log('--- 4. WS 删除镜像同步 ---');
  const ws = await connectWS(ADMIN_TOKEN);
  ws.send(JSON.stringify({ type: 'register', role: 'test' }));
  // 先推送 2 场比赛进镜像
  const t1 = { id: 't_del_001', name: '删除测试1', status: 'pending', _ts: Date.now(), players: [], createdAt: new Date().toISOString() };
  const t2 = { id: 't_del_002', name: '删除测试2', status: 'pending', _ts: Date.now(), players: [], createdAt: new Date().toISOString() };
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t1.id, data: t1 }));
  ws.send(JSON.stringify({ type: 'data_updated', tournamentId: t2.id, data: t2 }));
  await wait(600);
  r = await api('/api/tournaments');
  const hasT1 = r.data.tournaments.some(t => t.id === t1.id);
  const hasT2 = r.data.tournaments.some(t => t.id === t2.id);
  ok('两场比赛已进入镜像', r.status === 200 && hasT1 && hasT2, r.data.tournaments.map(t => t.id));
  // 广播删除 t1
  ws.send(JSON.stringify({ type: 'tournament_deleted', id: t1.id }));
  await wait(600);
  r = await api('/api/tournaments');
  ok('WS 删除后镜像只剩 t2', r.status === 200 && !r.data.tournaments.some(t => t.id === t1.id) && r.data.tournaments.some(t => t.id === t2.id), r.data.tournaments.map(t => t.id));
  ws.close();

  // 9. HTTP mirror 带 deletedIds 删除
  console.log('--- 5. HTTP mirror 删除同步 ---');
  r = await api('/api/admin/mirror', { method: 'POST', body: JSON.stringify({ deletedIds: [t2.id] }) });
  ok('HTTP mirror 删除返回成功', r.status === 200 && r.data.deleted === 1, r.data);
  r = await api('/api/tournaments');
  ok('HTTP 删除后镜像为空', r.status === 200 && !r.data.tournaments.some(t => t.id === t2.id), r.data);

  // 10. state_snapshot 对齐清理
  console.log('--- 6. 快照对齐清理 ---');
  const ws2 = await connectWS(ADMIN_TOKEN);
  ws2.send(JSON.stringify({ type: 'register', role: 'test' }));
  const orphan = { id: 't_orphan', name: '孤儿比赛', status: 'pending', _ts: Date.now(), players: [], createdAt: new Date().toISOString() };
  ws2.send(JSON.stringify({ type: 'data_updated', tournamentId: orphan.id, data: orphan }));
  const keep = { id: 't_keep', name: '保留比赛', status: 'pending', _ts: Date.now(), players: [], createdAt: new Date().toISOString() };
  await wait(500);
  // 管理端全量快照只包含 keep → orphan 应被清理
  ws2.send(JSON.stringify({ type: 'state_snapshot', tournaments: [keep], activeId: keep.id }));
  await wait(500);
  r = await api('/api/tournaments');
  ok('快照对齐后只剩 keep', r.status === 200 && r.data.tournaments.length === 1 && r.data.tournaments[0].id === keep.id, r.data.tournaments.map(t => t.id));
  ws2.close();

  // 11. 空快照不清理（保护已有镜像）
  console.log('--- 7. 空快照保护 ---');
  const ws3 = await connectWS(ADMIN_TOKEN);
  ws3.send(JSON.stringify({ type: 'state_snapshot', tournaments: [] }));
  await wait(500);
  r = await api('/api/tournaments');
  ok('空快照不清空镜像', r.status === 200 && r.data.tournaments.length === 1, r.data);
  ws3.close();

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('[!] 测试异常:', e.message); process.exit(1); });
