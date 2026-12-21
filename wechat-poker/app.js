const session = require('./utils/session.js');
const config = require('./config.js');

App({
  globalData: {
    user: null,
    config: config,
    clubName: '',
    logo: '',              // 自定义 Logo（dataURL 或 emoji/短文本）
    showcaseEnabled: false, // 选手风采栏目开关（后台配置）
    notice: null,          // 全站通知（公告）{ enabled, title, content, updatedAt }
    noticeShown: false,    // 本次启动是否已弹过（每次打开小程序最多弹一次）
    userActed: false,      // 用户是否已主动操作（打开弹层等）→ 公告让位，绝不插队
    launchAt: 0,           // 启动时间戳（自动公告只在启动窗口内弹）
    // 令牌失效被踢回登录页：置位后登录页不得再自动跳赛事页，
    // 否则会形成「登录 → 赛事 →(401) 登录」来回跳转，页面卡死、点击全无响应。
    sessionExpired: false,
    autoJumpTried: false,  // 本次启动是否已尝试过「自动跳过登录页」（每次启动最多一次）
  },

  onLaunch() {
    console.log('[ClubApp] app onLaunch（逻辑层已运行）');
    // 启动流程整体兜底：onLaunch 一旦抛错会让整个 appLaunch 失败，
    // 表现为「页面画出来了但点哪儿都没反应」，所以这里绝不允许异常外泄。
    try {
      this.globalData.launchAt = Date.now();
      // 恢复本地会话（选手 token）
      this.globalData.user = session.getUser();
      // 拉取服务器配置（俱乐部名称 + 全站通知）；保存 promise 供弹窗逻辑等待
      const { request } = require('./utils/request.js');
      this._configReady = request('/api/config').then((res) => {
        if (res && res.clubName) this.globalData.clubName = res.clubName;
        this.globalData.logo = (res && res.logo) || '';
        this.globalData.showcaseEnabled = !!(res && res.showcaseEnabled);
        const n = (res && res.notice) || null;
        this.globalData.notice = n;
        // 公告图片预加载：启动即下载进本地缓存，避免「图片空白、点开才看到」
        if (n) { try { require('./utils/notice-popup.js').preloadImages(n); } catch (e) { /* ignore */ } }
      }).catch(() => { this.globalData.notice = null; });
    } catch (e) {
      console.error('[ClubApp] onLaunch 初始化异常（已兜底，不影响启动）:', e);
      this._configReady = Promise.resolve();
    }
  },

  // 用户打开小程序时弹一次通知（开关关闭不弹）。返回通知对象或 null。
  // ⚠️ 铁律：自动公告**只在刚进入小程序的头几秒**弹一次；之后任何操作（进入设置 / 点更换邮箱 / 切 tab）都不再弹。
  //    需要查看公告时，用「我的 → 公告」按钮手动打开。这样彻底杜绝「点更换邮箱却弹公告」。
  // ⚠️ 展示方式：直接在当前页弹**共用公告弹层**（pages/notice/notice-popup.wxml + utils/notice-popup.js）。
  //    不用 navigateTo 跳独立页：启动期路由常因 appLaunch 竞态失败，表现为「刷新进来公告不弹」。
  async maybeShowNotice() {
    if (this.globalData.noticeShown) return null;
    // ⚠️ 窗口判断必须在等配置**之前**做：网络慢时 await 可能耗时好几秒，
    //    若等完再判断 8s 窗口，就会「明明刚进小程序却没弹窗」。
    // 启动窗口之外（用户已经进站很久了）→ 直接消费掉，本次启动不再自动弹
    const launchedAt = Number(this.globalData.launchAt) || 0;
    if (launchedAt && Date.now() - launchedAt > 8000) { this.globalData.noticeShown = true; return null; }
    // 用户已经开始操作（打开设置 / 邮箱等弹层）→ 本次启动直接放弃，公告绝不插队
    if (this.globalData.userActed) { this.globalData.noticeShown = true; return null; }
    this.globalData.noticeShown = true; // 本次启动只处理一次
    if (this._configReady) { try { await this._configReady; } catch (e) { /* ignore */ } }
    const n = this.globalData.notice;
    if (!n || !n.enabled) return null;                 // 未开启通知 → 不弹
    if (!session.getUserToken()) return null;          // 仅注册用户（已登录）弹窗
    const { hasNotice } = require('./utils/notice-popup.js');
    if (!hasNotice(n)) return null;                    // 空通知不弹（内容/图片/附件都没有）

    // 当前页就是 tab 页 → 直接弹共用公告弹层（与「我的 → 📢 公告」完全同一套）
    const tryPopup = (left) => {
      const ps = (typeof getCurrentPages === 'function') ? getCurrentPages() : [];
      const cur = ps[ps.length - 1];
      if (cur && typeof cur.showNoticePopup === 'function') {
        cur.showNoticePopup({ manual: false });
        return;
      }
      // 启动期路由竞态：onShow 触发时栈顶可能还是登录页（紧接着才 switchTab 到 tab 页）→ 稍等再试
      if (left > 0 && Date.now() - launchedAt <= 8000) { setTimeout(() => tryPopup(left - 1), 300); return; }
      // 实在拿不到 tab 页（极少见）→ 退回独立公告页；已超出启动窗口则本次放弃
      if (Date.now() - launchedAt > 8000) { this.globalData.noticeShown = true; return; }
      wx.navigateTo({
        url: '/pages/notice/notice',
        success: () => { this.globalData.noticeShown = true; },
        fail: () => { this.globalData.noticeShown = false; }, // 仍失败则放开标记，窗口内下次 onShow 再试
      });
    };
    tryPopup(2);
    return null;
  },

  // 供页面调用：设置/刷新全局用户
  setUser(user) {
    this.globalData.user = user;
    session.setUser(user);
  },
});
