/**
 * 弹层 / 自定义 tabBar 联动。
 *
 * 自定义 tabBar 是官方支持的独立组件层，层级高于页面内 position:fixed 的 .mask，
 * 靠 z-index 压不住它；弹层停在屏幕底部时，底部按钮会被 tabBar 盖住点不到。
 * 因此：打开弹层隐藏 tabBar，关闭后（且已无弹层打开）恢复。
 *
 * 注意 onShow 必须用 restoreTabBar 而不是无条件显示 tabBar：
 * 相册 / 相机 / 预览图等原生界面返回会触发页面 onShow，此时弹层往往还开着，
 * 无条件显示会把「保存」等底部按钮重新盖住。
 */

function barOf(page) {
  try {
    if (page && typeof page.getTabBar === 'function') {
      const bar = page.getTabBar();
      if (bar && typeof bar.setData === 'function') return bar;
    }
  } catch (e) { /* 非 tabBar 页面或组件未就绪，忽略 */ }
  return null;
}

// 页面实例上记录「当前打开的弹层」，跨 onShow / 弹层嵌套都成立
function openMarks(page) {
  if (!page.__openSheets) page.__openSheets = {};
  return page.__openSheets;
}

function anyOpen(page) {
  return Object.keys(openMarks(page)).length > 0;
}

function setTabBarHidden(page, hidden) {
  const bar = barOf(page);
  if (bar) bar.setData({ hidden: !!hidden });
}

// 弹层统一开关：写 data[name]，并据打开中的弹层集合决定 tabBar 显隐
function applySheet(page, name, on, extra) {
  const marks = openMarks(page);
  if (on) {
    marks[name] = true;
    // 用户主动打开任何弹层（设置 / 邮箱 / 改密 …）→ 本次启动不再弹公告。
    // 公告请求是 onShow 异步发出的，若只在「弹层已打开」时才判断，仍存在「点击那一刻公告先落地」的竞态。
    try {
      const app = getApp();
      if (app && app.globalData) app.globalData.userActed = true;
    } catch (e) { /* 非页面环境忽略 */ }
  } else delete marks[name];
  setTabBarHidden(page, anyOpen(page));
  const patch = Object.assign({}, extra || {});
  patch[name] = !!on;
  page.setData(patch);
}

// onShow 恢复 tabBar：仅当没有弹层打开时才显示
function restoreTabBar(page, selected) {
  const bar = barOf(page);
  if (!bar) return;
  // 「风采」入口显隐依赖后台开关（app.globalData.showcaseEnabled）：
  // 配置是异步拉取的，tabBar 组件可能先于配置 attached，这里每次页面显示都校正一次。
  if (typeof bar.syncShowcase === 'function') {
    try { bar.syncShowcase(); } catch (e) { /* ignore */ }
  }
  bar.setData({ selected: selected, hidden: anyOpen(page) });
}

module.exports = { applySheet, restoreTabBar };
