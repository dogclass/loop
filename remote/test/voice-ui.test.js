'use strict';
// 本机语音前端（local/public/voice.js）：显示条件、朗读文本、帧解析、听写和语音模式的流程（假麦克风、假接口）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUB = path.join(__dirname, '../../local/public');
const SRC = fs.readFileSync(path.join(PUB, 'voice.js'), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x)); // vm 里建的对象原型不同，比较前转成普通对象
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等不到：' + fn); await tick(10); }
}

function page({ host = '127.0.0.1', phone = false, voice = true, gum = true, routes = {} } = {}) {
  const notices = [], reqs = [];
  const document = { documentElement: { dataset: phone ? { phone: '1' } : {} }, contains: () => true, body: { append() {} }, addEventListener() {}, removeEventListener() {} };
  const fetch = async (url, o = {}) => {
    const p = url.replace('/api/voice/', '');
    reqs.push([p, o.method, o.headers && o.headers['x-voice'], o.body]);
    const key = Object.keys(routes).find((k) => p === k || p.startsWith(k + '?'));
    const r = key ? await routes[key](p, o) : { error: 'no route' };
    const status = r && r.__status || 200;
    return { ok: status < 400, status, json: async () => r, headers: { get: () => 'application/json' } };
  };
  const ctx = vm.createContext({
    document, location: { hostname: host }, navigator: { mediaDevices: gum ? { getUserMedia: async () => ({}) } : undefined },
    S: { features: { voice } }, toast: (...a) => notices.push(a), fetch, setTimeout, clearTimeout, setInterval, clearInterval,
    Event: class { constructor(type, o) { this.type = type; Object.assign(this, o); } }, encodeURIComponent, Math, Date, Promise,
    Uint8Array, Int16Array, Float32Array, DataView, JSON, String, Number, Boolean, Array, Object, RegExp, Error, Set, Map,
  });
  ctx.window = ctx;
  vm.runInContext(SRC, ctx, { filename: 'voice.js' });
  return { V: ctx.LPV, ctx, notices, reqs };
}
const READY = { ready: { dictation: true, listen: true, punct: true, melo: true }, settings: { lang: 'auto', tts: 'melo', speed: 1, autoListen: true }, packs: {}, need: {}, words: [], langs: ['auto'] };
// 假麦克风：test 手动往 sink 里塞数据
function fakeMic(V) {
  const mics = [];
  V.openMic = async (o) => { const m = { ...o, closed: false, close() { m.closed = true; } }; mics.push(m); return m; };
  return mics;
}

test('只在本机窗口显示：手机页、不是本机地址、功能没开、没有麦克风接口都不显示', () => {
  assert.equal(page().V.can(), true);
  assert.equal(page({ host: 'localhost' }).V.can(), true);
  assert.equal(page({ phone: true }).V.can(), false);
  assert.equal(page({ host: '192.168.1.5' }).V.can(), false);
  // 走查 12-16：本机窗口实际开在 caller-auth 的 vpsc-….localhost 上，以前判成「不是本机」，窗口里整组语音按钮都不出
  assert.equal(page({ host: 'vpsc-12ce5d9701017303abc43b0d0c2a6ce8.localhost' }).V.can(), true);
  assert.equal(page({ host: 'localhost.example.com' }).V.can(), false);
  assert.equal(page({ voice: false }).V.can(), false);
  assert.equal(page({ gum: false }).V.can(), false);
});

test('回复正文变成要念的话：跳过代码块、表格、链接地址和 Markdown 符号，太长念开头并提示其余见屏幕', () => {
  const { V } = page();
  const md = '## 结果\n改好了，**登录页**的报错已修。\n\n```js\nconsole.log(1)\n```\n| a | b |\n|---|---|\n- 见 [说明](https://x.y/z)\n- 用 `npm test` 跑过';
  assert.equal(V.speechText(md), '结果。改好了，登录页的报错已修。见 说明。用 npm test 跑过。');
  const long = '第一句话说明了改动的范围和原因。'.repeat(30);
  const said = V.speechText(long);
  assert.ok(said.endsWith('其余见屏幕。'));
  assert.ok(said.length < 220);
  assert.equal(V.speechText('```\nonly code\n```'), '');
});

