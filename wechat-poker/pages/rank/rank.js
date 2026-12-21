const { request, toastError } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const { applySheet, restoreTabBar } = require('../../utils/ui.js');
const noticePopup = require('../../utils/notice-popup.js');

// 榜单列表每页条数：人数多时先渲染 30 条，「加载更多」继续
const PAGE_SIZE = 30;

// 赛季归属解析（与 server/sync-server.js 的 resolveActiveSeason 同函数体）
function resolveActiveSeason(now, seasons, defaultSeasonId) {
  const t = new Date(now).getTime();
  const list = Array.isArray(seasons) ? seasons : [];
  const active = list.filter(s => !s.archived && new Date(s.startAt).getTime() <= t && t <= new Date(s.endAt).getTime());
  if (active.length) return active.sort((a, b) => new Date(b.startAt) - new Date(a.startAt))[0].id;
  return defaultSeasonId || null; // null = 休赛期
}

// 赛季所属年份
function yearOf(s) {
  const d = new Date(s && s.startAt);
  return isNaN(d.getTime()) ? '' : String(d.getFullYear());
}

Page({
  data: {

    // 公告弹层（共用实现见 utils/notice-popup.js；进入自动弹与「📢 公告」按钮同一套）
    showNotice: false, noticeEmpty: false,
    noticeTitle: '', noticeContent: '', noticeImages: [], noticeFiles: [],    rankings: [], podium: [], rest: [], restTotal: 0, moreCount: 0, hasMore: false, meId: '', myRank: null, loading: true,
    showTier: false, tiers: [], tierTitle: '', tierIntro: '', tierTiersAreRanking: false,
    tierBasis: '', isPointsBoardTier: true, accountTiers: [], showPlayer: false, playerDetail: null,
    // 赛季选择：年份 → 赛季（两级）。均为扁平字段，WXML 不写数组下标。
    yearOptions: [], yearLabels: [], yearIndex: 0, yearLabel: '',
    seasonOptions: [], seasonLabels: [], seasonIndex: 0, seasonLabel: '加载中…',
    // 榜单切换：内置积分 + 自定义积分（大师积分等）+ 维度榜（胜率/进圈/参赛），各自独立且分别分赛季
    boards: [], boardId: 'points', boardName: '积分', boardIcon: '⭐', boardUnit: '分', isPointsBoard: true,
    boardLabels: [], boardIndex: 0,
  },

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
    // 相册/相机返回也会触发 onShow，弹层还开着时不能把 tabBar 显示回来
    restoreTabBar(this, 1);
    if (!session.getUserToken()) { wx.reLaunch({ url: '/pages/login/login' }); return; }
    this._popNotice(); // 注册用户打开小程序：通知弹窗（开关关闭则不弹）
    const u = session.getUser();
    this.setData({ meId: u ? u.id : '' });
    // 首次进入：由服务端按榜单默认赛季解析（与后台「榜单排名」页配置一致）
    if (this._autoSeason === undefined) this._autoSeason = true;
    this.load();
  },

  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },

  // 拉取赛季列表并决定默认（最新赛季 → 无赛季则终身累计）
  async ensureSeasons() {
    if (this._seasonsReady) return;
    this._seasons = [];
    let defId = '';
    try {
      const cfg = await request('/api/config');
      this._seasons = (cfg && cfg.seasons) || [];
      defId = (cfg && cfg.defaultSeasonId) || '';
    } catch (e) { /* 忽略：连接失败则退回终身累计 */ }
    this._seasonsReady = true;
    // 默认「最新赛季」：非归档 startAt 最大 → 全部归档回退服务器默认赛季 → 全列表最新（归档不产生空档）
    const all = (this._seasons || []).slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
    const latest = all.find(s => !s.archived)
      || (defId ? all.find(s => s.id === defId) : null)
      || all[0] || null;
    if (latest) {
      this._year = yearOf(latest);
      this._season = latest.id;
    } else {
      this._year = 'all';
      this._season = '__all__';
    }
    this.refreshPickers();
  },

  // 重建年份 / 赛季 picker 选项
  refreshPickers() {
    const years = Array.from(new Set((this._seasons || []).map(yearOf).filter(Boolean)))
      .sort((a, b) => Number(b) - Number(a));
    const yearOpts = years.map(y => ({ id: y, label: y + ' 年' }));
    yearOpts.push({ id: 'all', label: '全部年份' });
    let yi = yearOpts.findIndex(o => o.id === String(this._year));
    if (yi < 0) yi = yearOpts.length - 1;
    this._year = yearOpts[yi].id;

    let seasonOpts;
    if (this._year === 'all') {
      seasonOpts = [{ id: '__all__', label: '全部 · 终身累计' }];
    } else {
      seasonOpts = (this._seasons || []).filter(s => yearOf(s) === String(this._year))
        .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
        .map(s => ({ id: s.id, label: s.name }));
      if (!seasonOpts.length) seasonOpts = [{ id: '__all__', label: '全部 · 终身累计' }];
    }
    let si = seasonOpts.findIndex(o => o.id === this._season);
    if (si < 0) si = 0;
    this._season = seasonOpts[si].id;

    this.setData({
      yearOptions: yearOpts, yearLabels: yearOpts.map(o => o.label), yearIndex: yi, yearLabel: yearOpts[yi].label,
      seasonOptions: seasonOpts, seasonLabels: seasonOpts.map(o => o.label), seasonIndex: si, seasonLabel: seasonOpts[si].label,
    });
  },

  onYearChange(e) {
    const idx = Number(e.detail.value) || 0;
    const opt = (this.data.yearOptions || [])[idx];
    if (!opt) return;
    this._year = opt.id;
    this._season = null; // 让 refreshPickers 选中该年最新赛季
    this._autoSeason = false; // 用户显式选择 → 不再走榜单默认
    this.refreshPickers();
    this.load();
  },

  onSeasonChange(e) {
    const idx = Number(e.detail.value) || 0;
    const opt = (this.data.seasonOptions || [])[idx];
    if (!opt) return;
    this._season = opt.id;
    this._autoSeason = false;
    this.setData({ seasonIndex: idx, seasonLabel: opt.label });
    this.load();
  },

  async load() {
    try {
      await this.ensureSeasons();
      const board = this._board || 'points';
      // _autoSeason = 刚切换榜单：不带 season，由服务端按「该榜单自己配置的默认赛季」解析
      const qs = '/api/rankings?board=' + encodeURIComponent(board)
        + (this._autoSeason ? '' : '&season=' + encodeURIComponent(this._season || '__all__'))
        + (this.data.meId ? '&selfId=' + encodeURIComponent(this.data.meId) : '');
      const res = await request(qs);
      // 把服务端解析出的赛季同步回筛选器（否则下拉与实际数据不一致）
      if (res.seasonId && res.seasonId !== this._season) {
        this._season = res.seasonId;
        this.refreshPickers();
      }
      this._autoSeason = false;
      const medals = ['🥇', '🥈', '🥉'];
      // 榜单切换列表：内置积分 + 自定义积分类型 + 维度榜（各自独立、分别分赛季）
      const boards = (res.boards || []).filter(b => !b.archived);
      this._board = res.board || 'points';
      const boardName = res.boardName || (boards.find(b => b.id === this._board) || {}).name || '积分';
      const boardUnit = res.boardUnit || '分';
      const boardIcon = res.boardIcon || (boards.find(b => b.id === this._board) || {}).icon || '⭐';
      // 行映射（榜单行与「我的排名」self 行共用同一口径）
      const mapRow = (r, i) => ({
        id: r.id,
        rank: r.rank || (i + 1),
        medal: medals[i] || '',
        nickname: r.nickname,
        avatar: r.avatar || '',
        memberNoFormatted: r.memberNoFormatted,
        // 本榜称号优先（胜率/进圈/参赛/独立榜单各有自己的称号阶梯），回退账户积分段位
        tierText: ((r.boardTier || r.tier) && ((r.boardTier || r.tier).tierIcon + ' ' + (r.boardTier || r.tier).tierName)) || '',
        wins: r.wins || 0,
        cashes: r.cashes || 0,
        participations: r.participations || 0,
        points: r.points || 0,
        boardUnit: r.boardUnit || boardUnit,   // 维度榜单位：分 / % / 次 / 场
        winRate: r.winRate || 0,
        builtinPoints: r.builtinPoints || 0, // 内置积分（段位口径，与榜单切换无关）
        lifetime: r.lifetime || null, // 总计口径（总参赛/总进圈/总冠军/总积分，含各自定义积分累计）
      });
      const rankings = (res.rankings || []).map(mapRow);
      const meId = this.data.meId;
      // 万人级只下发前 N 名：自己若在 N 名之外，用服务端下发的 self 行展示「我的排名」
      const selfRow = res.self ? mapRow(res.self, Math.max(0, (Number(res.self.rank) || 1) - 1)) : null;
      const myRank = rankings.find(r => r.id === meId) || selfRow || null;
      if (myRank) myRank.seasonLabel = this.data.seasonLabel || '';
      // 前三名：只取「有参赛记录」的选手（新注册 / 0 分用户不进领奖台）；
      // 其余（含新注册 0 分用户）列表分页展示，人数多也不卡。
      const podium = rankings.filter(r => r.participations > 0).slice(0, 3);
      const podiumIds = {};
      podium.forEach(r => { podiumIds[r.id] = 1; });
      const restAll = rankings.filter(r => !podiumIds[r.id]);
      this._restAll = restAll;
      // 自动展开到自己所在位置：新注册 / 0 分用户排在末尾时也能直接看到自己，无需「定位」按钮
      const meIdx = restAll.findIndex(r => r.id === meId);
      this._visible = Math.max(PAGE_SIZE, meIdx >= 0 ? meIdx + 1 : 0);
      const rest = restAll.slice(0, this._visible);
      this.setData({
        rankings, podium, rest, myRank, loading: false,
        restTotal: restAll.length,
        moreCount: restAll.length - rest.length,
        hasMore: restAll.length > rest.length,
        boards, boardId: this._board, boardName, boardIcon, boardUnit, isPointsBoard: this._board === 'points',
        // 大师赛固定榜：只统计大师赛场次（其余榜单统计全部赛事）
        isMasterBoard: this._board === 'master',
        // 榜单下拉（筛选栏一行）：名称数组 + 当前索引（不带图标，保证完整可见）
        boardLabels: boards.map(b => b.name + '榜'),
        boardIndex: (() => { const i = boards.findIndex(x => x.id === this._board); return i >= 0 ? i : 0; })(),
      });
    } catch (e) {
      this.setData({ loading: false });
    }
  },

  // 切换榜单（积分 / 大师积分 / 胜率 / 进圈 / 参赛…）——各榜单可各自设默认赛季
  setBoard(e) {
    const id = (e.currentTarget.dataset.id || 'points');
    if (id === this._board) return;
    this._board = id;
    this._autoSeason = true; // 交回服务端按该榜单默认赛季解析
    this.setData({ loading: true });
    this.load();
  },
  // 榜单下拉（与年份 / 赛季同一行筛选栏）
  onBoardPick(e) {
    const idx = Number((e && e.detail && e.detail.value) || 0);
    const b = (this.data.boards || [])[idx];
    if (!b || b.id === this._board) return;
    this._board = b.id;
    this._autoSeason = true;
    this.setData({ loading: true, boardIndex: idx });
    this.load();
  },
  _boardIndex() {
    const bs = this.data.boards || [];
    const i = bs.findIndex(x => x.id === this._board);
    return i >= 0 ? i : 0;
  },

  // ---------- 段位说明 / 榜单口径（按当前榜单，每个榜一套文案与称号表） ----------
  async openTier() {
    this.sheet('showTier', true);
    const board = this._board || 'points';
    if (this._tierBoard === board && this.data.tiers.length) return;
    try {
      const res = await request('/api/tier-guide?board=' + encodeURIComponent(board));
      this._tierBoard = board;
      this.setData({
        tierTitle: (res.boardIcon ? res.boardIcon + ' ' : '') + (res.boardName || '') + ' · 段位说明',
        tierBasis: res.boardTierBasis || '',
        isPointsBoardTier: res.board === 'points',
        accountTiers: (res.accountTiers || []).map(t => ({ icon: t.icon, name: t.name, range: t.range || '' })),
        tierIntro: String(res.intro || '').replace(/\*\*/g, ''),
        tierTiersAreRanking: !!res.tiersAreRanking,
        tiers: res.tiers || [],
      });
    } catch (e) { toastError(e); }
  },
  closeTier() { this.sheet('showTier', false); },
  noop() {},

  // 加载更多（客户端分页，不重复请求）
  loadMore() {
    const all = this._restAll || [];
    this._visible = (this._visible || PAGE_SIZE) + PAGE_SIZE;
    const rest = all.slice(0, this._visible);
    this.setData({ rest, moreCount: all.length - rest.length, hasMore: all.length > rest.length });
  },

  // ---------- 选手战绩详情弹窗（与比赛卡片一致） ----------
  openPlayer(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const idx = Number(ds.idx);
    // 优先按 id 查找：列表分页后 index 不再等于全量榜单下标
    const r = (ds.id && (this.data.rankings || []).find(x => x.id === ds.id))
      || (Number.isFinite(idx) && (this.data.rankings || [])[idx]);
    if (!r) { wx.showToast({ title: '数据已更新，请下拉刷新', icon: 'none' }); return; }
    this.sheet('showPlayer', true, {
      playerDetail: {
        id: r.id, isMe: r.id === this.data.meId,
        avatar: r.avatar, nickname: r.nickname, memberNo: r.memberNoFormatted,
        tierText: r.tierText, rank: r.rank, medal: r.medal,
        points: r.points, participations: r.participations, cashes: r.cashes, wins: r.wins,
      },
    });
  },
  closePlayer() { this.sheet('showPlayer', false); },

  gotoProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (id === this.data.meId) { wx.switchTab({ url: '/pages/mine/mine' }); return; }
    wx.navigateTo({ url: '/pages/profile/profile?id=' + id });
  },
});
