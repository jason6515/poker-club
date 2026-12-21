/**
 * WXML 条件渲染结构校验：wx:elif / wx:else 必须紧跟在同层兄弟 wx:if / wx:elif 之后。
 * 错位时微信编译器会报错（"wx:else must be used with wx:if"），整页不渲染 →
 * 表现就是「页面点不动、完全没反应」。
 *
 * 用法：node tools/verify-wxml-cond.js   退出码 1 = 有问题
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VOID = ['input', 'image', 'icon', 'progress', 'br', 'hr', 'wxs', 'import', 'include', 'slot'];
const TAG_RE = /<(\/?)([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;

const problems = [];
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const fp = path.join(d, f);
    const st = fs.statSync(fp);
    if (st.isDirectory()) walk(fp);
    else if (f.endsWith('.wxml')) files.push(fp);
  }
})(ROOT);

for (const fp of files) {
  const src = fs.readFileSync(fp, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const rel = path.relative(ROOT, fp);
  const stack = [];                 // 打开中的标签 {tag, kind}
  const lastClosedKind = {};        // 每层「上一个收尾的兄弟节点」是哪种条件分支

  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(src))) {
    const closing = m[1] === '/';
    const tag = m[2];
    const attrs = m[3];
    const selfClose = m[4] === '/' || VOID.includes(tag);
    const line = src.slice(0, m.index).split('\n').length;

    if (closing) {
      const top = stack.pop();
      const depth = stack.length;              // 该元素所在层
      if (top) lastClosedKind[depth] = top.kind;
      continue;
    }

    const isIf = /\bwx:if\s*=/.test(attrs);
    const isElif = /\bwx:elif\s*=/.test(attrs);
    const isElse = /\bwx:else\b/.test(attrs);
    const depth = stack.length;
    const kind = isIf ? 'if' : isElif ? 'elif' : isElse ? 'else' : 'other';

    if (isElif && !(lastClosedKind[depth] === 'if' || lastClosedKind[depth] === 'elif')) {
      problems.push('wx:elif 前没有紧邻的 wx:if：' + rel + ' 第 ' + line + ' 行 <' + tag + '>');
    }
    if (isElse && !(lastClosedKind[depth] === 'if' || lastClosedKind[depth] === 'elif' || lastClosedKind[depth] === 'else')) {
      problems.push('wx:else 前没有紧邻的 wx:if/wx:elif：' + rel + ' 第 ' + line + ' 行 <' + tag + '>');
    }

    if (selfClose) {
      lastClosedKind[depth] = kind;
    } else {
      stack.push({ tag, kind });
    }
  }
}

if (problems.length) {
  console.log('× WXML 条件渲染问题 ' + problems.length + ' 处：');
  problems.forEach((p) => console.log('  - ' + p));
  process.exit(1);
}
console.log('✓ WXML 条件渲染结构正常（wx:if / wx:elif / wx:else 邻接）—— 共检查 ' + files.length + ' 个文件');
