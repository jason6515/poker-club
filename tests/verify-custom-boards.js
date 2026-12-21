/**
 * 自定义榜单（按赛事类型 + 日期范围）验证
 *  1. 管理员初始化
 *  2. 可选赛事类型清单存在（含 daily / monthly / champion 等）
 *  3. 未选类型 / 重名 / 非法日期 均 400
 *  4. 新建自定义榜（选 daily + 日期范围）→ 后台榜单清单与排名接口 boards 中出现
 *  5. /api/rankings?board=cb_xxx 返回 boardScope=custom 与所选类型/日期
 *  6. 编辑为多类型、删除后回落到积分榜
 * 用法: API_BASE=http://127.0.0.1:PORT node tests/verify-custom-boards.js
 */
const BASE = process.env.API_BASE || `http://127.0.0.1:${process.env.PORT || 19096}`;

let passed = 0, failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + JSON.stringify(detail).slice(0, 300) : '')); }
};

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

(async () => {
  let r = await api('/api/admin/status');
  if (r.data.configured) {
    r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  } else {
    r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  }
  ADMIN_TOKEN = r.data.token;
  ok('管理员就绪', !!ADMIN_TOKEN, r.data);
  if (!ADMIN_TOKEN) { console.log(`\n结果: ${passed} 通过, ${failed} 失败`); process.exitCode = 1; return; }

  r = await api('/api/admin/custom-boards');
  const types = r.data.types || [];
  ok('返回可选赛事类型清单', types.length >= 6 && types.some(t => t.id === 'daily') && types.some(t => t.id === 'monthly'), types.map(t => t.id));

  // 未选类型 → 400
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '空榜', types: [] }) });
  ok('未勾选类型被拒绝', r.status === 400, r.data);

  // 非法类型 → 400
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '非法榜', types: ['not_a_type'] }) });
  ok('非法类型被拒绝', r.status === 400, r.data);

  // 名称超长 → 400
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '一二三四五六七八九十一二三四五六七八九十一', types: ['daily'] }) });
  ok('名称超长被拒绝', r.status === 400, r.data);

  // 非法日期 → 400
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '坏日期榜', types: ['daily'], dateFrom: '2026/01/01' }) });
  ok('非法日期被拒绝', r.status === 400, r.data);
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '倒序日期榜', types: ['daily'], dateFrom: '2026-12-01', dateTo: '2026-01-01' }) });
  ok('日期倒序被拒绝', r.status === 400, r.data);

  // 新建
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '日赛累计榜', icon: '🏅', types: ['daily'], dateFrom: '2026-01-01', dateTo: '2026-12-31' }) });
  ok('新建自定义榜成功', r.status === 200 && /^cb_/.test(String(r.data.id || '')), r.data);
  const cbId = r.data.id;

  // 重名 → 400
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'create', name: '日赛累计榜', types: ['daily'] }) });
  ok('同名榜单被拒绝', r.status === 400, r.data);

  // 后台榜单清单可见
  r = await api('/api/admin/board-seasons');
  const listed = (r.data.boards || []).find(b => b.id === cbId);
  ok('后台榜单清单含自定义榜', !!listed && !!listed.custom, listed || (r.data.boards || []).map(b => b.id));
  ok('榜单清单带赛事类型', !!(listed && Array.isArray(listed.types) && listed.types[0] === 'daily'), listed);

  // 排名接口：口径与类型/日期
  r = await api('/api/rankings?board=' + encodeURIComponent(cbId));
  ok('排名接口识别自定义榜', r.status === 200 && r.data.board === cbId && r.data.boardScope === 'custom', { board: r.data.board, scope: r.data.boardScope });
  ok('返回所选类型（1 种）', (r.data.boardTypes || []).length === 1 && r.data.boardTypes[0] === 'daily', r.data.boardTypes);
  ok('返回日期范围', r.data.boardDateFrom === '2026-01-01' && r.data.boardDateTo === '2026-12-31', { f: r.data.boardDateFrom, t: r.data.boardDateTo });
  ok('boards 内含 custom 标记', (r.data.boards || []).some(b => b.id === cbId && b.custom === true), (r.data.boards || []).map(b => b.id));
  ok('无匹配战绩为空榜', Array.isArray(r.data.rankings) && r.data.rankings.length === 0, (r.data.rankings || []).length);

  // 编辑为多类型
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'update', id: cbId, name: '日赛累计榜', types: ['daily', 'monthly'], dateFrom: '', dateTo: '' }) });
  ok('编辑为多类型成功', r.status === 200, r.data);
  r = await api('/api/rankings?board=' + encodeURIComponent(cbId));
  ok('编辑后类型为 2 种', (r.data.boardTypes || []).length === 2, r.data.boardTypes);
  ok('编辑后日期清空', !r.data.boardDateFrom && !r.data.boardDateTo, { f: r.data.boardDateFrom, t: r.data.boardDateTo });

  // 删除
  r = await api('/api/admin/custom-boards', { method: 'POST', body: JSON.stringify({ action: 'delete', id: cbId }) });
  ok('删除成功', r.status === 200 && !(r.data.boards || []).some(b => b.id === cbId), r.data);
  r = await api('/api/rankings?board=' + encodeURIComponent(cbId));
  ok('删除后回落到积分榜', r.status === 200 && r.data.board === 'points', { board: r.data.board });

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
})();
