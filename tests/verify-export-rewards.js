// 校验：① 导出/打印的奖励列(门票/月票/积分/自定义)与三端一致，不再只显示旧现金奖池
//       ② 状态文案统一'在赛/已淘汰'，不得出现'存活'/'淘汰'作状态展示词
//       ③ store.computePlayerReward 与服务器 computeRewardsForPosition 同源(三场景单测)
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg) { if (cond) { pass++; } else { fail++; fails.push(msg); } }
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function eq(a, b, msg) { ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (得到 ' + JSON.stringify(a) + ')'); }

const storeSrc = read('js/store.js');
const adminSrc = read('js/admin.js');
const playerSrc = read('js/player.js');

// 静态守卫 =======
// 1. admin 导出/打印/详情 状态文案不得出现'存活'展示词（应统一'在赛'）
ok(!adminSrc.includes("'已淘汰' : '存活'") && !adminSrc.includes("? '存活'") &&
   !adminSrc.includes("' · 存活'") && !adminSrc.includes(": '存活'"),
  "admin 导出/打印/详情 状态文案不得含'存活'（应统一'在赛'）");

// 2. CSV 表头含四类奖励列
['奖励门票', '月票', '奖励积分', '自定义奖励'].forEach(col => {
  ok(adminSrc.includes(col), `exportTournamentCSV 表头应包含列「${col}」`);
});

// 3. 打印成绩单表头含四类奖励列
ok(/<th>奖励门票<\/th>/.test(adminSrc) && /<th>月票<\/th>/.test(adminSrc) &&
   /<th>奖励积分<\/th>/.test(adminSrc) && /<th>自定义奖励<\/th>/.test(adminSrc),
  "printTournamentResult 表头应包含四类奖励列");

// 4. 导出/打印行渲染读取 buildExportData 的 reward* 字段
ok(adminSrc.includes('p.rewardTickets') && adminSrc.includes('p.rewardMonthly') &&
   adminSrc.includes('p.rewardPoints') && adminSrc.includes('p.rewardCustom'),
  "导出/打印应读取 buildExportData 的 rewardTickets/Monthly/Points/Custom 字段");

// 5. store.buildExportData 写入奖励字段并导出 computePlayerReward
ok(storeSrc.includes('computePlayerReward') && storeSrc.includes('rewardTickets:') &&
   storeSrc.includes('rewardCustom:') && storeSrc.includes('computePlayerReward,'),
  "store.buildExportData 应写入奖励字段并导出 computePlayerReward");

// 6. player.js 历史详情状态文案统一'在赛/已淘汰'
ok(!playerSrc.includes("' · 存活'") && !playerSrc.includes("? '淘汰' : '存活'") &&
   !playerSrc.includes("? '淘汰' : '存活'"),
  "player.js 状态文案应统一'在赛/已淘汰'（无'存活'/'淘汰'作状态展示）");

// 7. 紧凑结果表不再依赖旧现金奖池 stats.payouts 判定进圈
ok(!adminSrc.includes('(stats.payouts || []).some(p => p.position === s.position)'),
  "紧凑结果表进圈/获奖判定应改用 computePlayerReward，而非旧现金 stats.payouts");

// 单元：computePlayerReward 与服务器 computeRewardsForPosition 同源 =======
const m = storeSrc.match(/function computePlayerReward\(t, position\) \{[\s\S]*?\n  \}/);
ok(!!m, "能从 store.js 抽取 computePlayerReward 函数");
let computePlayerReward;
if (m) {
  try { computePlayerReward = eval('(' + m[0] + ')'); }
  catch (e) { ok(false, 'computePlayerReward 可执行: ' + e.message); }
}
if (computePlayerReward) {
  // A组: payoutPlaces=0 + 自定义奖励第3名（圈外实体奖励照发）
  const tA = { payoutPlaces: 0, customRewards: [{ name: '奖杯', values: [0, 0, 5] }] };
  eq(computePlayerReward(tA, 3), { inPayout: false, tickets: 0, monthly: 0, points: 0, custom: [{ name: '奖杯', value: 5 }] }, 'A组: 仅自定义奖励第3名应照发');
  eq(computePlayerReward(tA, 1), { inPayout: false, tickets: 0, monthly: 0, points: 0, custom: [] }, 'A组: 无奖励名次 custom 为空');

  // B组: payoutPlaces=2 + 数字奖励 + 自定义第3名（圈外）
  const tB = {
    payoutPlaces: 2, payoutTickets: [3, 1], payoutMonthlyTickets: [0, 1], payoutPoints: [100, 50],
    customRewards: [{ name: '酒水', values: [0, 0, 2] }],
  };
  eq(computePlayerReward(tB, 1), { inPayout: true, tickets: 3, monthly: 0, points: 100, custom: [] }, 'B组: 第1名圈内发数字奖励');
  eq(computePlayerReward(tB, 2), { inPayout: true, tickets: 1, monthly: 1, points: 50, custom: [] }, 'B组: 第2名圈内发数字奖励');
  eq(computePlayerReward(tB, 3), { inPayout: false, tickets: 0, monthly: 0, points: 0, custom: [{ name: '酒水', value: 2 }] }, 'B组: 第3名仅自定义奖励(圈外)');

  // C组: 无任何奖励
  eq(computePlayerReward({ payoutPlaces: 0 }, 1), { inPayout: false, tickets: 0, monthly: 0, points: 0, custom: [] }, 'C组: 无奖励全零');

  // 边界: 超数组长度安全访问不报错
  eq(computePlayerReward({ payoutPlaces: 1, payoutTickets: [5] }, 2), { inPayout: false, tickets: 0, monthly: 0, points: 0, custom: [] }, '边界: 超数组长度不报错');
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('导出奖励一致性 ✅');
}
