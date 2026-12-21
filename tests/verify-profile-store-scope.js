// 选手档案门店资产作用域验收：
// 1) 超管视角：/api/user-profile 返回 storeAssetList 含「全部启用门店」（含 0 余额/门票的店），
//    即客户端据此过滤「只显示有余额/门票的门店」的输入完整。
// 2) 门店管理员视角：storeAssetList 仅含其绑定门店（服务端已按 scope 收敛）。
// 用法：node tests/verify-profile-store-scope.js <port>
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.argv[2] || '19243';
const BASE = 'http://127.0.0.1:' + PORT;
const NODE = process.env.POKER_NODE || 'C:/Users/Jasonzhong/.workbuddy/binaries/node/versions/22.22.2-3/node.exe';
const ROOT = path.resolve(__dirname, '..');

function scrypt(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + hash;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

async function call(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['x-admin-token'] = token;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let d = {}; try { d = await res.json(); } catch (e) {}
  return { status: res.status, data: d };
}

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/'); if (r.status === 200) return true; } catch (e) {}
    await sleep(500);
  }
  return false;
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-prof-'));
  // 固定门店：总店 + B 店
  fs.writeFileSync(path.join(dataDir, 'stores.json'), JSON.stringify([
    { id: 'store_main', name: '总店', isMain: true, status: 'active', createdAt: new Date().toISOString(), financeAccountId: 'FIN-store_main' },
    { id: 'st_b', name: 'B店', isMain: false, status: 'active', createdAt: new Date().toISOString(), financeAccountId: 'FIN-st_b' },
  ]));
  // 超级管理员 + 门店管理员（绑定 st_b）—— 文件名 admin.json（单数）
  fs.writeFileSync(path.join(dataDir, 'admin.json'), JSON.stringify([
    { id: 'a_sup', username: 'sup', passwordHash: scrypt('sup123'), token: null, role: 'superadmin', isSuperAdmin: true, createdAt: new Date().toISOString() },
    { id: 'a_shop', username: 'shop', passwordHash: scrypt('shop123'), token: null, role: 'storeadmin', isSuperAdmin: false, storeIds: ['st_b'], createdAt: new Date().toISOString() },
  ]));

  const child = spawn(NODE, ['server/sync-server.js'], {
    cwd: ROOT, env: Object.assign({}, process.env, {
      PORT, DATA_DIR: dataDir, POKER_NO_BROWSER: '1',
      POKER_CONFIG_AUTH_DISABLED: '1', POKER_API_KEY_DISABLED: '1',
    }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d.toString(); });
  child.stderr.on('data', d => { log += d.toString(); });

  let exitCode = 1;
  try {
    if (!await waitReady()) throw new Error('server not ready');

    // 登录双管理员
    const sup = await call('POST', '/api/admin/login', { username: 'sup', password: 'sup123' });
    ok('超管登录 200', sup.status === 200 && sup.data.token, sup.data);
    const supTok = sup.data.token;
    const shop = await call('POST', '/api/admin/login', { username: 'shop', password: 'shop123' });
    ok('门店管理员登录 200', shop.status === 200 && shop.data.token, shop.data);
    const shopTok = shop.data.token;

    // 注册一名选手（两店均为 0 资产）
    const phone = '139' + String(Math.floor(10000000 + Math.random() * 89999999));
    const reg = await call('POST', '/api/register', { phone, nickname: '选手A', email: 'a' + phone + '@example.com', password: 'abc123' });
    ok('注册选手 200', reg.status === 200 && reg.data.user && reg.data.user.id, reg.data);
    const uid = reg.data.user.id;

    // 超管档案
    const supProf = await call('GET', '/api/user-profile/' + uid, null, supTok);
    ok('超管档案 200', supProf.status === 200 && supProf.data.user, supProf.data);
    const supList = (supProf.data.user && supProf.data.user.storeAssetList) || [];
    ok('超管 storeAssetList 含全部门店(2)', supList.length === 2, { len: supList.length, ids: supList.map(s => s.storeId) });
    ok('超管列表含总店', supList.some(s => s.storeId === 'store_main'), supList.map(s => s.storeId));
    ok('超管列表含 B 店(0 资产也返回，供前端折叠)', supList.some(s => s.storeId === 'st_b'), supList.map(s => s.storeId));

    // 门店管理员档案（scope 收敛到 st_b）
    const shopProf = await call('GET', '/api/user-profile/' + uid, null, shopTok);
    ok('门店管理员档案 200', shopProf.status === 200 && shopProf.data.user, shopProf.data);
    const shopList = (shopProf.data.user && shopProf.data.user.storeAssetList) || [];
    ok('门店管理员 storeAssetList 仅本店(1)', shopList.length === 1, { len: shopList.length, ids: shopList.map(s => s.storeId) });
    ok('门店管理员仅见 st_b', shopList.length === 1 && shopList[0].storeId === 'st_b', shopList.map(s => s.storeId));
    ok('门店管理员 profile 顶层 balance 同步为本店值(0)', shopProf.data.user.balance === 0, shopProf.data.user.balance);

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    exitCode = fail === 0 ? 0 : 2;
  } catch (e) {
    console.log('运行异常：' + (e && e.stack || e));
    console.log('--- server log ---\n' + log.slice(-1500));
    exitCode = 3;
  } finally {
    try { child.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(exitCode);
})();
