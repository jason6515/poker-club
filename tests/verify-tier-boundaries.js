/**
 *
 * 审计结论：
 *   - 服务器 `server/sync-server.js` 单 `TIERS`(218) 被 `computeTier`(229) 与 `/api/tiers`(1318) 共用；
 *     客户端（player.js / admin.js）均渲染服务器下发的 `user.tier.*`，**无任何本地 TIERS 副本或本地 computeTier**，
 *     故段位显示天然服务端权威、无跨端漂移。
 *   - computeTier 对整数积分：阈值连续（0-19 / 20-59 / 60-149 / 150-299 / 300-599 / 600-1199 / 1200+），
 *     无空洞、无 off-by-one（19→慈善鱼宝，20→上钩呆鱼，边界无错位）。门槛已整体下调以适配「段位按赛季积分」口径。
 *
 * 本测试把上述审计固化为回归守卫：
 *   1. 运行时：GET /api/tiers 返回 7 档、名称/key 与源码 TIERS 完全一致（单一来源）。
 *   2. 运行时：注册用户（0 积分）的 /api/me 返回的 user.tier 含客户端渲染所需的全部字段
 *      （tierName/tierIcon/tierColor/nextTierName/nextTierMin/points），且 0 分=慈善鱼宝。
 *   3. computeTier 单测（从源码抽取）+ TIERS：14 个边界点（0/19/20/59/60/149/150/299/300/599/600/1199/1200 及超界）
 *      全部命中正确档位；档内进度 0→100 单调、跨档无缝（边界点进度为 0 或 100）；nextTierName 正确。
 *   4. 静态：player.js / admin.js 均不得定义本地 TIERS 或 computeTier（杜绝副本漂移）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19132', 10);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'poker-tier-')); }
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

// 从源码抽取 TIERS 与 computeTier（两者在同一闭包内求值，保证 computeTier 引用的是同一份 TIERS）
function extractTierLogic(src) {
  const tiersM = src.match(/const TIERS = (\[[\s\S]*?\n\];)/);
  const fnM = src.match(/function computeTier\(points\)\s*\{([\s\S]*?)\n\}/);
  if (!tiersM || !fnM) return null;
  const TIERS_ARR = eval(tiersM[1].replace(/;\s*$/, '')); // 去掉尾部分号后为合法数组字面量
  const computeTier = (function (TIERS) { return eval('(' + fnM[0] + ')'); })(TIERS_ARR);
  return { TIERS: TIERS_ARR, computeTier };
}

(async () => {
  const dataDir = tmpDir();
  const child = spawn('node', ['server/sync-server.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true });
  try {
    await waitServer();
    const srv = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');

    console.log('=== 1. 运行时：GET /api/tiers 与源码 TIERS 同源（单一来源） ===');
    let r = await req('GET', '/api/tiers');
    ok('GET /api/tiers 返回 200', r.status === 200, r.status);
    const served = Array.isArray(r.json) ? r.json : (r.json && r.json.tiers);
    ok('/api/tiers 返回 7 档', Array.isArray(served) && served.length === 7, served && served.length);
    const extracted = extractTierLogic(srv);
    ok('源码抽取 TIERS + computeTier 成功', !!extracted, extracted && 'null');
    if (extracted && Array.isArray(served)) {
      // 注意：API 将 max:Infinity 序列化为 null，故比较时对末档做归一化
      const sameNames = served.every((t, i) => {
        const e = extracted.TIERS[i];
        const maxEq = (t.max === e.max) || (e.max === Infinity && (t.max === null || t.max === undefined));
        return t.name === e.name && t.key === e.key && t.min === e.min && maxEq;
      });
      ok('服务器下发档位与源码 TIERS 名称/key/阈值逐一一致', sameNames, served.map(t => t.name));
      ok('最后一档 max 为 Infinity（封顶，API 序列化为 null）', extracted.TIERS[6].max === Infinity, extracted.TIERS[6].max);
    }

    console.log('=== 2. 运行时：注册用户(0 分) 的 user.tier 含客户端渲染全字段 ===');
    let s = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123' });
    const token = s.json.token;
    ok('管理员初始化成功', !!token, s.json);
    s = await req('POST', '/api/register', { nickname: '段位测试', phone: '13800000111', password: 'abc123' , email: 'rverifytierbo1@test.local'});
    ok('选手注册成功', !!s.json.token, s.json);
    s = await req('GET', '/api/me?token=' + s.json.token);
    const tier = s.json.user && s.json.user.tier;
    ok('0 分用户 tier = 慈善鱼宝', tier && tier.tierName === '慈善鱼宝', tier && tier.tierName);
    ok('user.tier 含客户端渲染字段（tierName/icon/color/next/nextMin/points）',
      tier && tier.tierName && tier.tierIcon && tier.tierColor && tier.nextTierName && typeof tier.nextTierMin === 'number' && typeof tier.points === 'number',
      tier && Object.keys(tier || {}));

    console.log('=== 3. computeTier 边界单测（13 点）+ 进度/nextTier ===');
    if (extracted) {
      const { computeTier, TIERS } = extracted;
      const cases = [
        [0, '慈善鱼宝'], [19, '慈善鱼宝'], [20, '上钩呆鱼'], [59, '上钩呆鱼'],
        [60, '避饵醒鱼'], [149, '避饵醒鱼'], [150, '寻鱼钓手'], [299, '寻鱼钓手'],
        [300, '收网渔枭'], [599, '收网渔枭'], [600, '瀚海渔魁'], [1199, '瀚海渔魁'],
        [1200, '钓尽沧海'], [999999, '钓尽沧海'],
      ];
      for (const [pts, name] of cases) {
        ok(`computeTier(${pts}) = ${name}`, computeTier(pts).tierName === name, computeTier(pts).tierName);
      }
      // 档内进度单调 0→100
      const prog0 = computeTier(0).progressToNext, prog9 = computeTier(9).progressToNext, prog19 = computeTier(19).progressToNext;
      ok('档内进度 0→9→19 单调不减', prog0 <= prog9 && prog9 <= prog19, [prog0, prog9, prog19]);
      ok('档内进度上限 100', computeTier(19).progressToNext <= 100 && computeTier(1199).progressToNext <= 100, [computeTier(19).progressToNext, computeTier(1199).progressToNext]);
      // 跨档无缝：上档末位接近 100，下档首位为 0
      ok('跨档无缝：19→20 进度从高位回落到 0', computeTier(19).progressToNext >= 90 && computeTier(20).progressToNext === 0, [computeTier(19).progressToNext, computeTier(20).progressToNext]);
      // nextTierName 正确
      ok('0 分 nextTierName = 上钩呆鱼', computeTier(0).nextTierName === '上钩呆鱼', computeTier(0).nextTierName);
      ok('封顶档 nextTierName = null', computeTier(1200).nextTierName === null, computeTier(1200).nextTierName);
      // 客户端渲染字段齐全
      const sample = computeTier(400);
      ok('computeTier 输出含全部渲染字段', !!sample.tierKey && !!sample.tierName && !!sample.tierIcon && !!sample.tierColor && typeof sample.progressToNext === 'number' && typeof sample.nextTierMin === 'number', sample);
    }

    console.log('=== 4. 静态：客户端不得定义本地 TIERS / computeTier（防副本漂移） ===');
    const player = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
    const admin = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
    ok('player.js 无本地 TIERS 定义', !/const TIERS\s*=/.test(player) && !/TIERS\s*=\s*\[/.test(player), /TIERS/.test(player));
    ok('player.js 无本地 computeTier', !/function computeTier/.test(player), /computeTier/.test(player));
    ok('admin.js 无本地 TIERS 定义', !/const TIERS\s*=/.test(admin) && !/TIERS\s*=\s*\[/.test(admin), /TIERS/.test(admin));
    ok('admin.js 无本地 computeTier', !/function computeTier/.test(admin), /computeTier/.test(admin));
    ok('player.js 渲染 user.tier.tierName（同源字段）', /tier\.tierName/.test(player));
    ok('admin.js 渲染 user.tier.tierName（同源字段）', /tier\.tierName/.test(admin));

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
