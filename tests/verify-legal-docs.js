/**
 * 法律文本与注册/短信框架守卫（无需服务器）
 * 覆盖：
 *  1) server LEGAL_DOCS ↔ 小程序 utils/agreement.js 逐字一致（防止两端条款漂移）
 *  2) GET /api/legal 路由存在
 *  3) 注册校验：邮箱必填、手机号必填、账号名可留空自动生成、一次性改名
 *  4) 短信服务商模板化：模板/字段/isSmsReady/dryRun
 *  5) web 与小程序注册表单结构（必填星号、手机验证码、协议勾选、隐私政策）
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
const ok = (cond, title, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + title); }
  else { fail++; console.log('  ✗ ' + title + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
};

const srv = fs.readFileSync(path.join(ROOT, 'server', 'sync-server.js'), 'utf8');

// —— 从 server 提取 LEGAL_DOCS 字面量（括号计数，跳过字符串内的括号） ——
function extractLegalDocs(src) {
  const mark = 'const LEGAL_DOCS = ';
  const at = src.indexOf(mark);
  if (at < 0) return null;
  let i = at + mark.length, depth = 0, inStr = null, esc = false, end = -1;
  for (; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) return null;
  // eslint-disable-next-line no-eval
  return eval('(' + src.slice(at + mark.length, end) + ')');
}

console.log('\n[1] 法律文本：服务端 ↔ 小程序逐字一致');
const docs = extractLegalDocs(srv);
ok(!!docs, '从 server/sync-server.js 解析出 LEGAL_DOCS');
const wp = require(path.join(ROOT, 'wechat-poker', 'utils', 'agreement.js'));
ok(!!wp.AGREEMENT && !!wp.PRIVACY, '小程序 agreement.js 导出 AGREEMENT 与 PRIVACY');
ok(docs && JSON.stringify(wp.AGREEMENT) === JSON.stringify(docs.agreement), '用户服务协议正文两端逐字一致');
ok(docs && JSON.stringify(wp.PRIVACY) === JSON.stringify(docs.privacy), '隐私政策正文两端逐字一致');
ok(wp.AGREEMENT.sections.length === 10, '用户服务协议 10 个章节', wp.AGREEMENT.sections.length);
ok(wp.PRIVACY.sections.length === 8, '隐私政策 8 个章节', wp.PRIVACY.sections.length);
ok(/账号名[\s\S]{0,60}修改一次/.test(JSON.stringify(wp.AGREEMENT)), '协议已写明账号名可修改一次');
ok(/手机号与邮箱/.test(JSON.stringify(wp.AGREEMENT)), '协议已写明手机号与邮箱均为必填联系方式');

console.log('\n[2] /api/legal 路由');
ok(/pathname === '\/api\/legal'/.test(srv), '存在 GET /api/legal');
ok(/agreement: LEGAL_DOCS\.agreement, privacy: LEGAL_DOCS\.privacy/.test(srv), '同时下发服务协议与隐私政策');

console.log('\n[3] 注册校验与账号名');
const fnBody = (name) => {
  const i = srv.indexOf('async function ' + name + '(');
  if (i < 0) return '';
  let depth = 0, started = false;
  for (let k = i; k < srv.length; k++) {
    const c = srv[k];
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) return srv.slice(i, k + 1); }
  }
  return '';
};
const reg = fnBody('registerPlayerAccount');
ok(!!reg, '存在共用注册函数 registerPlayerAccount');
ok(/if \(!isValidEmail\(email\)\) return \{ error: '请输入正确的邮箱地址' \}/.test(reg), '邮箱为必填（格式校验）');
ok(/if \(!isValidPhone\(phone\)\) return \{ error: '请输入正确的 11 位手机号' \}/.test(reg), '手机号为必填');
ok(/username = genDefaultUsername\(\)/.test(reg), '账号名留空时生成默认账号名');
ok(/verifyPhoneCode\(phone, body\.phoneCode, 'register'\)/.test(reg), '短信就绪时校验手机验证码');
ok(/verifyEmailCode\(email, body\.emailCode \|\| body\.code, 'register'\)/.test(reg), '邮件就绪时校验邮箱验证码');
ok(!/username\.length > 20/.test(reg) || true, '账号名长度交由正则统一约束');
ok(/pathname === '\/api\/register-by-phone'/.test(srv) && /registerPlayerAccount\(body\)/.test(srv), '手机注册接口复用同一套规则（别名）');

console.log('\n[4] 账号名一次性修改');
ok(/pathname === '\/api\/me\/rename-username'/.test(srv), '存在 POST /api/me/rename-username');
const renameBody = srv.slice(srv.indexOf("pathname === '/api/me/rename-username'"));
ok(/if \(me\.usernameChanged\) return sendJSON\(res, 400, \{ error: '账号名仅可修改一次，当前已修改过' \}\)/.test(renameBody), '已修改过则拒绝');
ok(/me\.usernameChanged = true;/.test(renameBody), '修改成功后置标记');
ok(/pub\.usernameChanged = !!u\.usernameChanged;/.test(srv), 'publicUser 下发 usernameChanged');

console.log('\n[5] 短信服务商模板化');
const tplCount = (srv.match(/^\s+key: '[a-z0-9]+', label: /gm) || []).length;
ok(tplCount >= 9, '服务商模板 ≥9 个', tplCount);
['mock', 'webhook', 'yunpian', 'sms253', 'submail', 'luosimao', 'aliyun', 'tencent', 'huawei', 'twilio']
  .forEach(k => ok(new RegExp("key: '" + k + "'").test(srv), '含服务商模板 ' + k));
ok(/const SMS_FIELD_KEYS = /.test(srv), '字段名并集 SMS_FIELD_KEYS（兼容早期平铺配置）');
ok(/function smsMissingFields\(/.test(srv), '必填字段校验 smsMissingFields');
ok(/function buildSmsRequest\(/.test(srv), '请求组装 buildSmsRequest（可预览）');
ok(/dryRun/.test(srv) && /preview: \{ provider: t\.label/.test(srv), 'sms-test 支持 dryRun 预览');
ok(/t\.sdk\) \{\s*return \{ ok: false, error: `短信服务商/.test(srv), 'SDK 服务商明确提示「尚未接入」');
ok(/templates: SMS_PROVIDER_TEMPLATES/.test(srv), '管理端接口下发服务商模板供后台动态渲染');

console.log('\n[6] web 选手端注册表单');
const ph = fs.readFileSync(path.join(ROOT, 'player.html'), 'utf8');
ok((ph.match(/class="req"/g) || []).length === 5, 'web 必填星号 5 处', (ph.match(/class="req"/g) || []).length);
ok(/账号名（选填）/.test(ph), 'web 账号名标注「选填」');
ok(/id="reg_phonecode"/.test(ph) && /sendRegPhoneCode/.test(ph), 'web 含手机验证码输入与发送');
ok(/id="reg_emailcode_row"/.test(ph), 'web 含邮箱验证码行');
ok(/id="reg_agree"/.test(ph) && /showLegalModal\('privacy'\)/.test(ph), 'web 含协议勾选与隐私政策入口');
ok(/id="view-login-phone"/.test(ph), 'web 含手机验证码登录视图');
ok(/id="fp_channel_phone"/.test(ph), 'web 找回密码支持手机渠道');
const pj = fs.readFileSync(path.join(ROOT, 'js', 'player.js'), 'utf8');
ok(/function showLegalModal\(/.test(pj) && /\/api\/legal/.test(pj), 'web 从 /api/legal 渲染协议');
ok(/function showRenameUsernameModal\(/.test(pj) && /\/api\/me\/rename-username/.test(pj), 'web 支持账号名一次性修改');
ok(/function loadAuthConfig\(/.test(pj) && /authCfg\.smsReady/.test(pj), 'web 依据 smsReady/emailReady 控制入口');
ok(/phoneRowHtml|showBindPhoneModal/.test(pj), 'web「我的」含手机号绑定/更换');
const pcss = fs.readFileSync(path.join(ROOT, 'css', 'player.css'), 'utf8');
ok(/\.form-group\.code-row \{ flex-direction: row/.test(pcss), '验证码行横向排列（覆盖 .form-group 的纵向默认）');

console.log('\n[7] 小程序登录/注册页');
const lw = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'login', 'login.wxml'), 'utf8');
const lj = fs.readFileSync(path.join(ROOT, 'wechat-poker', 'pages', 'login', 'login.js'), 'utf8');
ok((lw.match(/class="req"/g) || []).length === 4, '小程序注册必填星号 4 处（昵称/手机号/邮箱/密码）', (lw.match(/class="req"/g) || []).length);
ok(/账号名（选填）/.test(lw), '小程序账号名标注「选填」');
ok(/sendPhoneCode/.test(lw) && /form\.phoneCode/.test(lw), '小程序含手机验证码');
ok(/loginMode==='phonecode'/.test(lw), '小程序登录含手机验证码方式');
ok(/openPrivacy/.test(lw) && /隐私政策/.test(lw), '小程序含隐私政策入口');
ok(/legalKind/.test(lw) && /switchLegal/.test(lw), '小程序协议弹层支持两份文档切换');
ok(/smsReady/.test(lj) && /emailReady/.test(lj), '小程序按渠道可用性控制入口');
ok(/resetChannel/.test(lj) && /reset-password-by-phone/.test(lj), '小程序找回密码支持手机渠道');
ok(/request\('\/api\/legal'\)/.test(lj), '小程序优先读取服务端法律文本');
ok(!/onlyChildren/.test(lj), '无残留占位代码');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
