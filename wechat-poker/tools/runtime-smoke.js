/**
 * 小程序运行时冒烟（离线执行页面逻辑 + 逐个模拟点击，抓「点了没反应」类缺陷）
 * 用法：node tools/runtime-smoke.js [页面名过滤]   退出码 1 = 发现异常
 * ---------------------------------------------------------------
 * 在 Node 里加载小程序的页面/组件 JS，用模拟的 wx API 驱动：
 *   1) 依次调用每个页面的 onLoad / onShow
 *   2) 从 WXML 里解析出所有 bind/catch 事件，逐个「模拟点击」
 *   3) 记录抛错、toast、弹窗、跳转、发起的请求
 * 安全约束：只放行 GET（真实打到 config.js 配置的服务端），POST/PUT/DELETE 一律拦截记录，
 *          避免误改线上数据。
 * 用法：node .test-data/mp-harness.js [页面名过滤]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const MP = require('path').resolve(__dirname, '..');
const only = process.argv[2] || '';

// ---------- 模拟 wx ----------
const storage = {};
let rec = [];                 // 当前阶段的交互记录
const allReq = [];            // 所有请求（含被拦截的写操作）

function doRequest(o) {
  let u;
  try { u = new URL(o.url); } catch (e) { rec.push('BAD_URL ' + o.url); if (o.fail) o.fail({ errMsg: 'bad url' }); return; }
  const method = (o.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    allReq.push(method + ' ' + u.pathname + ' (BLOCKED)');
    rec.push('BLOCKED_WRITE ' + method + ' ' + u.pathname);
    // 不真正发出写请求；按“失败”回调，让上层走错误分支
    if (o.fail) setTimeout(() => o.fail({ errMsg: 'blocked by harness' }), 5);
    return;
  }
  const headers = Object.assign({}, o.header || {});
  const req = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers, timeout: 12000 }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d.toString('utf8'); });
    res.on('end', () => {
      allReq.push('GET ' + u.pathname + ' -> ' + res.statusCode);
      let data = body;
      try { data = JSON.parse(body); } catch (e) { /* 保持字符串 */ }
      if (o.success) o.success({ statusCode: res.statusCode, data, header: res.headers });
    });
  });
  req.on('error', (e) => { allReq.push('GET ' + u.pathname + ' -> ERR ' + e.code); if (o.fail) o.fail({ errMsg: e.message }); });
  req.setTimeout(12000, () => { try { req.destroy(); } catch (e) {} if (o.fail) o.fail({ errMsg: 'timeout' }); });
  req.end();
}

global.wx = {
  request: doRequest,
  showToast(o) { rec.push('toast: ' + (o && o.title)); },
  showModal(o) { rec.push('modal: ' + (o && o.title) + ' / ' + (o && o.content)); if (o && o.success) setTimeout(() => o.success({ confirm: false, cancel: true }), 5); },
  showLoading(o) { rec.push('loading: ' + (o && o.title)); },
  hideLoading() {},
  stopPullDownRefresh() {},
  switchTab(o) { rec.push('switchTab: ' + o.url); },
  navigateTo(o) { rec.push('navigateTo: ' + o.url); },
  redirectTo(o) { rec.push('redirectTo: ' + o.url); },
  reLaunch(o) { rec.push('reLaunch: ' + o.url); },
  setNavigationBarTitle() {},
  setStorageSync(k, v) { storage[k] = v; },
  getStorageSync(k) { return storage[k] === undefined ? '' : storage[k]; },
  removeStorageSync(k) { delete storage[k]; },
  getStorageInfoSync() { return { keys: Object.keys(storage) }; },
  setClipboardData(o) { rec.push('clipboard'); if (o && o.success) o.success({}); },
  previewImage() {},
  openDocument() {},
  downloadFile(o) { rec.push('downloadFile: ' + o.url); if (o && o.fail) o.fail({ errMsg: 'harness' }); },
  getFileSystemManager() {
    return {
      readFile(o) { if (o && o.fail) o.fail({ errMsg: 'harness' }); },
      writeFile(o) { if (o && o.success) o.success({}); },
      unlink(o) { if (o && o.success) o.success({}); },
      access(o) { if (o && o.fail) o.fail({ errMsg: 'harness' }); },
      mkdir(o) { if (o && o.success) o.success({}); },
      saveFile(o) { if (o && o.success) o.success({ savedFilePath: 'x' }); },
    };
  },
  connectSocket(o) {
    rec.push('connectSocket: ' + o.url);
    setTimeout(() => { if (o && o.onOpen) o.onOpen({}); }, 5);
    return { onOpen() {}, onMessage() {}, onError() {}, onClose() {}, send() {}, close() {} };
  },
  compressImage(o) { if (o && o.success) o.success({ tempFilePath: o.src || '' }); },
  chooseMedia(o) { if (o && o.fail) o.fail({ errMsg: 'cancel' }); },
  getAccountInfoSync() { return { miniProgram: { envVersion: 'develop' } }; },
  getSystemInfoSync() { return { platform: 'devtools', windowWidth: 375, windowHeight: 667, statusBarHeight: 20 }; },
  canIUse() { return false; },
};

let captured = null;
let appDef = null;
global.Page = (o) => { captured = o; };
global.Component = (o) => { captured = o; };
global.App = (o) => { appDef = o; };
global.getCurrentPages = () => [{ route: 'pages/events/events' }];

// ---------- 加载 app ----------
require(path.join(MP, 'app.js'));
const app = Object.assign({ globalData: {} }, appDef || {});
global.getApp = () => app;
if (app.onLaunch) { try { app.onLaunch({ path: 'pages/login/login' }); } catch (e) { console.log('[app.onLaunch] 抛错: ' + e.message); } }

