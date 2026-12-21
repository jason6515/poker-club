const { request, userRequest, toastError } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const sync = require('../../utils/sync.js');
const util = require('../../utils/util.js');
const { applySheet, restoreTabBar } = require('../../utils/ui.js');
const noticePopup = require('../../utils/notice-popup.js');
const { txLabel } = require('../../utils/txlabels.js');

const app = getApp();

const SUB_FREQ_LABELS = { none: '不订阅', weekly: '每周', monthly: '每月' };

// 当前门店记忆键（与 web 端 localStorage 的门店记忆键同语义，保证两端行为一致）
const STORE_KEY = 'club_player_store';

// 门店展示名：主店名称本身通常已带「（总店）」后缀（建店时自动拼接），若再叠加一个「总店」标
// 就会出现「三角咀算力实验室（总店）（总店）」这种重复；这里剥掉末尾的「（总店）」，由独立的
// 「总店」小块承担该信息（顺带缩短名称，长店名不再被挤压/换行）。与 web 端同规则。
function storeDisplayName(name) {
  const s = String(name || '').trim();
  const stripped = s.replace(/[（(]\s*[总主]店\s*[)）]\s*$/, '').trim();
  return stripped || s;
}

let unsubs = [];

Page({
  data: {
    user: null,
    matches: [],
    txs: [],
    invitations: [],
    inviteUnused: 0,
    inviteTotal: 0,
    txCollapsed: true,
    invCollapsed: true,
    registeredText: '', regDateText: '',
    loading: true,
    build: '-',
    // 公告弹层（共用实现见 utils/notice-popup.js；自动弹与「📢 公告」按钮同一套）
    showNotice: false, noticeEmpty: false,
    noticeTitle: '', noticeContent: '', noticeImages: [], noticeFiles: [],
    // 兑换
    showExchange: false, exchangeCount: 1, ticketPrice: 100,
    // 多门店：门店列表（充值选择）与用户门店隔离资产（展示 / 兑换选择）
    stores: [], storeAssets: [], scoreTiles: [], seasonLabel: '本赛季',
    // 当前门店：门店资产区默认**只展示当前门店一行**，点「切换门店(N)」弹层展开全部（门店再多也不撑页面）
    currentStoreId: '', currentStore: null, multiStore: false, showStorePicker: false,
    rechargeStoreIndex: 0, exchangeStoreIndex: 0, exchangeBalance: 0,
    // 改密
    showPwd: false, oldPassword: '', newPassword: '',
    // 绑定 / 更换邮箱（已绑定走两步：1 验证当前邮箱身份 → 2 验证新邮箱归属）
    showEmail: false, emailStep: 1, emailInput: '', emailCode: '', emailCooldown: 0,
    emailNewInput: '', emailNewCode: '', emailCooldown2: 0, emailTicket: '',
    // 绑定 / 更换手机号（同样两步；身份验证可用当前手机号或已绑定邮箱）
    showRecharge: false,
    rechargeOn: false, rechargeAmount: '', rechargeChannel: 'wechat', rechargeSaving: false, rechargeOrders: [],
    showPhone: false, phoneStep: 1, phoneInput: '', phoneCode: '', phoneCooldown: 0,
    phoneNewInput: '', phoneNewCode: '', phoneCooldown2: 0, phoneTicket: '', phoneVia: 'phone',
    // 账号名一次性修改
    showRename: false, renameInput: '', renameSaving: false,
    // 段位说明
    // 段位说明（「我的」页固定看积分榜口径）
    showTier: false, tiers: [], tierTitle: '', tierIntro: '', tierTiersAreRanking: false,
    // 账户设置（邮箱 / 手机号 / 邮箱通知 / 修改密码 / 退出登录 的统一入口）
    showSettings: false,
    // 邮箱通知
    showNotify: false, notifyForm: { balanceConsume: false, subscribeFreq: 'none' },
    subFreqLabels: SUB_FREQ_LABELS,
    subFreqIndex: 0,
    // 资料编辑
    showProfile: false, profileForm: { nickname: '', avatar: '' }, profileSaving: false,
  },

  onLoad() {
    // 同赛事页：比赛进行中服务端约每秒广播 data_updated，必须限流（见 utils/util.makeReloader）
    this._reloadMatches = util.makeReloader(() => { if (this._visible) this.loadMatches(); }, 4000);
    unsubs.push(sync.on('account_updated', () => this.load()));
    unsubs.push(sync.on('data_updated', () => this._reloadMatches()));
    unsubs.push(sync.on('state_snapshot', () => this._reloadMatches()));
  },
  onHide() { this._visible = false; },
  onUnload() {
    unsubs.forEach(fn => fn && fn()); unsubs = [];
    ['_cd_emailCooldown', '_cd_emailCooldown2', '_cd_phoneCooldown', '_cd_phoneCooldown2'].forEach(k => { if (this[k]) { clearInterval(this[k]); this[k] = null; } });
  },

  onShow() {
    this._visible = true;
    // 相册/相机返回也会触发 onShow，弹层还开着时不能把 tabBar 显示回来
    restoreTabBar(this, 4);
    if (!session.getUserToken()) { wx.reLaunch({ url: '/pages/login/login' }); return; }
    this._popNotice(); // 注册用户打开小程序：通知弹窗（开关关闭则不弹）
    this.load();
  },

  // 通知（公告）：自动弹由 app.maybeShowNotice() 统一处理（共用弹层，不与本页弹层叠加）
  _popNotice() {
    const d = this.data || {};
    const busy = Object.keys(d).some(k => k.indexOf('show') === 0 && d[k] === true);
    if (busy) return; // 已有弹层打开：不叠加公告
    try { getApp().maybeShowNotice().catch(() => {}); } catch (e) { /* ignore */ }
  },

  // 「我的」页右上角「📢 公告」/ 进入小程序自动弹：都走共用公告弹层
  // （manual=true：没有公告也弹空态，保证按钮「点了有反应」）
  // 「📢 公告」按钮：固定 manual —— 没有公告也弹空态，保证「点了有反应」
  // （WXML bindtap 会把事件对象传进来，所以按钮入口单独一个方法，不能与程序化入口混用）
  openNotice() { noticePopup.show(this, { manual: true }); },
  // 程序化入口（app 进入时自动弹）：opts.manual=false 时静默，没有公告不弹
  showNoticePopup(opts) { noticePopup.show(this, opts || { manual: true }); },
  closeNotice() { noticePopup.hide(this); },
  previewNoticeImage(e) { noticePopup.previewImage(this, e); },
  openNoticeFile(e) { noticePopup.openFile(this, e); },
  openNoticeLink(e) { noticePopup.openLink(this, e); },

  // 弹层开关统一入口：同步隐藏/恢复自定义 tabBar，避免弹层底部按钮被 tabBar 遮挡
  sheet(name, on, extra) { applySheet(this, name, on, extra); },

  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },

  async load() {
    try {
      try {
        const cfg = await userRequest('/api/config', { method: 'GET' });
        this.setData({
          rechargeOn: !!cfg.recharge,
          stores: Array.isArray(cfg.stores) ? cfg.stores : [],
          build: String(cfg.build || '').slice(-6) || '-',
        });
      } catch (e2) { /* 配置取不到时按关闭处理 */ }
      const res = await request('/api/me?token=' + encodeURIComponent(session.getUserToken()));
      session.setUser(res.user);
      app.globalData.user = res.user;
      const u = res.user;
      // 流水按「最新在最上面」展示：服务端 addUserTransaction 用 unshift 存的就是新→旧，
      // 这里再显式按 createdAt 倒序一次兜底（与 web 我的流水顺序一致）。
      const txs = (u.transactions || []).slice()
        .sort((a, b) => {
          const ta = Date.parse((a && a.createdAt) || '') || 0;
          const tb = Date.parse((b && b.createdAt) || '') || 0;
          return tb - ta;
        })
        .map(tx => ({
          id: tx.id || (tx.createdAt + tx.type),
          label: txLabel(tx.type),
          desc: tx.desc || '',
          time: util.fmtDateTime(tx.createdAt),
          amountText: tx.amount ? ((tx.amount > 0 ? '+' : '') + tx.amount) : '',
          ticketText: tx.ticketCount ? ((tx.ticketCount > 0 ? '+' : '') + tx.ticketCount + ' 张') : '',
          pointsText: tx.points ? ('+' + tx.points + ' 分') : '',
          positive: (tx.amount || 0) > 0 || (tx.ticketCount || 0) > 0 || (tx.points || 0) > 0,
        }));
      const invitations = (u.invitations || []).slice()
        .sort((a, b) => (a.used === b.used ? 0 : (a.used ? 1 : -1)))
        .map(v => ({ tname: v.tname || '邀请赛', code: v.code || '', used: !!v.used, note: v.note || '' }));
      const nf = u.emailNotify || { balanceConsume: false, subscribeFreq: 'none' };
      const freqList = ['none', 'weekly', 'monthly'];
      const tier = u.tier || {};
      // 门店隔离资产（余额 / 门票按门店归属）：列出全部门店（含资产为 0 的），供展示与兑换选择
      const storeAssets = (Array.isArray(u.storeAssetList) ? u.storeAssetList : []).map(s => ({
        storeId: s.storeId,
        storeName: s.storeName || s.storeId,
        // 展示名已剥掉「（总店）」后缀，页面再用独立的「总店」小块标注（避免重复、避免长名挤压）
        displayName: storeDisplayName(s.storeName || s.storeId),
        balance: Number(s.balance) || 0,
        ticket: Number(s.ticket) || 0,
        isMain: !!s.isMain,
      }));
      // 当前门店：本地记忆 → 总店 → 第一家（与 web 端同规则）。
      // 切换门店必须重新请求服务端（load()），禁止用旧缓存渲染别店资产。
      const curId = this._resolveCurrentStoreId(storeAssets);
      const curIdx = Math.max(0, storeAssets.findIndex(s => s.storeId === curId));
      const curStore = storeAssets[curIdx] || null;
      const idxOf = (list, sid) => { const i = (list || []).findIndex(s => s.id === sid); return i < 0 ? 0 : i; };
      // 自定义积分（大师积分等）：与内置积分分开呈现，供「独立榜单」查看（走 /api/rankings?board=）
      // 不过滤 0 值——后台每新增一个积分类型，选手这里就该看到这张卡（即使还没得分）
      // showInMine=false 的类型不在「我的」页展示（排名页仍可切换查看）
      const scoreTypes = (Array.isArray(u.scoreTypes) ? u.scoreTypes : []).filter(t => t && !t.archived && t.showInMine !== false);
      const sv = u.scoreView || { season: {}, lifetime: {} };
      const scoreTiles = scoreTypes.map(t => ({
        id: t.id, name: t.name, icon: t.icon || '⭐',
        lifetime: Number((sv.lifetime || {})[t.id]) || 0,
        season: Number((sv.season || {})[t.id]) || 0,
      }));
      this.setData({
        user: u, txs, invitations, loading: false,
        storeAssets,
        scoreTiles,
        seasonLabel: u.seasonName || '本赛季',
        currentStoreId: curStore ? curStore.storeId : '',
        currentStore: curStore,
        multiStore: storeAssets.length > 1,
        // 充值与兑换的门店下拉都默认选中「当前门店」（与 web 一致）
        rechargeStoreIndex: curStore ? idxOf(this.data.stores, curStore.storeId) : 0,
        exchangeStoreIndex: curIdx,
        exchangeBalance: (storeAssets[curIdx] || {}).balance || 0,
        stats: u.stats || { participations: 0, cashes: 0, wins: 0, points: 0, season: {}, lifetime: {} },
        hasSeason: !!(u.seasonId && u.seasonId !== '__all__'),
        inviteUnused: invitations.filter(v => !v.used).length,
        inviteTotal: invitations.length,
        registeredText: u.createdAt ? util.fmtDate(u.createdAt) + ' 注册' : '',
        // 账号行：窄屏只显日期（「注册」二字由 .mm-reg 在窄屏隐藏），保证账号名不被挤压
        regDateText: u.createdAt ? util.fmtDate(u.createdAt) : '',
        tierText: (tier.tierIcon ? tier.tierIcon + ' ' : '') + (tier.tierName || ''),
        notifyForm: { balanceConsume: !!nf.balanceConsume, subscribeFreq: nf.subscribeFreq || 'none' },
        subFreqIndex: Math.max(0, freqList.indexOf(nf.subscribeFreq || 'none')),
        notifySummary: (nf.balanceConsume ? '消费通知已开' : '消费通知已关') + ' · ' + (SUB_FREQ_LABELS[nf.subscribeFreq] || '不订阅'),
        // 账户设置弹窗用：是否已开启任一邮箱通知
        notifyOn: !!(nf.balanceConsume || (nf.subscribeFreq && nf.subscribeFreq !== 'none')),
      });
      this.loadMatches();
    } catch (e) {
      if (e.status === 401 || e.status === 403) { session.clearUser(); wx.reLaunch({ url: '/pages/login/login' }); return; }
      this.setData({ loading: false });
    }
  },

  async loadMatches() {
    const u = this.data.user;
    if (!u) return;
    try {
      const res = await request('/api/tournaments');
      // 与 web 一致：我的比赛只展示未结束的
      const order = { running: 0, paused: 1, pending: 2 };
      const matches = (res.tournaments || []).filter(t => t.status !== 'finished').map(t => {
        const p = (t.players || []).find(x => x.memberId === u.id);
        if (!p) return null;
        return {
          id: t.id, name: t.name || '未命名比赛', status: t.status,
          statusLabel: util.statusLabel(t.status),
          myStatus: p.status === 'eliminated' ? '已淘汰' : (t.status === 'pending' ? '已报名' : '在赛'),
          seatText: p.tableNo ? ('第' + p.tableNo + '桌 ' + (p.seatNo || '') + '号座') : '',
          startText: t.startTime ? '· 🕐 ' + util.fmtDateTime(t.startTime) + ' 开赛' : '',
          rebuyText: p.rebuyCount ? ' · Rebuy×' + p.rebuyCount : '',
          addonText: p.addonCount ? ' · Addon×' + p.addonCount : '',
        };
      }).filter(Boolean).sort((a, b) => (order[a.status] || 9) - (order[b.status] || 9));
      this.setData({ matches });
    } catch (e) {}
  },

  toggleTx() { this.setData({ txCollapsed: !this.data.txCollapsed }); },
  toggleInv() { this.setData({ invCollapsed: !this.data.invCollapsed }); },
  gotoHistory() { wx.switchTab({ url: '/pages/history/history' }); },
  copyInvite(e) {
    const code = e.currentTarget.dataset.code || '';
    if (!code) return;
    wx.setClipboardData({ data: code, success: () => wx.showToast({ title: '邀请码已复制', icon: 'none' }) });
  },
  noop() {},
  gotoDetail(e) { wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id }); },

  // ---------- 资料编辑 ----------
  openProfile() {
    const u = this.data.user || {};
    this.sheet('showProfile', true, { profileForm: { nickname: u.nickname || '', avatar: '' } });
  },
  closeProfile() { this.sheet('showProfile', false); },
  onProfileInput(e) { this.setData({ 'profileForm.nickname': e.detail.value }); },

  chooseAvatar() {
    wx.chooseMedia({
      count: 1, mediaType: ['image'], sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (r) => {
        const f = r.tempFiles && r.tempFiles[0];
        if (f) this.pickAvatarFile(f);
      },
    });
  },

  // 头像压缩：目标 ≤150KB base64（服务端上限 200KB dataURL，留余量）
  async pickAvatarFile(file) {
    const fs = wx.getFileSystemManager();
    const readB64 = (p) => new Promise((res, rej) => fs.readFile({ filePath: p, encoding: 'base64', success: r => res(r.data), fail: rej }));
    const compress = (p, q) => new Promise((res, rej) => wx.compressImage({ src: p, quality: q, success: r => res(r.tempFilePath), fail: rej }));
    wx.showLoading({ title: '处理中…' });
    try {
      let p = file.tempFilePath;
      let data = await readB64(p);
      const limit = 150 * 1024;
      if (data.length > limit) {
        for (const q of [80, 55, 35, 20]) {
          let np;
          try { np = await compress(p, q); } catch (e) { break; }
          if (!np || np === p) break;
          p = np;
          data = await readB64(p);
          if (data.length <= limit) break;
        }
      }
      wx.hideLoading();
      if (data.length > 198 * 1024) {
        return wx.showToast({ title: '图片过大，请换一张较小的', icon: 'none' });
      }
      const ext = /\.png$/i.test(p) ? 'png' : 'jpeg';
      this.setData({ 'profileForm.avatar': 'data:image/' + ext + ';base64,' + data });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '读取图片失败', icon: 'none' });
    }
  },

  async saveProfile() {
    if (this.data.profileSaving) return;
    const { nickname, avatar } = this.data.profileForm;
    const name = String(nickname || '').trim();
    if (!name) return wx.showToast({ title: '昵称不能为空', icon: 'none' });
    if (name.length > 20) return wx.showToast({ title: '昵称不能超过 20 字', icon: 'none' });
    this.setData({ profileSaving: true });
    try {
      const res = await userRequest('/api/update-profile', {
        method: 'POST',
        data: avatar ? { nickname: name, avatar } : { nickname: name },
      });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '资料已更新', icon: 'success' });
      this.sheet('showProfile', false);
      this.setData({ profileSaving: false });
      this.load();
    } catch (e) {
      this.setData({ profileSaving: false });
      toastError(e);
    }
  },

  // ---------- 账户设置（把邮箱 / 手机号 / 邮箱通知 / 修改密码 / 退出登录收进一个入口）----------
  // 「我的」页只留概览 + 一个设置按钮，整体更简洁大气；功能一件不少，只是分组收纳。
  openSettings() { this.sheet('showSettings', true); },
  closeSettings() { this.sheet('showSettings', false); },
  // 设置弹窗内的跳转：先关设置弹窗，再打开目标弹窗（同一时刻只保留一个弹层，tabBar 也能正确恢复）
  settingsGo(e) {
    const t = ((e && e.currentTarget && e.currentTarget.dataset) || {}).go || '';
    const map = { notice: 'openNotice', profile: 'openProfile', email: 'openEmail', phone: 'openPhone', notify: 'openNotify', pwd: 'openPwd', logout: 'logout' };
    const fn = map[t];
    this.sheet('showSettings', false);
    if (fn && typeof this[fn] === 'function') this[fn]();
  },

  // ---------- 段位说明（固定按积分榜口径） ----------
  async openTier() {
    this.sheet('showTier', true);
    if (this._tierLoaded) return;
    try {
      const res = await request('/api/tier-guide?board=points');
      this._tierLoaded = true;
      this.setData({
        tierTitle: (res.boardIcon ? res.boardIcon + ' ' : '') + (res.boardName || '积分') + ' · 段位说明',
        tierIntro: String(res.intro || '').replace(/\*\*/g, ''),
        tierTiersAreRanking: !!res.tiersAreRanking,
        tiers: res.tiers || [],
      });
    } catch (e) { toastError(e); }
  },
  closeTier() { this.sheet('showTier', false); },

  // ---------- 邮箱通知 ----------
  openNotify() {
    const u = this.data.user;
    if (!u) return wx.showToast({ title: '请先登录', icon: 'none' });
    if (!u.emailVerified) return wx.showToast({ title: '请先完成邮箱验证', icon: 'none' });
    this.sheet('showNotify', true);
  },
  closeNotify() { this.sheet('showNotify', false); },
  onNotifySwitch(e) { this.setData({ 'notifyForm.balanceConsume': e.detail.value }); },
  onFreqChange(e) {
    const list = ['none', 'weekly', 'monthly'];
    const i = Number(e.detail.value);
    this.setData({ subFreqIndex: i, 'notifyForm.subscribeFreq': list[i] });
  },
  async saveNotify() {
    try {
      const res = await userRequest('/api/update-email-settings', { method: 'POST', data: this.data.notifyForm });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '已保存', icon: 'success' });
      this.sheet('showNotify', false);
      this.load();
    } catch (e) { toastError(e); }
  },

  // ---------- 门店：当前门店记忆 + 切换弹层（与 web 端行为一致） ----------
  // 解析当前门店：本地记忆 → 总店 → 第一家。服务端始终下发全部门店（含资产为 0 的），
  // 这里只做「选哪一家」，不做任何资产计算（资产一律以服务端返回为准）。
  _resolveCurrentStoreId(list) {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return '';
    let saved = '';
    try { saved = wx.getStorageSync(STORE_KEY) || ''; } catch (e) { saved = ''; }
    if (saved && arr.some(s => s.storeId === saved)) return saved;
    const main = arr.find(s => s.isMain);
    return (main || arr[0]).storeId;
  },
  openStorePicker() {
    if ((this.data.storeAssets || []).length <= 1) return wx.showToast({ title: '当前只有一家门店', icon: 'none' });
    this.sheet('showStorePicker', true);
  },
  closeStorePicker() { this.sheet('showStorePicker', false); },
  async pickStore(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id || id === this.data.currentStoreId) { this.sheet('showStorePicker', false); return; }
    try { wx.setStorageSync(STORE_KEY, id); } catch (err) { /* 存储不可用时忽略 */ }
    this.sheet('showStorePicker', false);
    const item = (this.data.storeAssets || []).find(s => s.storeId === id);
    wx.showToast({ title: '已切换到「' + ((item && item.storeName) || id) + '」', icon: 'none' });
    await this.load(); // 切店 = 重新请求服务端，绝不用旧缓存渲染别店资产
  },

  // ---------- 兑换门票 ----------
  openExchange() {
    const list = this.data.storeAssets || [];
    const idx = Math.min(this.data.exchangeStoreIndex || 0, Math.max(0, list.length - 1));
    this.sheet('showExchange', true, { exchangeCount: 1, exchangeStoreIndex: idx, exchangeBalance: (list[idx] || {}).balance || 0 });
    request('/api/config').then(res => { if (res && res.ticketPrice) this.setData({ ticketPrice: res.ticketPrice }); }).catch(() => {});
  },
  closeExchange() { this.sheet('showExchange', false); },
  onCount(e) { this.setData({ exchangeCount: Math.max(1, parseInt(e.detail.value || '1', 10) || 1) }); },
  onExchangeStoreChange(e) {
    const idx = Number(e.detail.value) || 0;
    const item = (this.data.storeAssets || [])[idx] || {};
    this.setData({ exchangeStoreIndex: idx, exchangeBalance: item.balance || 0 });
  },
  async doExchange() {
    try {
      const arr = this.data.storeAssets || [];
      const storeId = (arr[this.data.exchangeStoreIndex] || {}).storeId || '';
      const res = await userRequest('/api/exchange-ticket', { method: 'POST', data: { count: this.data.exchangeCount, storeId } });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      // 兑换后把「当前门店」同步为所选门店，避免「在 B 店兑换却仍按 A 店展示」
      if (storeId) { try { wx.setStorageSync(STORE_KEY, storeId); } catch (err2) { /* 忽略 */ } }
      wx.showToast({ title: '兑换成功', icon: 'success' });
      this.sheet('showExchange', false);
      this.load();
    } catch (err) { toastError(err); }
  },

  // ---------- 改密 ----------
  openPwd() { this.sheet('showPwd', true, { oldPassword: '', newPassword: '' }); },
  closePwd() { this.sheet('showPwd', false); },
  // dataset 兜底：个别合成/异常事件下 currentTarget 可能缺失，直接取会抛 TypeError 被静默吞掉
  onPwdInput(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    if (!ds.f || !e || !e.detail) return;
    this.setData({ [ds.f]: e.detail.value });
  },
  async doChangePwd() {
    const { oldPassword, newPassword } = this.data;
    if (newPassword.length < 6) return wx.showToast({ title: '新密码至少 6 位', icon: 'none' });
    try {
      await userRequest('/api/change-password', { method: 'POST', data: { oldPassword, newPassword } });
      wx.showToast({ title: '已修改，请重新登录', icon: 'none' });
      this.sheet('showPwd', false);
      setTimeout(() => this.logout(), 800);
    } catch (err) { toastError(err); }
  },

  // ---------- 绑定 / 更换邮箱 ----------（更换需两步验证：身份验证可用当前邮箱或已绑定手机号二选一，与更换手机号对齐）
  openEmail() {
    this.sheet('showEmail', true, {
      emailStep: 1, emailInput: '', emailCode: '', emailCooldown: 0,
      emailNewInput: '', emailNewCode: '', emailCooldown2: 0, emailTicket: '',
      emailVia: 'email',
    });
    const u = this.data.user || {};
    if (u.email && !u.phone) wx.showToast({ title: '当前未绑定手机号，只能用邮箱验证身份', icon: 'none' });
  },
  closeEmail() { this.sheet('showEmail', false); },
  onEmailInput(e) {
    // 防御式取参：离线冒烟 / 合成事件可能不带 currentTarget，直接取会抛错
    const f = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.f) || '';
    if (!f) return;
    this.setData({ [f]: (e.detail || {}).value });
  },
  setEmailVia(e) {
    const via = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.via) || 'email';
    this.setData({ emailVia: via });
  },
  // 倒计时：每个输入框独立计时（key 为 data 字段名）
  startEmailCooldown(key) {
    const timerKey = '_cd_' + key;
    if (this[timerKey]) clearInterval(this[timerKey]);
    let cd = 60;
    this.setData({ [key]: cd });
    this[timerKey] = setInterval(() => {
      cd -= 1;
      this.setData({ [key]: cd });
      if (cd <= 0) { clearInterval(this[timerKey]); this[timerKey] = null; }
    }, 1000);
  },

  // —— 未绑定：单步绑定 ——
  async sendBindCode() {
    const email = (this.data.emailInput || '').trim();
    if (!email) return wx.showToast({ title: '请输入邮箱', icon: 'none' });
    if (this.data.emailCooldown > 0) return;
    try {
      await userRequest('/api/email/send-code', { method: 'POST', data: { email, purpose: 'bind' } });
      wx.showToast({ title: '验证码已发送', icon: 'none' });
      this.startEmailCooldown('emailCooldown');
    } catch (err) { toastError(err); }
  },
  async doBindEmail() {
    const { emailInput, emailCode } = this.data;
    if (!emailInput) return wx.showToast({ title: '请输入邮箱', icon: 'none' });
    if (!emailCode) return wx.showToast({ title: '请输入验证码', icon: 'none' });
    try {
      const res = await userRequest('/api/me/bind-email', { method: 'POST', data: { email: emailInput, code: emailCode } });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '绑定成功', icon: 'success' });
      this.sheet('showEmail', false);
      this.load();
    } catch (err) { toastError(err); }
  },

  // —— 第一步：验证身份（当前邮箱 或 已绑定手机号，二选一），拿一次性票据 ——
  async sendIdentityCode() {
    const u = this.data.user || {};
    const via = this.data.emailVia === 'phone' ? 'phone' : 'email';
    if (this.data.emailCooldown > 0) return;
    try {
      if (via === 'phone') {
        if (!u.phone) throw new Error('当前账号未绑定手机号');
        await userRequest('/api/phone/send-code', { method: 'POST', data: { phone: u.phone, purpose: 'verify-for-email' } });
        wx.showToast({ title: '验证码已发送到已绑定手机号', icon: 'none' });
      } else {
        if (!u.email) throw new Error('当前账号未绑定邮箱');
        await userRequest('/api/email/send-code', { method: 'POST', data: { email: u.email, purpose: 'bind-old' } });
        wx.showToast({ title: '验证码已发送到当前邮箱', icon: 'none' });
      }
      this.startEmailCooldown('emailCooldown');
    } catch (err) { toastError(err); }
  },
  async verifyIdentity() {
    const code = (this.data.emailCode || '').trim();
    if (!code) return wx.showToast({ title: '请输入收到的验证码', icon: 'none' });
    const via = this.data.emailVia === 'phone' ? 'phone' : 'email';
    try {
      // 统一走通用换绑身份验证：target=email，via 可为 email（当前邮箱）或 phone（已绑定手机号）
      const res = await userRequest('/api/me/verify-identity', {
        method: 'POST',
        data: { target: 'email', via, code },
      });
      if (!res.changeTicket) throw new Error('身份验证未通过，请重试');
      this.setData({ emailStep: 2, emailTicket: res.changeTicket, emailCode: '', emailCooldown: 0, emailNewInput: '', emailNewCode: '', emailCooldown2: 0 });
      wx.showToast({ title: '身份验证通过，请填写新邮箱', icon: 'none' });
    } catch (err) { toastError(err); }
  },

  // —— 第二步：验证新邮箱归属并完成更换 ——
  async sendNewEmailCode() {
    const email = (this.data.emailNewInput || '').trim();
    const cur = (this.data.user && this.data.user.email) || '';
    if (!email) return wx.showToast({ title: '请输入新邮箱', icon: 'none' });
    if (cur && email.toLowerCase() === cur.toLowerCase()) return wx.showToast({ title: '新邮箱与当前邮箱相同', icon: 'none' });
    if (this.data.emailCooldown2 > 0) return;
    try {
      await userRequest('/api/email/send-code', { method: 'POST', data: { email, purpose: 'bind' } });
      wx.showToast({ title: '验证码已发送到新邮箱', icon: 'none' });
      this.startEmailCooldown('emailCooldown2');
    } catch (err) { toastError(err); }
  },
  async doChangeEmail() {
    const { emailNewInput, emailNewCode, emailTicket } = this.data;
    if (!emailNewInput) return wx.showToast({ title: '请输入新邮箱', icon: 'none' });
    if (!emailNewCode) return wx.showToast({ title: '请输入新邮箱验证码', icon: 'none' });
    if (!emailTicket) return wx.showToast({ title: '身份验证已失效，请重新验证', icon: 'none' });
    try {
      const res = await userRequest('/api/me/bind-email', {
        method: 'POST',
        data: { email: emailNewInput, code: emailNewCode, changeTicket: emailTicket },
      });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '邮箱更换成功', icon: 'success' });
      this.sheet('showEmail', false);
      this.load();
    } catch (err) { toastError(err); }
  },

  // ---------- 余额充值（模拟支付流程；对接微信/支付宝后自动切换真实收银台） ----------
  openRecharge() {
    const n = (this.data.stores || []).length;
    this.setData({ showRecharge: true, rechargeAmount: '', rechargeChannel: 'wechat', rechargeOrders: [], rechargeStoreIndex: Math.min(this.data.rechargeStoreIndex || 0, Math.max(0, n - 1)) });
    this.sheet("showRecharge", true);
    this.loadRechargeOrders();
  },
  closeRecharge() { this.sheet("showRecharge", false); },
  onRechargeInput(e) { this.setData({ rechargeAmount: e.detail.value }); },
  onRechargeStoreChange(e) { this.setData({ rechargeStoreIndex: Number(e.detail.value) || 0 }); },
  setRechargeChannel(e) { this.setData({ rechargeChannel: e.currentTarget.dataset.ch }); },
  async loadRechargeOrders() {
    try { const d = await userRequest('/api/recharge/orders'); this.setData({ rechargeOrders: d.orders || [] }); } catch (e) { /* 静默 */ }
  },
  async submitRecharge() {
    if (this.data.rechargeSaving) return;
    const amount = parseFloat(this.data.rechargeAmount);
    if (!(amount >= 1)) return wx.showToast({ title: '请输入正确的充值金额', icon: 'none' });
    this.setData({ rechargeSaving: true });
    try {
      const st = (this.data.stores || [])[this.data.rechargeStoreIndex] || {};
      await userRequest('/api/recharge/create', { method: 'POST', data: { amount, channel: this.data.rechargeChannel, storeId: st.id || '' } });
      wx.showToast({ title: '订单已创建 ¥' + amount, icon: 'success' });
      this.setData({ rechargeAmount: '' });
      this.loadRechargeOrders();
    } catch (err) { toastError(err); } finally { this.setData({ rechargeSaving: false }); }
  },
  async mockPayRecharge(e) {
    const id = e.currentTarget.dataset.id;
    try {
      const d = await userRequest('/api/recharge/mock-confirm', { method: 'POST', data: { orderId: id } });
      wx.showToast({ title: '充值成功 ¥' + (d.order ? d.order.amount : ''), icon: 'success' });
      if (d.user) { session.setUser(d.user); app.globalData.user = d.user; }
      // 充值到账后把「当前门店」同步为该订单归属门店（与 web 一致）
      if (d.order && d.order.storeId) { try { wx.setStorageSync(STORE_KEY, d.order.storeId); } catch (err2) { /* 忽略 */ } }
      this.sheet("showRecharge", false);
      this.load();
    } catch (err) { toastError(err); }
  },
  async cancelRecharge(e) {
    const id = e.currentTarget.dataset.id;
    try {
      await userRequest('/api/recharge/cancel', { method: 'POST', data: { orderId: id } });
      wx.showToast({ title: '订单已取消', icon: 'none' });
      this.loadRechargeOrders();
    } catch (err) { toastError(err); }
  },
  // ---------- 账号名：注册时留空自动生成，登录后可自行修改 —— 仅一次 ----------
  openRename() {
    if (this.data.user && this.data.user.usernameChanged) {
      return wx.showToast({ title: '账号名仅可修改一次，已修改过', icon: 'none' });
    }
    this.sheet('showRename', true, { renameInput: '' });
  },
  closeRename() { this.sheet('showRename', false); },
  onRenameInput(e) { this.setData({ renameInput: e.detail.value }); },
  async doRenameUsername() {
    const v = (this.data.renameInput || '').trim();
    if (!/^[A-Za-z0-9_.\-!#$%^&*+=]{3,20}$/.test(v)) {
      return wx.showToast({ title: '账号名需 3-20 位字母/数字/符号（不含中文）', icon: 'none' });
    }
    if (this.data.renameSaving) return;
    this.setData({ renameSaving: true });
    try {
      const res = await userRequest('/api/me/rename-username', { method: 'POST', data: { username: v } });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '账号名已修改，下次请用新账号名登录', icon: 'none' });
      this.sheet('showRename', false);
      this.load();
    } catch (err) { toastError(err); } finally { this.setData({ renameSaving: false }); }
  },

  // ---------- 绑定 / 更换手机号 ----------（与邮箱一致的两步验证；身份验证可用当前手机号或已绑定邮箱）
  openPhone() {
    const u = this.data.user || {};
    this.sheet('showPhone', true, {
      phoneStep: 1, phoneInput: '', phoneCode: '', phoneCooldown: 0,
      phoneNewInput: '', phoneNewCode: '', phoneCooldown2: 0, phoneTicket: '',
      phoneVia: 'phone',
    });
    if (u.phone && !u.email) wx.showToast({ title: '当前未绑定邮箱，只能用手机号验证身份', icon: 'none' });
  },
  closePhone() { this.sheet('showPhone', false); },
  onPhoneInput(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    if (!ds.f || !e || !e.detail) return;
    this.setData({ [ds.f]: e.detail.value });
  },
  setPhoneVia(e) { this.setData({ phoneVia: e.currentTarget.dataset.via }); },

  // —— 未绑定：单步绑定 ——
  async sendBindPhoneCode() {
    const phone = (this.data.phoneInput || '').trim();
    if (!/^1\d{10}$/.test(phone)) return wx.showToast({ title: '请输入正确的 11 位手机号', icon: 'none' });
    if (this.data.phoneCooldown > 0) return;
    try {
      await userRequest('/api/phone/send-code', { method: 'POST', data: { phone, purpose: 'bind' } });
      wx.showToast({ title: '验证码已发送', icon: 'none' });
      this.startEmailCooldown('phoneCooldown');
    } catch (err) { toastError(err); }
  },
  async doBindPhone() {
    const { phoneInput, phoneCode } = this.data;
    if (!/^1\d{10}$/.test((phoneInput || '').trim())) return wx.showToast({ title: '请输入正确的 11 位手机号', icon: 'none' });
    if (!phoneCode) return wx.showToast({ title: '请输入手机验证码', icon: 'none' });
    try {
      const res = await userRequest('/api/me/bind-phone', { method: 'POST', data: { phone: phoneInput.trim(), code: phoneCode } });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '手机号绑定成功', icon: 'success' });
      this.sheet('showPhone', false);
      this.load();
    } catch (err) { toastError(err); }
  },

  // —— 第一步：验证身份（当前手机号 或 已绑定邮箱），拿一次性票据 ——
  async sendPhoneIdentityCode() {
    const u = this.data.user || {};
    const via = this.data.phoneVia === 'email' ? 'email' : 'phone';
    if (this.data.phoneCooldown > 0) return;
    try {
      if (via === 'email') {
        if (!u.email) throw new Error('当前账号未绑定邮箱');
        await userRequest('/api/email/send-code', { method: 'POST', data: { email: u.email, purpose: 'verify-for-phone' } });
        wx.showToast({ title: '验证码已发送到已绑定邮箱', icon: 'none' });
      } else {
        if (!u.phone) throw new Error('当前账号未绑定手机号');
        await userRequest('/api/phone/send-code', { method: 'POST', data: { phone: u.phone, purpose: 'bind-old' } });
        wx.showToast({ title: '验证码已发送到当前手机号', icon: 'none' });
      }
      this.startEmailCooldown('phoneCooldown');
    } catch (err) { toastError(err); }
  },
  async verifyPhoneIdentity() {
    const code = (this.data.phoneCode || '').trim();
    if (!code) return wx.showToast({ title: '请输入收到的验证码', icon: 'none' });
    const via = this.data.phoneVia === 'email' ? 'email' : 'phone';
    try {
      const res = await userRequest('/api/me/verify-identity', {
        method: 'POST',
        data: { target: 'phone', via, code },
      });
      if (!res.changeTicket) throw new Error('身份验证未通过，请重试');
      this.setData({ phoneStep: 2, phoneTicket: res.changeTicket, phoneCode: '', phoneCooldown: 0, phoneNewInput: '', phoneNewCode: '', phoneCooldown2: 0 });
      wx.showToast({ title: '身份验证通过，请填写新手机号', icon: 'none' });
    } catch (err) { toastError(err); }
  },

  // —— 第二步：验证新手机号并完成更换 ——
  async sendNewPhoneCode() {
    const phone = (this.data.phoneNewInput || '').trim();
    const cur = (this.data.user && this.data.user.phone) || '';
    if (!/^1\d{10}$/.test(phone)) return wx.showToast({ title: '请输入正确的 11 位新手机号', icon: 'none' });
    if (cur && phone === cur) return wx.showToast({ title: '新手机号与当前手机号相同', icon: 'none' });
    if (this.data.phoneCooldown2 > 0) return;
    try {
      await userRequest('/api/phone/send-code', { method: 'POST', data: { phone, purpose: 'bind' } });
      wx.showToast({ title: '验证码已发送到新手机号', icon: 'none' });
      this.startEmailCooldown('phoneCooldown2');
    } catch (err) { toastError(err); }
  },
  async doChangePhone() {
    const { phoneNewInput, phoneNewCode, phoneTicket } = this.data;
    if (!/^1\d{10}$/.test((phoneNewInput || '').trim())) return wx.showToast({ title: '请输入正确的 11 位新手机号', icon: 'none' });
    if (!phoneNewCode) return wx.showToast({ title: '请输入新手机号验证码', icon: 'none' });
    if (!phoneTicket) return wx.showToast({ title: '身份验证已失效，请重新验证', icon: 'none' });
    try {
      const res = await userRequest('/api/me/bind-phone', {
        method: 'POST',
        data: { phone: phoneNewInput.trim(), code: phoneNewCode, changeTicket: phoneTicket },
      });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '手机号更换成功', icon: 'success' });
      this.sheet('showPhone', false);
      this.load();
    } catch (err) { toastError(err); }
  },
  async doUnbindPhone() {
    const u = this.data.user || {};
    if (!u.phone) return wx.showToast({ title: '当前未绑定手机号', icon: 'none' });
    if (!u.email) return wx.showToast({ title: '解绑后将没有任何验证方式，请先绑定邮箱', icon: 'none' });
    if (!this.data.phoneTicket) return wx.showToast({ title: '请先完成身份验证', icon: 'none' });
    try {
      const res = await userRequest('/api/me/unbind-phone', {
        method: 'POST',
        data: { phone: u.phone, changeTicket: this.data.phoneTicket },
      });
      if (res.user) { session.setUser(res.user); app.globalData.user = res.user; }
      wx.showToast({ title: '手机号已解绑', icon: 'none' });
      this.sheet('showPhone', false);
      this.load();
    } catch (err) { toastError(err); }
  },

  logout() {
    wx.showModal({
      title: '退出登录', content: '确定退出当前账号？', confirmColor: '#ff5c4d',
      success: (r) => {
        if (!r.confirm) return;
        session.clearUser();
        app.globalData.user = null;
        wx.reLaunch({ url: '/pages/login/login' });
      },
    });
  },
});
