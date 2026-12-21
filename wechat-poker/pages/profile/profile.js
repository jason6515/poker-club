const { userRequest } = require('../../utils/request.js');
const util = require('../../utils/util.js');

Page({
  data: { loading: true, user: null, recent: [], canViewHistory: false },

  onLoad(query) {
    this.id = query.id || '';
    this.load();
  },

  async load() {
    if (!this.id) { this.setData({ loading: false }); return; }
    try {
      const res = await userRequest('/api/user-profile/' + encodeURIComponent(this.id), { method: 'GET' });
      const u = res.user || {};
      const recent = (res.recentHistory || []).map(h => ({
        name: h.tournamentName || '未命名比赛',
        typeLabel: util.eventTypeLabel(h.tournamentType),
        typeClass: util.isEntertainment(h.tournamentType) ? 'type-entertainment' : 'type-regular',
        rankText: h.position === 1 ? '🏆 冠军' : ('第' + h.position + '名'),
        isChampion: h.position === 1,
        startedText: h.startedAt ? util.fmtDateTime(h.startedAt) : '',
        finishedText: h.finishedAt ? util.fmtDateTime(h.finishedAt) : '',
        dateText: util.fmtDate(h.date),
        totalPlayers: h.totalPlayers || 0,
        points: h.points || 0,
      }));
      // 注册用户之间不可查看他人详细战绩：可见性由服务端权威判定（管理员或本人），非本人整块不渲染
      const canViewHistory = !!res.canViewHistory;
      this.setData({
        user: {
          nickname: u.nickname || '',
          memberNoFormatted: u.memberNoFormatted || ('#' + String(u.memberNo || 0).padStart(7, '0')),
          avatar: u.avatar || '',
          tierText: util.tierLabel(u.tier),
          championCards: u.championCards || 0,
          seasonName: u.seasonName || '',
        },
        stats: u.stats || { season: {}, lifetime: {} },
        hasSeason: !!(u.seasonId && u.seasonId !== '__all__'),
        recent: canViewHistory ? recent : [],
        canViewHistory,
        loading: false,
      });
    } catch (e) {
      this.setData({ loading: false });
      wx.showToast({ title: (e && e.message) || '无法加载档案', icon: 'none' });
    }
  },
});