test('朗读流的帧可以被网络从任意位置切开', () => {
  const { V } = page();
  const frame = (rate, vals) => { const b = new Uint8Array(8 + vals.length * 2), dv = new DataView(b.buffer); dv.setUint32(0, rate, true); dv.setUint32(4, vals.length * 2, true); vals.forEach((v, i) => dv.setInt16(8 + i * 2, v, true)); return b; };
  const all = new Uint8Array([...frame(44100, [1, -2, 3]), ...frame(22050, [7])]);
  const got = [];
  const feed = V.frameReader((pcm, rate) => got.push([rate, [...pcm]]));
  for (let i = 0; i < all.length; i += 5) feed(all.subarray(i, i + 5));
  assert.deepEqual(got, [[44100, [1, -2, 3]], [22050, [7]]]);
});

test('插到光标处：替换选中部分，和英文数字相邻时补空格；降采样到 16k', () => {
  const { V } = page();
  assert.deepEqual(plain(V.insertAt('跑一下test', 3, 3, 'npm')), { value: '跑一下npm test', caret: 7 });
  assert.deepEqual(plain(V.insertAt('abc XXX def', 4, 7, '你好')), { value: 'abc 你好 def', caret: 6 });
  assert.equal(V.downsample(new Float32Array(4800).fill(0.5), 48000).length, 1600);
  assert.equal(V.downsample(new Float32Array(4800).fill(0.5), 48000)[10], Math.round(0.5 * 32767));
});

test('听写：开始录音、再点结束后识别并插到光标处；取消则丢弃不识别', async () => {
  const recog = [];
  const { V, reqs } = page({ routes: { state: () => READY, warm: () => ({ ok: true }), recognize: (p, o) => { recog.push([p, o.body.length]); return { text: 'npm test' }; } } });
  const mics = fakeMic(V);
  const events = [];
  const input = { value: '先跑一下再说', selectionStart: 4, selectionEnd: 4, focus() {}, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }, dispatchEvent: (e) => events.push(e.type) };
  const states = [];
  const d = V.dictation(() => input, () => ['vps-console'], () => states.push(d.state));
  await d.toggle();
  assert.equal(d.state, 'rec');
  mics[0].sink(new Int16Array(8000)); mics[0].sink(new Int16Array(8000));
  await d.toggle();
  assert.equal(mics[0].closed, true);
  assert.deepEqual(recog, [['recognize?hints=vps-console', 32000]]);
  assert.equal(input.value, '先跑一下npm test再说');
  assert.equal(input.selectionStart, 12);
  assert.deepEqual(events, ['input']);
  assert.equal(d.state, 'idle');
  assert.ok(reqs.every((r) => r[2] === '1'), '每个请求都带 x-voice 头');
  // 取消：不识别、输入框不变
  await d.start();
  mics[1].sink(new Int16Array(8000));
  d.cancel();
  assert.equal(mics[1].closed, true);
  assert.equal(recog.length, 1);
  assert.equal(input.value, '先跑一下npm test再说');
  assert.ok(states.includes('busy'));
});

test('听写：还没下载识别模型时打开设置提示下载，不开麦克风', async () => {
  const { V } = page({ routes: { state: () => ({ ...READY, ready: { ...READY.ready, dictation: false } }) } });
  const mics = fakeMic(V);
  let opened = null;
  V.openSettings = (o) => { opened = o; };
  const d = V.dictation(() => null, null, () => {});
  await d.toggle();
  assert.deepEqual(plain(opened), { need: 'dictation' });
  assert.equal(mics.length, 0);
  assert.equal(d.state, 'idle');
});

