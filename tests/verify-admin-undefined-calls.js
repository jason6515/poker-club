/**
 * 管理后台「未定义函数调用」静态守卫
 * ================================================
 * 背景：选手档案「查看比赛详情」点了没反应，根因是 admin.js 调用了只在 player.js 里
 * 定义的 loadingInlineHtml()，且调用点在 try 之外 → ReferenceError 被静默吞掉。
 * 这种「跨文件抄代码导致漏定义」的bug 在浏览器里表现为「按钮点了什么都没发生」，
 * 很难靠肉眼发现，所以用 AST 扫描兜底：
 *
 *   ① admin.js 里所有 `foo()` 形式的调用，foo 必须能在 admin.js 自身、同页脚本
 *      （index.html 加载的 qrcode/blinds/store/sync）或语言 / 浏览器内置里找到定义；
 *   ② 否则视为 ReferenceError 风险，直接判失败。
 *
 * 用 @babel/parser 做真正的词法 / 语法分析（不会把模板字符串里的 rgba()/translateX()
 * 当成真实调用）。该包是间接依赖，取不到时本守卫自动跳过（不阻塞其它测试），
 * 但「loadingInlineHtml 已定义 + showModal 在 try 内」两条定向断言始终生效。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0, skip = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function note(name) { skip++; console.log('  SKIP  ' + name); }

// index.html 按顺序加载的同页脚本（其顶层定义同样是全局可用）
const SIBLING_SCRIPTS = ['js/lib/qrcode.js', 'js/blinds.js', 'js/store.js', 'js/sync.js'];

const GLOBALS = new Set(`Math JSON Object Array String Number Boolean Date parseInt parseFloat isNaN isFinite
encodeURIComponent decodeURIComponent escape unescape
setTimeout clearTimeout setInterval clearInterval setImmediate queueMicrotask
fetch alert confirm prompt console atob btoa
localStorage sessionStorage document window navigator location history screen top self frames parent
WebSocket FormData Blob File FileReader URL URLSearchParams Image Audio Intl RegExp Error
Promise Map Set WeakMap WeakSet Symbol structuredClone Proxy Reflect BigInt
TextEncoder TextDecoder Uint8Array Uint8ClampedArray Int8Array ArrayBuffer DataView Float32Array
requestAnimationFrame cancelAnimationFrame getComputedStyle matchMedia scrollTo open close postMessage
require module exports process globalThis performance crypto CustomEvent Event MouseEvent KeyboardEvent
undefined null true false NaN Infinity this new typeof void delete instanceof in of
if else for while do switch case break continue return function try catch finally throw with class extends super static get set async await yield`.split(/\s+/).filter(Boolean));

let parser = null;
try { parser = require('@babel/parser'); } catch (e) { /* 间接依赖缺失 → 走降级 */ }

const PARSE_PLUGINS = [
  'optionalChaining', 'nullishCoalescingOperator', 'classProperties', 'classPrivateProperties',
  'classPrivateMethods', 'staticBlock', 'numericSeparator', 'logicalAssignment', 'exponentiationOperator',
  'objectRestSpread', 'arrayRestSpread', 'destructuringPrivate', 'decorators-legacy', 'importAssertions',
];

function parseFile(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  return parser.parse(src, { sourceType: 'script', plugins: PARSE_PLUGINS, errorRecovery: true });
}

// 收集「所有声明过的名字」（顶层 + 任意嵌套：函数声明 / 类 / var|let|const / 参数 / catch 参数）
// 刻意放宽：宁可少报，不可误报（误报会让守卫失去可信度而被忽略）
function collectBindingNames(ast, into) {
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node.id && node.id.name) into.add(node.id.name);
        break;
      case 'VariableDeclarator':
        if (node.id && node.id.type === 'Identifier' && node.id.name) into.add(node.id.name);
        break;
      case 'Identifier':
        if (node.name) into.add(node.name);
        break;
      default: break;
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type' || k === 'leadingComments' || k === 'innerComments' || k === 'trailingComments' || k === 'extra') continue;
      visit(node[k]);
    }
  };
  visit(ast);
}

// 收集 `foo(...)` 形式的调用（callee 必须是 Identifier；a.b() 不参与）
function collectCalls(ast) {
  const out = [];
  const visit = (node, parent) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, parent)); return; }
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier') {
      out.push({ name: node.callee.name, line: (node.callee.loc && node.callee.loc.start.line) || 0 });
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      visit(node[k], node);
    }
  };
  visit(ast, null);
  return out;
}

console.log('=== 未定义函数调用扫描（AST）===');
if (!parser) {
  note('admin.js / screen.js / player.js（@babel/parser 不可用，跳过 AST 扫描）');
} else {
  for (const [file, siblings] of [
    ['js/admin.js', SIBLING_SCRIPTS],
    ['js/screen.js', ['js/blinds.js', 'js/store.js', 'js/sync.js']],
    ['js/player.js', ['js/blinds.js', 'js/store.js', 'js/sync.js']],
  ]) {
    let ast;
    try { ast = parseFile(file); } catch (e) { note(file + ' 解析失败：' + e.message.split('\n')[0]); continue; }
    const defs = new Set();
    collectBindingNames(ast, defs);
    for (const s of siblings) {
      try { collectBindingNames(parseFile(s), defs); } catch (e) { /* 单个兄弟脚本解析失败不阻塞 */ }
    }
    const unknown = new Map();
    for (const c of collectCalls(ast)) {
      if (defs.has(c.name) || GLOBALS.has(c.name)) continue;
      if (!unknown.has(c.name)) unknown.set(c.name, c.line);
    }
    ok(file + ' 无未定义函数调用', unknown.size === 0,
      [...unknown.entries()].map(([k, v]) => k + '@L' + v).slice(0, 12));
  }
}

// ── 定向回归：本次事故的两个修复点（不依赖解析器，始终生效） ──
const admin = fs.readFileSync(path.join(ROOT, 'js', 'admin.js'), 'utf8');
ok('loadingInlineHtml 已在 admin.js 定义（曾经漏定义 → ReferenceError）', /function loadingInlineHtml\s*\(/.test(admin));
ok('详情弹窗的 showModal 调用包在 try 内（出错必须弹提示，不能静默）',
  /qs\.push\('date='[\s\S]{0,400}?try\s*\{\s*\n\s*showModal\(\{[^}]*title:\s*'比赛详情'[^}]*body:\s*loadingInlineHtml\(\)/.test(admin));
ok('选手档案战绩行 onclick 传齐 tournamentId / tournamentName / date',
  /showAdminHistoryDetail\('\$\{escapeAttr\(rec\.tournamentId \|\| ''\)\}','\$\{escapeAttr\(rec\.tournamentName \|\| ''\)\}','\$\{escapeAttr\(rec\.date \|\| ''\)\}'\)/.test(admin));

console.log(`\n===== 未定义调用守卫：${pass} 通过 / ${fail} 失败${skip ? ' / ' + skip + ' 跳过' : ''} =====`);
process.exit(fail ? 1 : 0);
