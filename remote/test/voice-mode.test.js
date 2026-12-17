'use strict';
// 语音 V2 前端交互（local/public/voice.js）：执行者提问念出来并可以说着回答、按住 Alt+V 说话（PTT）、连续语音自动发送的轻量防抖
// 假窗口写法同 voice-ui.test.js；时钟用假的 Date.now（防抖的间隔、PTT 的最短按住都按它算），测试不硬等固定时间
const test = require('node:test');
const live = []; // 开着的语音模式：每个测试完都关掉，断言失败也不让 pump 循环挂住进程
test.afterEach(() => { for (const m of live.splice(0)) m.exit(); });
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUB = path.join(__dirname, '../../local/public');
const SRC = fs.readFileSync(path.join(PUB, 'voice.js'), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等不到：' + fn); await tick(10); }
}

// 什么都能接的假元素（mount 要的按钮、样式、事件）
function fakeEl(extra = {}) {
  const e = { dataset: {}, hidden: false, disabled: false, title: '', innerHTML: '', style: { setProperty() {} }, classList: { add() {}, toggle() {}, remove() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {}, ...extra };
  return e;
}
function page({ routes = {}, forms = [] } = {}) {
  const notices = [], reqs = [], on = {}, won = {};
  const clock = { t: 1000000 };
  const document = {
    documentElement: { dataset: {} }, hidden: false, activeElement: null, contains: () => true, body: { append() {} },
    addEventListener(type, fn) { (on[type] = on[type] || []).push(fn); }, removeEventListener() {},
    querySelector: () => null, querySelectorAll: (sel) => (sel === 'form.cm-ask' ? forms : []),
  };
  const fetch = async (url, o = {}) => {
    const p = url.replace('/api/voice/', '');
    reqs.push(p);
    const key = Object.keys(routes).find((k) => p === k || p.startsWith(k + '?'));
    const r = key ? await routes[key](p, o) : { error: 'no route' };
    return { ok: true, status: 200, json: async () => r, headers: { get: () => 'application/json' } };
  };
  const ctx = vm.createContext({
    document, location: { hostname: '127.0.0.1' }, navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
    S: { features: { voice: true } }, toast: (...a) => notices.push(a), fetch, setTimeout, clearTimeout, setInterval, clearInterval,
    Event: class { constructor(type, o) { this.type = type; Object.assign(this, o); } }, encodeURIComponent, Math, Date: { now: () => clock.t }, Promise,
    Uint8Array, Int16Array, Float32Array, DataView, JSON, String, Number, Boolean, Array, Object, RegExp, Error, Set, Map,
    addEventListener(type, fn) { (won[type] = won[type] || []).push(fn); },
  });
  ctx.window = ctx;
  vm.runInContext(SRC, ctx, { filename: 'voice.js' });
  const fire = (type, e = {}) => { const ev = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...e }; for (const fn of on[type] || []) fn(ev); return ev; };
  const fireWin = (type) => { for (const fn of won[type] || []) fn({ type }); };
  return { V: ctx.LPV, ctx, document, notices, reqs, clock, fire, fireWin };
}
const READY = { ready: { dictation: true, listen: true, punct: true, melo: true }, settings: { lang: 'auto', tts: 'melo', speed: 1, autoListen: true }, packs: {}, need: {}, words: [], langs: ['auto'] };
function fakeMic(V) {
  const mics = [];
  V.openMic = async (o) => { const m = { ...o, closed: false, close() { m.closed = true; } }; mics.push(m); return m; };
  return mics;
}
const loud = () => new Int16Array(4000).fill(3000);
const quiet = () => new Int16Array(4000).fill(20);
// 语音模式的一套假环境：listen 接口按队列回；朗读记下文字，手动念完
function modeRig(extra = {}) {
  const listenQ = [];
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }) }, ...extra });
  const mics = fakeMic(pg.V);
  const spoken = [], plays = [];
  pg.V.speak = (t) => { spoken.push(t); let fin; const done = new Promise((r) => { fin = r; }); const p = { done, stopped: false, finish: fin, stop() { p.stopped = true; fin(); } }; plays.push(p); return p; };
  const sent = [], answers = [];
  const host = { sess: () => host.s, send: async (t) => { sent.push(t); return host.sendOk; }, hints: () => [], answer: (q, pick) => { answers.push(plain(pick)); return true; }, s: { id: 'cs1', running: false, msgs: [] }, sendOk: true };
  const listens = () => pg.reqs.filter((r) => r.startsWith('listen?') && !r.includes('end=1')).length;
  const mk = pg.V.voiceMode;
  pg.V.voiceMode = (...a) => { const m = mk(...a); live.push(m); return m; };
  return { ...pg, listenQ, mics, spoken, plays, sent, answers, host, listens };
}

