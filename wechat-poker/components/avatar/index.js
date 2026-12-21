/**
 * 通用头像组件：
 * - src 为 base64 dataURL 或 http(s) 地址 → 显示图片；
 * - src 为 emoji / 短文本（如「🐯」「A」）→ 按文字渲染（服务器允许 ≤20 字符的 emoji 头像）；
 * - 都没有 → 显示昵称首字。
 */
Component({
  properties: {
    name: { type: String, value: '' },
    src: { type: String, value: '' },
    size: { type: String, value: 'md' },   // sm | md | lg
  },
  data: { initial: '?', emoji: '', isImage: false },
  observers: {
    'name, src'(name, src) {
      const s = String(src == null ? '' : src).trim();
      const isImage = /^data:image\//.test(s) || /^https?:\/\//.test(s);
      // emoji / 短文本头像：非图片地址且不超过 2 个字符（按 Unicode 码点计，兼容合成 emoji），直接当文字展示
      const emoji = (!isImage && s && Array.from(s).length <= 2) ? s : '';
      const n = String(name == null ? '' : name).trim();
      this.setData({
        isImage,
        emoji,
        initial: n ? n.slice(0, 1) : '?',
      });
    },
  },
  methods: {
    // 图片加载失败（失效的临时路径 / 网络图）→ 自动回退昵称首字，避免出现破图
    onErr() {
      const n = String(this.data.name == null ? '' : this.data.name).trim();
      this.setData({ isImage: false, emoji: '', initial: n ? n.slice(0, 1) : '?' });
    },
  },
});
