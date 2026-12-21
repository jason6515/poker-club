#!/usr/bin/env node
// verify-blinds-sync.js
// 验证当前盲注计算 admin/screen/player 三端同源（共享 computeCurrentBlinds）
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function ok(msg, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.log('  ✗ ' + msg + (detail ? ' (' + JSON.stringify(detail) + ')' : '')); }
}

const root = path.join(__dirname, '..');
const blindsSrc = fs.readFileSync(path.join(root, 'js/blinds.js'), 'utf8');
const storeSrc = fs.readFileSync(path.join(root, 'js/store.js'), 'utf8');
const playerSrc = fs.readFileSync(path.join(root, 'js/player.js'), 'utf8');
const playerHtml = fs.readFileSync(path.join(root, 'player.html'), 'utf8');

const { computeCurrentBlinds } = require(path.join(root, 'js/blinds.js'));
ok('blinds.js 导出 computeCurrentBlinds', typeof computeCurrentBlinds === 'function');

const levels = [
  { name: 'Level 1', sb: 100, bb: 200, ante: 0 },
  { name: 'Level 2', sb: 200, bb: 400, ante: 0 },
  { name: 'Level 3', sb: 300, bb: 600, ante: 50 },
];

// 正常当前级别
const normal = computeCurrentBlinds({ blindStructure: levels, currentLevel: 1, isOnBreak: false });
ok('正常返回当前级别', normal.current === levels[1] && normal.next === levels[2] && normal.levelIndex === 1 && normal.totalLevels === 3, normal);

// 越界回退
const overflow = computeCurrentBlinds({ blindStructure: levels, currentLevel: 99, isOnBreak: false });
ok('currentLevel 越界回退到 levels[0]', overflow.current === levels[0], overflow);

// 负数 currentLevel 回退
const negative = computeCurrentBlinds({ blindStructure: levels, currentLevel: -1, isOnBreak: false });
ok('currentLevel 负数回退到 levels[0]', negative.current === levels[0], negative);

// 休息时 current 即为休息后级别（currentLevel 已推进，不要再跳一级）
const onBreak = computeCurrentBlinds({ blindStructure: levels, currentLevel: 1, isOnBreak: true });
ok('break 时 current 保持为已推进的级别', onBreak.current === levels[1] && onBreak.next === levels[2], onBreak);

// 最后一级别休息时无 next
const lastBreak = computeCurrentBlinds({ blindStructure: levels, currentLevel: 2, isOnBreak: true });
ok('最后一级 break 无 next', lastBreak.current === levels[2] && lastBreak.next === null, lastBreak);

// 空结构
const empty = computeCurrentBlinds({ blindStructure: [], currentLevel: 0, isOnBreak: false });
ok('空 blindStructure 返回全 null', empty.current === null && empty.next === null && empty.totalLevels === 0, empty);

// currentLevel 缺失
const noLevel = computeCurrentBlinds({ blindStructure: levels, isOnBreak: false });
ok('currentLevel 缺失默认 0', noLevel.current === levels[0] && noLevel.levelIndex === 0, noLevel);

// 静态守卫
ok('blinds.js 定义 computeCurrentBlinds 函数', /function\s+computeCurrentBlinds\s*\(/.test(blindsSrc));
ok('store.js 的 getCurrentBlinds 调用 computeCurrentBlinds', /return\s+computeCurrentBlinds\(t\)\s*;?/.test(storeSrc));
ok('player.js 调用 computeCurrentBlinds', /const blinds = computeCurrentBlinds\(t\);/.test(playerSrc));
ok('player.html 加载 js/blinds.js', /<script src="js\/blinds\.js"><\/script>/.test(playerHtml));
ok('player.js 不再直接索引 t.blindStructure[t.currentLevel]', !/t\.blindStructure\[t\.currentLevel\]/.test(playerSrc));
ok('player.js 不再直接计算 cur/next', !/const cur = levels\[lvIdx\];/.test(playerSrc));

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
