/**
 * 公告外链页：正文里的 http(s) 链接点击后在此打开（web-view）。
 * 若域名未在微信后台配置「业务域名」，web-view 会提示无法打开 —— 此时回退「复制链接」
 * （见 utils/notice-popup.js 的 openLink 动作面板）。
 */
Page({
  data: { url: '' },
  onLoad(query) {
    const url = decodeURIComponent(String((query && query.url) || '').trim());
    if (!/^https?:\/\//i.test(url)) {
      wx.showModal({ title: '提示', content: '链接无效', showCancel: false, complete: () => wx.navigateBack() });
      return;
    }
    this.setData({ url });
    wx.setNavigationBarTitle({ title: '打开链接' });
  },
});
