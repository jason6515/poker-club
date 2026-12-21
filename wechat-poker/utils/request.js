/**
 * 网络请求封装：统一拼接服务器地址、错误处理、鉴权头。
 */
const config = require('../config.js');
const session = require('./session.js');

function request(path, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  // 候选地址：主 HOST + 备用 HOST（主连不上再试备用）
  const hosts = [config.host].concat(config.fallbackHosts || []).filter(Boolean);
  const header = Object.assign(
    { 'Content-Type': 'application/json' },
    config.apiKey ? { 'X-API-Key': config.apiKey } : {},
    opts.header || {}
  );
  return attemptRequest(hosts, path, method, opts, header, 0);
}

// 最近一次成功请求的服务器主机：供 absUrl() 把服务端相对 URL 补全为绝对地址（小程序 image/downloadFile 不支持相对路径）
let activeHost = null;

// 相对路径 → 绝对 URL：优先用「实际连通的主机」，否则回退主 HOST
function absUrl(pathOrUrl) {
  const s = String(pathOrUrl || '');
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s; // 已是绝对地址
  const host = activeHost || config.host;
  return 'http://' + host + ':' + config.port + (s.charAt(0) === '/' ? s : '/' + s);
}

function attemptRequest(hosts, path, method, opts, header, idx) {
  return new Promise((resolve, reject) => {
    if (idx >= hosts.length) {
      reject(new Error('网络异常：无法连接服务器，请检查服务器地址与网络'));
      return;
    }
    const url = 'http://' + hosts[idx] + ':' + config.port + path;
    wx.request({
      url,
      method,
      data: opts.data || undefined,
      header,
      timeout: 15000,
      success(res) {
        const data = res.data || {};
        if (res.statusCode >= 200 && res.statusCode < 300) {
          activeHost = hosts[idx]; // 记录实际连通的主机（备用地址切换后仍正确）
          resolve(data);
        } else if (res.statusCode === 401 && data && /API Key/i.test(data.error || '')) {
          // API Key 鉴权失败：明确报错，不重试（服务器可达但 key 不对）
          const err = new Error(data.error || 'API Key 校验失败');
          err.status = 401;
          err.data = data;
          reject(err);
        } else {
          const err = new Error(data.error || ('请求失败(' + res.statusCode + ')'));
          err.status = res.statusCode;
          err.data = data;
          reject(err);
        }
      },
      fail(err) {
        // 网络层失败（连不上）：尝试下一个备用地址
        attemptRequest(hosts, path, method, opts, header, idx + 1).then(resolve, reject);
      },
    });
  });
}

// 选手端请求：自动附加 token
function userRequest(path, options) {
  const opts = options || {};
  const method = opts.method || 'POST';
  const data = Object.assign({}, opts.data || {});
  const token = opts.token || session.getUserToken();
  if (method === 'GET') {
    const qs = Object.keys(data).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(data[k])).join('&');
    const sep = path.indexOf('?') >= 0 ? '&' : '?';
    const full = path + (qs ? sep + qs : '') + (token ? (qs ? '&' : '?') + 'token=' + encodeURIComponent(token) : '');
    return request(full, { method: 'GET' });
  }
  data.token = token;
  return request(path, { method, data });
}

// 管理端请求：自动附加 x-admin-token
function adminRequest(path, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  return request(path, {
    method,
    data: opts.data,
    header: Object.assign({ 'x-admin-token': opts.token || session.getAdminToken() }, opts.header || {}),
  });
}

// 统一错误提示
function toastError(e) {
  const msg = (e && e.message) ? e.message : '操作失败';
  wx.showToast({ title: msg, icon: 'none', duration: 2400 });
}

module.exports = { request, userRequest, adminRequest, toastError, absUrl };
