#!/usr/bin/env node
/**
 * 小程序静态自检（无需微信开发者工具，本地 node 即可运行）
 *   node tools/verify.js
 *
 * 检查项：
 *   1. app.json 中声明的每个页面，js/wxml/json 三件套是否齐全
 *   2. tabBar 页面是否都已在 pages 中注册
 *   3. 所有 .json 是否可解析
 *   4. 所有 .wxml 标签是否配对（防止 expect end-tag 类编译错误）
 *   5. WXML 上的 bind / catch 事件处理函数是否在同名 .js 中定义
 *   6. 页面 / 组件 .js 是否漏 require utils 模块（漏引用会在运行时抛 "... is not defined"）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const problems = [];
const VOID_TAGS = ['input', 'image', 'icon', 'progress', 'br', 'hr', 'wxs', 'import', 'include', 'slot'];

function walk(dir, ext, fn) {
  for (const f of fs.readdirSync(dir)) {
    const fp = path.join(dir, f);
    const st = fs.statSync(fp);
    if (st.isDirectory()) walk(fp, ext, fn);
    else if (f.endsWith(ext)) fn(fp);
  }
}

// 1) app.json 页面文件齐全
const appJsonPath = path.join(ROOT, 'app.json');
let app;
try {
  app = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
} catch (e) {
  console.log('× app.json 解析失败: ' + e.message);
  process.exit(1);
}
for (const p of app.pages || []) {
  for (const ext of ['js', 'wxml', 'json']) {
    if (!fs.existsSync(path.join(ROOT, p + '.' + ext))) problems.push('缺少页面文件：' + p + '.' + ext);
  }
}

// 2) tabBar 页已注册
((app.tabBar && app.tabBar.list) || []).forEach(t => {
  if (!(app.pages || []).includes(t.pagePath)) problems.push('tabBar 页面未在 pages 注册：' + t.pagePath);
});

// 3) JSON 可解析
walk(ROOT, '.json', (fp) => {
  if (fp.includes(path.sep + 'node_modules' + path.sep)) return;
  try { JSON.parse(fs.readFileSync(fp, 'utf8')); }
  catch (e) { problems.push('JSON 解析失败：' + path.relative(ROOT, fp) + ' → ' + e.message); }
});

// 4) WXML 标签配对
function checkWxml(fp) {
  const src = fs.readFileSync(fp, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const re = /<(\/?)([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  const stack = [];
  const lineAt = (i) => src.slice(0, i).split('\n').length;
  let m;
  while ((m = re.exec(src))) {
    const closing = m[1] === '/';
    const tag = m[2];
    const selfClose = m[3].trim().endsWith('/') || m[4] === '/';
    if (closing) {
      const top = stack.pop();
      if (!top || top.tag !== tag) {
        problems.push('WXML 标签不匹配：' + path.relative(ROOT, fp) + ' 第 ' + lineAt(m.index) +
          ' 行 </' + tag + '>，栈顶为 ' + ((top && top.tag) || '空'));
        return;
      }
    } else if (!selfClose && VOID_TAGS.indexOf(tag) < 0) {
      stack.push({ tag, line: lineAt(m.index) });
    }
  }
  if (stack.length) {
    const t = stack[stack.length - 1];
    problems.push('WXML 存在未闭合标签：' + path.relative(ROOT, fp) + ' <' + t.tag + '>（第 ' + t.line + ' 行）');
  }
}
walk(ROOT, '.wxml', checkWxml);

// 5) 事件处理函数存在性
// 共用片段（<include> 引入的 wxml，如公告弹层 notice-popup.wxml）没有同名 js ——
// 它的事件处理函数由「宿主页面」提供，见下方 checkSharedIncludes。
const SHARED_INCLUDE_RE = /(?:^|[-_])(?:popup|include|tpl)\.wxml$/;
function isSharedInclude(wxml) { return SHARED_INCLUDE_RE.test(path.basename(wxml)); }

function checkHandlers(wxml) {
  if (isSharedInclude(wxml)) return;
  const js = wxml.replace(/\.wxml$/, '.js');
  if (!fs.existsSync(js)) { problems.push('WXML 缺少同名 JS：' + path.relative(ROOT, wxml)); return; }
  const src = fs.readFileSync(js, 'utf8');
  const tpl = fs.readFileSync(wxml, 'utf8');
  const re = /\b(?:bind|catch)(?:tap|input|change|confirm|longpress|blur|focus|submit)\s*=\s*"([A-Za-z_$][\w$]*)"/g;
  const seen = new Set();
  let m;
  while ((m = re.exec(tpl))) {
    const fn = m[1];
    if (seen.has(fn)) continue;
    seen.add(fn);
    const def = new RegExp('(^|[\\s,{])' + fn + '\\s*\\(', 'm');
    if (!def.test(src)) problems.push('WXML 事件处理函数未定义：' + path.relative(ROOT, wxml) + ' → ' + fn);
  }
}
walk(ROOT, '.wxml', checkHandlers);

// 5b) 共用片段的事件处理函数必须由宿主页面提供
// （公告弹层 notice-popup.wxml 被各 tab 页 <include>；若某个页面忘了实现 closeNotice /
//   previewNoticeImage / openNoticeFile，用户点弹层就是「点了没反应」）
walk(ROOT, '.wxml', (wxml) => {
  if (isSharedInclude(wxml)) return;
  const tpl = fs.readFileSync(wxml, 'utf8');
  const inc = /<include\s+src="([^"]+)"/g;
  let m;
  while ((m = inc.exec(tpl))) {
    const target = path.join(ROOT, m[1].replace(/^\//, ''));
    if (!fs.existsSync(target) || !isSharedInclude(target)) continue;
    const js = wxml.replace(/\.wxml$/, '.js');
    if (!fs.existsSync(js)) { problems.push('引用 ' + m[1] + ' 的页面缺少 JS：' + path.relative(ROOT, wxml)); continue; }
    const src = fs.readFileSync(js, 'utf8');
    const shared = fs.readFileSync(target, 'utf8');
    const fns = new Set();
    const re = /\b(?:bind|catch)(?:tap|input|change|confirm|longpress|blur|focus|submit)\s*=\s*"([A-Za-z_$][\w$]*)"/g;
    let mm;
    while ((mm = re.exec(shared))) fns.add(mm[1]);
    for (const fn of fns) {
      if (fn === 'noop') continue;
      const def = new RegExp('(^|[\\s,{])' + fn + '\\s*\\(', 'm');
      if (!def.test(src)) problems.push('页面 ' + path.relative(ROOT, wxml) + ' 未实现共用片段事件：' + fn);
    }
  }
});

// 6) 跨模块引用完整性：用了 utils 导出的函数/常量，但该名字没被本文件 require 解构进来
// （典型事故：页面 sheet() 里调用 applySheet(this,…) 却只 require 了旧的 hideTabBar/showTabBar）
function exportNames(fp) {
  const src = fs.readFileSync(fp, 'utf8');
  const at = src.indexOf('module.exports');
  if (at < 0) return { fns: [], consts: [] };
  const body = src.slice(at, src.indexOf('\n};', at) > 0 ? src.indexOf('\n};', at) : at + 4000);
  const fns = new Set(); const consts = new Set();
  const re = /(?:^|[,{\s])([A-Za-z_$][\w$]*)\s*(?=[:,}\s])/g;
  let m;
  while ((m = re.exec(body))) {
    const n = m[1];
    if (n === 'module' || n === 'exports' || n === 'function' || n === 'return' || n === 'const') continue;
    if (/^[A-Z][A-Z0-9_]*$/.test(n)) consts.add(n); else fns.add(n);
  }
  return { fns: [...fns], consts: [...consts] };
}

const utilsDir = path.join(ROOT, 'utils');
const utilsMap = [];
if (fs.existsSync(utilsDir)) {
  for (const f of fs.readdirSync(utilsDir)) {
    if (!f.endsWith('.js')) continue;
    const ex = exportNames(path.join(utilsDir, f));
    utilsMap.push({ file: f, rel: 'utils/' + f, fns: ex.fns, consts: ex.consts });
  }
}

function importsOf(src) {
  const names = new Set();
  const reNamed = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\([^)]*\)/g;
  const rePlain = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\([^)]*\)/g;
  let m;
  while ((m = reNamed.exec(src))) {
    m[1].split(',').forEach(s => { const n = s.split(':').pop().trim(); if (n) names.add(n); });
  }
  while ((m = rePlain.exec(src))) names.add(m[1]);
  return names;
}

function checkUtilImports(jsFile) {
  const src = fs.readFileSync(jsFile, 'utf8');
  const rel = path.relative(ROOT, jsFile);
  const imported = importsOf(src);
  for (const u of utilsMap) {
    const required = src.indexOf(u.rel) >= 0;
    const usedFn = u.fns.filter(n =>
      new RegExp('(?<![\\w.$])' + n + '\\s*\\(').test(src) &&
      !new RegExp('(?<![\\w.$])' + n + '\\s*\\([^)]*\\)\\s*\\{').test(src) &&
      !new RegExp('(?:const|let|var)\\s+' + n + '\\s*=').test(src));
    const usedConst = u.consts.filter(n =>
      new RegExp('(?<![\\w.$])' + n + '(?![\\w$])').test(src) &&
      !new RegExp('(?:const|let|var)\\s+' + n + '\\b').test(src));
    const hit = [...usedFn, ...usedConst];
    if (!hit.length) continue;
    if (!required) {
      problems.push('使用了 utils/' + u.file + ' 的 ' + hit.join('、') + ' 但未 require（运行时将报 is not defined）：' + rel);
      continue;
    }
    const missing = hit.filter(n => !imported.has(n));
    if (missing.length) {
      problems.push('utils/' + u.file + ' 的 ' + missing.join('、') + ' 未在本文件解构引入（运行时将报 is not defined）：' + rel);
    }
  }
}
for (const dir of ['pages', 'components', 'custom-tab-bar']) {
  const abs = path.join(ROOT, dir);
  if (fs.existsSync(abs)) walk(abs, '.js', checkUtilImports);
}

// 7) 解构出来的 utils 名字必须真实存在（模块改名后仍解构旧名 → 运行时 undefined）
function checkDestructuredNames(jsFile) {
  const src = fs.readFileSync(jsFile, 'utf8');
  const rel = path.relative(ROOT, jsFile);
  const re = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]*utils\/[\w.-]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const modPath = path.resolve(path.dirname(jsFile), m[2]);
    if (!fs.existsSync(modPath)) continue;
    const ex = exportNames(modPath);
    const avail = new Set([...ex.fns, ...ex.consts]);
    m[1].split(',').forEach(s => {
      const n = s.split(':').pop().trim();
      if (n && !avail.has(n)) {
        problems.push('utils 解构名不存在：' + rel + ' → ' + n + '（' + path.relative(ROOT, modPath) + ' 未导出）');
      }
    });
  }
}
for (const dir of ['pages', 'components', 'custom-tab-bar']) {
  const abs = path.join(ROOT, dir);
  if (fs.existsSync(abs)) walk(abs, '.js', checkDestructuredNames);
}

// 8) 弹层与自定义 tabBar 联动：tabBar 页 onShow 必须走 restoreTabBar，
//    且弹层底部主操作按钮须包在 .sheet-actions 内（内容再长也不会被导航栏盖住）
const TAB_PAGES = { 'pages/events/events.js': 0, 'pages/rank/rank.js': 1, 'pages/history/history.js': 2, 'pages/showcase/showcase.js': 3, 'pages/mine/mine.js': 4 };
for (const [rel, idx] of Object.entries(TAB_PAGES)) {
  const fp = path.join(ROOT, rel);
  if (!fs.existsSync(fp)) continue;
  const src = fs.readFileSync(fp, 'utf8');
  if (!new RegExp('restoreTabBar\\(this,\\s*' + idx + '\\)').test(src)) {
    problems.push('tabBar 页 onShow 未使用 restoreTabBar 恢复导航栏：' + rel);
  }
  if (/getTabBar\(\)\.setData\(\{\s*selected:/.test(src)) {
    problems.push('onShow 直接 setData 显示 tabBar（相册返回会盖住弹层按钮）：' + rel);
  }
}
const appWxss = fs.readFileSync(path.join(ROOT, 'app.wxss'), 'utf8');
if (!/\.sheet-actions\s*\{[^}]*position:\s*sticky/.test(appWxss)) {
  problems.push('app.wxss 缺少 .sheet-actions 粘性操作区（弹层长内容时底部按钮会滚出可视区）');
}

// 按 <view> 配平取出一段模板里某类 view 的完整区块
function viewSpans(tpl, openRe) {
  const spans = [];
  const re = new RegExp(openRe.source, 'g');
  let m;
  while ((m = re.exec(tpl))) {
    const tagRe = /<view\b|<\/view>/g;
    tagRe.lastIndex = m.index;
    let depth = 0, end = -1, t;
    while ((t = tagRe.exec(tpl))) {
      if (t[0] === '</view>') { depth--; if (depth === 0) { end = t.index + 7; break; } }
      else depth++;
    }
    if (end > 0) spans.push([m.index, end]);
  }
  return spans;
}
walk(path.join(ROOT, 'pages'), '.wxml', (fp) => {
  const tpl = fs.readFileSync(fp, 'utf8');
  const rel = path.relative(ROOT, fp);
  for (const [s, e] of viewSpans(tpl, /<view class="sheet"/)) {
    const body = tpl.slice(s, e);
    const acts = viewSpans(body, /<view class="sheet-actions">/);
    let rest = '', cursor = 0;
    for (const [as, ae] of acts) { rest += body.slice(cursor, as); cursor = ae; }
    rest += body.slice(cursor);
    const loose = rest.match(/<button[^>]*class="btn[^"]*\bblock\b[^"]*"/g) || [];
    if (loose.length) {
      problems.push('弹层底部主按钮未包 .sheet-actions（长内容时会被导航栏遮挡）：' + rel + ' → ' + loose.length + ' 个');
    }
  }
});

// 9) 点击处理器里的「未兜底成员调用」：this.xxx.find/filter/forEach/map/length 在成员尚未初始化时
//    会抛 TypeError —— 在真机上就表现为「点了没反应」（用户根本看不到报错）。
//    要求同一行有兜底（例如 (this.full || []).find(...)）。
for (const dir of ['pages', 'components', 'custom-tab-bar']) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  walk(abs, '.js', (fp) => {
    const lines = fs.readFileSync(fp, 'utf8').split('\n');
    lines.forEach((ln, i) => {
      if (ln.trim().startsWith('//')) return;
      const m = ln.match(/this\.(?!data\b)([A-Za-z_$][\w$]*)\.(find|filter|forEach|map|length|push|slice|reduce)\b/);
      if (!m) return;
      if (ln.indexOf('||') >= 0) return;                    // 已有兜底（|| []）
      if (ln.indexOf('&&') >= 0) return;                    // 已有守卫（this.x && this.x.length）
      if (new RegExp('(const|let|var)\\s+' + m[1] + '\\s*=').test(ln)) return; // 赋值行
      problems.push('成员调用可能未兜底（数据未就绪时会抛错 → 点击没反应）：' +
        path.relative(ROOT, fp) + ' 第 ' + (i + 1) + ' 行 → this.' + m[1] + '.' + m[2]);
    });
  });
}

// 10) 启动期同步导航：在 onLoad / onLaunch 里**同步**调用 wx.switchTab/reLaunch/redirectTo/navigateTo，
//     会与 appLaunch 抢路由 → 开发者工具日志出现 routeTo appLaunch timeout /
//     routeTo switchTab timeout → 页面画得出来但「所有按钮点哪儿都没反应」。
//     要求：延迟到启动路由完成后执行（setTimeout / wx.nextTick）。
const NAV_RE = /wx\.(switchTab|reLaunch|redirectTo|navigateTo)\s*\(/;
const DEFER_RE = /setTimeout|nextTick|setInterval/;
const LIFE_KW = ['if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'function', 'return', 'try', 'finally'];
const launchFiles = [path.join(ROOT, 'app.js')];
if (fs.existsSync(path.join(ROOT, 'pages'))) walk(path.join(ROOT, 'pages'), '.js', f => launchFiles.push(f));
for (const fp of launchFiles) {
  if (!fs.existsSync(fp)) continue;
  const lines = fs.readFileSync(fp, 'utf8').split('\n');
  let fn = '';
  lines.forEach((ln, i) => {
    if (ln.trim().startsWith('//')) return;
    const dm = ln.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/);
    if (dm && LIFE_KW.indexOf(dm[1]) < 0) fn = dm[1];
    if (!NAV_RE.test(ln)) return;
    if (fn !== 'onLoad' && fn !== 'onLaunch') return;
    if (DEFER_RE.test(ln)) return;
    problems.push('启动期同步导航（会与 appLaunch 抢路由 → 整页点不动，请用 setTimeout / wx.nextTick 延迟）：' +
      path.relative(ROOT, fp) + ' 第 ' + (i + 1) + ' 行 → ' + fn);
  });
}

if (problems.length) {
  console.log('× 小程序自检发现 ' + problems.length + ' 个问题：');
  problems.forEach(p => console.log('  - ' + p));
  process.exit(1);
}
console.log('✓ 小程序自检通过：页面文件齐全 / tabBar 已注册 / JSON 可解析 / WXML 标签配对 / 事件处理函数已定义 / utils 引用完整 / 无启动期同步导航');
