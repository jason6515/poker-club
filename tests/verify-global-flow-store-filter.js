/**
 * 验证：全局流水（/api/admin/global-transactions）支持按门店筛选
 * 自包含：拉起一个全新 DATA_DIR 的服务器实例，建双门店 + 两笔分店充值，
 * 然后用 storeId 参数分别查询，确认返回行被正确门店过滤，scope 字段正确。
 * 运行: node tests/verify-global-flow-store-filter.js [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 19239);
const BASE = 'http://127.0.0.1:' + PORT;
process.env.POKER_API_KEY_DISABLED = '1';
process.env.POKER_CONFIG_AUTH_DISABLED = '1';

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 500) : '')); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok || r.status === 401) return true; } catch (e) {}
    await sleep(400);
  }
  return false;
}
function killPort(port) {
  let out = '';
  try { out = execSync('netstat -ano', { encoding: 'latin1' }); } catch (e) { return; }
  out.split(/\r?\n/).filter(l => l.includes(':' + port) && /LISTENING/i.test(l))
    .forEach(l => { const p = l.trim().split(/\s+/).pop(); if (/^\d+$/.test(p)) { try { execSync('taskkill /F /PID ' + p, { stdio: 'ignore' }); } catch (e) {} } });
}
async function startServer(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-flow-'));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, PORT: String(port) }, stdio: 'ignore',
  });
  const okReady = await waitHttp(BASE + '/api/admin/status', 25000);
  if (!okReady) { killPort(port); return null; }
  return child;
}

// 后台端点读 x-admin-token
async function call(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['x-admin-token'] = token;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let d = {}; try { d = await res.json(); } catch (e) {}
  return { status: res.status, data: d };
}

(async () => {
  const child = await startServer(PORT);
  if (!child) { console.log('!! 服务器启动失败'); process.exit(1); }
  try {
    // ── 基础就绪 ──
    let r = await call('GET', '/api/admin/status');
    if (r.data.configured) r = await call('POST', '/api/admin/login', { username: 'admin', password: 'admin123' });
    else r = await call('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const ADMIN = r.data.token;
    ok('基础: 管理员就绪', !!ADMIN, r.data);

    r = await call('GET', '/api/admin/stores', null, ADMIN);
    const mainStore = ((r.data.stores || []).find(s => s.isMain) || (r.data.stores || [])[0] || {}).id;
    r = await call('POST', '/api/admin/stores', { name: '流水分店B' }, ADMIN);
    const storeB = r.data.store && r.data.store.id;
    ok('基础: 双门店就绪', !!mainStore && !!storeB, { mainStore, storeB });

    const RUN = String(Date.now()).slice(-7);
    const ph = n => '1' + String(Date.now() + n).slice(-10);
    const reg = async (nick, e) => {
      const res = await call('POST', '/api/register', { nickname: nick + RUN, phone: ph(e), password: 'abc123', email: 'flow' + e + RUN + '@test.local' });
      return { token: res.data.token, id: res.data.user && res.data.user.id, nick: nick + RUN };
    };
    const A = await reg('流水甲', 1);
    const B = await reg('流水乙', 2);
    ok('基础: 用户注册就绪', !!A.id && !!B.id, { a: !!A.id, b: !!B.id });

    r = await call('POST', '/api/admin/recharge-config', { enabled: true, minAmount: 1, maxAmount: 20000 }, ADMIN);
    ok('基础: 开启充值', r.status === 200, r.data);
    // A 在 B 店充 100；B 在总店充 50 —— 制造分店流水
    r = await call('POST', '/api/admin/recharge', { userId: A.id, amount: 100, storeId: storeB }, ADMIN);
    ok('基础: A 在 B 店充值 100', r.status === 200, r.data);
    r = await call('POST', '/api/admin/recharge', { userId: B.id, amount: 50, storeId: mainStore }, ADMIN);
    ok('基础: B 在总店充值 50', r.status === 200, r.data);

    // 取全部流水
    const all = await call('GET', '/api/admin/global-transactions', null, ADMIN);
    ok('全局流水(全部) 可读', all.status === 200 && Array.isArray(all.data.rows), all.data);
    const allAcc = (all.data.rows || []).map(x => x.account);
    ok('全部流水含 A 与 B', allAcc.includes(A.nick) && allAcc.includes(B.nick), { hasA: allAcc.includes(A.nick), hasB: allAcc.includes(B.nick) });
    ok('全部流水 scope.isStoreAdmin=false', all.data.scope && all.data.scope.isStoreAdmin === false, all.data.scope);

    // 按 B 店筛选：应只含 A（storeB 充值），不含 B（总店充值）
    const onlyB = await call('GET', '/api/admin/global-transactions?storeId=' + encodeURIComponent(storeB), null, ADMIN);
    ok('按 B 店筛选 可读', onlyB.status === 200 && Array.isArray(onlyB.data.rows), onlyB.data);
    const bAcc = (onlyB.data.rows || []).map(x => x.account);
    ok('B 店流水含 A（storeB 充值）', bAcc.includes(A.nick), bAcc);
    ok('B 店流水不含 B（总店充值被排除）', !bAcc.includes(B.nick), bAcc);
    ok('B 店流水 scope 指向 storeB', onlyB.data.scope && onlyB.data.scope.storeId === storeB && onlyB.data.scope.isStoreAdmin === true, onlyB.data.scope);

    // 按总店筛选：应只含 B，不含 A
    const onlyMain = await call('GET', '/api/admin/global-transactions?storeId=' + encodeURIComponent(mainStore), null, ADMIN);
    const mAcc = (onlyMain.data.rows || []).map(x => x.account);
    ok('总店流水含 B（总店充值）', mAcc.includes(B.nick), mAcc);
    ok('总店流水不含 A（storeB 充值被排除）', !mAcc.includes(A.nick), mAcc);

    // 门店数对比：B 店行数应 < 全部行数
    ok('门店筛选使行数收敛', (onlyB.data.rows || []).length < (all.data.rows || []).length, { all: (all.data.rows || []).length, b: (onlyB.data.rows || []).length });

    console.log('\n[全局流水按门店筛选] 结果: ' + passed + ' 通过, ' + failed + ' 失败');
    process.exit(failed ? 1 : 0);
  } catch (e) {
    console.error('测试异常:', e);
    process.exit(1);
  } finally {
    if (child) try { child.kill(); } catch (e) {}
  }
})();