test('语音模式：断出一句就发给执行者，回复做完念正文，念完接着听；朗读时开口就打断', async () => {
  let listenQ = [];
  const { V } = page({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }) } });
  const mics = fakeMic(V);
  const spoken = [];
  let finishSpeak, stopped = 0;
  V.speak = (t) => { spoken.push(t); const done = new Promise((r) => { finishSpeak = r; }); return { done, stop() { stopped++; finishSpeak(); } }; };
  const sent = [];
  let sess = { id: 'cs1', running: false, msgs: [{ n: 1, role: 'user', text: '旧的' }, { n: 2, role: 'assistant', text: '旧回复' }] };
  const m = V.voiceMode({ send: async (t) => { sent.push(t); return true; }, sess: () => sess, hints: () => [] }, () => {});
  await m.enter();
  assert.equal(m.state, 'listening');
  // 说了一句：断句接口返回文字 → 发出去，进入「正在想」
  listenQ.push({ speech: true, texts: ['帮我跑一下测试'] });
  mics[0].sink(new Int16Array(4000).fill(3000)); // 有声音的一段（全 0 会被防抖当成太轻丢掉，见 voice-mode.test.js）
  await until(() => sent.length === 1);
  assert.deepEqual(sent, ['帮我跑一下测试']);
  assert.equal(m.state, 'thinking');
  // 正在想时不送录音
  mics[0].sink(new Int16Array(4000));
  // 会话在跑 → 要批准 → 只提示、暂停听
  sess = { ...sess, running: true, msgs: [...sess.msgs, { n: 3, role: 'user', text: '帮我跑一下测试' }] };
  m.onSess(sess);
  sess = { ...sess, pendingApproval: { tool: 'Write' } };
  m.onSess(sess);
  assert.equal(m.state, 'blocked');
  assert.deepEqual(spoken, ['需要你在屏幕上确认。']);
  finishSpeak();
  sess = { ...sess, pendingApproval: null };
  m.onSess(sess);
  assert.equal(m.state, 'thinking');
  // 做完：念最后一条回复的正文
  sess = { ...sess, running: false, msgs: [...sess.msgs, { n: 4, role: 'tool', text: 'npm test' }, { n: 5, role: 'assistant', text: '测试都过了。\n```\nok 12\n```' }] };
  m.onSess(sess);
  await until(() => spoken.length === 2);
  assert.equal(spoken[1], '测试都过了。');
  assert.equal(m.state, 'speaking');
  // 朗读时连着两块有人声 → 停掉朗读，回到听
  listenQ.push({ speech: true, texts: [] }, { speech: true, texts: [] });
  mics[0].sink(new Int16Array(4000));
  await until(() => listenQ.length === 1);
  mics[0].sink(new Int16Array(4000));
  await until(() => m.state === 'listening');
  assert.equal(stopped, 1);
  // 结束语音模式：关麦克风
  m.exit();
  assert.equal(mics[0].closed, true);
  assert.equal(m.state, 'off');
  await tick(120);
});

test('语音模式：念完不自动听（设置关掉）就退出；本机朗读出错改用系统声音', async () => {
  const st = { ...READY, settings: { ...READY.settings, autoListen: false } };
  const { V, notices } = page({ routes: { state: () => st, warm: () => ({ ok: true }), listen: () => ({ speech: false, texts: [] }) } });
  fakeMic(V);
  const used = [];
  V.speak = (t) => { used.push('melo'); return { done: Promise.reject(new Error('坏了')), stop() {} }; };
  V.speakSystem = (t) => { used.push('system:' + t); return { done: Promise.resolve(), stop() {} }; };
  let sess = { id: 'cs2', running: false, msgs: [] };
  const m = V.voiceMode({ send: async () => true, sess: () => sess, hints: () => [] }, () => {});
  await m.enter();
  // 直接模拟已经发出、回复做完
  m.state = 'thinking'; m.sawRun = true;
  m.onSess({ id: 'cs2', running: false, msgs: [{ n: 1, role: 'user', text: '问' }, { n: 2, role: 'assistant', text: '答好了' }] });
  await until(() => m.state === 'off');
  assert.deepEqual(used, ['melo', 'system:答好了。']);
  assert.ok(notices.some((n) => /改用系统声音/.test(n[0])));
});

