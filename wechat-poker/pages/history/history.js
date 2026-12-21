const { request } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const util = require('../../utils/util.js');
const { restoreTabBar } = require('../../utils/ui.js');
const noticePopup = require('../../utils/notice-popup.js');

const app = getApp();

// 赛季所属年份（与 server/sync-server.js resolveSeasonByDate 的口径一致：按 startAt 取年）
function yearOf(s) {
  const d = new Date(s && s.startAt);
  return isNaN(d.getTime()) ? '' : String(d.getFullYear());
}

Page({
  data: {

    // 公告弹层（共用实现见 utils/notice-popup.js；进入自动弹与「📢 公告」按钮同一套）
    showNotice: false, noticeEmpty: false,
    noticeTitle: '', noticeContent: '', noticeImages: [], noticeFiles: [],    user: null, history: [], loading: true, stats: {}, tierText: '',
    // 赛季选择：年份 → 赛季（两级）。均为扁平字段，WXML 不写数组下标。
    yearOptions: [], yearLabels: [], yearIndex: 0, yearLabel: '',
    seasonOptions: [], seasonLabels: [], seasonIndex: 0, seasonLabel: '加载中…',
    scopeLabel: '加载中…', total: 0,
  },

  onShow() {
    // 相册/相机返回也会触发 onShow，弹层还开着时不能把 tabBar 显示回来
    restoreTabBar(this, 2);
    if (!session.getUserToken()) { wx.reLaunch({ url: '/pages/login/login' }); return; }
    this._popNotice(); // 注册用户打开小程序：通知弹窗（开关关闭则不弹）
    this.load();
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

  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },

  // 拉取赛季列表并决定默认（最新赛季 → 无赛季则累计）
  async ensureSeasons() {
    if (this._seasonsReady) return;
    this._seasons = [];
    let defId = '';
    try {
      const cfg = await request('/api/config');
      this._seasons = (cfg && cfg.seasons) || [];
      defId = (cfg && cfg.defaultSeasonId) || '';
    } catch (e) { /* 忽略：连接失败则退回累计 */ }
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
      seasonOpts = [{ id: '__all__', label: '全部 · 累计' }];
    } else {
      seasonOpts = (this._seasons || []).filter(s => yearOf(s) === String(this._year))
        .sort((a, b) => new Date(b.startAt) - new Date(a.startAt))
        .map(s => ({ id: s.id, label: s.name }));
      if (!seasonOpts.length) seasonOpts = [{ id: '__all__', label: '全部 · 累计' }];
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
    this.refreshPickers();
    this.load();
  },

  onSeasonChange(e) {
    const idx = Number(e.detail.value) || 0;
    const opt = (this.data.seasonOptions || [])[idx];
    if (!opt) return;
    this._season = opt.id;
    this.setData({ seasonIndex: idx, seasonLabel: opt.label });
    this.load();
  },

  async load() {
    try {
      await this.ensureSeasons();
      const season = this._season || '__all__';
      const res = await request(
        '/api/me/history?token=' + encodeURIComponent(session.getUserToken()) + '&season=' + encodeURIComponent(season)
      );
      const u = res.user || {};
      session.setUser(u);
      app.globalData.user = u;
      const tier = u.tier || {};
      const statsSeason = (res.stats && res.stats.season) || {};
      const statsLifetime = (res.stats && res.stats.lifetime) || {};
      this._scoreTypes = (res.user && res.user.scoreTypes) || [];
      const scopeLabel = res.seasonId && res.seasonId !== '__all__' ? (res.seasonName || '本赛季') : '全部 · 累计';
      const isAllScope = !(res.seasonId && res.seasonId !== '__all__');

      const history = (res.history || []).slice().map(h => {
        const timePart = (h.startedAt || h.finishedAt)
          ? '开赛 ' + (h.startedAt ? util.fmtDateTime(h.startedAt) : '—') + ' · 结束 ' + (h.finishedAt ? util.fmtDateTime(h.finishedAt) : '—')
          : util.fmtDate(h.date);
        // 名次口语化：冠军 / 亚军 / 季军 / 第N名（奖励拆成 chips，比逗号串联更高级）
        const posTitle = h.position === 1 ? '冠军' : h.position === 2 ? '亚军' : h.position === 3 ? '季军' : (h.position ? '第' + h.position + '名' : (h.result || ''));
        // 名次只在「h-pos」处展示一次（凸显），subText 展示参赛人数 + 时间，不再重复名次
        const sub = '👥 ' + (h.totalPlayers || 0) + '人参赛 · ' + timePart;
        const chips = [];
        if (h.ticketsAwarded) chips.push('🎫 +' + h.ticketsAwarded + ' 张门票');
        if (h.monthlyAwarded) chips.push('🗓 +' + h.monthlyAwarded + ' 张月票');
        if (h.points) chips.push('⭐ +' + h.points + ' 积分');
        (Array.isArray(h.customRewards) ? h.customRewards : []).forEach(c => {
          if (c && Number(c.value) > 0) chips.push('🏆 ' + (c.name || '奖励') + ' ×' + c.value);
        });
        // 特殊奖品（文字，管理员手动发放）
        if (h.specialPrize) chips.push('🎁 ' + h.specialPrize + (h.specialPrizeIssued ? '（已发放）' : '（待发放）'));
        return {
          tournamentId: h.tournamentId,
          name: h.tournamentName || '未命名比赛',
          typeLabel: util.eventTypeLabel(h.tournamentType),
          typeClass: util.isEntertainment(h.tournamentType) ? 'type-entertainment' : 'type-regular',
          position: h.position || 0,
          isChampion: h.position === 1,
          rankText: h.position === 1 ? '🏆' : ('#' + (h.position || '—')),
          // 名次口语化：冠军 / 亚军 / 季军 / 第N名（卡片内突出显示）
          posTitle,
          posClass: h.position === 1 ? 'is-1' : h.position === 2 ? 'is-2' : h.position === 3 ? 'is-3' : '',
          dateText: util.fmtDate(h.date),
          totalPlayers: h.totalPlayers || 0,
          timeText: timePart,
          chips,
          subText: sub,
          // 赛事标签 + 特点（战绩卡片直接展示，让成绩更有辨识度）
          tags: Array.isArray(h.tags) ? h.tags : [],
          features: String(h.features || '').trim(),
          // 防刷分：本场名次奖励积分被拦截（战绩照常统计，只是不计积分）
          blocked: !!h.pointsBlocked,
          blockedTip: h.pointsBlocked ? ((h.pointsBlocked.reasons || []).join('；') || '命中防刷分规则') : '',
        };
      });
      this.setData({
        user: u, history,
        stats: {
          season: statsSeason,
          lifetime: statsLifetime,
          points: statsLifetime.points != null ? statsLifetime.points : (u.stats ? u.stats.points : 0),
        },
        total: (typeof res.total === 'number') ? res.total : (statsLifetime.participations || 0),
        scopeLabel,
        isAllScope,
        loading: false,
        tierText: (tier.tierIcon ? tier.tierIcon + ' ' : '') + (tier.tierName || ''),
      });
    } catch (e) {
      if (e.status === 401 || e.status === 403) { session.clearUser(); wx.redirectTo({ url: '/pages/login/login' }); return; }
      this.setData({ loading: false });
    }
  },

  gotoDetail(e) {
    wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id });  },
});
