/**
 *
 * 真实漂移（用户「导出和屏幕看到的不一样」的根因）：
 *   - 管理端 CSV 导出（用户流水 / 比赛流水）原本直接写入原始 ISO 时间戳 `tx.ts`/`tx.createdAt`
 *     （形如 2026-09-03T14:44:00.000Z，UTC），而屏显用 `new Date(tx.createdAt).toLocaleString('zh-CN')`
 *     （本地时区）。同一笔流水在屏幕显示「2026-09-03 22:44:00」、导出却是「…14:44:00Z」——相差 8 小时。
 *   - 两套 CSV 还分别用 `tx.ts` / `tx.createdAt` 两个字段名取时间（脆弱、易空白）。
 *
 * 修复：新增 `fmtDateTime(iso)`（本地 yyyy-MM-dd HH:mm:ss），管理端 4 处 CSV 构建 + 4 处屏显 + 选手端「我的」流水
 *       全部走同一函数，时间字段统一取 `tx.createdAt`。屏显与导出字节一致、时区正确。
 *
 * 本测试为静态守卫 + fmtDateTime 运行时单测：
 *   1. admin.js / player.js 均定义 fmtDateTime，且格式化结果为本地 yyyy-MM-dd HH:mm:ss（非 UTC ISO）。
 *   2. admin.js 全部 4 处流水 CSV 时间格用 fmtDateTime(tx.createdAt)，且不再使用裸 `tx.ts`。
 *   3. admin.js 全部屏显流水时间用 fmtDateTime(tx.createdAt)（无残留 toLocaleString 原始 ISO）。
 *   4. player.js 流水时间用 fmtDateTime(tx.createdAt)（与后台同源）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const admin = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
const player = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function count(re, str) { const m = str.match(re); return m ? m.length : 0; }

// 从源码抽取一个顶层函数定义并 eval 为可调用函数
function extractFn(src, name) {
  const re = new RegExp('function ' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\s*\\}', 'm');
  const m = src.match(re);
  if (!m) return null;
  try { return eval('(' + 'function ' + name + '(' + (src.match(new RegExp('function ' + name + '\\s*\\(([^)]*)\\)'))[1]) + '){' + m[1] + '})'); }
  catch (e) { return null; }
}

console.log('=== 1. fmtDateTime 定义与本地时区格式 ===');
const adminFmt = extractFn(admin, 'fmtDateTime');
const playerFmt = extractFn(player, 'fmtDateTime');
ok('admin.js 定义 fmtDateTime', typeof adminFmt === 'function', typeof adminFmt);
ok('player.js 定义 fmtDateTime', typeof playerFmt === 'function', typeof playerFmt);

// 构造一个已知 UTC 时刻，验证格式化结果是本地 yyyy-MM-dd HH:mm:ss、且不是原始 UTC ISO
const SAMPLE = '2026-09-03T14:44:00.000Z';
if (typeof adminFmt === 'function') {
  const out = adminFmt(SAMPLE);
  ok('fmtDateTime 输出匹配 yyyy-MM-dd HH:mm:ss', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(out), out);
  ok('fmtDateTime 不是原始 UTC ISO（不含 T / 不含 Z）', !out.includes('T') && !out.endsWith('Z'), out);
  ok('fmtDateTime 对空值返回空串', adminFmt('') === '' && adminFmt(null) === '', [adminFmt(''), adminFmt(null)]);
}
if (typeof playerFmt === 'function') {
  const out = playerFmt(SAMPLE);
  ok('player.fmtDateTime 输出匹配 yyyy-MM-dd HH:mm:ss', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(out), out);
  ok('player.fmtDateTime 与 admin.fmtDateTime 同源（同输入同输出）',
    typeof adminFmt === 'function' && adminFmt(SAMPLE) === out, { a: typeof adminFmt === 'function' ? adminFmt(SAMPLE) : null, p: out });
}

console.log('=== 2. admin.js 流水 CSV 时间格统一走 fmtDateTime(tx.createdAt)，弃用裸 tx.ts ===');
ok('已无裸 tx.ts 写入 CSV（用户流水 CSV 不再用 tx.ts）', count(/rows\.push\(\[tx\.ts,/g, admin) === 0, count(/rows\.push\(\[tx\.ts,/g, admin));
ok('用户流水 CSV 时间格用 fmtDateTime(tx.createdAt)（2 处：单用户 + 报表）',
  count(/rows\.push\(\[fmtDateTime\(tx\.createdAt\), tx\.nickname, '#' \+ String\(tx\.memberNo/g, admin) === 2,
  count(/rows\.push\(\[fmtDateTime\(tx\.createdAt\), tx\.nickname, '#' \+ String\(tx\.memberNo/g, admin));
ok('比赛流水 CSV（本地会员）时间格用 fmtDateTime(tx.createdAt)',
  /rows\.push\(\[fmtDateTime\(tx\.createdAt\), m \? m\.name/.test(admin));
ok('比赛流水 CSV（线上用户）时间格用 fmtDateTime(tx.createdAt)',
  /rows\.push\(\[fmtDateTime\(tx\.createdAt\), tx\.nickname \+ \(tx\.phone/.test(admin));

console.log('=== 3. admin.js 屏显流水时间统一走 fmtDateTime(tx.createdAt) ===');
ok('屏显流水时间格用 fmtDateTime(tx.createdAt)（≥3 处：用户流水弹窗/会员详情/比赛流水弹窗×2；会员管理“最近流水”已迁移全局流水页）',
  count(/\$\{fmtDateTime\(tx\.createdAt\)\}/g, admin) >= 3, count(/\$\{fmtDateTime\(tx\.createdAt\)\}/g, admin));
ok('admin.js 不再残留 new Date(tx.createdAt).toLocaleString 原始 ISO 屏显',
  count(/new Date\(tx\.createdAt\)\.toLocaleString\('zh-CN'\)/g, admin) === 0,
  count(/new Date\(tx\.createdAt\)\.toLocaleString\('zh-CN'\)/g, admin));

console.log('=== 4. player.js 流水时间同源 ===');
ok('player.js 流水时间格用 fmtDateTime(tx.createdAt)',
  /fmtDateTime\(tx\.createdAt\)/.test(player));
ok('player.js 不再残留 new Date(tx.createdAt).toLocaleString 原始 ISO',
  count(/new Date\(tx\.createdAt\)\.toLocaleString\('zh-CN'\)/g, player) === 0,
  count(/new Date\(tx\.createdAt\)\.toLocaleString\('zh-CN'\)/g, player));

console.log('=== 5. 全端禁止把 ISO 时间戳「裸渲染」（会显示 UTC，比本地少 8 小时）===');
// 通用禁令：只要出现 `replace('T', ' ')` / 对时间戳 slice(0,16|19)，就是把 UTC 原文直接显示。
// 任何需要展示时间的位置都必须走 fmtDateTime（admin/player 各自定义，输出本地 yyyy-MM-dd HH:mm:ss）。
const jsFiles = [];
(function walk(dir) {
  const p = path.join(ROOT, dir);
  if (!fs.existsSync(p)) return;
  for (const f of fs.readdirSync(p)) {
    if (/^\./.test(f)) continue;                                   // 跳过 .test-data 等 dot 目录（含备份文件）
    if (/node_modules|_archive|dist|shots_tmp/.test(f)) continue;
    const full = path.join(p, f);
    if (fs.statSync(full).isDirectory()) walk(path.join(dir, f));
    else if (/\.(js|wxml)$/.test(f)) {
      const rel = path.join(dir, f).replace(/\\/g, '/');
      if (rel === 'tests/verify-tx-export-time.js') continue;       // 本守卫自身包含用于匹配的正则字面量
      jsFiles.push({ rel, src: fs.readFileSync(full, 'utf8') });
    }
  }
})('.');
const RAW_T = /replace\(\s*['"]T['"]\s*,\s*['"] ['"]\s*\)/;
const RAW_SLICE = /\.slice\(\s*0\s*,\s*(16|19)\s*\)/;
const tOffenders = jsFiles.filter(f => RAW_T.test(f.src)).map(f => f.rel);
const sOffenders = jsFiles.filter(f => RAW_SLICE.test(f.src) && /createdAt|paidAt|lastLoginAt|\bat\b|\bts\b|Time/.test(f.src)).map(f => f.rel);
ok('无「replace(\'T\', \' \')」裸渲染 ISO 时间', tOffenders.length === 0, tOffenders);
ok('无对时间戳 slice(0,16|19) 的裸渲染', sOffenders.length === 0, sOffenders);
ok('充值订单列表时间走 fmtDateTime', /fmtDateTime\(o\.createdAt\)/.test(admin));
ok('短信模拟发件箱时间走 fmtDateTime', /fmtDateTime\(x\.at\)/.test(admin));

console.log('');
console.log(`结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