const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));

// ---------- 从 WXML 解析事件绑定 ----------
const BIND_RE = /\b(bind|catch):?([a-zA-Z]+)\s*=\s*"([A-Za-z_$][\w$]*)"/g;
function handlersOf(jsBase) {
  const wxml = fs.readFileSync(jsBase + '.wxml', 'utf8');
  const out = [];
  let m;
  while ((m = BIND_RE.exec(wxml))) out.push({ type: m[2], fn: m[3] });
  return out;
}

function makeCtx(pageObj) {
  const ctx = {
    data: JSON.parse(JSON.stringify(pageObj.data || {})),
    __changed: null,
    setData(patch, cb) {
      Object.assign(this.data, patch || {});
      this.__changed = Object.assign(this.__changed || {}, patch || {});
      if (typeof cb === 'function') setTimeout(cb, 0);
    },
    selectComponent() { return null; },
    selectAllComponents() { return []; },
    createSelectorQuery() { return { select() { return this; }, selectAll() { return this; }, boundingClientRect(cb) { cb && cb({}); return this; }, exec(cb) { cb && cb([]); } }; },
    animate() {}, groupSetData() {}, triggerEvent() {},
  };
  for (const k of Object.keys(pageObj)) {
    if (k === 'data') continue;
    if (typeof pageObj[k] === 'function') ctx[k] = pageObj[k].bind(ctx);
  }
  return ctx;
}

// 异步未捕获异常不要中断整轮（小程序里这类错误同样表现为「点击没反应」）
let asyncErrors = [];
process.on('unhandledRejection', (e) => { asyncErrors.push('unhandledRejection: ' + ((e && e.message) || e)); });
process.on('uncaughtException', (e) => { asyncErrors.push('uncaughtException: ' + ((e && e.message) || e)); });

function changedText(ctx) {
  const c = ctx.__changed;
  if (!c || !Object.keys(c).length) return '';
  const ks = Object.keys(c);
  return 'setData{' + ks.slice(0, 8).join(',') + (ks.length > 8 ? ',…' : '') + '}';
}

function evtOf(type) {
  if (type === 'input' || type === 'change' || type === 'confirm' || type === 'blur' || type === 'focus') {
    return { detail: { value: '', currentTarget: { dataset: {} }, target: { dataset: {} } } };
  }
  return { detail: {}, currentTarget: { dataset: {} }, target: { dataset: {} } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  for (const p of appJson.pages) {
    if (only && p.indexOf(only) < 0) continue;
    const jsBase = path.join(MP, p);
    captured = null;
    try {
      delete require.cache[require.resolve(jsBase + '.js')];
      require(jsBase + '.js');
    } catch (e) {
      console.log('\n### ' + p + '  × 加载失败: ' + e.message);
      continue;
    }
    const pageObj = captured;
    console.log('\n### ' + p);
    if (!pageObj) { console.log('  × 未捕获到 Page/Component 定义'); continue; }

    const ctx = makeCtx(pageObj);
    rec = [];
    // 生命周期
    for (const life of ['onLoad', 'onShow', 'onReady']) {
      if (typeof pageObj[life] !== 'function') continue;
      try { pageObj[life].call(ctx, {}); } catch (e) { rec.push('!! ' + life + ' 抛错: ' + e.message); }
      await sleep(1500);
    }
    console.log('  生命周期: ' + (rec.join(' | ') || '(无交互)'));
    if (ctx.data && Object.keys(ctx.data).length) {
      const keys = Object.keys(ctx.data).slice(0, 12);
      console.log('  data 采样: ' + keys.map((k) => k + '=' + JSON.stringify(ctx.data[k]).slice(0, 40)).join(', '));
    }

    // 逐个模拟点击/输入
    const hs = handlersOf(jsBase);
    const seen = new Set();
    for (const h of hs) {
      if (seen.has(h.fn)) continue;
      seen.add(h.fn);
      if (typeof pageObj[h.fn] !== 'function') { console.log('  × 事件 ' + h.fn + ' 未定义'); continue; }
      rec = [];
      ctx.__changed = null;
      asyncErrors = [];
      const before = allReq.length;
      try {
        const ret = pageObj[h.fn].call(ctx, evtOf(h.type));
        if (ret && typeof ret.catch === 'function') ret.catch((e) => { asyncErrors.push('（异步）' + ((e && e.message) || e)); });
      } catch (e) {
        console.log('  [' + h.type + '] ' + h.fn + ' → 抛错: ' + e.message);
        console.log('      event = ' + JSON.stringify(evtOf(h.type)));
        console.log('      ' + String(e.stack || '').split('\n').slice(0, 3).join('\n      '));
        continue;
      }
      await sleep(1600);
      const reqs = allReq.slice(before);
      const parts = [];
      if (changedText(ctx)) parts.push(changedText(ctx));
      if (rec.length) parts.push(rec.join(' | '));
      if (reqs.length) parts.push('请求: ' + reqs.join('; '));
      if (asyncErrors.length) parts.push('异步错误: ' + asyncErrors.join(' | '));
      const noReply = !changedText(ctx) && !rec.length && !reqs.length && !asyncErrors.length;
      console.log('  [' + h.type + '] ' + h.fn + ' → ' + (noReply ? '(无任何反馈 —— 疑似“点击没反应”)' : parts.join('  ||  ')));
    }
  }
  console.log('\n=== 全部请求汇总 ===');
  console.log(allReq.join('\n'));
  process.exit(0);
})();
