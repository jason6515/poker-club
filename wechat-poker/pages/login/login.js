const { request, toastError } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const { AGREEMENT, PRIVACY } = require('../../utils/agreement.js');

const app = getApp();

// 本地兜底的法律文本（离线或接口不可用时使用；服务端 /api/legal 为权威来源）
const FALLBACK_LEGAL = { agreement: AGREEMENT, privacy: PRIVACY };

Page({
  data: {
    mode: 'login',          // login | register | reset
    loginMode: 'password',  // password | emailcode | phonecode
    resetChannel: 'email',  // email | phone
    form: {
      account: '', password: '',
      nickname: '', username: '', phone: '', phoneCode: '', email: '', code: '', newPassword: '',
    },
    clubName: '智竞俱乐部',
    logo: '',          // 自定义 Logo（dataURL 或 emoji/短文本）
    logoIsImg: false,  // Logo 是否为图片（决定 <image> 还是文字）
    sending: false,
    cooldown: 0,
    loading: false,
    agreed: true,
    // 渠道可用性：未就绪时对应的验证码入口隐藏 / 置灰（服务端同样会放宽校验）
    smsReady: false,
    emailReady: true,
    // 用户服务协议 / 隐私政策
    showLegal: false,
    legalKind: 'agreement',
    legalDoc: AGREEMENT,
    legalDocs: FALLBACK_LEGAL,
  },

  onLoad() {
    console.log('[ClubApp] 登录页 onLoad（逻辑层已运行）');
    const g = app.globalData;
    // 已登录直接进赛事页。三条硬约束（都是踩过的坑，勿删）：
    //  1) 必须延迟到启动路由完成后再跳：onLoad 里同步 wx.switchTab 会与 appLaunch 抢路由；
    //  2) 每次启动最多自动跳一次（autoJumpTried）——本地 token 若已被服务端判为失效，
    //     会形成「登录页 → 赛事页 →(401) 登录页」无限横跳：页面不断重建，卡到点哪儿都没反应；
    //  3) 刚因令牌失效被踢回来时不再跳（sessionExpired），让用户留在登录页重新登录。
    if (session.getUserToken() && !g.sessionExpired && !g.autoJumpTried) {
      g.autoJumpTried = true;
      // 已登录 → 用户中心（「我的」）。与 web 端一致：域名/入口访问未登录进登录页、已登录进用户中心。
      setTimeout(() => { wx.switchTab({ url: '/pages/mine/mine' }); }, 0);
      return;
    }
    // 因令牌失效被踢回来：明确告知原因（旧版本是静默横跳，用户只感觉「点哪儿都没反应」）
    if (g.sessionExpired) wx.showToast({ title: '登录已失效，请重新登录', icon: 'none', duration: 2500 });
    g.sessionExpired = false;   // 已回到登录页：复位，登录成功后再正常自动跳转
    // 法律文本：优先取服务端（web / 小程序同一份正文），失败则用本地兜底
    request('/api/legal').then(res => {
      if (res && res.agreement && res.privacy) {
        const docs = { agreement: res.agreement, privacy: res.privacy };
        this.setData({ legalDocs: docs, legalDoc: docs[this.data.legalKind] || res.agreement });
      }
    }).catch(() => {});
    request('/api/config').then(res => {
      if (!res) return;
      const patch = {};
      if (res.clubName) {
        patch.clubName = res.clubName;
        app.globalData.clubName = res.clubName;
        wx.setNavigationBarTitle({ title: res.clubName });
      }
      // 自定义 Logo（后台配置）：图片走 <image>，emoji/短文本走文字徽标
      const logo = (res && res.logo) || '';
      patch.logo = logo;
      patch.logoIsImg = /^data:image\//.test(logo);
      app.globalData.logo = logo;
      if (typeof res.showcaseEnabled === 'boolean') app.globalData.showcaseEnabled = res.showcaseEnabled;
      // smsReady / emailReady 决定「手机验证码 / 邮箱验证码」入口是否可用
      // smsReady 字段名沿用（模板多处引用），取值改按后台「手机验证码登录/注册/找回」总开关
  if (typeof res.phoneAuth === 'boolean') patch.smsReady = res.phoneAuth;
  else if (typeof res.smsReady === 'boolean') patch.smsReady = res.smsReady;
      if (typeof res.emailReady === 'boolean') patch.emailReady = res.emailReady;
      this.setData(patch);
    }).catch(() => {});
  },

  onInput(e) {
    // 兜底取 dataset：真机/模拟器在个别合成事件下 currentTarget 可能缺失，
    // 直接取会抛 TypeError 并被静默吞掉，表现为「输入没反应」
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const field = ds.field;
    if (!field || !e || !e.detail) return;
    this.setData({ ['form.' + field]: e.detail.value });
  },

  setMode(e) {
    const mode = e.currentTarget.dataset.mode;
    // 邮箱服务不可用但短信可用时，找回密码默认落在手机渠道，避免切到无服务的一侧
    const patch = { mode };
    if (mode === 'reset' && !this.data.emailReady && this.data.smsReady) patch.resetChannel = 'phone';
    this.setData(patch);
  },

  setLoginMode(e) {
    this.setData({ loginMode: e.currentTarget.dataset.mode });
  },

  setResetChannel(e) {
    this.setData({ resetChannel: e.currentTarget.dataset.ch });
  },

  toggleAgree() { this.setData({ agreed: !this.data.agreed }); },
  noop() {},

  // ---------- 用户服务协议 / 隐私政策 ----------
  openLegal(kind) {
    const docs = this.data.legalDocs || FALLBACK_LEGAL;
    this.setData({ showLegal: true, legalKind: kind, legalDoc: docs[kind] || docs.agreement });
  },
  openAgreement() { this.openLegal('agreement'); },
  openPrivacy() { this.openLegal('privacy'); },
  switchLegal(e) {
    const kind = e.currentTarget.dataset.kind;
    const docs = this.data.legalDocs || FALLBACK_LEGAL;
    this.setData({ legalKind: kind, legalDoc: docs[kind] || docs.agreement });
  },
  closeLegal() { this.setData({ showLegal: false }); },
  agreeAccept() {
    this.setData({ agreed: true, showLegal: false });
    wx.showToast({ title: '已同意用户服务协议与隐私政策', icon: 'none' });
  },

  // 验证码倒计时（邮箱 / 手机共用）
  _startCooldown() {
    let cd = 60;
    this.setData({ cooldown: cd });
    const timer = setInterval(() => {
      cd -= 1;
      this.setData({ cooldown: cd });
      if (cd <= 0) clearInterval(timer);
    }, 1000);
  },

  // 发送邮箱验证码
  async sendCode(e) {
    const purpose = e.currentTarget.dataset.purpose || 'register';
    const email = (this.data.form.email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return wx.showToast({ title: '请先填写正确的邮箱', icon: 'none' });
    }
    if (this.data.sending || this.data.cooldown > 0) return;
    this.setData({ sending: true });
    try {
      await request('/api/email/send-code', { method: 'POST', data: { email, purpose } });
      wx.showToast({ title: '验证码已发送，请查收邮箱', icon: 'none' });
      this._startCooldown();
    } catch (err) {
      toastError(err);
    } finally {
      this.setData({ sending: false });
    }
  },

  // 发送手机验证码
  async sendPhoneCode(e) {
    const purpose = e.currentTarget.dataset.purpose || 'register';
    const phone = (this.data.form.phone || '').trim();
    if (!/^1\d{10}$/.test(phone)) {
      return wx.showToast({ title: '请先填写正确的 11 位手机号', icon: 'none' });
    }
    if (this.data.sending || this.data.cooldown > 0) return;
    this.setData({ sending: true });
    try {
      await request('/api/phone/send-code', { method: 'POST', data: { phone, purpose } });
      wx.showToast({ title: '验证码已发送，请查收短信', icon: 'none' });
      this._startCooldown();
    } catch (err) {
      toastError(err);
    } finally {
      this.setData({ sending: false });
    }
  },

  async submit() {
    if (this.data.loading) return;
    if (!this.data.agreed) return wx.showToast({ title: '请先阅读并同意用户服务协议与隐私政策', icon: 'none' });
    const f = this.data.form;
    const mode = this.data.mode;
    this.setData({ loading: true });
    try {
      let res;
      if (mode === 'register') {
        if (!f.nickname.trim()) throw new Error('请输入昵称');
        if (f.username.trim() && !/^[A-Za-z0-9_.\-!#$%^&*+=]{3,20}$/.test(f.username.trim())) throw new Error('账号名需 3-20 位字母/数字/符号（不含中文）');
        if (!/^1\d{10}$/.test(f.phone.trim())) throw new Error('请输入正确的 11 位手机号');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.trim())) throw new Error('请输入正确的邮箱地址');
        if (this.data.smsReady && !f.phoneCode.trim()) throw new Error('请输入手机验证码');
        if (this.data.emailReady && !f.code.trim()) throw new Error('请输入邮箱验证码');
        if (f.password.length < 6) throw new Error('密码至少 6 位');
        res = await request('/api/register', {
          method: 'POST',
          data: {
            nickname: f.nickname.trim(),
            username: f.username.trim(),
            phone: f.phone.trim(),
            phoneCode: f.phoneCode.trim(),
            email: f.email.trim(),
            code: f.code.trim(),
            password: f.password,
          },
        });
      } else if (mode === 'reset') {
        if (f.newPassword.length < 6) throw new Error('新密码至少 6 位');
        if (this.data.resetChannel === 'phone') {
          if (!/^1\d{10}$/.test(f.phone.trim())) throw new Error('请输入正确的 11 位手机号');
          if (!f.phoneCode.trim()) throw new Error('请输入手机验证码');
          await request('/api/reset-password-by-phone', {
            method: 'POST',
            data: { phone: f.phone.trim(), code: f.phoneCode.trim(), newPassword: f.newPassword },
          });
        } else {
          if (!f.email.trim()) throw new Error('请输入邮箱');
          if (!f.code.trim()) throw new Error('请输入邮箱验证码');
          await request('/api/reset-password', {
            method: 'POST',
            data: { email: f.email.trim(), code: f.code.trim(), newPassword: f.newPassword },
          });
        }
        wx.showToast({ title: '密码已重置，请用新密码登录', icon: 'none' });
        this.setData({ mode: 'login', 'form.password': '', 'form.code': '', 'form.phoneCode': '' });
        return;
      } else if (this.data.loginMode === 'phonecode') {
        if (!/^1\d{10}$/.test(f.phone.trim())) throw new Error('请输入正确的 11 位手机号');
        if (!f.phoneCode.trim()) throw new Error('请输入手机验证码');
        res = await request('/api/login-phone-code', {
          method: 'POST',
          data: { phone: f.phone.trim(), code: f.phoneCode.trim() },
        });
      } else if (this.data.loginMode === 'emailcode') {
        if (!f.email.trim()) throw new Error('请输入邮箱');
        if (!f.code.trim()) throw new Error('请输入邮箱验证码');
        res = await request('/api/login-email-code', {
          method: 'POST',
          data: { email: f.email.trim(), code: f.code.trim() },
        });
      } else {
        if (!f.account.trim()) throw new Error('请输入账号 / 手机号 / 邮箱');
        res = await request('/api/login', {
          method: 'POST',
          data: { account: f.account.trim(), password: f.password },
        });
      }
      if (res && res.token) {
        session.setUserToken(res.token);
        session.setUser(res.user);
        app.globalData.user = res.user;
        wx.showToast({ title: '登录成功', icon: 'success' });
        // 登录成功 → 用户中心（与 web 端「已登录进用户中心」保持一致）
        setTimeout(() => wx.switchTab({ url: '/pages/mine/mine' }), 500);
      }
    } catch (err) {
      toastError(err);
    } finally {
      this.setData({ loading: false });
    }
  },
});
