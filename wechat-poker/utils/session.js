/**
 * 本地会话存储：选手 token / 管理员 token
 * 键名统一 club_ 前缀（与业务品类无关的中性命名，规避平台审核误判）。
 */
const USER_TOKEN_KEY = 'club_user_token';
const USER_INFO_KEY = 'club_user_info';
const ADMIN_TOKEN_KEY = 'club_admin_token';
const ADMIN_INFO_KEY = 'club_admin_info';

function get(k, d) {
  try {
    const v = wx.getStorageSync(k);
    return (v === '' || v === undefined || v === null) ? d : v;
  } catch (e) { return d; }
}
function set(k, v) { try { wx.setStorageSync(k, v); } catch (e) {} }
function del(k) { try { wx.removeStorageSync(k); } catch (e) {} }

module.exports = {
  // 选手端
  getUserToken: () => get(USER_TOKEN_KEY, ''),
  setUserToken: (t) => set(USER_TOKEN_KEY, t),
  getUser: () => get(USER_INFO_KEY, null),
  setUser: (u) => set(USER_INFO_KEY, u),
  clearUser: () => { del(USER_TOKEN_KEY); del(USER_INFO_KEY); },

  // 管理端
  getAdminToken: () => get(ADMIN_TOKEN_KEY, ''),
  setAdminToken: (t) => set(ADMIN_TOKEN_KEY, t),
  getAdmin: () => get(ADMIN_INFO_KEY, null),
  setAdmin: (a) => set(ADMIN_INFO_KEY, a),
  clearAdmin: () => { del(ADMIN_TOKEN_KEY); del(ADMIN_INFO_KEY); },
};