test('页面接线：Code 页挂听写 + 语音模式、会话刷新通知语音模式；Flow 对话框换成同一套，旧按钮只做兜底', () => {
  const code = fs.readFileSync(path.join(PUB, 'loop/loop-code.js'), 'utf8');
  assert.match(code, /<span id="cm-voice" hidden><\/span>/);
  assert.match(code, /window\.LPV\?\.mount\(\$id\('cm-voice'\), \{[\s\S]*?mode: \{ send: voiceSend, sess: S0, active: onCode \}/);
  assert.match(code, /CM\.sess = d; CM\.err = '';\s*CM\.voice\?\.vm\?\.onSess\(d\);/);
  const flow = fs.readFileSync(path.join(PUB, 'flow.js'), 'utf8');
  assert.match(flow, /window\.LPV && window\.LPV\.mount\(\$\('#fc-voice'\), \{ input: \(\) => \$\('#fc-text'\), onSync:/);
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  assert.ok(html.indexOf('<script src="voice.js"></script>') < html.indexOf('<script src="flow.js"></script>'));
  assert.ok(html.indexOf('id="fc-voice"') > 0 && html.indexOf('id="fc-voice"') < html.indexOf('id="fc-mic"'));
  // 置灰的麦克风 / 波形走回环通用的 whyOff（悬停说原因），Esc 取消听写登记在快捷键总表
  assert.match(SRC, /off\(mic, s === 'busy' \? '[^']+' : vm && vm\.on \? '[^']+' : ''\)/);
  assert.match(SRC, /window\.LPUX\.whyOff\(el, why\)/);
  assert.match(fs.readFileSync(path.join(PUB, 'loop/loop-ux.js'), 'utf8'), /id: 'v-cancel', keys: 'Esc'/);
});

test('设置弹窗下载时每秒重画不拽滚动：记住并放回滚动位置，焦点放回不滚动（12-16 用户反馈：一滚就被拉到底部）', () => {
  const body = SRC.slice(SRC.indexOf('function renderSettings('), SRC.indexOf('const wordsEditing'));
  assert.match(body, /scrollTop/, '重画前后要保留滚动位置');
  assert.match(body, /\.focus\(\{ preventScroll: true \}\)/, '放回焦点不能顺带滚到那个按钮');
  assert.doesNotMatch(body, /\.focus\(\)/, '弹窗重画里不许有会滚动的 focus()');
});

test('听写结果为空时说清原因：没收到声音 / 录到的几乎是静音（多半选错麦克风）/ 真没听清（12-16 用户只看到「没听清」）', () => {
  const { V } = page();
  assert.match(V.emptyWhy(new Int16Array(100)), /没收到麦克风的声音/);
  assert.match(V.emptyWhy(new Int16Array(16000).fill(50)), /几乎是静音.*麦克风/);
  const loud = new Int16Array(16000); loud[500] = 8000;
  assert.equal(V.emptyWhy(loud), '没听清，再说一次试试');
});

test('开麦克风：建出来是暂停的录音环境要恢复；选过的麦克风拔了回到系统默认并忘掉', async () => {
  const asked = [], store = { 'lpv.mic': 'gone' };
  let resumed = 0;
  const { V, ctx } = page();
  ctx.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } };
  ctx.navigator.mediaDevices.getUserMedia = async (c) => { asked.push(c.audio.deviceId ? c.audio.deviceId.exact : 'default'); if (c.audio.deviceId) throw Object.assign(new Error('x'), { name: 'OverconstrainedError' }); return { getTracks: () => [] }; };
  ctx.AudioContext = class { constructor() { this.state = 'suspended'; this.sampleRate = 48000; this.destination = {}; }
    resume() { resumed++; this.state = 'running'; return Promise.resolve(); } close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; } createScriptProcessor() { return { connect() {}, disconnect() {} }; } };
  const m = await V.openMic({});
  assert.deepEqual(asked, ['gone', 'default']);
  assert.equal(resumed, 1, '暂停的要恢复，不然一帧声音都收不到');
  assert.equal(store['lpv.mic'], undefined, '拔掉的麦克风不再记着');
  m.close();
});
