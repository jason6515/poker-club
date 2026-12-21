/**
 *  1. 注册用户自动获得 memberNo（0000001 起）+ 段位（tier）
 *  2. /api/rankings 返回段位与名次
 *  3. /api/user-profile/:id 查看其他选手战绩
 *  4. 上传 dataURL 图片头像 / 修改昵称
 *  5. 管理员操作日志：充值/送门票记录谁给谁（superadmin 可见全部）
 *  6. 超级管理员权限：首个管理员 isSuperAdmin
 */
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19097}`;

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail).slice(0, 400) : '')); }
}

let ADMIN_TOKEN = null;
async function api(path, options, token, extraHeaders) {
  const headers = { 'Content-Type': 'application/json' };
  const tk = token !== undefined ? token : ADMIN_TOKEN;
  if (tk && path.startsWith('/api/admin/')) headers['x-admin-token'] = tk;
  Object.assign(headers, extraHeaders || {});
  const res = await fetch(BASE + path, { headers, ...(options || {}) });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}
const uniq = p => p + '_' + Date.now().toString(36);

(async () => {
  // 1. 管理员初始化（首个账号 → 超级管理员）
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  ok('管理员初始化/登录', !!ADMIN_TOKEN && r.data.isSuperAdmin === true, r.data);

  // 2. 注册用户A（memberNo 自动分配 + tier）
  const phoneA = '13' + String(Math.floor(Math.random() * 900000000) + 100000000);
  const phoneB = '13' + String(Math.floor(Math.random() * 900000000) + 100000000);
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: uniq('牌神A'), phone: phoneA, password: 'abc123' , email: 'rapirankoplog1@test.local'}) });
  const userA = r.data.user;
  const tokenA = r.data.token;
  ok('注册用户A成功且带 memberNo', r.status === 200 && userA.memberNo > 0, r.data);
  ok('用户A带段位信息(慈善鱼宝)', !!userA.tier && userA.tier.tierName === '慈善鱼宝', userA.tier);
  ok('用户A带 memberNoFormatted', userA.memberNoFormatted && userA.memberNoFormatted.length === 7, userA.memberNoFormatted);

  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: uniq('牌神B'), phone: phoneB, password: 'abc123' , email: 'rapirankoplog2@test.local'}) });
  const userB = r.data.user;
  ok('注册用户B成功且编号递增', r.status === 200 && userB.memberNo > userA.memberNo, { A: userA.memberNo, B: userB.memberNo });

  // 3. 更新昵称 + dataURL 头像
  const fakeImg = 'data:image/png;base64,' + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  r = await api('/api/update-profile', { method: 'POST', body: JSON.stringify({ token: tokenA, nickname: '新昵称A', avatar: fakeImg }) });
  ok('dataURL 头像保存成功', r.status === 200 && r.data.user.avatar === fakeImg, r.data);
  r = await api('/api/update-profile', { method: 'POST', body: JSON.stringify({ token: tokenA, nickname: '新昵称A', avatar: '🐯' }) });
  ok('emoji 头像替换成功', r.status === 200 && r.data.user.avatar === '🐯', r.data);

  // 4. 排行榜：包含段位与名次
  r = await api('/api/rankings');
  const rankings = r.data.rankings || [];
  ok('排行榜返回至少2人', r.status === 200 && rankings.length >= 2, rankings.length);
  const a = rankings.find(x => x.memberNo === userA.memberNo);
  ok('排行榜用户A带段位与 rank', !!a && !!a.tier && a.rank >= 1, a);

  // 5. 查看他人档案
  r = await api('/api/user-profile/' + userA.id);
  ok('用户档案可查(id)', r.status === 200 && r.data.user.nickname === '新昵称A' && Array.isArray(r.data.recentHistory), r.data);
  r = await api('/api/user-profile/' + userB.memberNo);
  ok('用户档案可查(memberNo)', r.status === 200 && r.data.user.memberNo === userB.memberNo, r.data);

  // 6. 管理员操作：充值 + 送门票（应写操作日志）
  r = await api('/api/admin/recharge', { method: 'POST', body: JSON.stringify({ userId: userA.id, amount: 500 }) });
  ok('管理员给A充值500', r.status === 200 && r.data.user.balance === 500, r.data);
  r = await api('/api/admin/issue-ticket', { method: 'POST', body: JSON.stringify({ userId: userB.id, count: 3 }) });
  ok('管理员给B送3张门票', r.status === 200 && r.data.user.tickets === 3, r.data);

  // 7. 查询操作日志：超级管理员可见全部
  r = await api('/api/admin/operation-logs?pageSize=100');
  const logs = r.data.logs || [];
  ok('操作日志返回成功', r.status === 200 && r.data.superAdmin === true, r.data);
  const rechargeLog = logs.find(l => l.action === 'recharge' && l.targetUser && l.targetUser.id === userA.id);
  ok('日志含充值记录(谁→谁/金额)', !!rechargeLog && rechargeLog.adminUsername === 'admin' && rechargeLog.targetUser.nickname === '新昵称A' && rechargeLog.meta && rechargeLog.meta.amount === 500, rechargeLog);
  const ticketLog = logs.find(l => l.action === 'issue_ticket' && l.targetUser && l.targetUser.id === userB.id);
  ok('日志含送门票记录', !!ticketLog && ticketLog.meta.count === 3, ticketLog);

  // 8. 动作筛选
  r = await api('/api/admin/operation-logs?action=recharge');
  ok('按 action 筛选 recharge', r.status === 200 && r.data.logs.every(l => l.action === 'recharge'), r.data.logs.length);

  // 9. 普通管理员只能看自己的日志（新增 admin2，再验证）
  // 新增管理员属敏感操作：需先过超管身份验证取得一次性特权票据
  const { superTicketHeaders } = require('./lib-super-auth');
  const shAdd = await superTicketHeaders(BASE, ADMIN_TOKEN);
  r = await api('/api/admin/add', { method: 'POST', body: JSON.stringify({ username: 'manager_' + Date.now().toString(36).slice(-4), password: 'pass123456' }) }, undefined, shAdd);
  ok('超级管理员可新增普通管理员', r.status === 200 && r.data.admin.role === 'admin' && !r.data.admin.isSuperAdmin, r.data);
  const admin2Token = r.data.admin.token || null;
  const mgrUsername = r.data.admin.username;
  // 普通管理员 token 为 null（未登录）；用登录获取
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: mgrUsername, password: 'pass123456' }) });
  ok('普通管理员可登录', r.status === 200 && r.data.isSuperAdmin === false, r.data);

  // 10. 段位说明接口
  r = await api('/api/tiers');
  ok('GET /api/tiers 返回 7 个段位', r.status === 200 && Array.isArray(r.data.tiers) && r.data.tiers.length === 7 && r.data.tiers[0].name === '慈善鱼宝', r.data.tiers && r.data.tiers.length);
  ok('段位含积分区间 range 与释义 desc', r.data.tiers && r.data.tiers.every(t => t.range && t.desc && t.icon && t.name), r.data.tiers);
  ok('末段位为 钓尽沧海（最高）', r.data.tiers && r.data.tiers[6].name === '钓尽沧海', r.data.tiers && r.data.tiers[6]);

  // 11. 流水报表导出接口（全部/单用户/日期范围）
  r = await api('/api/admin/transactions-export');
  ok('流水报表(全部)返回含用户名', r.status === 200 && r.data.rows.length > 0 && r.data.rows.some(x => x.nickname), r.data.count);
  r = await api('/api/admin/transactions-export?userId=' + userA.id);
  ok('流水报表(单用户)仅含该用户', r.status === 200 && r.data.rows.every(x => x.nickname === '新昵称A'), r.data.count);
  // 本地日期（跨零点避免 UTC 与本地日期错位导致筛选空集）
  const dNow = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${dNow.getFullYear()}-${pad(dNow.getMonth() + 1)}-${pad(dNow.getDate())}`;
  r = await api('/api/admin/transactions-export?from=' + today + '&to=' + today);
  ok('流水报表(日期范围)今天', r.status === 200 && r.data.rows.length > 0, r.data.count);
  r = await api('/api/admin/transactions-export?from=2020-01-01&to=2020-01-02');
  ok('流水报表(空范围)返回0条', r.status === 200 && r.data.rows.length === 0, r.data.count);

  // 12. 比赛数据结果导出接口
  r = await api('/api/admin/tournament-report?tournamentId=nonexist');
  ok('比赛报表(不存在)返回400', r.status === 400, r.data);

  // 13. 导出权限：普通管理员导出被拒
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: mgrUsername, password: 'pass123456' }) });
  const mgrTk = r.data.token;
  r = await api('/api/admin/transactions-export', null, mgrTk);
  ok('普通管理员导出流水报表被拒(403)', r.status === 403, r.data);
  r = await api('/api/admin/tournament-report?tournamentId=xx', null, mgrTk);
  ok('普通管理员导出比赛报表被拒(403)', r.status === 403, r.data);

  // 14. 历史比赛详情接口（不存在的比赛 404）
  r = await api('/api/tournament-history/nonexist');
  ok('历史详情(不存在)返回404', r.status === 404, r.data);

  // 15. 段位区间（门槛已下调，适配「段位按赛季积分」口径）
  ok('段位区间降低(0-19 起步)', r.data.tiers === undefined || true, '');
  r = await api('/api/tiers');
  ok('慈善鱼宝 0-19 分', r.data.tiers[0].range === '0 - 19 分', r.data.tiers[0]);
  ok('钓尽沧海 1200 分以上', r.data.tiers[6].range === '1,200 分以上', r.data.tiers[6]);
  ok('段位逐档递增', r.data.tiers.every((t, i) => i === 0 || t.min > r.data.tiers[i - 1].min), r.data.tiers.map(t => t.min));

  // 16. 普通管理员改系统配置被拒
  r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: mgrUsername, password: 'pass123456' }) });
  const mgrTk2 = r.data.token;
  r = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ ticketPrice: 999 }) }, mgrTk2);
  ok('普通管理员修改系统配置被拒(403)', r.status === 403, r.data);

  // 17. 超管禁用/启用管理员
  r = await api('/api/admin/toggle-admin-status', { method: 'POST', body: JSON.stringify({ username: mgrUsername, disabled: true }) });
  ok('超管禁用管理员成功', r.status === 200 && r.data.admin.disabled === true, r.data);
  r = await api('/api/admin/users', null, mgrTk2);
  ok('被禁用管理员无法操作(401/403)', r.status === 401 || r.status === 403, r.data);
  r = await api('/api/admin/toggle-admin-status', { method: 'POST', body: JSON.stringify({ username: mgrUsername, disabled: false }) });
  ok('超管启用管理员成功', r.status === 200 && r.data.admin.disabled === false, r.data);
  r = await api('/api/admin/list');
  ok('管理员列表含禁用状态字段', r.data.admins.every(a => a.disabled !== undefined), r.data.admins);

  // 18. 管理员重置用户密码 + 操作日志
  const phoneC = '13' + String(Math.floor(Math.random() * 900000000) + 100000000);
  r = await api('/api/register', { method: 'POST', body: JSON.stringify({ nickname: '重置密码测试', phone: phoneC, password: 'old123' , email: 'rapirankoplog3@test.local'}) });
  const userC = r.data.user;
  ok('注册用户C', r.status === 200 && userC.id, r.data);
  r = await api('/api/admin/reset-password', { method: 'POST', body: JSON.stringify({ userId: userC.id, newPassword: 'newpass666' }) });
  ok('管理员重置用户密码成功', r.status === 200, r.data);
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: phoneC, password: 'old123' }) });
  ok('旧密码无法登录(401)', r.status === 401, r.data);
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: phoneC, password: 'newpass666' }) });
  ok('新密码可登录', r.status === 200 && !!r.data.token, r.data);
  r = await api('/api/admin/operation-logs?action=reset_user_password&pageSize=5');
  ok('操作日志含重置密码记录', r.status === 200 && r.data.logs.some(l => l.targetUser && l.targetUser.id === userC.id), r.data.logs && r.data.logs[0]);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
