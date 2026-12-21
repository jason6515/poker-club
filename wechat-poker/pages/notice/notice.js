// 公告页：小程序查看公告的唯一入口（自动弹 / 手动点「公告」都进这里）
// 不用自定义组件、不用遮罩层 —— 独立页面最稳，图片可看大图、附件可下载预览。
const { request, absUrl } = require('../../utils/request.js');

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

Page({
  data: { loading: true, ok: false, title: '', content: '', images: [], attachments: [] },

  onLoad() {
    this.load();
  },

  async load() {
    try {
      const app = getApp();
      let n = (app && app.globalData && app.globalData.notice) || null;
      if (!n || !n.enabled) {
        try {
          const res = await request('/api/config');
          n = (res && res.notice) || n;
          if (app && app.globalData) app.globalData.notice = n;
        } catch (e) { /* 用缓存 */ }
      }
      const fix = (arr) => (Array.isArray(arr) ? arr : [])
        .map(x => (x && x.url) ? Object.assign({}, x, { url: absUrl(x.url) }) : x)
        .filter(x => x && x.url);
      const images = fix(n && n.images);
      const attachments = fix(n && n.attachments).map(x => Object.assign({}, x, {
        icon: iconOf(x.name, x.mime),
        sizeText: fmtSize(x.size),
      }));
      const hasText = !!(n && n.content && String(n.content).trim());
      const ok = !!(n && n.enabled && (hasText || images.length || attachments.length));
      this.setData({
        loading: false,
        ok,
        title: (n && n.title) || '通知',
        content: (n && n.content) || '',
        images,
        attachments,
      });
    } catch (e) {
      this.setData({ loading: false, ok: false });
    }
  },

  // 点图片看大图
  previewImage(e) {
    const cur = ((e && e.currentTarget && e.currentTarget.dataset) || {}).url || '';
    const urls = (this.data.images || []).map(x => x.url).filter(Boolean);
    if (!urls.length) return;
    wx.previewImage({ current: cur || urls[0], urls, fail: () => wx.showToast({ title: '图片打开失败', icon: 'none' }) });
  },

  // 点附件 → 下载临时文件 → 全屏预览（PDF / Word / Excel / PPT）
  openFile(e) {
    const idx = Number(((e && e.currentTarget && e.currentTarget.dataset) || {}).idx);
    const f = (this.data.attachments || [])[idx];
    if (!f || !f.url) return;
    const m = /\.([a-z0-9]{2,5})$/i.exec(String(f.name || ''));
    const fileType = m ? m[1].toLowerCase() : '';
    wx.showLoading({ title: '正在打开…', mask: true });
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
      fail: () => { wx.hideLoading(); wx.showToast({ title: '下载失败，请检查网络', icon: 'none' }); },
    });
  },

  onKnow() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/events/events' });
  },
});
