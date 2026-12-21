#!/usr/bin/env node
// verify-unique-tournament-name.js
// 验证管理端创建比赛时默认名去重逻辑
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function ok(msg, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.log('  ✗ ' + msg + (detail ? ' (' + JSON.stringify(detail) + ')' : '')); }
}

const adminSrc = fs.readFileSync(path.join(__dirname, '../js/admin.js'), 'utf8');

// 从源码抽取 uniqueTournamentName 并执行
function extractFn(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\}', 'm');
  const m = src.match(re);
  if (!m) return null;
  return eval('(' + m[0] + ')');
}

const uniqueTournamentName = extractFn(adminSrc, 'uniqueTournamentName');
ok('admin.js 定义 uniqueTournamentName', typeof uniqueTournamentName === 'function');

if (typeof uniqueTournamentName === 'function') {
  ok('空列表返回 base', uniqueTournamentName('2026/9/3 日常锦标赛', []) === '2026/9/3 日常锦标赛');
  ok('base 不冲突时返回 base', uniqueTournamentName('A', ['B', 'C']) === 'A');
  ok('base 冲突时生成 #2', uniqueTournamentName('A', ['A']) === 'A #2');
  ok('base + #2 冲突时生成 #3', uniqueTournamentName('A', ['A', 'A #2']) === 'A #3');
  ok('base + #2/#3 冲突时生成 #4', uniqueTournamentName('A', ['A', 'A #2', 'A #3']) === 'A #4');
  ok('只与 exact 匹配冲突才递增（A #2 不存在但 A 存在）', uniqueTournamentName('A', ['A', 'A #3']) === 'A #2');
  ok('不同 base 不受干扰', uniqueTournamentName('B', ['A', 'A #2']) === 'B');
}

// 静态守卫：默认名生成处必须调用 uniqueTournamentName，不能硬编码裸日期串
ok('tournamentFormHtml 中默认名使用 uniqueTournamentName', /uniqueTournamentName\(defaultNameBase,\s*existingNames\)/.test(adminSrc));
ok('tournamentFormHtml 不再直接把日期串写进 value', !/value="\$\{isEdit \? escapeHtml\(v\.name\) : new Date\(\)\.toLocaleDateString\('zh-CN'\) \+ ' 日常锦标赛'\}\"/.test(adminSrc));

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
