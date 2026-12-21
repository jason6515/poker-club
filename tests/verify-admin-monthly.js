/**
 * 验证：管理端发/扣月票接口（/api/admin/issue-ticket, /api/admin/deduct-ticket, kind=monthly）
 */
const BASE = process.env.API_BASE || 'http://127.0.0.1:9124';
let ADMIN_TOKEN = null;
async function api(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_TOKEN && path.startsWith('/api/admin/')) headers['x-admin-token'] = ADMIN_TOKEN;
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {}; try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}
let passed = 0, failed = 0;
function ok(n, c, d) { if (c) { passed++; console.log('  PASS  ' + n); } else { failed++; console.log('  FAIL  ' + n + (d ? ' -> ' + JSON.stringify(d) : '')); } }
(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  else r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN);

  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: 'Admin月票', phone: '13900000303', password: 'abc123' , email: 'rverifyadminm1@test.local'}) });
  const id = r.data.user.id;
  ok('注册用户月票=0', r.data.user.monthlyTickets === 0, r.data.user);

  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: id, count: 5, kind: 'monthly' }) });
  ok('发月票 +5', r.status === 200 && r.data.user.monthlyTickets === 5, r.data.user);
  ok('发月票流水类型 monthly_ticket_issue', (r.data.user.transactions || []).some(x => x.type === 'monthly_ticket_issue' && x.ticketCount === 5));

  r = await api('/api/admin/deduct-ticket', { method: 'POST', body: JSON.stringify({ userId: id, count: 2, kind: 'monthly' }) });
  ok('扣月票 -2 → 3', r.status === 200 && r.data.user.monthlyTickets === 3, r.data.user);
  ok('扣月票流水类型 monthly_ticket_deduct', (r.data.user.transactions || []).some(x => x.type === 'monthly_ticket_deduct' && x.ticketCount === -2));

  // 扣减不超量（应为 0）
  r = await api('/api/admin/deduct-ticket', { method: 'POST', body: JSON.stringify({ userId: id, count: 99, kind: 'monthly' }) });
  ok('超额扣减被夹到 0', r.status === 200 && r.data.user.monthlyTickets === 0, r.data.user);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('异常:', e); process.exit(1); });
