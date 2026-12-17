'use strict';
// 手机 App 专用（build-web.js 把它放在网页推送脚本 m-push.js 的位置，紧跟 m.js 之后跑）。
// 只补网页做不了的：用 App 自带的扫码配对。界面、加密和能不能做某件事都还在手机壳和电脑那边。
(function () {
  const $ = (id) => document.getElementById(id);
  // m.js 给提醒脚本留的令牌入口：在挂上电脑界面之前取走并删掉（和 m-push.js 一样），之后的常驻通知再用。
  const pushLink = globalThis.LoopPhonePushLink;
  try { delete globalThis.LoopPhonePushLink; } catch { /* 删不掉也只是多一个读令牌的入口 */ }
  void pushLink;

  const site = new URL(globalThis.LoopPhoneBase).origin;
  const tauri = globalThis.__TAURI__;
  const scanBtn = $('b-scan');
  const msg = $('pair-msg');

  // 手机壳的提示写的是「用手机相机扫」——在 App 里要用下面的按钮，系统相机扫了会去浏览器。
  const fix = () => {
    const t = msg.textContent;
    if (t.includes('用手机相机扫二维码')) msg.textContent = t.replace('用手机相机扫二维码', '点下面的「扫一扫」扫电脑上的二维码');
  };
  new MutationObserver(fix).observe(msg, { childList: true, characterData: true, subtree: true });
  fix();

  function say(text) { msg.textContent = text; }

  // 二维码内容是 https://云端/m#配对编号.配对码.密钥。只认打包时写死的那个云端，别的站点的码不接。
  function pairHash(content) {
    let u;
    try { u = new URL(String(content || '').trim()); } catch { return ''; }
    if (u.origin !== site || u.pathname !== '/m' || u.search || !/^#rp_[\w-]{12}\.[^.]+\.[\w-]{43}$/.test(u.hash)) return '';
    return u.hash;
  }

  const scanner = (cmd, args) => tauri.core.invoke('plugin:barcode-scanner|' + cmd, args);
  const root = document.documentElement;
  const scanUi = $('scan-ui'), camSettings = $('b-cam-settings');
  function scanning(on) { root.classList.toggle('lp-scanning', on); scanUi.hidden = !on; }
  $('b-scan-cancel').addEventListener('click', () => { scanner('cancel').catch(() => {}); scanning(false); });
  camSettings.addEventListener('click', () => { scanner('open_app_settings').catch(() => {}); });

  async function scan() {
    if (!tauri?.core?.invoke) return say('这里没有扫码功能，请用回环 App 打开。');
    scanBtn.disabled = true;
    let step = '要相机权限'; // 出错时说清楚卡在哪一步（真机上看不到日志）
    try {
      // 插件的 scan 不会自己要相机权限（没权限直接报错），先要一次；拒绝过就只能去系统设置里开
      const perm = await scanner('request_permissions');
      step = '打开相机';
      if (perm?.camera !== 'granted') {
        camSettings.hidden = false;
        return say('要先允许回环用相机才能扫码：点「去设置里允许相机」，在权限里打开相机，再回来点「扫一扫」。');
      }
      camSettings.hidden = true;
      // 相机画面放在网页后面、网页变透明（插件的 windowed 模式）。不用全屏模式：那种相机盖在整个网页上，
      // 相机没起来（有的手机系统会悄悄拦）就只剩黑屏、连取消都点不到。
      scanning(true);
      let r;
      try { r = await scanner('scan', { windowed: true, formats: ['QR_CODE'] }); } finally { scanning(false); }
      const hash = pairHash(r?.content);
      if (!hash) return say(/^https?:/i.test(r?.content || '') && !String(r.content).startsWith(site + '/')
        ? '这个二维码不是回环官方云端的。自己搭的云端请用手机浏览器扫码打开。'
        : '这不是回环的配对二维码。在电脑上打开回环 → 设置 → 手机接力 → 配对手机，再扫一次。');
      // 交给手机壳原来的扫码入口：它读完地址里的密钥就从地址栏和历史里抹掉
      location.hash = hash;
      location.reload();
    } catch (e) {
      const t = String(e?.message || e || '');
      if (/permission|denied/i.test(t)) camSettings.hidden = false;
      say(/cancel/i.test(t) ? '没扫，想配对时再点「扫一扫」。' : /permission|denied/i.test(t) ? '要先允许回环用相机才能扫码：点「去设置里允许相机」。' : '没扫成（' + step + '时）：' + t);
    } finally { scanBtn.disabled = false; }
  }
  scanBtn.addEventListener('click', scan);

  globalThis.LoopPhoneApp = Object.freeze({ pairHash });
})();
