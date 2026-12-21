const { request, userRequest, toastError } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const sync = require('../../utils/sync.js');
const util = require('../../utils/util.js');
const rules = require('../../utils/rules.js');
const { applySheet, restoreTabBar } = require('../../utils/ui.js');
const noticePopup = require('../../utils/notice-popup.js');

const app = getApp();
let unsubs = [];

Page({
  data: {

    // 公告弹层（共用实现见 utils/notice-popup.js；进入自动弹与「📢 公告」按钮同一套）
    showNotice: false, noticeEmpty: false,
    noticeTitle: '', noticeContent: '', noticeImages: [], noticeFiles: [],    user: null,
    list: [],        // 未结束的比赛（待开始优先，其余按创建时间倒序）
    loading: true,
    refreshing: false,
    showDetail: false,
    detail: null,
  },

  onLoad() {
    // 比赛进行中（status=running）服务端约每秒广播一次 data_updated。
    // 必须限流：否则「每收到一条就重新 HTTP 拉全量 + 整表 setData」会把页面拖卡，
    // 严重时事件队列被排满，表现成「点哪儿都没反应」。页面不可见时进一步跳过。
    this._reloadList = util.makeReloader(() => { if (this._visible) this.loadTournaments(); }, 4000);
    this._reloadMe = util.makeReloader(() => { if (this._visible) this.loadMe(); }, 4000);
    unsubs.push(sync.on('data_updated', () => this._reloadList()));
    unsubs.push(sync.on('tournament_deleted', () => this._reloadList()));
    unsubs.push(sync.on('state_snapshot', () => this._reloadList()));
    unsubs.push(sync.on('account_updated', () => this._reloadMe()));
  },
  onUnload() { unsubs.forEach(fn => fn && fn()); unsubs = []; },
  onHide() { this._visible = false; },

  // 通知（公告）：自动弹由 app.maybeShowNotice() 统一处理（共用公告弹层）
  _popNotice() {
    const d = this.data || {};
    const busy = Object.keys(d).some(k => k.indexOf('show') === 0 && d[k] === true);
    if (busy) return; // 已有弹层打开：不叠加公告
    try { getApp().maybeShowNotice().catch(() => {}); } catch (e) { /* ignore */ }
  },

  // 公告弹层（与「我的 → 📢 公告」同一套：自动弹 / 手动点都进这里）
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

  onShow() {
    this._visible = true;
    // 相册/相机返回也会触发 onShow，弹层还开着时不能把 tabBar 显示回来
    restoreTabBar(this, 0);
    if (!session.getUserToken()) { wx.reLaunch({ url: '/pages/login/login' }); return; }
    this._popNotice(); // 注册用户打开小程序：通知弹窗（开关关闭则不弹）
    const clubName = app.globalData.clubName;
    if (clubName) wx.setNavigationBarTitle({ title: clubName });
    this.loadMe();
    this.loadTournaments();
    sync.connect({ role: 'player' });
  },

  onPullDownRefresh() {
    Promise.all([this.loadMe(), this.loadTournaments()]).finally(() => wx.stopPullDownRefresh());
  },

  async loadMe() {
    try {
      const res = await request('/api/me?token=' + encodeURIComponent(session.getUserToken()));
      session.setUser(res.user);
      app.globalData.user = res.user;
      this.setData({ user: res.user });
      this.build();
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        // 令牌失效：先标记再回登录页 —— 登录页据此不再自动跳回，否则无限横跳、整页卡死
        getApp().globalData.sessionExpired = true;
        session.clearUser();
        wx.reLaunch({ url: '/pages/login/login' });
      }
    }
  },

  async loadTournaments() {
    try {
      const res = await request('/api/tournaments');
      this.raw = res.tournaments || [];
      this.build();
    } catch (e) {
      // 拉取失败也要给出确定的 list，避免视图层读到 undefined
      this.raw = this.raw || [];
      this.setData({ loading: false, list: [] });
      // 失败必须让用户看见：否则页面一片空白、点哪儿都没反应，无从判断是网络/地址还是数据问题
      if (!(this.full || []).length) {
        wx.showToast({ title: (e && e.message) ? e.message : '加载失败，请检查网络与服务器地址', icon: 'none', duration: 3000 });
      }
    }
  },

  build() {
    const user = this.data.user;
    // 与 web 一致：赛事页只保留 进行中/未开始；待开始优先，其余按创建时间倒序
    const list = (this.raw || []).filter(t => t.status !== 'finished').sort((a, b) => {
      const ao = a.status === 'pending' ? 0 : 1;
      const bo = b.status === 'pending' ? 0 : 1;
      if (ao !== bo) return ao - bo;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    }).map(t => {
      const counts = util.tournamentCounts(t);
      const mine = rules.myEntry(t, user);
      const sc = rules.canSignup(t);
      const wd = mine ? rules.canWithdraw(t, mine) : { error: '' };
      const rb = mine ? rules.canRebuy(t, mine) : { ok: false };
      const ad = mine ? rules.canAddon(t, mine) : { ok: false };
      return {
        id: t.id,
        name: t.name || '未命名比赛',
        status: t.status,
        statusLabel: util.statusLabel(t.status),
        isLive: t.status === 'running' || t.status === 'paused',
        typeLabel: util.eventTypeLabel(t.type),
        typeClass: util.isEntertainment(t.type) ? 'type-entertainment' : 'type-regular',
        // 赛事自定义标签（后台建赛时配置，卡片直接展示赛事特点，无需点进详情）
        tags: Array.isArray(t.tags) ? t.tags : [],
        startText: t.startTime ? util.fmtDateTime(t.startTime) : (t.createdAt ? util.fmtDate(t.createdAt) : ''),
        // 报名门票数：所有赛事都允许 0（0 = 免费报名）
        entryTickets: util.entryTicketCount(t),
        isInvitational: t.type === 'invitational',
        isMonthly: t.type === 'monthly',
        entryCond: util.entryCond(t),
        // 票种框 + 已报名 + 起始筹码，列数随实际票种数自适应
        metricsStyle: 'grid-template-columns:repeat(' + (util.entryBoxes(t).length + 2) + ',minmax(0,1fr))',
        total: counts.total,
        maxText: t.maxPlayers > 0 ? '/' + t.maxPlayers : '',
        startingStack: (t.startingStack || 0).toLocaleString(),
        joined: !!mine,
        myStatus: mine ? (mine.status === 'eliminated' ? '已淘汰' : '在赛') : '',
        tableText: mine && mine.tableNo ? ('第' + mine.tableNo + '桌 · ' + (mine.seatNo || '') + '号座') : '',
        canSignup: !!sc.ok,
        signupHint: sc.error || '',
        late: !!sc.late,
        canWithdraw: !!wd.ok,
        withdrawHint: wd.error || '',
        canRebuy: !!rb.ok,
        canAddon: !!ad.ok,
        rebuyCount: mine ? (mine.rebuyCount || 0) : 0,
        addonCount: mine ? (mine.addonCount || 0) : 0,
        rulesText: rules.rulesLine(t).join(' · '),
      };
    });
    this.full = list;
    this.rawById = {};
    (this.raw || []).forEach(t => { this.rawById[t.id] = t; });
    this.setData({ list, loading: false });
  },

  // ---------- 比赛详情弹窗（与 web 一致） ----------
  openDetail(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const id = ds.id;
    const t = (this.rawById || {})[id] || (this.raw || []).find(x => x.id === id) || (this.full || []).find(x => x.id === id);
    if (!t) { wx.showToast({ title: '比赛数据已更新，请下拉刷新', icon: 'none' }); return; }
    const players = t.players || [];
    const alive = players.filter(p => p.status !== 'eliminated');
    const eliminated = players.filter(p => p.status === 'eliminated');
    const mine = rules.myEntry(t, this.data.user);
    const reward = rules.rewardTable(t);
    const rows = [...players].sort((a, b) => (a.tableNo || 1) - (b.tableNo || 1) || (a.seatNo || 1) - (b.seatNo || 1)).map(p => ({
      isMe: mine && p.memberId === mine.memberId,
      name: p.name,
      avatar: p.avatar || '',
      elim: p.status === 'eliminated',
      tableNo: p.tableNo, seatNo: p.seatNo,
      stack: (p.stack || 0).toLocaleString(),
      rebuyCount: p.rebuyCount || 0, addonCount: p.addonCount || 0,
      seatKey: (p.tableNo || 0) + '-' + (p.seatNo || 0),
    }));
    const detail = {
      name: t.name || '未命名比赛',
      typeLabel: util.eventTypeLabel(t.type),
      typeClass: util.isEntertainment(t.type) ? 'type-entertainment' : 'type-regular',
      tags: Array.isArray(t.tags) ? t.tags : [],
      statusLabel: util.statusLabel(t.status),
      statusClass: t.status,
      startText: t.startTime ? util.fmtDateTime(t.startTime) : '待定',
      blindName: t.blindStructureName || '自定义',
      startingStack: (t.startingStack || 0).toLocaleString(),
      levelText: this.formatLevelDurations(t),
      rulesText: rules.rulesLine(t).join(' · '),
      statBoxes: [
        { num: players.length, label: '报名人数', cls: 'blue' },
        { num: alive.length, label: '剩余', cls: 'green' },
        { num: eliminated.length, label: '淘汰', cls: 'red' },
        { num: new Set(players.map(p => p.tableNo || 1)).size, label: '桌数' },
        { num: players.reduce((s, p) => s + (p.rebuyCount || 0), 0), label: '总Rebuy' },
        { num: players.reduce((s, p) => s + (p.addonCount || 0), 0), label: '总Addon' },
      ],
      myInfo: mine ? {
        tableText: '第' + mine.tableNo + '桌/' + mine.seatNo + '号',
        stack: (mine.stack || 0).toLocaleString(),
        rebuyCount: mine.rebuyCount || 0,
        statusLabel: mine.status === 'eliminated' ? '已淘汰' : '在赛',
        elim: mine.status === 'eliminated',
      } : null,
      hasReward: reward.rows.length > 0,
      reward,
      rows,
    };
    this.sheet('showDetail', true, { detail });
  },
  closeDetail() { this.sheet('showDetail', false); },

  formatLevelDurations(t) {
    if (!t) return '';
    if (t.levelDurations && typeof t.levelDurations === 'object') {
      const s = t.levelDurations.lateLevelStart || 11;
      const e = Math.round((t.levelDurations.earlyDuration || 1200) / 60);
      const l = Math.round((t.levelDurations.lateDuration || 1200) / 60);
      return e === l ? ('每级 ' + e + ' 分钟') : ('Level 1-' + (s - 1) + ' 为 ' + e + ' 分钟 · Level ' + s + ' 起为 ' + l + ' 分钟');
    }
    return '每级 ' + Math.round((t.levelDuration || 1200) / 60) + ' 分钟';
  },

  gotoMine() { wx.switchTab({ url: '/pages/mine/mine' }); },
  noop() {},

  // 安全取比赛对象：数据未加载完 / 未登录跳转等情况下 this.full 可能尚未赋值，
  // 这里逐级回退，取不到就返回 null —— 避免点击时抛 TypeError 导致「点了没反应」。
  _find(id) {
    if (!id) return null;
    return (this.full || []).find(x => x.id === id) ||
      (this.rawById || {})[id] ||
      (this.raw || []).find(x => x.id === id) ||
      null;
  },

  async signup(e) {
    const t = this._find(e.currentTarget.dataset.id);
    if (!t) return wx.showToast({ title: '比赛数据加载中，请下拉刷新后重试', icon: 'none' });
    wx.showModal({
      title: '确认报名',
      content: t.name + '\n' + (t.type === 'invitational'
        ? ('验证邀请函' + ((parseInt(t.entryTickets, 10) || 0) > 0 ? '，并消耗 ' + (parseInt(t.entryTickets, 10) || 0) + ' 张门票' : '（本场不扣门票）'))
        : (t.type === 'monthly'
          ? ('消耗 1 张月票' + ((parseInt(t.entryTickets, 10) || 0) > 0 ? '，并消耗 ' + (parseInt(t.entryTickets, 10) || 0) + ' 张门票' : '（本场不额外收门票）'))
          : ((parseInt(t.entryTickets, 10) || 0) > 0
            ? ('报名消耗 ' + (parseInt(t.entryTickets, 10) || 0) + ' 张门票')
            : '免费报名（本场不收门票）'))),
      confirmColor: '#f0b90b',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await userRequest('/api/signup', { method: 'POST', data: { tournamentId: t.id } });
          wx.showToast({ title: '报名成功', icon: 'success' });
          this.loadMe(); this.loadTournaments();
        } catch (err) { toastError(err); }
      },
    });
  },

  async withdraw(e) {
    const t = this._find(e.currentTarget.dataset.id);
    if (!t) return wx.showToast({ title: '比赛数据加载中，请下拉刷新后重试', icon: 'none' });
    if (!t.canWithdraw) return wx.showToast({ title: t.withdrawHint || '不可退赛', icon: 'none' });
    wx.showModal({
      title: '确认退赛', content: t.name + '\n退赛将返还报名门票与冠军卡', confirmColor: '#ff5c4d',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await userRequest('/api/withdraw', { method: 'POST', data: { tournamentId: t.id } });
          wx.showToast({ title: '已退赛', icon: 'success' });
          this.loadMe(); this.loadTournaments();
        } catch (err) { toastError(err); }
      },
    });
  },

  async rebuy(e) {
    try {
      await userRequest('/api/rebuy', { method: 'POST', data: { tournamentId: e.currentTarget.dataset.id } });
      wx.showToast({ title: 'Rebuy 成功', icon: 'success' });
      this.loadMe(); this.loadTournaments();
    } catch (err) { toastError(err); }
  },

  async addon(e) {
    try {
      await userRequest('/api/addon', { method: 'POST', data: { tournamentId: e.currentTarget.dataset.id } });
      wx.showToast({ title: 'Addon 成功', icon: 'success' });
      this.loadMe(); this.loadTournaments();
    } catch (err) { toastError(err); }
  },
});
