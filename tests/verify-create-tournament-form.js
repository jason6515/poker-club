/**
 * 新建赛事回归守卫（修复「点创建比赛没有反应」根因后锁定）：
 *  1. tournamentFormHtml 内 typeVal 必须先声明后使用（曾在第 590 行 const 声明、第 541 行提前引用 →
 *     TDZ ReferenceError → 弹窗打不开 → 「新建赛事没有反应」）。
 *  2. 建赛表单不再含任何现金字段/现金文案（服务费 Entry Fee / 保底奖池 / ct_entryfee / ct_guarantee /
 *     按奖金自动分配 / 奖池计算明细 / 奖金分配明细）。
 *  3. 奖励圈文案与导航为纯奖励口径。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}

const admin = fs.readFileSync(path.join(ROOT, 'js/admin.js'), 'utf8');
const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

console.log('=== 1. typeVal 先声明后使用（TDZ 根因回归） ===');
{
  const fn = admin.match(/function tournamentFormHtml\(v\) \{[\s\S]*?\n\}/);
  ok('可定位 tournamentFormHtml 函数体', !!fn);
  if (fn) {
    const body = fn[0];
    const declIdx = body.indexOf('const typeVal = isEdit');
    const useIdx = body.indexOf("typeVal && typeVal.startsWith('entertainment')");
    ok('typeVal 在使用前完成 const 声明（无 TDZ）', declIdx !== -1 && useIdx !== -1 && declIdx < useIdx, { decl: declIdx, use: useIdx });
    const hasContent = useIdx !== -1 && body.slice(0, useIdx).includes('const typeVal');
    ok('isEntertainment 计算前 typeVal 已在作用域', hasContent);
  }
}

console.log('=== 2. 建赛表单无现金残留 ===');
ok('无 ct_entryfee 输入框引用', !/ct_entryfee/.test(admin));
ok('无 ct_guarantee 输入框引用', !/ct_guarantee/.test(admin));
ok('无「服务费 (Entry Fee)」文案', !/服务费\s*\(Entry Fee\)/.test(admin));
ok('无「保底奖池 (Guarantee)」文案', !/保底奖池\s*\(Guarantee\)/.test(admin));
ok('无「0 = 按奖金自动分配」提示', !/按奖金自动分配/.test(admin));
ok('无「奖金分配明细 / 奖池计算明细」现金 UI', !/奖金分配明细/.test(admin) && !/奖池计算明细/.test(admin));
ok('无现金「总奖池」/「服务费 ¥」残留在建赛/导出页', !/总奖池\s*[:：]?\s*\$\{/.test(admin) && !/服务费 ¥/.test(admin));

console.log('=== 3. 纯奖励口径文案 ===');
ok('奖励圈人数提示为纯奖励口径（门票/月票/积分/自定义）', /奖励门票 \/ 月票 \/ 奖励积分 \/ 自定义奖励（奖杯等）/.test(admin));
ok('报名门票提示含白名单按赛事类型说明', /免票白名单仅按所选赛事类型免门票/.test(admin));
ok('导航/标题用「奖励圈分配」', idx.includes('奖励圈分配') && admin.includes("payouts: '奖励圈分配'"));
ok('导出 CSV 无「奖金」列', !/，'奖金'，/.test(admin) && !/\['名次', '姓名'.*'奖金'/.test(admin));
ok('打印无「奖金」列', !/<th>奖金<\/th>/.test(admin));

console.log(`结果: ${pass} 通过, ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