test('防抖的判断：空、只有语气词、太轻、单字又极短的丢掉；正常的话和单字「好」照发', () => {
  const { V } = page();
  const ok = { peak: 0.1, voicedMs: 500 };
  assert.equal(V.dropWhy('帮我跑一下测试', ok), '');
  assert.equal(V.dropWhy('嗯。', ok), '只有语气词');
  assert.equal(V.dropWhy('嗯嗯，啊', ok), '只有语气词');
  assert.equal(V.dropWhy('Um...', ok), '只有语气词');
  assert.equal(V.dropWhy('，。', ok), '没听出字');
  assert.equal(V.dropWhy('继续', { peak: 0.003, voicedMs: 800 }), '声音太轻');
  assert.equal(V.dropWhy('的', { peak: 0.1, voicedMs: 0 }), '太短');
  assert.equal(V.dropWhy('好', { peak: 0.1, voicedMs: 300 }), '', '说清楚的单字回答不丢');
  assert.equal(V.dropWhy('嗯好的', ok), '', '带了实词就不是语气词');
  // 峰值按最响的 0.1 秒算，前面的静音不拉低它
  const pcm = new Int16Array(16000); pcm.fill(16384, 8000, 9600);
  assert.ok(Math.abs(V.pcmPeak(pcm) - 0.5) < 0.001);
  assert.equal(V.pcmPeak(new Int16Array(3200)), 0);
  // 合并：中文补逗号、已有标点不补、英文之间补空格
  assert.equal(V.joinSaid('', '你好'), '你好');
  assert.equal(V.joinSaid('先跑测试', '再提交'), '先跑测试，再提交');
  assert.equal(V.joinSaid('先跑测试。', '再提交'), '先跑测试。再提交');
  assert.equal(V.joinSaid('run npm', 'test'), 'run npm test');
});

test('防抖：断完句（没在接着说）立刻发，不多等；语气词和太轻的段不发，状态条轻提示，连着几段提示杂音', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  // 杂音冒出一个「嗯」：不发，状态条说明
  r.listenQ.push({ speech: false, texts: ['嗯。'] });
  r.mics[0].sink(loud());
  await until(() => m.note.includes('只有语气词'));
  assert.equal(m.state, 'listening');
  // 很轻的一段：不发
  r.listenQ.push({ speech: false, texts: ['那个'] });
  r.mics[0].sink(quiet());
  await until(() => m.drops === 2);
  // 第三段还是杂音：提示可能有杂音（不弹窗）
  r.listenQ.push({ speech: false, texts: ['啊'] });
  r.mics[0].sink(loud());
  await until(() => m.drops === 3);
  assert.match(m.note, /连着 3 段没发.*杂音/);
  assert.equal(r.notices.length, 0, '只在状态条提示，不弹 toast');
  assert.deepEqual(plain(m.dropLog.map((x) => x.why)), ['只有语气词', '声音太轻', '只有语气词']);
  assert.deepEqual(r.sent, []);
  // 正常说一句：这一块回来就发，不等下一块
  const before = r.listens();
  r.listenQ.push({ speech: false, texts: ['帮我看看日志'] });
  r.mics[0].sink(loud());
  await until(() => r.sent.length === 1);
  assert.equal(r.listens(), before + 1, '发送没有等下一块录音');
  assert.deepEqual(r.sent, ['帮我看看日志']);
  assert.equal(m.drops, 0, '发出去后杂音计数清零');
  m.exit();
});

