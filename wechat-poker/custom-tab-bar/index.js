Component({
  data: {
    // hidden：页面打开底部弹层时置 true，避免 tabBar 盖住弹层内的按钮
    hidden: false,
    selected: 0,
    // 注意：索引即 app.json tabBar.list 的顺序（赛事 0 / 排名 1 / 战绩 2 / 风采 3 / 我的 4）
    // 「风采」页始终注册在 tabBar（否则 wx.switchTab 不可用），是否展示由后台开关决定
    // 图标用单色几何字形（彩色 emoji 大小/风格不一致，视觉廉价），与 web 端 .p-tabbar 同一套
    list: [
      { pagePath: '/pages/events/events', text: '赛事', icon: '♠' },
      { pagePath: '/pages/rank/rank', text: '排名', icon: '♛' },
      { pagePath: '/pages/history/history', text: '战绩', icon: '▤' },
      { pagePath: '/pages/showcase/showcase', text: '风采', icon: '✦', hidden: true },
      { pagePath: '/pages/mine/mine', text: '我的', icon: '◉' },
    ],
  },
  lifetimes: {
    attached() { this.syncShowcase(); },
  },
  methods: {
    // 按后台开关决定「风采」入口是否展示（不改变其它项的索引，selected 语义保持不变）
    syncShowcase() {
      let on = false;
      try {
        const app = getApp();
        on = !!(app && app.globalData && app.globalData.showcaseEnabled);
      } catch (e) { /* ignore */ }
      const list = this.data.list.map(it =>
        it.pagePath === '/pages/showcase/showcase' ? Object.assign({}, it, { hidden: !on }) : it
      );
      this.setData({ list });
    },
    onTap(e) {
      const index = Number(e.currentTarget.dataset.index);
      const item = this.data.list[index];
      if (!item || item.hidden) return;
      wx.switchTab({ url: item.pagePath });
    },
  },
});
