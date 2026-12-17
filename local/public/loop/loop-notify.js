'use strict';
// 回环的「做完了 / 等你确认」提醒（设置 → 通知）。窗口在前台：右下角轻提示；不在前台：系统通知
// （Windows 走本机 /api/loop-notify，别的系统退回浏览器通知）。每次只和上一次读到的比，第一次读只当基线；
// 数量不写进窗口标题（标题另有一路管）。手机页有自己的推送，这里不管。比较规则在 LPUX.noteDiff（loop-ux.js）。
(() => {
  const UX = window.LPUX;
  if (!UX || !UX.noteDiff) return;
  const PREF = { done: ['lp.notify.done', '1'], wait: ['lp.notify.wait', '1'], sound: ['lp.notify.sound', '0'] };
  const pref = (k) => { try { return (localStorage.getItem(PREF[k][0]) ?? PREF[k][1]) === '1'; } catch { return PREF[k][1] === '1'; } };
  const setPref = (k, on) => { try { localStorage.setItem(PREF[k][0], on ? '1' : '0'); } catch { /* 存不了就只管这一次 */ } };
  const phone = () => Boolean(window.LoopPhone || document.documentElement.dataset.phone === '1');
  const EVERY = 8000;
  const N = { prev: null, timer: 0, audio: null };

  async function read(done, wait) {
    const get = (p) => vps(p).catch(() => null);
    const [st, sum, cs] = await Promise.all([done ? get('/flow/status') : null, wait ? get('/flow/summary') : null, done ? get('/flow/code/sessions') : null]);
    let needs = Array.isArray(sum?.needs) ? sum.needs : null;
    if (needs && typeof ndHeld === 'function') needs = ndHeld(needs); // 用户在「需要你处理」里先放着的，不再提醒
    return UX.noteSnap({ jobs: Array.isArray(st?.jobs) ? st.jobs : null, needs, sessions: Array.isArray(cs?.list) ? cs.list : null });
  }

  // 正开着看的那一单 / 那个会话，在前台时不用再提醒
  function looking(e) {
    const L = window.LPT;
    if (!L) return false;
    if (e.kind === 'code' || e.code) return L.mode === 'code' && window.lpCode?.ctx?.().code === e.id;
    return L.mode === 'task' && L.job === e.id;
  }

  function chime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const a = N.audio || (N.audio = new AC());
      if (a.state === 'suspended') a.resume().catch(() => {});
      [[880, 0], [660, 0.14]].forEach(([f, at]) => {
        const o = a.createOscillator(), g = a.createGain(), t = a.currentTime + at;
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.06, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        o.connect(g).connect(a.destination); o.start(t); o.stop(t + 0.24);
      });
    } catch { /* 出不了声就算了 */ }
  }

  async function system(t) {
    let r = null;
    try { r = await api('/api/loop-notify', { method: 'POST', body: t }); } catch { r = null; }
    if (r?.shown || r?.busy) return true;
    // 不是 Windows，或系统通知没弹出来：用户允许过浏览器通知就用它
    try {
      if (window.Notification && Notification.permission === 'granted') {
        const n = new Notification(t.title, { body: t.body, tag: 'lp-notify' });
        n.onclick = () => { window.focus(); n.close(); };
        return true;
      }
    } catch { /* 不支持就算了 */ }
    return false;
  }

  function tell(evs) {
    const front = document.visibilityState === 'visible' && document.hasFocus();
    if (front) evs = evs.filter((e) => !looking(e));
    if (!evs.length) return;
    const label = (k) => window.lpNeedTest?.needLabel?.({ kind: k })?.[0];
    const t = UX.noteText(evs, label);
    if (pref('sound')) chime();
    if (front) {
      const lines = t.body.split('\n');
      toast(evs.length === 1 ? (evs[0].cat === 'wait' ? '等你确认 · ' : '') + lines[0] : `${evs.length} 件事：${lines.slice(0, 2).join('；')}${evs.length > 2 ? '…' : ''}`, evs.some((e) => e.bad) ? 'err' : 'ok');
    } else system(t);
  }

  async function tick() {
    N.timer = 0;
    const done = pref('done'), wait = pref('wait');
    try {
      if (phone() || (!done && !wait)) { N.prev = null; return; }
      const cur = await read(done, wait);
      // 开关刚改过：这一轮只当基线
      const evs = N.prev && N.prev.done === done && N.prev.wait === wait ? UX.noteDiff(N.prev.snap, cur) : [];
      N.prev = { snap: cur, done, wait };
      const want = evs.filter((e) => (e.cat === 'wait' ? wait : done));
      if (want.length) tell(want);
    } catch { /* 读失败等下一轮 */ } finally { N.timer = setTimeout(tick, EVERY); }
  }

  // 设置页打开开关时：不是 Windows 的话先要浏览器通知的权限（要在点击里要）
  function ask() {
    try { if (window.Notification && Notification.permission === 'default' && !/Windows/i.test(navigator.userAgent)) Notification.requestPermission().catch(() => {}); } catch { /* 不支持就算了 */ }
  }
  async function test() {
    const t = { title: '回环 · 试一下', body: '单子做完或等你确认时，会这样提醒' };
    if (pref('sound')) chime();
    return system(t);
  }

  N.timer = setTimeout(tick, 3000);
  window.lpNotify = { pref, setPref, ask, test, tick, chime };
})();