test('防抖：一句话中间停顿被断成两段（下一段已经开口）时合成一条发', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: true, texts: ['先把测试跑一遍'] }); // 断出一段，但这一块里已经接着在说
  r.mics[0].sink(loud());
  await until(() => m.pend === '先把测试跑一遍');
  assert.deepEqual(r.sent, []);
  r.listenQ.push({ speech: false, texts: ['然后提交'] });
  r.mics[0].sink(loud());
  await until(() => r.sent.length === 1);
  assert.deepEqual(r.sent, ['先把测试跑一遍，然后提交']);
  m.exit();
});

test('防抖：两次自动发送最少隔 1.5 秒，间隔里说的合成一条；麦克风卡住不会一直攒着', async () => {
  const r = modeRig();
  r.host.sendOk = false; // 第一次没发出去 → 回到听
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: false, texts: ['第一句'] });
  r.mics[0].sink(loud());
  await until(() => r.sent.length === 1 && m.state === 'listening');
  r.host.sendOk = true;
  r.clock.t += 500; // 还在 1.5 秒内
  r.listenQ.push({ speech: false, texts: ['第二句'] });
  r.mics[0].sink(loud());
  await until(() => m.pend === '第二句');
  r.listenQ.push({ speech: false, texts: ['第三句'] });
  r.mics[0].sink(loud());
  await until(() => m.pend === '第二句，第三句');
  assert.equal(r.sent.length, 1, '间隔内不发');
  r.clock.t += 1100; // 过了 1.5 秒：合成一条发
  await until(() => r.sent.length === 2);
  assert.deepEqual(r.sent, ['第一句', '第二句，第三句']);
  m.exit();
  // 接着在说（speech 一直是真）但麦克风不来数据了：超过卡住时限就发，不一直攒
  const r2 = modeRig();
  const m2 = r2.V.voiceMode(r2.host, () => {});
  await m2.enter();
  r2.listenQ.push({ speech: true, texts: ['说到一半'] });
  r2.mics[0].sink(loud());
  await until(() => m2.pend === '说到一半');
  assert.deepEqual(r2.sent, []);
  r2.clock.t += 700;
  await until(() => r2.sent.length === 1);
  m2.exit();
});

test('提问念出来：问题 + 选项，简短；超长截断；多个问题只念第一个并提示在屏幕上答', () => {
  const { V } = page();
  const q = { qid: 'qa-1', questions: [{ header: '方案', question: '用 **哪种** 方式部署？', options: [{ label: '直接部署', description: '很长的说明不念' }, { label: '先灰度' }] }] };
  assert.equal(V.questionText(q), '它问：用 哪种 方式部署？选项：直接部署、先灰度。说出选项，或在屏幕上点。');
  const many = { questions: [{ question: '选哪个', options: 'ABCDEF'.split('').map((x) => ({ label: '选项' + x })) }] };
  assert.match(V.questionText(many), /选项：选项A、选项B、选项C、选项D，共 6 个。/);
  const long = { questions: [{ question: '很长的问题'.repeat(40), options: [{ label: '长选项'.repeat(20) }] }] };
  const said = V.questionText(long);
  assert.ok([...said].length <= 160, said);
  assert.ok(said.includes('…'));
  assert.match(V.questionText({ questions: [{ question: '第一问', options: [] }, { question: '第二问' }] }), /^它有 2 个问题，第一个：第一问？请在屏幕上回答。$/);
  assert.equal(V.questionText({}), '它在问你问题，请看屏幕。');
});

