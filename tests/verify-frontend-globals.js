/**
 * 前端跨端函数引用守卫
 * ================================================
 * 背景（本次事故根因）：`js/player.js` 使用了 `escapeAttr(...)`，但该函数只在 `js/admin.js` 中定义 →
 *   选手端「排名 / 历史成绩」页在**配置了赛季之后**（选择器渲染分支才会调用它）直接报
 *   `escapeAttr is not defined`，整页加载失败。
 *
 * 守卫规则：
 *   1. 每个页面（index / player / screen）的主脚本中，凡使用「跨端共享工具函数」，
 *      必须能在 **本文件** 或 **该页面实际加载的脚本**（<script src>）中找到定义；
 *   2. 反向：player / screen / sync 三个脚本**不得**引用仅由 admin.js 定义的工具（防止再次串端）；
 *   3. 定点断言：player.js 必须自带 escapeAttr（本事故的回归锚点）。
 *
 * 纯静态检查（不启动服务），秒级完成；run-all.sh 亦会调度。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

// 提取一个 js 文件里「定义」的函数/变量名（覆盖 function 声明、const/let/var 赋值、对象方法简写）
function defsOf(rel) {
  const src = read(rel);
  const s = new Set();
  const res = [
    /\bfunction\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,
    /\b([A-Za-z_$][\w$]*)\s*[:=]\s*function/g,
    /^\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm,
  ];
  for (const re of res) { let m; while ((m = re.exec(src))) s.add(m[1]); }
  return s;
}
// 该文件是否「裸调用」了某函数名（排除 obj.name( 形式）
function usesFn(rel, name) {
  const src = read(rel);
  return new RegExp('(?<![.\\w$])' + name + '\\s*\\(').test(src);
}

// 跨端共享工具函数清单（这些函数最容易被跨端误用；两端命名一致）
const SHARED_TOOLS = [
  'escapeHtml', 'escapeAttr', 'fmtDateTime', 'fmtDate', 'fmtMoney',
  'toast', 'showToast', 'showModal', 'closeModal', 'showConfirmModal',
  'genId', 'formatMemberNo', 'isSuperAdminMe', 'logLocalOp',
  'statCard', 'statBox', 'avatarHtml', 'txDateStr',
];

// 页面 → 实际加载的本地脚本（排除第三方 lib 与 CDN）
function scriptsOf(page) {
  const html = read(page);
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)]
    .map(m => m[1])
    .filter(s => !/^https?:/i.test(s) && !s.includes('/lib/'));
  return [...new Set(srcs.map(s => s.replace(/^\.?\//, '')))].filter(s => s.endsWith('.js') && fs.existsSync(path.join(ROOT, s)));
}

const PAGES = ['index.html', 'player.html', 'screen.html'];

console.log('=== 1. 每端：使用的共享工具函数必须在本页可解析 ===');
for (const page of PAGES) {
  const files = scriptsOf(page);
  console.log(`--- ${page} → ${files.join(', ')}`);
  const pageDefs = new Set();
  files.forEach(f => defsOf(f).forEach(n => pageDefs.add(n)));
  for (const f of files) {
    const own = defsOf(f);
    const missing = SHARED_TOOLS.filter(t => !own.has(t) && usesFn(f, t) && !pageDefs.has(t));
    ok(`${f} 无「使用但本页未定义」的共享工具`,
      missing.length === 0,
      missing.length ? missing.join(', ') : undefined);
  }
}

console.log('=== 2. 反向：选手端 / 大屏端脚本不得引用 admin.js 专有工具 ===');
const adminOnly = [...defsOf('js/admin.js')].filter(n =>
  SHARED_TOOLS.includes(n) === false && /^(escape|fmt|show|stat|tx|admin|render|load|save|open)/.test(n) && n.length > 4);
for (const f of ['js/player.js', 'js/screen.js', 'js/sync.js']) {
  const own = defsOf(f);
  const leaked = adminOnly.filter(n => !own.has(n) && usesFn(f, n));
  ok(`${f} 未引用 admin.js 专有函数`, leaked.length === 0, leaked.length ? leaked.join(', ') : undefined);
}

console.log('=== 3. 定点回归：player.js 必须自带 escapeAttr / escapeHtml ===');
ok('player.js 定义 escapeAttr（本次事故锚点）', defsOf('js/player.js').has('escapeAttr'));
ok('player.js 定义 escapeHtml', defsOf('js/player.js').has('escapeHtml'));
ok('player.js 的赛季/年份选择器确实使用了转义（防止被"顺手删掉"）',
  /escapeAttr\(/.test(read('js/player.js')) && /buildHistFilterHtml|buildRankFilterHtml/.test(read('js/player.js')));
ok('admin.js 同样定义 escapeAttr（两端实现一致）', defsOf('js/admin.js').has('escapeAttr'));

console.log('=== 4. 页面脚本加载顺序：被依赖的库必须先于使用方 ===');
for (const page of PAGES) {
  const files = scriptsOf(page);
  const main = files.find(f => /\/(player|admin|screen)\.js$/.test(f));
  ok(`${page} 已加载主脚本`, !!main, files.join(','));
  if (main) {
    // player.js 依赖 blinds.js 的 computeCurrentBlinds；store.js 依赖 blinds.js 的 getStructure
    const usesBlinds = /computeCurrentBlinds\s*\(/.test(read(main)) || /Store\.getStructure/.test(read(main));
    if (usesBlinds) {
      const iB = files.indexOf('js/blinds.js');
      const iM = files.indexOf(main);
      ok(`${page}：blinds.js 先于 ${main} 加载`, iB >= 0 && iB < iM, [iB, iM]);
    }
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
