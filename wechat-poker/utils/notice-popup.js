/**
 * 公告弹层（共用逻辑）：「进入小程序自动弹」与「我的 → 📢 公告」按钮共用同一套代码。
 * ------------------------------------------------------------------
 * ⚠️ 为什么不用自定义组件 / 独立页面：
 *   - 自定义组件在个别基础库下不渲染 → 用户看到「点了没反应」；
 *   - 独立页面会把当前页遮走、启动期 navigateTo 还常因路由竞态失败 → 「刷新进来不弹」。
 *   这里用 WXML <include> + 页面 data（applySheet 统一开关），任何基础库都稳。
 */
const { absUrl } = require('./request.js');
const ui = require('./ui.js');

// 数据字段名：showNotice 以 show 开头，正好被各页「已有弹层打开则不叠加公告」的 busy 守卫覆盖
const F = {
  show: 'showNotice',
  title: 'noticeTitle',
  content: 'noticeContent',
  images: 'noticeImages',
  files: 'noticeFiles',
  empty: 'noticeEmpty',
};

function hasNotice(n) {
  if (!n || !n.enabled) return false;
  const hasText = !!(n.content && String(n.content).trim());
  const hasImg = Array.isArray(n.images) && n.images.some(x => x && x.url);
  const hasFile = Array.isArray(n.attachments) && n.attachments.some(x => x && x.url);
  return hasText || hasImg || hasFile;
}

// 服务端下发的素材 URL 是相对路径（/api/notice-file/...），小程序 <image>/downloadFile
// 不支持相对路径（会误解析到渲染层自身地址），必须补全为服务器绝对地址。
function absFiles(arr) {
  return (Array.isArray(arr) ? arr : [])
    .map(x => (x && x.url) ? Object.assign({}, x, { url: absUrl(x.url) }) : x)
    .filter(x => x && x.url);
}

// 预加载公告图片：进入小程序即把图片下载进本地缓存。
// 不预加载时 <image> 往往要等弹层真正渲染（甚至用户点开）才去拉取，表现为「公告图片空白，点开才看到」。
// wx.getImageInfo 会把图片落到本地临时缓存，之后 <image> 命中缓存即可秒显。
function preloadImages(n) {
  const list = (n && Array.isArray(n.images)) ? n.images : [];
  list.forEach(x => {
    const url = (x && x.url) ? absUrl(x.url) : '';
    if (!url) return;
    try {
      wx.getImageInfo({ src: url, fail: () => { /* 预加载失败不影响主流程，弹层仍会按需加载 */ } });
    } catch (e) { /* 旧基础库不支持时忽略 */ }
  });
}

function fmtSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(2) + ' MB';
}
function iconOf(name, mime) {
  const s = String(name || '') + ' ' + String(mime || '');
  if (/pdf/i.test(s)) return '📕';
  if (/word|docx?|wps/i.test(s)) return '📘';
  if (/sheet|excel|xlsx?|csv/i.test(s)) return '📗';
  if (/presentation|powerpoint|pptx?/i.test(s)) return '📙';
  if (/image\//i.test(s)) return '🖼';
  if (/zip|rar|7z/i.test(s)) return '🗜';
  return '📎';
}

// 公告正文里的链接识别：把 http(s) / www 开头的地址切成可点击段落。
// WXML 里不能对 <text> 做富文本渲染，这里拆成 segments（text / link），链接行可点。
function parseSegments(content) {
  const s = String(content == null ? '' : content);
  const segs = [];
  const re = /(https?:\/\/[^\s，。；、！？"'<>）)]+|www\.[^\s，。；、！？"'<>）)]+)/gi;
  let last = 0, m, i = 0;
  while ((m = re.exec(s))) {
    if (m.index > last) segs.push({ idx: i++, type: 'text', text: s.slice(last, m.index) });
    const raw = m[0];
    segs.push({ idx: i++, type: 'link', text: raw, url: /^https?:\/\//i.test(raw) ? raw : 'https://' + raw });
    last = m.index + raw.length;
  }
  if (last < s.length) segs.push({ idx: i++, type: 'text', text: s.slice(last) });
  return segs;
}

// 点击正文链接：优先在小程序内 web-view 打开；域名未配置「业务域名」时退回复制链接
function openLink(page, e) {
  const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
  const url = String(ds.url || '').trim();
  if (!url) return;
  wx.showActionSheet({
    itemList: ['打开链接', '复制链接'],
    success: (res) => {
      if (res.tapIndex === 0) {
        wx.navigateTo({
          url: '/pages/notice/webview?url=' + encodeURIComponent(url),
          fail: () => {
            wx.setClipboardData({ data: url, success: () => wx.showToast({ title: '链接已复制，请在浏览器打开', icon: 'none' }) });
          },
        });
      } else {
        wx.setClipboardData({ data: url, success: () => wx.showToast({ title: '链接已复制', icon: 'none' }) });
      }
    },
  });
}

/**
 * 打开公告弹层。
 * @param page   页面实例（this）
 * @param opts   { manual:true } 手动点按钮：没有公告也显示空态，保证「点了有反馈」
 *               自动弹（默认）：没有公告就静默不弹
 * @returns 是否真的弹出了
 */
function show(page, opts) {
  if (!page || typeof page.setData !== 'function') return false;
  const manual = !!(opts && opts.manual);
  const app = getApp();
  const n = (app && app.globalData && app.globalData.notice) || null;
  if (!manual && !hasNotice(n)) return false;
  preloadImages(n); // 打开前先预热图片缓存，避免图片区空白

  const empty = !hasNotice(n);
  const patch = {
    [F.show]: true,
    [F.empty]: empty,
    [F.title]: (n && n.title) || '通知',
    [F.content]: (n && n.content) || '',
    // 正文拆段：链接段可点击跳转（见 openLink）
    noticeSegments: empty ? [] : parseSegments((n && n.content) || ''),
    [F.images]: empty ? [] : absFiles(n && n.images),
    [F.files]: empty ? [] : absFiles(n && n.attachments).map(x => Object.assign({}, x, {
      icon: iconOf(x.name, x.mime),
      sizeText: fmtSize(x.size),
    })),
  };
  // 走 applySheet：同步隐藏自定义 tabBar，避免公告弹层被 tabBar 压住
  if (ui && typeof ui.applySheet === 'function') ui.applySheet(page, F.show, true, patch);
  else page.setData(patch);
  return true;
}

function hide(page) {
  if (!page || typeof page.setData !== 'function') return;
  if (ui && typeof ui.applySheet === 'function') ui.applySheet(page, F.show, false);
  else page.setData({ [F.show]: false });
}

// 点图片看大图
function previewImage(page, e) {
  const cur = ((e && e.currentTarget && e.currentTarget.dataset) || {}).url || '';
  const urls = ((page && page.data && page.data[F.images]) || []).map(x => x.url).filter(Boolean);
  if (!urls.length) return;
  wx.previewImage({
    current: cur || urls[0],
    urls,
    fail: () => wx.showToast({ title: '图片打开失败', icon: 'none' }),
  });
}

// 点附件 → 下载临时文件 → 全屏预览（PDF / Word / Excel / PPT）
function openFile(page, e) {
  const idx = Number(((e && e.currentTarget && e.currentTarget.dataset) || {}).idx);
  const f = ((page && page.data && page.data[F.files]) || [])[idx];
  if (!f || !f.url) return;
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(f.name || ''));
  const fileType = m ? m[1].toLowerCase() : '';
  wx.showLoading({ title: '正在打开预览…', mask: true });
  wx.downloadFile({
    url: f.url,
    success: (res) => {
      wx.hideLoading();
      if (res.statusCode !== 200) { wx.showToast({ title: '打开失败（' + res.statusCode + '）', icon: 'none' }); return; }
      wx.openDocument({
        filePath: res.tempFilePath,
        fileType: fileType || undefined,
        showMenu: true,
        fail: () => wx.showToast({ title: '该格式暂不支持在手机上预览', icon: 'none' }),
      });
    },
    fail: () => { wx.hideLoading(); wx.showToast({ title: '打开失败，请检查网络', icon: 'none' }); },
  });
}

module.exports = { show, hide, previewImage, openFile, openLink, parseSegments, hasNotice, preloadImages, FIELDS: F };