test('说着回答：序号、选项名都认，长的选项先认；单选说出两个或都没对上返回 null；多选可以说几个', () => {
  const { V } = page();
  const x = { options: [{ label: '是' }, { label: '是的，全部' }, { label: 'Skip' }] };
  assert.deepEqual(plain(V.matchAnswer(x, '第二个')), ['是的，全部']);
  assert.deepEqual(plain(V.matchAnswer(x, '第2个吧')), ['是的，全部']);
  assert.deepEqual(plain(V.matchAnswer(x, '选三')), ['Skip']);
  assert.deepEqual(plain(V.matchAnswer(x, '1号')), ['是']);
  assert.deepEqual(plain(V.matchAnswer(x, '是的，全部。')), ['是的，全部'], '不会被短的「是」抢走');
  assert.deepEqual(plain(V.matchAnswer(x, 'skip')), ['Skip']);
  assert.equal(V.matchAnswer(x, '第五个'), null, '超出选项个数');
  assert.equal(V.matchAnswer(x, '我想想别的办法'), null);
  assert.equal(V.matchAnswer(x, '第一个和第三个'), null, '单选说了两个算没对上');
  assert.deepEqual(plain(V.matchAnswer({ ...x, multiSelect: true }, '第一个和第三个')), ['是', 'Skip']);
  assert.deepEqual(plain(V.matchAnswer({ options: [{ label: '先跑全部测试再说' }, { label: '直接提交' }] }, '全部测试')), ['先跑全部测试再说'], '说出选项里的一截也认（只对上一个时）');
});

test('提问：语音模式下念问题，念完等回答；说出选项就替你勾上提交，不再重复念；卡片撤掉后照常念回复', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: false, texts: ['帮我部署'] });
  r.mics[0].sink(loud());
  await until(() => r.sent.length === 1);
  const q = { qid: 'qa-1', questions: [{ question: '部署到哪？', options: [{ label: '测试机' }, { label: '正式机' }] }] };
  r.host.s = { id: 'cs1', running: true, msgs: [{ n: 1, role: 'user', text: '帮我部署' }], pendingQuestion: q };
  m.onSess(r.host.s);
  await until(() => r.spoken.length === 1);
  assert.equal(r.spoken[0], '它问：部署到哪？选项：测试机、正式机。说出选项，或在屏幕上点。');
  assert.equal(m.state, 'asking');
  m.onSess(r.host.s); // 同一张卡再刷新：不重念
  r.plays[0].finish();
  await until(() => m.state === 'answer');
  assert.equal(r.spoken.length, 1);
  // 回答时也过防抖：语气词不算回答
  r.listenQ.push({ speech: false, texts: ['嗯'] });
  r.mics[0].sink(loud());
  await until(() => m.drops === 1);
  assert.deepEqual(r.answers, []);
  r.listenQ.push({ speech: false, texts: ['第一个'] });
  r.mics[0].sink(loud());
  await until(() => r.answers.length === 1);
  assert.deepEqual(r.answers, [{ labels: ['测试机'] }]);
  assert.equal(m.state, 'thinking');
  assert.equal(r.sent.length, 1, '回答不当新消息发');
  m.onSess(r.host.s); // 卡片还没撤（刷新慢）：不重念
  assert.equal(r.spoken.length, 1);
  // 卡片撤掉、回复做完：念回复
  r.host.s = { id: 'cs1', running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '已部署到测试机。' }] };
  m.onSess(r.host.s);
  await until(() => r.spoken.length === 2);
  assert.equal(r.spoken[1], '已部署到测试机。');
  m.exit();
});

