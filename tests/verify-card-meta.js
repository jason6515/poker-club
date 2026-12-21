#!/usr/bin/env node
// verify-card-meta.js
// 验证赛事卡片 meta 时间（同天省略日期）与 pending 状态标签
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function ok(msg, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.log('  ✗ ' + msg + (detail ? ' (' + JSON.stringify(detail) + ')' : '')); }
}

const adminSrc = fs.readFileSync(path.join(__dirname, '../js/admin.js'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\}', 'm');
  const m = src.match(re);
  if (!m) return null;
  return eval('(' + m[0] + ')');
}

const formatCardMetaTime = extractFn(adminSrc, 'formatCardMetaTime');
ok('admin.js 定义 formatCardMetaTime', typeof formatCardMetaTime === 'function');

if (typeof formatCardMetaTime === 'function') {
  const sameDay = formatCardMetaTime('2026-09-03T11:39:35', '2026-09-03T12:59:00');
  ok('同天显示只保留时间', sameDay === '创建于 11:39 · 开赛 12:59', sameDay);

  const diffDay = formatCardMetaTime('2026-09-03T11:39:35', '2026-09-04T12:59:00');
  ok('跨天显示完整日期时间', diffDay === '创建于 2026-09-03 11:39 · 开赛 2026-09-04 12:59', diffDay);

  const onlyCreate = formatCardMetaTime('2026-09-03T11:39:35', null);
  ok('仅创建时间', onlyCreate === '创建于 2026-09-03 11:39', onlyCreate);

  const onlyStart = formatCardMetaTime(null, '2026-09-03T12:59:00');
  ok('仅开赛时间', onlyStart === '开赛 2026-09-03 12:59', onlyStart);

  ok('空值返回空串', formatCardMetaTime(null, null) === '');
  ok('无效日期返回空串', formatCardMetaTime('invalid', 'also-invalid') === '');
}

// 静态守卫：cardHtml 调用 formatCardMetaTime 且不再用 toLocaleString 拼接 createdDate + startText
ok('cardHtml 调用 formatCardMetaTime', /formatCardMetaTime\(t\.createdAt,\s*t\.startTime\)/.test(adminSrc));
ok('cardHtml 不再用 toLocaleString 拼接创建+开赛时间',
   !/new Date\(t\.createdAt\)\.toLocaleString\('zh-CN'\).*new Date\(t\.startTime\)\.toLocaleString\('zh-CN'\)/s.test(adminSrc));
ok('tc-meta 渲染使用 formatCardMetaTime 结果', /metaTimeText \? '&#128336; ' \+ escapeHtml\(metaTimeText\) : ''/.test(adminSrc));

// pending 状态标签：已报名；其他：参赛
ok('cardHtml 定义 statTotalLabel 且按 pending 分支', /const statTotalLabel = t\.status === 'pending' \? '已报名' : '参赛';/.test(adminSrc));
ok('tc-stat 第一个标签使用 statTotalLabel', /\$\{statTotalLabel\}/.test(adminSrc));

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
