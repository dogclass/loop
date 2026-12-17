'use strict';
// 本机语音：听写 + 语音模式（Code 页输入框、Flow 主控对话框共用）。
//   听写：点麦克风开始，再点结束 → 本机识别（Fun-ASR-Nano）→ 词表纠正 → 插到光标处；「··· 取消」丢弃。
//   语音模式（只在 Code 页）：边听边断句 → 识别 → 当一句消息发给当前会话的执行者 → 回复正文朗读 → 读完接着听；朗读时开口就打断。
// 浏览器自带的 SpeechRecognition 在回环窗口（WebView2）里一开始就报 network，所以不用它：录音（getUserMedia）后交给本机服务识别。
// 只在本机窗口出现：手机页、远程打开的页面都不显示。录音只在这台电脑上处理，不落盘、不上传。
(function () {
  const V = window.LPV = {};
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (d, w = 18) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    mic: ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/>'),
    chev: ic('<path d="m7 10 5 5 5-5"/>', 14),
    wave: ic('<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>'),
    right: ic('<path d="m10 7 5 5-5 5"/>', 14),
  };
  const LANG_NAME = { auto: '自动', zh: '中文', en: 'English', yue: '粤语', ja: '日本語', ko: '한국어' };
  const MB = (n) => Math.max(1, Math.round(n / 1048576));
  const isPhone = () => document.documentElement.dataset.phone === '1' || Boolean(window.lpPhone?.inPhone?.()) || typeof window.LoopPhone?.request === 'function';
  // 本机窗口走 caller-auth 的专用回环域名 vpsc-….localhost（*.localhost 浏览器只解析到本机），也算本机
  const loopback = () => !location.hostname || /^(127\.0\.0\.1|localhost|\[::1\])$|\.localhost$/i.test(location.hostname);
  V.can = () => Boolean(typeof S !== 'undefined' && S.features && S.features.voice) && !isPhone() && loopback()
    && Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const say = (m, kind) => (typeof toast === 'function' ? toast(m, kind) : null);

  // ---------------------------------------------------------------- 本机服务
  async function call(p, body, raw) {
    const o = { method: body === undefined && !raw ? 'GET' : 'POST', headers: { 'x-voice': '1' } };
    if (raw) { o.headers['content-type'] = 'application/octet-stream'; o.body = raw; }
    else if (body !== undefined) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
    const r = await fetch('/api/voice/' + p, o); // guard:ok 只给本机窗口（手机页不显示、接口拒手机），要传录音二进制，api() 只收发 JSON
    let j = null;
    try { j = await r.json(); } catch { j = null; }
    if (!r.ok) throw Object.assign(new Error((j && j.error) || '语音服务出错（' + r.status + '）'), { status: r.status, code: j && j.code });
    return j;
  }
  V.call = call;
  V.st = null;
  async function refresh() { V.st = await call('state'); return V.st; }
  V.refresh = refresh;

  // ---------------------------------------------------------------- 录音：麦克风 → 16 kHz 单声道 PCM16
  // 把任意采样率的 Float32 降到 16 kHz（线性插值），输出 Int16Array
  function downsample(f, rate) {
    const ratio = rate / 16000, n = Math.floor(f.length / ratio), out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const x = i * ratio, a = Math.floor(x), t = x - a, v = f[a] + ((f[a + 1] ?? f[a]) - f[a]) * t;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return out;
  }
  V.downsample = downsample;
  const level = (f) => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i] * f[i]; return Math.min(1, Math.sqrt(s / (f.length || 1)) * 6); };

  // 一个打开的麦克风。onLevel(0..1) 给电平；sink(Int16Array) 收数据（不设就只看电平）
  // 用哪个麦克风：在 ▾ 菜单里选，只记在这台电脑的这个窗口里；选的那个拔掉了就回到系统默认
  const MIC_KEY = 'lpv.mic';
  const micPick = () => { try { return localStorage.getItem(MIC_KEY) || ''; } catch { return ''; } };
  V.setMic = (id) => { try { if (id) localStorage.setItem(MIC_KEY, id); else localStorage.removeItem(MIC_KEY); } catch { /* 存不了就只这次不记 */ } };
  async function openMic({ onLevel, sink } = {}) {
    const base = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const pick = micPick();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: pick ? { ...base, deviceId: { exact: pick } } : base }); }
    catch (e) { if (!pick || !['NotFoundError', 'OverconstrainedError'].includes(e && e.name)) throw e; V.setMic(''); stream = await navigator.mediaDevices.getUserMedia({ audio: base }); }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    // 等授权 / 读状态之后才建，可能已经不算「刚点过」，建出来是暂停的：不恢复就一帧声音都收不到（12-16「没听清」）
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(2048, 1, 1); // AudioWorklet 要单独脚本文件，页面的 nonce 规则不放行；这个够用
    const m = { ctx, stream, sink, onLevel, closed: false };
    proc.onaudioprocess = (e) => {
      if (m.closed) return;
      const d = e.inputBuffer.getChannelData(0);
      if (m.onLevel) m.onLevel(level(d));
      if (m.sink) m.sink(downsample(d, ctx.sampleRate));
    };
    src.connect(proc); proc.connect(ctx.destination); // 不接到输出不会触发回调；输出是静音
    m.close = () => {
      if (m.closed) return; m.closed = true;
      try { src.disconnect(); proc.disconnect(); } catch { /* 已断 */ }
      for (const t of stream.getTracks()) t.stop();
      ctx.close().catch(() => {});
    };
    return m;
  }
  V.openMic = openMic;
  const micErr = (e) => {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return '没有麦克风权限：在 Windows「设置 → 隐私 → 麦克风」里允许桌面应用使用麦克风';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return '找不到麦克风';
    if (n === 'NotReadableError') return '麦克风被别的程序占用了';
    return '麦克风没打开：' + ((e && e.message) || e);
  };
  // 识别结果是空的时候，说清是哪一种：没收到声音 / 录到的是静音 / 真没听清
  function emptyWhy(pcm) {
    if (pcm.length < 1600) return '没收到麦克风的声音：再点一次试试，还不行就重开回环';
    let peak = 0; for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
    if (peak < 330) return '录到的几乎是静音，可能用错了麦克风：点麦克风旁的 ▾ →「麦克风」换一个，对着说话看音量条跳不跳';
    return '没听清，再说一次试试';
  }
  V.emptyWhy = emptyWhy;
  // 能用的麦克风（没授权过时没有名字，只列个数）
  async function micList() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); } catch { return []; }
  }
  const joinPcm = (parts) => {
    const n = parts.reduce((s, p) => s + p.length, 0), out = new Int16Array(n);
    let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };

  // 把识别的文字插到光标处：前后是英文 / 数字时补空格；替换选中的部分
  function insertAt(value, start, end, t) {
    const head = value.slice(0, start), tail = value.slice(end);
    const sp = (a, b) => (a && b && /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '');
    const mid = sp(head, t) + t + sp(t, tail);
    return { value: head + mid + tail, caret: head.length + mid.length };
  }
  V.insertAt = insertAt;

  // ---------------------------------------------------------------- 听写
  const MAX_MS = 120000;
  function dictation(input, hints, paint) {
    const d = { state: 'idle', parts: [], mic: null, timer: 0, gen: 0 };
    async function start() {
      if (d.state !== 'idle') return;
      // 先占住 starting：按住说话（PTT）可能在读状态时就松开了，松开走 finish → cancel（gen 变了），下面就不开麦克风
      const g = ++d.gen;
      d.state = 'starting'; paint();
      const mine = () => d.gen === g && d.state === 'starting';
      let st = V.st;
      try { st = await refresh(); } catch (e) { if (mine()) { d.state = 'idle'; paint(); } return say('语音服务没响应：' + e.message, 'err'); }
      if (!mine()) return;
      if (!st.ready.dictation) { d.state = 'idle'; paint(); return V.openSettings({ need: 'dictation' }); }
      call('warm', { what: 'dictation' }).catch(() => {});
      let mic;
      d.parts = [];
      try {
        mic = await V.openMic({ sink: (p) => { if (d.gen === g) d.parts.push(p); }, onLevel: (l) => paint(l) });
      } catch (e) { if (mine()) { d.state = 'idle'; paint(); } return say(micErr(e), 'err'); }
      if (!mine()) { mic.close(); return; } // 等授权时已经取消（或松开了）
      d.mic = mic;
      d.state = 'rec'; paint();
      d.timer = setTimeout(() => { if (d.state === 'rec' && d.gen === g) { say('一次最多听写 2 分钟，先识别这一段', 'warn'); finish(); } }, MAX_MS);
    }
    function cancel() {
      d.gen++;
      clearTimeout(d.timer);
      if (d.mic) d.mic.close();
      d.mic = null; d.parts = []; d.state = 'idle'; paint();
    }
    async function finish() {
      if (d.state === 'starting') return cancel();
      if (d.state !== 'rec') return;
      clearTimeout(d.timer);
      d.mic.close(); d.mic = null;
      const pcm = joinPcm(d.parts); d.parts = [];
      d.state = 'busy'; paint();
      try {
        const h = (hints && hints()) || [];
        const r = await call('recognize' + (h.length ? '?hints=' + encodeURIComponent(h.join(',')) : ''), undefined, new Uint8Array(pcm.buffer));
        const t = (r && r.text || '').trim();
        if (r && r.note) say(r.note, 'warn'); // 云端识别失败，这次改用了本机
        const el = input();
        if (!t) say(emptyWhy(pcm), 'warn');
        else if (el) {
          const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? s;
          const x = insertAt(el.value, s, e, t);
          el.value = x.value;
          el.focus(); el.setSelectionRange?.(x.caret, x.caret);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } catch (e) {
        if (e.code === 'need-download' || e.code === 'need-key') V.openSettings({ need: 'dictation' });
        else say('识别没成功：' + e.message, 'err');
      } finally { d.state = 'idle'; paint(); }
    }
    d.toggle = () => (d.state === 'idle' ? start() : finish());
    Object.assign(d, { start, cancel, finish });
    return d;
  }

  // ---------------------------------------------------------------- 朗读
  // 回复正文 → 要念的话：跳过代码块、表格、工具步骤、链接和长路径；太长念开头几句，提示其余见屏幕
  function speechText(md, max = 220) {
    let t = String(md || '');
    t = t.replace(/```[\s\S]*?(```|$)/g, '\n').replace(/~~~[\s\S]*?(~~~|$)/g, '\n');
    t = t.split('\n').filter((l) => !/^\s*\|/.test(l) && !/^\s*(?:[-*_]\s*){3,}$/.test(l)).join('\n');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    t = t.replace(/`([^`\n]{1,24})`/g, '$1').replace(/`[^`\n]*`/g, '');
    t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '').replace(/^\s*>\s?/gm, '').replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(/(\*\*|__|\*|_|~~)(?=\S)([^\n]*?\S)\1/g, '$2');
    t = t.replace(/\s*\n+\s*/g, '\n').trim();
    // 一行一句：列表项没有句号时补上，念起来有停顿
    t = t.split('\n').filter(Boolean).map((l) => (/[。！？!?.；;：:]$/.test(l) ? l : l + '。')).join('');
    if (t.length <= max) return t;
    const sents = t.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [t];
    let out = '';
    for (const s of sents) { if (out && (out + s).length > max * 0.7) break; out += s; }
    if (out.length > max) out = out.slice(0, max) + '。';
    return out + '其余见屏幕。';
  }
  V.speechText = speechText;

  // 朗读流：每帧 [采样率 u32][字节数 u32][PCM16]，网络可能在任意位置切开
  function frameReader(onFrame) {
    let buf = new Uint8Array(0);
    return (chunk) => {
      const b = new Uint8Array(buf.length + chunk.length); b.set(buf); b.set(chunk, buf.length); buf = b;
      while (buf.length >= 8) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const rate = dv.getUint32(0, true), n = dv.getUint32(4, true);
        if (buf.length < 8 + n) break;
        const pcm = new Int16Array(buf.slice(8, 8 + n).buffer);
        buf = buf.slice(8 + n);
        onFrame(pcm, rate);
      }
    };
  }
  V.frameReader = frameReader;

  // 播放一段回复。返回 { done: Promise, stop() }。本机声音没下好或出错时退回系统声音。
  // 选了云端（通义千问）一律走本机服务：服务那头先试云端、不行改用本机声音，原因放在 x-voice-note 头里，这里提示一次
  function speak(textToSay, st) {
    const s = st.settings || {};
    const local = s.tts === 'qwen' || (s.tts !== 'system' && st.ready.melo);
    return local ? speakLocal(textToSay, s) : speakSystem(textToSay, s);
  }
  let ttsNoteSaid = '';
  function ttsNote(n) {
    if (n && n !== ttsNoteSaid) say(n, 'warn'); // 同一条原因只说一次，云端好了再坏才再说
    ttsNoteSaid = n || '';
  }
  function speakLocal(t, s) {
    const ctl = new AbortController(), AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    let at = 0, stopped = false;
    const srcs = new Set();
    const done = (async () => {
      const r = await fetch('/api/voice/speak', { method: 'POST', headers: { 'x-voice': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: t, speed: s.speed }), signal: ctl.signal }); // guard:ok 同上，朗读要边收边播
      if (!r.ok) { const j = await r.json().catch(() => null); throw new Error((j && j.error) || '朗读没成功（' + r.status + '）'); }
      if ((r.headers.get('content-type') || '').includes('json')) return;
      if (s.tts === 'qwen') { const n = r.headers.get('x-voice-note'); ttsNote(n ? decodeURIComponent(n) : ''); }
      const feed = frameReader((pcm, rate) => {
        if (stopped || !pcm.length) return;
        const ab = ctx.createBuffer(1, pcm.length, rate), ch = ab.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
        const src = ctx.createBufferSource(); src.buffer = ab; src.connect(ctx.destination);
        at = Math.max(at, ctx.currentTime + 0.05); src.start(at); at += ab.duration;
        srcs.add(src); src.onended = () => srcs.delete(src);
      });
      const rd = r.body.getReader();
      for (;;) { const { value, done: end } = await rd.read(); if (end) break; feed(value); }
      // 等最后一段放完
      while (!stopped && ctx.currentTime < at) await new Promise((res) => setTimeout(res, 120));
    })().catch((e) => { if (!stopped) throw e; }).finally(() => { ctx.close().catch(() => {}); });
    return { done, stop() { stopped = true; ctl.abort(); for (const x of srcs) { try { x.stop(); } catch { /* 已停 */ } } } };
  }
  function speakSystem(t, s) {
    const ss = window.speechSynthesis;
    if (!ss) return { done: Promise.resolve(), stop() {} };
    const u = new SpeechSynthesisUtterance(t);
    const vs = ss.getVoices();
    u.voice = vs.find((v) => v.name === s.systemVoice) || vs.find((v) => /^zh/i.test(v.lang) && v.localService) || vs.find((v) => /^zh/i.test(v.lang)) || null;
    u.lang = 'zh-CN'; u.rate = s.speed || 1;
    const done = new Promise((res) => { u.onend = res; u.onerror = res; });
    ss.cancel(); ss.speak(u);
    return { done, stop() { ss.cancel(); } };
  }
  V.speak = speak;
  V.speakSystem = speakSystem;
  V.dictation = dictation;

  // ---------------------------------------------------------------- 语音模式（Code 页）
  // ---- 连续语音的轻量防抖：杂音最容易冒出「嗯」「啊」或很轻、很短的一小段，这些不发；正常说话断完句照常立刻发
  const FILLER = /^(?:[嗯啊呃哦噢喔唔哎诶欸额呀哈嘿哼咦嗐]|um+|uh+|ah+|oh+|hm+|mm+)+$/i;
  const QUIET = 0.012; // 这段里最响的 0.1 秒也低于它（约 -38 dBFS，麦克风开着自动增益，正常说话远高于此）：算太轻
  const MIN_GAP = 1500; // 两次自动发送最少隔这么久，期间断出来的句子合成一条
  const STALL = 600; // 等着合并时麦克风这么久没新数据（卡了 / 拔了）就不等了
  const PEND_MAX = 15000; // 一直在说也最多攒这么久
  const DROP_HINT = 3; // 连着丢这么多段，状态条提示可能有杂音
  // 一段 PCM16 里最响的 0.1 秒的均方根（0..1）
  function pcmPeak(pcm) {
    let best = 0;
    for (let i = 0; i < pcm.length; i += 1600) {
      const end = Math.min(pcm.length, i + 1600);
      let s = 0; for (let j = i; j < end; j++) s += pcm[j] * pcm[j];
      best = Math.max(best, Math.sqrt(s / (end - i)) / 32768);
    }
    return best;
  }
  V.pcmPeak = pcmPeak;
  // 这段该不该丢：返回原因（空 = 照发）。peak：这段的峰值；voicedMs：断句接口说「有人声」的时长（整段都落在一块里时是 0）
  function dropWhy(text, { peak, voicedMs } = {}) {
    const c = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '');
    if (!c) return '没听出字';
    if (FILLER.test(c)) return '只有语气词';
    if (typeof peak === 'number' && peak < QUIET) return '声音太轻';
    if ([...c].length <= 1 && voicedMs === 0) return '太短';
    return '';
  }
  V.dropWhy = dropWhy;
  const joinSaid = (a, b) => (!a ? b : a + (/[。！？!?，,；;.…、]$/.test(a) ? '' : /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '，') + b);
  V.joinSaid = joinSaid;

  // ---- 执行者提问：念问题和选项（简短），回答可以说也可以点
  const plainText = (s) => String(s || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_~#>|]/g, '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => { const a = [...plainText(s)]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
  function questionText(qq, max = 150) {
    const qs = (qq && Array.isArray(qq.questions) ? qq.questions : []).filter(Boolean);
    if (!qs.length) return '它在问你问题，请看屏幕。';
    const x = qs[0];
    let t = (qs.length > 1 ? `它有 ${qs.length} 个问题，第一个：` : '它问：') + clip(x.question || x.header, 60).replace(/[。？?！!.：:，,]+$/, '') + '？';
    const os = (x.options || []).map((o) => clip(o && o.label, 16)).filter(Boolean);
    if (os.length) t += '选项：' + os.slice(0, 4).join('、') + (os.length > 4 ? `，共 ${os.length} 个` : '') + '。';
    t += qs.length > 1 ? '请在屏幕上回答。' : '说出选项，或在屏幕上点。';
    return [...t].length > max ? [...t].slice(0, max).join('') + '……其余见屏幕。' : t;
  }
  V.questionText = questionText;
  // 说的话对上哪个选项：序号（第一个 / 第2个 / 选三 / 2号）或直接说选项名；单选说出两个、都没对上返回 null
  const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const normAns = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  function matchAnswer(x, text) {
    const opts = ((x && x.options) || []).map((o) => o && o.label).filter(Boolean);
    let t = normAns(text);
    if (!t || !opts.length) return null;
    const picked = new Set();
    for (const mm of t.matchAll(/(?:第|选项?|option)([一二两三四五六七八九十]|\d{1,2})|([一二两三四五六七八九十]|\d{1,2})号/g)) {
      const k = mm[1] || mm[2], n = CN_NUM[k] || Number(k);
      if (n >= 1 && n <= opts.length) picked.add(opts[n - 1]);
    }
    const byLen = opts.map((l) => [normAns(l), l]).filter(([n]) => n).sort((a, b) => b[0].length - a[0].length);
    for (const [n, l] of byLen) if (t.includes(n)) { picked.add(l); t = t.split(n).join('\u0000'); } // 长的先认，免得「是」吃掉「是的，全部」
    if (!picked.size) { const t0 = normAns(text); const hit = t0.length >= 2 ? byLen.filter(([n]) => n.includes(t0)) : []; if (hit.length === 1) picked.add(hit[0][1]); }
    const labels = opts.filter((l) => picked.has(l));
    if (!labels.length || (!x.multiSelect && labels.length > 1)) return null;
    return labels;
  }
  V.matchAnswer = matchAnswer;
  const qidOf = (q) => String(q.qid || q.id || (q.questions || []).map((x) => x && x.question).join('|') || '1');
  // 默认的作答：找到页面上这张问题卡，勾上选项后提交（走 Code 页自己的提交流程和过期校验）；没对上就填进「其他」不提交
  function answerByForm(qq, pick) {
    const f = [...document.querySelectorAll('form.cm-ask')].find((x) => x.dataset.request === qq.qid);
    if (!f) return false;
    if (pick.labels) {
      f.querySelectorAll('input[name="q0"]').forEach((el) => { el.checked = pick.labels.includes(el.value); });
      if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return true;
    }
    const o = f.querySelector('input[name="q0"][value="__other"]'), tx = f.querySelector('input[name="o0"]');
    if (!o || !tx) return false;
    f.querySelectorAll('input[name="q0"]').forEach((el) => { el.checked = el === o; });
    tx.value = pick.other;
    return true;
  }
  V.answerByForm = answerByForm;

  // host：{ send(text) → Promise<bool>, sess() → 当前会话, hints(), answer(问题卡, { labels } | { other }) → bool }
  const CHUNK = 4000; // 0.25 秒
  const HEAR = new Set(['listening', 'speaking', 'asking', 'answer']); // 这些状态收录音
  const WAITING = ['thinking', 'blocked', 'asking', 'answer']; // 这些状态看会话刷新
  function voiceMode(host, paint) {
    const m = { on: false, state: 'off', note: '', mic: null, q: [], sending: false, sid: '', base: 0, sawRun: false, sess: '', play: null, hits: 0,
      said: '', qid: '', pend: '', pendAt: 0, lastSend: 0, lastResp: 0, talking: false, peak: 0, voicedMs: 0, drops: 0, dropLog: [] };
    const set = (state, note = '') => { m.state = state; m.note = note; paint(); };
    const stopPlay = () => { if (m.play) { const p = m.play; m.play = null; p.stop(); } };
    async function enter() {
      if (m.on) return;
      let st;
      try { st = await refresh(); } catch (e) { return say('语音服务没响应：' + e.message, 'err'); }
      if (!st.ready.listen) return V.openSettings({ need: 'listen' });
      call('warm', { what: 'dictation' }).catch(() => {});
      if (st.ready.melo && st.settings.tts !== 'system') call('warm', { what: 'melo' }).catch(() => {});
      m.sid = 'vm' + Math.random().toString(36).slice(2, 12);
      Object.assign(m, { q: [], pend: '', qid: '', said: '', drops: 0, peak: 0, voicedMs: 0, talking: false, lastSend: 0, lastResp: Date.now() });
      m.on = true; set('listening');
      try { m.mic = await V.openMic({ sink: (p) => { if (HEAR.has(m.state)) m.q.push(p); }, onLevel: (l) => paint(l) }); }
      catch (e) { m.on = false; set('off'); return say(micErr(e), 'err'); }
      if (!m.on) { m.mic.close(); m.mic = null; return; }
      pump();
    }
    function exit() {
      if (!m.on) return;
      m.on = false;
      stopPlay();
      if (m.mic) { m.mic.close(); m.mic = null; }
      call('listen?sid=' + m.sid + '&end=1', undefined, new Uint8Array(0)).catch(() => {});
      m.q = []; m.pend = ''; m.qid = ''; set('off');
    }
    // 攒着的话能不能发了：没在接着说（或麦克风卡住）、离上次自动发送够 1.5 秒；一直在说也有上限
    const ready = () => Boolean(m.pend) && (m.state !== 'listening' || Date.now() - m.lastSend >= MIN_GAP)
      && (!m.talking || Date.now() - m.lastResp > STALL || Date.now() - m.pendAt > PEND_MAX);
    async function flush() {
      const t = m.pend; m.pend = '';
      if (m.state === 'answer') return answerText(t);
      if (m.state !== 'listening') return; // 攒的时候状态变了（退出、换会话…）：不发
      m.lastSend = Date.now();
      await sendText(t);
    }
    function dropped(t, why) {
      m.drops++;
      m.dropLog.push({ text: t, why }); if (m.dropLog.length > 20) m.dropLog.shift();
      const note = m.drops >= DROP_HINT ? `连着 ${m.drops} 段没发（${why}）：周围可能有杂音，靠近麦克风说` : `没发「${clip(t, 8)}」：${why}`;
      if (m.state === 'listening' || m.state === 'answer') set(m.state, note); // 只在状态条轻提示，不弹窗
    }
    // 把攒下的录音一块块送去断句；断出整句就识别，过一遍防抖再发出去
    async function pump() {
      while (m.on) {
        if (host.active && !host.active()) { exit(); break; } // 离开 Code 页或输入框被重建：关麦克风
        const n = m.q.reduce((s, p) => s + p.length, 0);
        if (!HEAR.has(m.state) || n < CHUNK) {
          if (ready()) await flush(); else await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        const pcm = joinPcm(m.q); m.q = [];
        const pk = pcmPeak(pcm);
        m.peak = Math.max(m.peak, pk);
        let r;
        try {
          const h = (host.hints && host.hints()) || [];
          r = await call('listen?sid=' + m.sid + (h.length ? '&hints=' + encodeURIComponent(h.join(',')) : ''), undefined, new Uint8Array(pcm.buffer));
        } catch (e) {
          if (!m.on) return;
          say('语音模式出错：' + e.message, 'err'); return exit();
        }
        if (!m.on) return;
        if (r.note && r.note !== m.cloudNote) say(r.note, 'warn'); // 云端识别失败、这段改用本机：同一条提示只说一次（m.note 是状态条文字，别占）
        m.cloudNote = r.note || '';
        m.lastResp = Date.now();
        m.talking = Boolean(r.speech);
        if (r.speech) m.voicedMs += pcm.length / 16;
        if (m.state === 'speaking' || m.state === 'asking') { // 朗读时用户开口：连续两块都有人声才算，免得被回声误触发
          m.peak = 0; m.voicedMs = 0;
          m.hits = r.speech ? m.hits + 1 : 0;
          if (m.hits >= 2) { m.hits = 0; stopPlay(); set(m.state === 'asking' ? 'answer' : 'listening'); }
          continue;
        }
        const t = (r.texts || []).join('').trim();
        if (t) {
          const why = dropWhy(t, { peak: m.peak, voicedMs: m.voicedMs });
          // 这一块里已经开始下一段了：下一段从这块算起
          m.peak = r.speech ? pk : 0; m.voicedMs = r.speech ? pcm.length / 16 : 0;
          if (why) dropped(t, why);
          else { if (!m.pend) m.pendAt = Date.now(); m.pend = joinSaid(m.pend, t); m.drops = 0; }
        } else if (!r.speech) { m.peak = 0; m.voicedMs = 0; }
        if (ready()) await flush();
      }
    }
    async function sendText(t) {
      const s = host.sess();
      m.base = s && Array.isArray(s.msgs) ? s.msgs.reduce((x, y) => Math.max(x, Number(y && y.n) || 0), 0) : 0;
      m.sess = s ? s.id : ''; m.sawRun = false; m.said = t;
      set('thinking', t);
      let ok = false;
      try { ok = await host.send(t); } catch { ok = false; }
      if (!m.on) return;
      if (ok === false) set('listening', '没发出去，再说一次');
    }
    // 等回答时说了一句：对上选项就勾上提交；没对上填进「其他」，等用户在屏幕上点
    async function answerText(t) {
      const s = host.sess(), q = s && s.pendingQuestion;
      if (!q || qidOf(q) !== m.qid) return;
      const qs = q.questions || [];
      if (qs.length !== 1) return set('blocked', '有几个问题：在屏幕上回答');
      const labels = matchAnswer(qs[0], t);
      let ok = false;
      try { ok = Boolean(host.answer && host.answer(q, labels ? { labels } : { other: t })); } catch { ok = false; }
      if (!m.on || m.state !== 'answer') return;
      if (labels && ok) set('thinking', '回答：' + labels.join('、'));
      else if (labels) set('answer', '没填上，请在屏幕上点');
      else set('answer', ok ? `没对上选项，「${clip(t, 12)}」已填进「其他」：在屏幕上点「回答」，或再说一次选项` : '没对上选项，再说一次或在屏幕上点');
    }
    // 会话每次刷新时调：等回复做完、遇到要确认的卡片暂停、遇到提问念出来
    function onSess(s) {
      if (!m.on || !s || !WAITING.includes(m.state)) return;
      if (m.sess && s.id !== m.sess) { stopPlay(); m.qid = ''; return set('listening', '换了会话，接着听'); } // 不替别的会话念
      if (!m.sess) m.sess = s.id;
      if (s.running) m.sawRun = true;
      if (s.pendingApproval) {
        if (m.state === 'blocked') return;
        stopPlay(); m.pend = '';
        set('blocked', '需要你在屏幕上确认');
        if (V.st) { const p = V.speak('需要你在屏幕上确认。', V.st); p.done.catch(() => {}); } // 只提示，不用语音批准
        return;
      }
      const q = s.pendingQuestion;
      if (q) {
        const id = qidOf(q);
        if (id === m.qid) return; // 已经在念 / 等回答 / 刚用语音答过（等刷新撤卡）
        m.qid = id; m.pend = '';
        stopPlay();
        askOut(q);
        return;
      }
      m.qid = '';
      if (m.state !== 'thinking') { stopPlay(); m.pend = ''; set('thinking', m.said); }
      const msgs = Array.isArray(s.msgs) ? s.msgs : [];
      const asked = msgs.some((x) => x && x.role === 'user' && Number(x.n) > m.base);
      if (s.running || !(m.sawRun || asked)) return;
      const replies = msgs.filter((x) => x && x.role === 'assistant' && Number(x.n) > m.base && x.text);
      const last = replies[replies.length - 1];
      if (!last) return set('listening', m.sawRun ? '这一轮没有回复正文' : '');
      readOut(last.text);
    }
    // 念一段；念完返回设置（真），被打断 / 退出返回 null。本机声音出错这一段改用系统声音
    async function play(t) {
      const st = V.st || await refresh().catch(() => null);
      if (!m.on || !st) return null;
      let p = m.play = V.speak(t, st);
      try { await p.done; } catch (e) {
        if (m.on && m.play === p) {
          say(((st.settings || {}).tts === 'qwen' ? '' : '本机') + '朗读没成功，改用系统声音：' + e.message, 'warn');
          p = m.play = V.speakSystem(t, st.settings || {});
          await p.done;
        }
      }
      if (!m.on || m.play !== p) return null; // 被打断或退出
      m.play = null;
      return st;
    }
    async function askOut(q) {
      const one = (q.questions || []).length === 1;
      set('asking', one ? '' : '有几个问题：在屏幕上回答');
      m.hits = 0;
      const st = await play(questionText(q));
      if (!st || m.state !== 'asking') return;
      if (one) set('answer', '说出选项，或在屏幕上点'); else set('blocked', '有几个问题：在屏幕上回答');
    }
    async function readOut(md) {
      const t = speechText(md);
      if (!t) return set('listening');
      set('speaking');
      m.hits = 0;
      const st = await play(t);
      if (!st) return;
      if (st.settings && st.settings.autoListen === false) return exit();
      set('listening');
    }
    Object.assign(m, { enter, exit, onSess, toggle: () => (m.on ? exit() : enter()) });
    return m;
  }
  V.voiceMode = voiceMode;

  // ---------------------------------------------------------------- 按钮组：麦克风 + 小箭头（+ 语音模式波形）
  const STATE_TEXT = { listening: '正在听', thinking: '正在想', blocked: '等你确认', speaking: '正在说', asking: '它在问你', answer: '等你回答' };
  const MIC_TITLE = '听写（说完再点一下，文字会插到光标处；也可以按住 Alt+V 说、松开出字）';
  const off = (el, why) => { if (window.LPUX && typeof window.LPUX.whyOff === 'function') window.LPUX.whyOff(el, why); else el.disabled = Boolean(why); };
  // slot：放按钮的位置；opts：{ input() → 文本框, hints(), mode: { send, sess } 有才显示语音模式, bar() → 放语音条的容器 }
  function mount(slot, opts) {
    if (!slot || slot.dataset.lpv) return slot && slot._lpv;
    slot.dataset.lpv = '1';
    slot.classList.add('lpv-slot');
    const ui = { menu: null, monitor: null };
    let api = null;
    slot.innerHTML = `<span class="lpv-grp"><button type="button" class="lpv-mic" aria-label="听写" aria-keyshortcuts="Alt+V" title="${MIC_TITLE}">${I.mic}</button>`
      + `<button type="button" class="lpv-cancel" hidden title="丢掉这次录音（Esc）">··· 取消</button>`
      + `<button type="button" class="lpv-more" aria-label="听写选项" aria-haspopup="menu" aria-expanded="false" title="听写选项">${I.chev}</button></span>`
      + (opts.mode ? `<button type="button" class="lpv-wave" aria-label="使用语音模式" aria-pressed="false" title="使用语音模式：说完自动发给执行者，回复会念出来">${I.wave}</button>` : '');
    const mic = slot.querySelector('.lpv-mic'), more = slot.querySelector('.lpv-more'), cancelBtn = slot.querySelector('.lpv-cancel'), wave = slot.querySelector('.lpv-wave');
    let lvl = 0;
    const paint = (l) => {
      if (typeof l === 'number' && !document.contains(slot)) { dict.cancel(); if (vm) vm.exit(); return; } // 输入框被重建了
      if (typeof l === 'number') { lvl = l; mic.style.setProperty('--lpv-l', String(Math.round(l * 100) / 100)); const bar = ui.menu && ui.menu.querySelector('.lpv-meter i'); if (bar) bar.style.width = Math.round(l * 100) + '%'; paintBar(); return; }
      const s = dict.state;
      mic.classList.toggle('on', s === 'rec' || s === 'starting');
      mic.classList.toggle('busy', s === 'busy');
      mic.setAttribute('aria-label', s === 'rec' ? '结束听写，插入文字' : s === 'busy' ? '正在识别' : '听写');
      mic.title = s === 'rec' ? (api && api.ptt ? '松开 Alt+V 把文字插到光标处' : '结束听写，把文字插到光标处') : s === 'busy' ? '正在识别…' : MIC_TITLE;
      // 点不了时悬停 / 读屏说清为什么（回环里走 LPUX.whyOff；Flow 旧页面没有 LPUX 就只置灰）
      off(mic, s === 'busy' ? '正在识别刚才那段，稍等' : vm && vm.on ? '语音模式开着：先结束语音模式再听写' : '');
      cancelBtn.hidden = !(s === 'rec' || s === 'starting');
      more.hidden = !cancelBtn.hidden;
      if (wave && vm) { wave.setAttribute('aria-pressed', vm.on ? 'true' : 'false'); wave.classList.toggle('on', vm.on); off(wave, s !== 'idle' ? '正在听写：先结束或取消这次听写' : ''); }
      paintBar();
    };
    const dict = dictation(opts.input, opts.hints, paint);
    const vm = opts.mode ? voiceMode({ send: opts.mode.send, sess: opts.mode.sess, hints: opts.hints, answer: opts.mode.answer || answerByForm, active:() => document.contains(slot) && !slot.hidden && (!opts.mode.active || opts.mode.active()) }, paint) : null;
    function paintBar() {
      if (!vm || !opts.bar) return;
      const host = opts.bar();
      if (!host) return;
      let bar = host.querySelector('.lpv-bar');
      if (!vm.on) { if (bar) bar.remove(); return; }
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'lpv-bar';
        bar.innerHTML = '<span class="lpv-lv" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span class="lpv-st" role="status" aria-live="polite"></span><span class="lpv-note"></span>'
          + '<button type="button" class="lpv-end">结束语音模式</button>';
        bar.querySelector('.lpv-end').addEventListener('click', () => vm.exit());
        host.prepend(bar);
      }
      bar.dataset.state = vm.state;
      const st = bar.querySelector('.lpv-st'), txt = STATE_TEXT[vm.state] || '';
      if (st.textContent !== txt) st.textContent = txt;
      const note = vm.state === 'blocked' ? vm.note || '需要你在屏幕上确认' : vm.state === 'thinking' ? '“' + vm.note.slice(0, 40) + (vm.note.length > 40 ? '…' : '') + '”' : vm.note;
      const nEl = bar.querySelector('.lpv-note'); if (nEl.textContent !== note) nEl.textContent = note;
      const live = vm.state === 'listening' || vm.state === 'answer' ? lvl : 0;
      bar.querySelectorAll('.lpv-lv i').forEach((x, i) => { x.style.transform = `scaleY(${(0.25 + Math.min(1, live * (1 + (i % 3) * 0.4))).toFixed(2)})`; });
    }
    mic.addEventListener('click', () => dict.toggle());
    cancelBtn.addEventListener('click', () => dict.cancel());
    if (wave) wave.addEventListener('click', () => vm.toggle());
    more.addEventListener('click', () => (ui.menu ? closeMenu() : openMenu()));
    slot.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dict.state !== 'idle') { e.stopPropagation(); dict.cancel(); } });
    const inputEl = opts.input();
    if (inputEl) inputEl.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dict.state !== 'idle') { e.preventDefault(); e.stopPropagation(); dict.cancel(); } });

    function closeMenu() {
      if (ui.monitor) { ui.monitor.close(); ui.monitor = null; }
      if (ui.menu) { ui.menu.remove(); ui.menu = null; }
      more.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    function outside(e) { if (ui.menu && !ui.menu.contains(e.target) && !slot.contains(e.target)) closeMenu(); }
    async function openMenu(sub) {
      closeMenu();
      const st = V.st || await refresh().catch(() => null);
      const lang = (st && st.settings && st.settings.lang) || 'auto';
      const menu = ui.menu = document.createElement('div');
      menu.className = 'lpv-menu'; menu.setAttribute('role', 'menu');
      const mics = await micList();
      if (ui.menu !== menu) return; // 列设备时菜单已被关掉 / 换了
      const pick = micPick(), cur = mics.find((d) => d.deviceId === pick);
      const micName = (d) => (d.label || '麦克风').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '');
      menu.innerHTML = sub === 'lang'
        ? (st ? st.langs : ['auto']).map((k) => `<button type="button" role="menuitemradio" aria-checked="${k === lang}" data-lang="${k}">${esc(LANG_NAME[k] || k)}</button>`).join('')
        : sub === 'mic'
          ? `<div class="lpv-meter" aria-hidden="true"><i></i></div><button type="button" role="menuitemradio" aria-checked="${!cur}" data-mic="">系统默认</button>`
            + mics.map((d) => `<button type="button" role="menuitemradio" aria-checked="${d.deviceId === pick}" data-mic="${esc(d.deviceId)}">${esc(micName(d))}</button>`).join('')
          : `<div class="lpv-meter" aria-hidden="true"><i></i></div>`
            + `<button type="button" role="menuitem" data-v="settings">听写设置</button>`
            + (mics.length > 1 ? `<button type="button" role="menuitem" data-v="mic" aria-haspopup="menu"><span>麦克风：${esc(cur ? micName(cur) : '系统默认')}</span>${I.right}</button>` : '')
            + `<button type="button" role="menuitem" data-v="lang" aria-haspopup="menu"><span>语言：${esc(LANG_NAME[lang] || lang)}</span>${I.right}</button>`;
      document.body.append(menu);
      const r = slot.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(r.left, innerWidth - 268)) + 'px';
      menu.style.bottom = Math.max(8, innerHeight - r.top + 6) + 'px';
      more.setAttribute('aria-expanded', 'true');
      menu.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.v === 'settings') { closeMenu(); openSettings({}); }
        else if (b.dataset.v === 'lang') openMenu('lang');
        else if (b.dataset.v === 'mic') openMenu('mic');
        else if (b.dataset.mic != null) { V.setMic(b.dataset.mic); openMenu('mic'); } // 留在列表里：换了马上看音量条跳不跳
        else if (b.dataset.lang) { call('settings', { lang: b.dataset.lang }).then((s) => { V.st = s; }).catch((er) => say(er.message, 'err')); closeMenu(); more.focus(); }
      });
      menu.addEventListener('keydown', (e) => {
        const items = [...menu.querySelectorAll('button')], i = items.indexOf(document.activeElement);
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); more.focus(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
        else if (e.key === 'ArrowRight' && ['lang', 'mic'].includes(document.activeElement?.dataset.v)) openMenu(document.activeElement.dataset.v);
        else if (e.key === 'ArrowLeft' && sub) openMenu();
      });
      document.addEventListener('pointerdown', outside, true);
      (menu.querySelector('[aria-checked="true"]') || menu.querySelector('button')).focus();
      // 音量条：菜单开着时看实时电平（只看，不录）；选麦克风的列表里也有，换了马上看得出来
      if (sub !== 'lang' && dict.state === 'idle' && !(vm && vm.on)) {
        openMic({ onLevel: (l) => { const bar = menu.querySelector('.lpv-meter i'); if (bar) bar.style.width = Math.round(l * 100) + '%'; } })
          .then((mm) => { if (ui.menu === menu) ui.monitor = mm; else mm.close(); })
          .catch(() => { const m2 = menu.querySelector('.lpv-meter'); if (m2) { m2.classList.add('off'); m2.title = '麦克风没打开'; } });
      }
    }
    api = { slot, input: opts.input, ptt: false, dict, vm, closeMenu, openMenu, paint, sync() { slot.hidden = !V.can(); if (slot.hidden) { if (vm) vm.exit(); dict.cancel(); } if (opts.onSync) opts.onSync(!slot.hidden); } };
    slot._lpv = api;
    mounted.push(api);
    api.sync();
    // 功能列表可能比页面脚本晚到：等它到了再决定显不显示
    if (typeof S === 'undefined' || !S.features || !('voice' in S.features)) { let n = 0; const t = setInterval(() => { if (++n > 360 || (typeof S !== 'undefined' && S.features && Object.keys(S.features).length)) { clearInterval(t); api.sync(); } }, 500); }
    paint();
    return api;
  }
  V.mount = mount;

  // ---------------------------------------------------------------- 按住说话（PTT）：按住 Alt+V 出声，松开出字
  // 键位登记在 LPUX.KEYS（v-ptt）。Alt 组合不往输入框里打字，按下和自动重复都 preventDefault；
  // 窗口失焦 / 切到后台算松开；按得太短（< 0.25 秒）当误触，丢掉不识别。语音模式开着时不用按。
  const mounted = [];
  const PTT_MIN_MS = 250;
  const isV = (e) => e.code === 'KeyV' || String(e.key || '').toLowerCase() === 'v';
  const pttKey = (e) => Boolean(e && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && isV(e));
  V.pttKey = pttKey;
  const ptt = { api: null, t0: 0 };
  V.ptt = ptt;
  // 按给哪个输入框：焦点所在的那个优先，否则最后挂上的、还显示着的那个
  function pttTarget() {
    for (let i = mounted.length - 1; i >= 0; i--) if (!document.contains(mounted[i].slot)) mounted.splice(i, 1);
    const live = mounted.filter((a) => !a.slot.hidden);
    const ae = document.activeElement;
    return live.find((a) => a.input && ae && a.input() === ae) || live[live.length - 1] || null;
  }
  function pttDown(e) {
    if (!pttKey(e)) return;
    const a = ptt.api || pttTarget();
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    if (e.repeat || ptt.api) return;
    if (document.querySelector && document.querySelector('dialog[open]')) return; // 弹窗开着：别往后面的输入框里插字
    if (a.vm && a.vm.on) return say('语音模式开着：不用按住，直接说就行', 'warn');
    if (a.dict.state !== 'idle') return; // 正在识别上一段，或已经点开了听写
    ptt.api = a; ptt.t0 = Date.now(); a.ptt = true;
    a.dict.start();
  }
  function pttUp(e) {
    if (!ptt.api) return;
    if (e && e.type === 'keyup') {
      if (!isV(e) && e.key !== 'Alt') return;
      e.preventDefault(); // 松开 Alt 时别激活窗口菜单
    }
    const a = ptt.api;
    ptt.api = null; a.ptt = false;
    if (Date.now() - ptt.t0 < PTT_MIN_MS) a.dict.cancel(); else a.dict.finish();
  }
  V.pttDown = pttDown; V.pttUp = pttUp;
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', pttDown, true);
    document.addEventListener('keyup', pttUp, true);
    document.addEventListener('visibilitychange', () => { if (document.hidden) pttUp(); });
  }
  if (typeof window.addEventListener === 'function') window.addEventListener('blur', () => pttUp());

  // ---------------------------------------------------------------- 听写设置
  let dlg = null, poll = 0;
  function openSettings({ need } = {}) {
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.className = 'lpv-dlg'; dlg.setAttribute('aria-labelledby', 'lpv-dlg-h');
      dlg.addEventListener('close', () => { clearInterval(poll); poll = 0; });
      dlg.addEventListener('click', onClick);
      dlg.addEventListener('change', onChange);
      document.body.append(dlg);
    }
    dlg.dataset.need = need || '';
    renderSettings();
    if (!dlg.open) dlg.showModal();
    refresh().then(renderSettings).catch((e) => say('语音服务没响应：' + e.message, 'err'));
  }
  V.openSettings = openSettings;
  function packLine(st, what, title, hint) {
    const ids = { listen: ['runtime', 'asr', 'vad'], punct: ['punct'], melo: ['melo'], qwen3: ['qwen3'] }[what];
    const ps = ids.map((id) => st.packs[id]).filter(Boolean);
    if (ps.some((p) => p.state === 'unsupported')) return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">这台电脑的系统暂不支持</span></p>`;
    const ready = ps.every((p) => p.state === 'ready');
    const total = ps.reduce((s, p) => s + p.size, 0), got = ps.reduce((s, p) => s + (p.state === 'ready' ? p.size : p.got || 0), 0);
    const busy = ps.some((p) => ['queued', 'downloading', 'unpacking'].includes(p.state));
    const err = ps.map((p) => p.err).find(Boolean);
    if (ready) return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">已就绪（${MB(total)} MB）</span>${what === 'listen' ? '' : `<button type="button" class="btn sm ghost" data-rm="${what}">删除</button>`}</p>`;
    if (busy) {
      const unpack = ps.some((p) => p.state === 'unpacking');
      return `<div class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">${unpack ? '正在解开…' : `正在下载 ${MB(got)} / ${MB(total)} MB`}</span><button type="button" class="btn sm ghost" data-v="pause">暂停</button>
        <progress max="${total}" value="${got}" aria-label="${esc(title)}下载进度"></progress></div>`;
    }
    const left = st.need[what] || total;
    return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">${err ? esc(err) : esc(hint)}</span><button type="button" class="btn sm${what === 'listen' ? ' primary' : ''}" data-dl="${what}">${got ? '继续下载' : '下载'}（约 ${MB(left)} MB）</button></p>`;
  }
  function renderSettings() {
    if (!dlg) return;
    const st = V.st;
    if (!st) { dlg.innerHTML = '<div class="lpv-box"><h2 id="lpv-dlg-h">听写设置</h2><p>正在读取…</p></div>'; return; }
    const s = st.settings, need = dlg.dataset.need;
    const sysVoices = (window.speechSynthesis ? speechSynthesis.getVoices() : []).filter((v) => /^zh/i.test(v.lang));
    const focus = document.activeElement && dlg.contains(document.activeElement) ? (document.activeElement.dataset.k || document.activeElement.dataset.dl || document.activeElement.dataset.v || '') : '';
    // 下载时每秒整块重画：记住各处滚动位置，画完放回去，不然一滚就被拉回原处
    const scrolled = (root) => [root, root.querySelector('.lpv-box'), root.querySelector('.lpv-words')].map((el) => (el ? el.scrollTop : 0));
    const keep = scrolled(dlg);
    const rowsHtml = st.words.map((w, i) => `<tr data-i="${i}"><td><input data-k="w${i}" data-f="word" value="${esc(w.word)}" aria-label="写法"></td><td><input data-k="s${i}" data-f="say" value="${esc(w.say)}" aria-label="读法"></td>`
      + `<td><input data-k="h${i}" data-f="heard" value="${esc((w.heard || []).join('，'))}" aria-label="常被听成"></td><td><button type="button" class="lpv-x" data-del="${i}" aria-label="删掉 ${esc(w.word)}" title="删掉这一行">×</button></td></tr>`).join('');
    dlg.innerHTML = `<div class="lpv-box"><h2 id="lpv-dlg-h">听写和语音设置</h2>
      ${need ? (cloudOf(st, s) && need !== 'listen'
        ? `<p class="lpv-need">选了${esc(cloudOf(st, s).vendor)}识别：先在下面填 Key；也可以下载本机识别，云端没成功时自动改用。</p>`
        : `<p class="lpv-need">第一次用${need === 'listen' ? '语音模式' : '听写'}要先下载语音识别，只需一次。识别在这台电脑上做，录音不上传。</p>`) : ''}
      <section><h3>识别</h3>
        ${packLine(st, 'listen', '语音识别', '本机识别（Fun-ASR-Nano），下载到回环数据目录，可随时删除')}
        ${packLine(st, 'punct', '自动加标点', '不下载也能用，只是识别结果没有标点')}
        <label class="lpv-row"><input type="checkbox" data-v="punct" ${s.punct ? 'checked' : ''} ${st.ready.punct ? '' : 'disabled'}> 识别后自动加标点</label>
        ${st.packs.qwen3 ? `${packLine(st, 'qwen3', '高精度识别（Qwen3-ASR）', '准确优先，占内存约 1.5 GB，首次加载较慢；下载后在下面「识别引擎」里选')}` : ''}
        <label class="lpv-row">语言 <select data-v="lang">${st.langs.map((k) => `<option value="${k}" ${k === s.lang ? 'selected' : ''}>${esc(LANG_NAME[k] || k)}</option>`).join('')}</select></label>
        ${engineRows(st, s)}
      </section>
      <section><h3>词表</h3><p class="lpv-sub">听写时把「常被听成」的写法改回「写法」；朗读时按「读法」念（本机声音念不出的英文词在这里给读法）。多个听法用逗号隔开。</p>
        <div class="lpv-words"><table><thead><tr><th>写法</th><th>读法</th><th>常被听成</th><th></th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
        <button type="button" class="btn sm ghost" data-v="add">加一行</button></section>
      <section><h3>语音模式</h3>
        ${packLine(st, 'melo', '本机朗读声音（MeloTTS）', '没下载时用系统声音朗读')}
        ${ttsRows(st, s, sysVoices)}
        <label class="lpv-row">语速 <input type="range" data-v="speed" min="0.5" max="2" step="0.1" value="${s.speed}"> <span class="lpv-sub">${s.speed}×</span></label>
        <label class="lpv-row"><input type="checkbox" data-v="autoListen" ${s.autoListen !== false ? 'checked' : ''}> 念完自动继续听</label>
      </section>
      <div class="lpv-foot"><button type="button" class="btn sm ghost" data-rm="all">删除全部语音文件</button><span class="grow"></span><button type="button" class="btn sm primary" data-v="close">完成</button></div></div>`;
    const back = focus && dlg.querySelector(`[data-k="${focus}"],[data-dl="${focus}"],[data-v="${focus}"]`);
    [dlg, dlg.querySelector('.lpv-box'), dlg.querySelector('.lpv-words')].forEach((el, i) => { if (el && keep[i]) el.scrollTop = keep[i]; });
    // 焦点放回原处，但不许滚动：原来没处可放时落到下载键，会把页面拽到最下面的「下载（约 159 MB）」
    (back || dlg.querySelector('[data-dl],[data-v="close"]')).focus({ preventScroll: true });
    clearInterval(poll); poll = 0;
    if (st.busy && dlg.open) poll = setInterval(() => refresh().then((x) => { if (!x.busy || !wordsEditing()) renderSettings(); }).catch(() => {}), 1000);
  }
  // 识别引擎：本机 / 云端（百炼、OpenAI 兼容）。选云端时明示声音会发给服务商；Key 只收不回，界面只看得到尾号
  function cloudOf(st, s) {
    const e = ((st.engines && st.engines.asr) || []).find((x) => x.id === s.asr);
    return e && e.cloud && st.cloud && st.cloud[s.asr] ? { id: s.asr, ...st.cloud[s.asr] } : null;
  }
  function engineRows(st, s) {
    const list = (st.engines && st.engines.asr) || [];
    if (list.length < 2) return '';
    const cur = list.some((e) => e.id === s.asr) ? s.asr : 'local';
    const c = cloudOf(st, s);
    const sel = `<label class="lpv-row">识别引擎 <select data-v="asr">${list.map((e) => { const off = !e.cloud && e.id !== 'local' && !e.ready; return `<option value="${esc(e.id)}" ${e.id === cur ? 'selected' : ''}${off ? ' disabled' : ''}>${esc((e.cloud ? '云端 · ' : '') + e.label + (off ? '（先在上面下载）' : ''))}</option>`; }).join('')}</select></label>`;
    if (!c) return sel;
    const id = esc(c.id);
    return sel + `<p class="lpv-need" role="note">声音会发给你选的服务商（${esc(c.vendor)}）识别，不再只在这台电脑上处理。云端没成功时自动改用本机识别（要先下载）。</p>
        ${keyRow(c)}
        <label class="lpv-row">接口地址 <input data-v="cbase" data-cb="${id}" value="${esc(c.base)}" placeholder="${esc(c.defBase)}" spellcheck="false"></label>
        <label class="lpv-row">模型 <input data-v="cmodel" data-cb="${id}" value="${esc(c.model)}" placeholder="${esc(c.defModel)}" spellcheck="false"></label>
        <p class="lpv-sub">${c.id === 'openai' ? 'OpenAI 填 https://api.openai.com/v1；Groq 填 https://api.groq.com/openai/v1，模型如 whisper-large-v3-turbo。清空回到默认。'
          : '默认北京地域。用业务空间专属域名就改成 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1。清空回到默认。'}</p>`;
  }
  // Key 一行：识别和朗读共用同一个（同一个存储、同一个保存接口），只显示尾号
  function keyRow(c) {
    const id = esc(c.id);
    return `<div class="lpv-row">Key <input type="password" data-v="key" data-ck="${id}" autocomplete="off" spellcheck="false" aria-label="${esc(c.vendor)} 的 Key"
          placeholder="${c.hasKey ? '已填，尾号 ' + esc(c.tail) + '；要换就粘贴新的' : '粘贴 Key'}">
          <button type="button" class="btn sm" data-v="key-save" data-ck="${id}">保存</button>${c.hasKey ? `<button type="button" class="btn sm ghost" data-v="key-clear" data-ck="${id}">清除</button>` : ''}</div>
        <p class="lpv-sub">${c.keyErr ? esc(c.keyErr) + '。' : ''}Key 只存在这台电脑的回环数据目录（只有你的账号能读），界面只显示尾号。</p>`;
  }
  // 朗读声音：本机 MeloTTS（默认）/ 系统声音 / 云端通义千问。选云端明示文字会发给百炼；Key 复用识别那里的百炼 Key：
  // 上面识别已经显示了百炼 Key 就不再重复；还没填、上面也没显示时才在这里给同一个 Key 行（存的是同一份）
  function ttsRows(st, s, sysVoices) {
    const bl = st.cloud && st.cloud.bailian;
    const cur = s.tts === 'qwen' && bl ? 'qwen' : s.tts === 'system' || !st.ready.melo ? 'system' : 'melo';
    const opt = (v, label, off) => `<option value="${v}" ${v === cur ? 'selected' : ''}${off ? ' disabled' : ''}>${label}</option>`;
    let html = `<label class="lpv-row">朗读声音 <select data-v="tts">${opt('melo', '本机声音（MeloTTS）', !st.ready.melo)}${opt('system', '系统声音')}${bl ? opt('qwen', '云端 · 通义千问') : ''}</select>
          ${sysVoices.length ? `<select data-v="systemVoice" aria-label="系统声音">${sysVoices.map((v) => `<option ${v.name === s.systemVoice ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>` : ''}</label>`;
    if (cur !== 'qwen') return html;
    const t = bl.tts || {}, voices = t.voices || [];
    html += `<p class="lpv-need" role="note">要念的文字会发给阿里云百炼（通义千问）合成，不再只在这台电脑上处理。云端没成功时自动改用本机声音（${st.ready.melo ? 'MeloTTS' : '本机声音没下载就用系统声音'}），会提示原因。</p>`;
    if (voices.length) html += `<label class="lpv-row">音色 <select data-v="ttsVoice">${voices.map((v) => `<option value="${esc(v.id)}" ${v.id === t.voice ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label>`;
    const shown = (cloudOf(st, s) || {}).id === 'bailian';
    if (bl.hasKey) html += `<p class="lpv-sub">用百炼 Key（尾号 ${esc(bl.tail)}），和云端识别共用${shown ? '，在上面「识别」里换' : ''}。云端声音不跟语速设置。</p>`;
    else if (shown) html += '<p class="lpv-sub">先在上面「识别」里填百炼 Key（和云端识别共用一个）。</p>';
    else html += `<p class="lpv-sub">还没填百炼 Key（和云端识别共用一个，填一次两边都能用）：</p>${keyRow({ id: 'bailian', ...bl })}`;
    return html;
  }
  async function saveKey(id, key) {
    try { V.st = await call('key', { provider: id, key }); say(key ? 'Key 已保存' : 'Key 已清除', 'ok'); } catch (e) { say('Key 没保存上：' + e.message, 'err'); }
    renderSettings();
  }
  const wordsEditing = () => dlg && dlg.contains(document.activeElement) && (document.activeElement.dataset.f || document.activeElement.dataset.ck || document.activeElement.dataset.cb);
  function collectWords() {
    return [...dlg.querySelectorAll('.lpv-words tbody tr')].map((tr) => {
      const f = (k) => tr.querySelector(`[data-f="${k}"]`).value.trim();
      return { word: f('word'), say: f('say'), heard: f('heard').split(/[,，、]/).map((x) => x.trim()).filter(Boolean) };
    }).filter((r) => r.word);
  }
  async function save(body) {
    try { V.st = await call('settings', body); } catch (e) { say('没保存上：' + e.message, 'err'); }
  }
  async function onClick(e) {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.v === 'close') return dlg.close();
    if (b.dataset.dl) { try { V.st = await call('download', { what: b.dataset.dl }); } catch (er) { say(er.message, 'err'); } return renderSettings(); }
    if (b.dataset.v === 'pause') { V.st = await call('pause', {}).catch(() => V.st); return renderSettings(); }
    if (b.dataset.v === 'key-save') {
      const inp = dlg.querySelector(`input[data-ck="${b.dataset.ck}"]`), k = inp ? inp.value.trim() : '';
      if (!k) return say('先把 Key 粘贴进来', 'warn');
      inp.value = ''; // 不在页面里多留
      return saveKey(b.dataset.ck, k);
    }
    if (b.dataset.v === 'key-clear') return saveKey(b.dataset.ck, '');
    if (b.dataset.rm) {
      const all = b.dataset.rm === 'all';
      if (all && typeof ask === 'function' && !(await ask('删除全部语音文件？', { text: '会删掉下载的语音程序和模型（不删词表和设置）。以后再用听写要重新下载。', ok: '删除' }))) return;
      try { V.st = await call('remove', { what: b.dataset.rm }); } catch (er) { say(er.message, 'err'); }
      return renderSettings();
    }
    if (b.dataset.v === 'add') {
      const words = collectWords(); words.push({ word: '', say: '', heard: [] });
      V.st.words = words; renderSettings();
      const last = dlg.querySelectorAll('.lpv-words [data-f="word"]'); last[last.length - 1]?.focus();
      return;
    }
    if (b.dataset.del) {
      const tr = b.closest('tr'); tr.remove();
      await save({ wordsFull: collectWords() }); return renderSettings();
    }
  }
  function onChange(e) {
    const t = e.target;
    if (t.dataset.f) return save({ wordsFull: collectWords() });
    const k = t.dataset.v;
    if (k === 'punct' || k === 'autoListen') return save({ [k]: t.checked });
    if (k === 'speed') return save({ speed: Number(t.value) }).then(renderSettings);
    if (k === 'lang' || k === 'systemVoice') return save({ [k]: t.value });
    if (k === 'tts') return save({ tts: t.value }).then(renderSettings);
    if (k === 'ttsVoice') return save({ cloud: { bailian: { ttsVoice: t.value } } });
    if (k === 'asr') return save({ asr: t.value }).then(renderSettings);
    if (k === 'cbase' || k === 'cmodel') return save({ cloud: { [t.dataset.cb]: { [k === 'cbase' ? 'base' : 'model']: t.value } } }).then(renderSettings);
  }
})();