test('提问：念的时候开口就打断，直接等回答；没对上选项填进「其他」等你点；在屏幕上点掉了就停念', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  m.state = 'thinking'; m.sess = 'cs1';
  const q = { qid: 'qa-2', questions: [{ question: '用哪个分支？', options: [{ label: 'master' }, { label: 'dev' }] }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q });
  r.host.s = { id: 'cs1', running: true, msgs: [], pendingQuestion: q };
  await until(() => r.spoken.length === 1);
  r.listenQ.push({ speech: true, texts: [] }, { speech: true, texts: [] });
  r.mics[0].sink(loud());
  await until(() => r.listenQ.length === 1);
  r.mics[0].sink(loud());
  await until(() => m.state === 'answer');
  assert.equal(r.plays[0].stopped, true);
  r.listenQ.push({ speech: false, texts: ['新建一个分支'] });
  r.mics[0].sink(loud());
  await until(() => r.answers.length === 1);
  assert.deepEqual(r.answers, [{ other: '新建一个分支' }]);
  assert.equal(m.state, 'answer');
  assert.match(m.note, /填进「其他」/);
  // 用户在屏幕上点了回答：卡片撤掉 → 回到等回复
  r.host.s = { id: 'cs1', running: true, msgs: [] };
  m.onSess(r.host.s);
  assert.equal(m.state, 'thinking');
  // 另一张卡正在念时被点掉：停念
  const q2 = { qid: 'qa-3', questions: [{ question: '继续吗？', options: [{ label: '继续' }] }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q2 });
  await until(() => r.spoken.length === 2);
  m.onSess({ id: 'cs1', running: true, msgs: [] });
  assert.equal(r.plays[1].stopped, true);
  assert.equal(m.state, 'thinking');
  // 多个问题：念第一个，念完停在「在屏幕上回答」，不收语音回答
  const q3 = { qid: 'qa-4', questions: [{ question: '一' }, { question: '二' }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q3 });
  await until(() => r.spoken.length === 3);
  r.plays[2].finish();
  await until(() => m.state === 'blocked');
  assert.match(m.note, /在屏幕上回答/);
  // 要批准的卡优先，只提示不用语音批准
  m.exit();
});

test('提问：没开语音模式时不念', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: { qid: 'q', questions: [{ question: '问' }] } });
  await tick(20);
  assert.deepEqual(r.spoken, []);
  assert.equal(m.state, 'off');
});

test('默认作答：在页面上找这张问题卡，对上选项就勾上并走页面自己的提交；没对上只填「其他」不提交', () => {
  const mk = (request) => {
    const ins = [{ value: '测试机', checked: false }, { value: '正式机', checked: true }, { value: '__other', checked: false }];
    const other = { value: '' };
    let submitted = 0;
    const f = fakeEl({ dataset: { request }, requestSubmit() { submitted++; },
      querySelectorAll: (s) => (s === 'input[name="q0"]' ? ins : []),
      querySelector: (s) => (s === 'input[name="q0"][value="__other"]' ? ins[2] : s === 'input[name="o0"]' ? other : null) });
    return { f, ins, other, submits: () => submitted };
  };
  const a = mk('qa-old'), b = mk('qa-1');
  const { V } = page({ forms: [a.f, b.f] });
  assert.equal(V.answerByForm({ qid: 'qa-1' }, { labels: ['测试机'] }), true);
  assert.deepEqual(b.ins.map((x) => x.checked), [true, false, false]);
  assert.equal(b.submits(), 1);
  assert.equal(a.submits(), 0, '只动对应的那张卡');
  assert.equal(V.answerByForm({ qid: 'qa-1' }, { other: '新建分支' }), true);
  assert.deepEqual(b.ins.map((x) => x.checked), [false, false, true]);
  assert.equal(b.other.value, '新建分支');
  assert.equal(b.submits(), 1, '没对上选项不替你提交');
  assert.equal(V.answerByForm({ qid: 'qa-x' }, { labels: ['测试机'] }), false);
});

