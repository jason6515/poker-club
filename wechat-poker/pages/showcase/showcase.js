// 选手风采（tab 页 · 后台开关控制展示）：照片 / 标签 / 名称 / 口号 / 荣誉
// 与 web 端 renderShowcase 同源（/api/showcase），样式对齐 Aurora Tech。
const { request, absUrl } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const { restoreTabBar } = require('../../utils/ui.js');
const noticePopup = require('../../utils/notice-popup.js');

const app = getApp();

Page({
  data: {
    // 公告弹层（共用实现见 utils/notice-popup.js；进入自动弹与「📢 公告」按钮同一套）
    showNotice: false, noticeEmpty: false,
    noticeTitle: '', noticeContent: '', noticeImages: [], noticeFiles: [],
    loading: true,
    enabled: false,
    items: [],
    honorCount: 0,
    tagCount: 0,
    logo: '', logoIsImg: false, clubName: '',
  },

  onLoad() {
    const g = (app && app.globalData) || {};
    const logo = g.logo || '';
    this.setData({ logo, logoIsImg: /^data:image\//.test(logo), clubName: g.clubName || '' });
  },

  onShow() {
    // 相册/相机返回也会触发 onShow，弹层还开着时不能把 tabBar 显示回来
    restoreTabBar(this, 3);
    if (!session.getUserToken()) { wx.reLaunch({ url: '/pages/login/login' }); return; }
    this._popNotice(); // 注册用户打开小程序：通知弹窗（开关关闭则不弹）
    this.load();
  },

  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },

  // 通知（公告）：自动弹由 app.maybeShowNotice() 统一处理（共用公告弹层）
  _popNotice() {
    const d = this.data || {};
    const busy = Object.keys(d).some(k => k.indexOf('show') === 0 && d[k] === true);
    if (busy) return; // 已有弹层打开：不叠加公告
    try { getApp().maybeShowNotice().catch(() => {}); } catch (e) { /* ignore */ }
  },

  // 「📢 公告」按钮（WXML bindtap 会把事件对象传进来，故单独成方法）：manual=true，无公告也弹空态保证「点了有反应」
  // 与进入小程序的自动弹共用同一套公告弹层；showNoticePopup 为程序化入口，静默不弹空态
  openNotice() { noticePopup.show(this, { manual: true }); },
  // 程序化入口（app 进入时自动弹）：opts.manual=false 时静默，没有公告不弹
  showNoticePopup(opts) { noticePopup.show(this, opts || { manual: true }); },
  closeNotice() { noticePopup.hide(this); },
  previewNoticeImage(e) { noticePopup.previewImage(this, e); },
  openNoticeFile(e) { noticePopup.openFile(this, e); },
  openNoticeLink(e) { noticePopup.openLink(this, e); },
  noop() {},

  async load() {
    try {
      const res = await request('/api/showcase');
      const items = (Array.isArray(res.items) ? res.items : []).map((it, i) => {
        const photoRaw = it.photo || '';
        // 照片可能是 dataURL（旧数据）、站内素材 /api/... 或外链；站内相对地址需补全为绝对地址（小程序 image 不支持相对路径）
        const photoIsImg = /^(data:image\/|https?:\/\/|\/api\/)/i.test(photoRaw);
        const photo = photoIsImg && photoRaw.charAt(0) === '/' ? absUrl(photoRaw) : photoRaw;
        // 视频为站内素材直链（/api/notice-file/...?apikey=）或外链；同样补全为绝对地址，否则 <video> 无法播放
        const videoRaw = it.video || '';
        const hasVideo = /^(https?:\/\/|\/api\/)/i.test(videoRaw);
        const video = hasVideo && videoRaw.charAt(0) === '/' ? absUrl(videoRaw) : videoRaw;
        return {
          id: it.id || it.name,
          name: it.name || '',
          photo, photoIsImg,
          video, hasVideo,
          // 播放样式 / 展示方式（后台可配）；未配置时默认「点击播放」，与 web 端一致
          videoMode: it.videoMode === 'auto' ? 'auto' : 'click',
          videoLoop: !!it.videoLoop,
          videoMuted: !!it.videoMuted,
          tags: Array.isArray(it.tags) ? it.tags : [],
          slogan: it.slogan || '',
          achievements: Array.isArray(it.achievements) ? it.achievements : [],
          displayRank: String(i + 1).padStart(2, '0'), // 平铺序号（全部等权卡片）
        };
      });
      // 统计卡：选手数 / 荣誉数 / 标签数（标签去重）
      let honorCount = 0;
      const tagSet = {};
      items.forEach(it => {
        honorCount += it.achievements.length;
        it.tags.forEach(t => { tagSet[t] = 1; });
      });
      const logo = (app && app.globalData && app.globalData.logo) || this.data.logo || '';
      this.setData({
        loading: false,
        enabled: !!res.enabled,
        items,
        honorCount,
        tagCount: Object.keys(tagSet).length,
        logo,
        logoIsImg: /^data:image\//.test(logo),
      });
    } catch (e) {
      this._stopRotate();
      this.setData({ loading: false, enabled: false, items: [], honorCount: 0, tagCount: 0 });
    }
  },

  // 平铺模式：不再轮播焦点选手（保留空实现，兼容可能的历史调用）
  _startRotate() {},
  _stopRotate() {
    if (this._rotTimer) { clearInterval(this._rotTimer); this._rotTimer = null; }
  },
  onHide() { this._stopRotate(); },
  onUnload() { this._stopRotate(); },

  // 点击视频右下角「全屏」按钮：进入全屏播放（原生控件仍可播放 / 随时退出全屏）
  enterFs(e) {
    const vid = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.vid) || '';
    if (!vid) return;
    const ctx = wx.createVideoContext(vid, this);
    if (ctx && typeof ctx.requestFullScreen === 'function') {
      ctx.requestFullScreen({});
    } else {
      wx.showToast({ title: '当前微信版本不支持全屏', icon: 'none' });
    }
  },
  // 点击媒体：有视频 → 全屏预览播放（wx.previewMedia）；否则 → 图片相册预览
  previewMedia(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const video = ds.video || '';
    if (video && /^(https?:\/\/|\/api\/)/.test(video)) {
      const url = video.charAt(0) === '/' ? absUrl(video) : video;
      const sources = [{ url, type: 'video' }];
      if (ds.photo && /^https?:\/\//.test(ds.photo)) sources[0].poster = ds.photo;
      if (typeof wx.previewMedia === 'function') {
        wx.previewMedia({ sources, fail: () => wx.showToast({ title: '视频打开失败', icon: 'none' }) });
      } else {
        wx.showToast({ title: '当前微信版本不支持视频预览，请升级微信', icon: 'none' });
      }
      return;
    }
    this.previewPhoto(e);
  },
  // 点照片看大图
  previewPhoto(e) {
    const urls = (this.data.items || []).map(x => x.photo).filter(x => x && /^(data:image\/|https?:\/\/)/.test(x));
    if (!urls.length) return;
    const cur = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.photo) || urls[0];
    wx.previewImage({ current: cur, urls, fail: () => wx.showToast({ title: '图片打开失败', icon: 'none' }) });
  },
});