test('按住说话：Alt+V 按住开始、松开识别插字；按太短当误触；自动重复和别的键不理；窗口失焦算松开', async () => {
  const recog = [];
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), recognize: () => { recog.push(1); return { text: '你好' }; } } });
  const { V, fire, fireWin, clock, document } = pg;
  const mics = fakeMic(V);
  // 键位判定：只认 Alt+V（不带 Ctrl / Shift / Win、不在输入法组字）
  const k = (o) => ({ key: 'v', code: 'KeyV', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, isComposing: false, ...o });
  assert.equal(V.pttKey(k({})), true);
  assert.equal(V.pttKey(k({ key: '√' })), true, 'Mac 上 Alt 改了字符也认');
  for (const bad of [{ altKey: false }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { isComposing: true }, { key: 'j', code: 'KeyJ' }]) assert.equal(V.pttKey(k(bad)), false, JSON.stringify(bad));
  // 挂上一个输入框（假 DOM）
  const input = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {}, dispatchEvent() {}, addEventListener() {} };
  const slot = fakeEl({ querySelector: () => fakeEl(), getBoundingClientRect: () => ({}) });
  const api = V.mount(slot, { input: () => input, hints: () => [] });
  document.activeElement = input;
  // 没按 Alt 的 v：不理（照常打字）
  const plainV = fire('keydown', k({ altKey: false }));
  assert.equal(plainV.defaultPrevented, false);
  assert.equal(api.dict.state, 'idle');
  // 按一下就松：当误触
  const down = fire('keydown', k({}));
  assert.equal(down.defaultPrevented, true, 'Alt+V 不落到输入框');
  await until(() => api.dict.state === 'rec');
  clock.t += 100;
  fire('keyup', k({}));
  assert.equal(api.dict.state, 'idle');
  assert.equal(mics[0].closed, true);
  assert.equal(recog.length, 0);
  // 正常按住：自动重复的 keydown 只拦不重开；先松 Alt 也算松开
  fire('keydown', k({}));
  await until(() => api.dict.state === 'rec');
  const rep = fire('keydown', k({ repeat: true }));
  assert.equal(rep.defaultPrevented, true);
  assert.equal(mics.length, 2);
  mics[1].sink(new Int16Array(8000));
  clock.t += 1200;
  fire('keyup', { key: 'Shift', code: 'ShiftLeft' }); // 别的键松开不算
  assert.equal(api.dict.state, 'rec');
  const up = fire('keyup', { key: 'Alt', code: 'AltLeft' });
  assert.equal(up.defaultPrevented, true, '松 Alt 不激活窗口菜单');
  await until(() => api.dict.state === 'idle');
  assert.equal(recog.length, 1);
  assert.equal(input.value, '你好');
  // 按住时窗口失焦：当松开，照常出字
  fire('keydown', k({}));
  await until(() => api.dict.state === 'rec');
  clock.t += 800;
  fireWin('blur');
  await until(() => api.dict.state === 'idle');
  assert.equal(recog.length, 2);
  assert.equal(V.ptt.api, null);
  // 还在读状态时就松开：不开麦克风
  const n = mics.length;
  fire('keydown', k({}));
  fire('keyup', k({}));
  await tick(20);
  assert.equal(mics.length, n);
  assert.equal(api.dict.state, 'idle');
});

test('按住说话：语音模式开着时只提示不录；弹窗开着不插字；登记在快捷键表且不和已有键撞', async () => {
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: () => ({ speech: false, texts: [] }) } });
  const { V, fire, document, notices } = pg;
  fakeMic(V);
  const input = { value: '', focus() {}, setSelectionRange() {}, dispatchEvent() {}, addEventListener() {} };
  const slot = fakeEl({ querySelector: () => fakeEl(), getBoundingClientRect: () => ({}) });
  const api = V.mount(slot, { input: () => input, hints: () => [], mode: { send: async () => true, sess: () => null } });
  live.push(api.vm);
  await api.vm.enter();
  const k = { key: 'v', code: 'KeyV', altKey: true };
  fire('keydown', k);
  assert.ok(notices.some((x) => /语音模式开着/.test(x[0])));
  assert.equal(api.dict.state, 'idle');
  api.vm.exit();
  document.querySelector = (s) => (s === 'dialog[open]' ? {} : null);
  fire('keydown', k);
  assert.equal(api.dict.state, 'idle');
  // 快捷键表
  const ctx = vm.createContext({ URL, Event, setTimeout });
  vm.runInContext(fs.readFileSync(path.join(PUB, 'loop/loop-ux.js'), 'utf8'), ctx);
  const KEYS = vm.runInContext('LPUX', ctx).KEYS;
  const p = KEYS.find((x) => x.id === 'v-ptt');
  assert.ok(p && p.keys === 'Alt+V' && p.group === '输入框' && /按住/.test(p.label));
  assert.equal(KEYS.filter((x) => /(^|\s)Alt\+V\b/i.test(x.keys)).length, 1, 'Alt+V 只这一处用');
  assert.match(SRC, /aria-keyshortcuts="Alt\+V"/);
});
