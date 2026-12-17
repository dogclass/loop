'use strict';
// 云端朗读：百炼通义千问 TTS（qwen3-tts-flash，DashScope 原生接口 + SSE 流式）。没有真 Key：用本机假服务器核对协议。
// 还查：和百炼识别共用同一个 Key（不新开存储）、Key 不进日志 / 提示 / 报错、读法规范化生效、
// 没 Key / 超时 / 401 / 额度 / 流里报错都回落本机 MeloTTS 并给原因、默认仍是本机。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createVoice } = require('../../local/voice.js');
const { cloud, segments, cleanConfig } = require('../../local/voice-cloud.js');

const tmpRoot = process.env.VPSC_TEST_TMP || os.tmpdir();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(tmpRoot, 'voice-tts-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const KEY = 'sk-' + 'fedcba9876543210'.repeat(2);
const plat = { privateRead: (f) => fs.readFileSync(f, 'utf8'), privateWrite: (f, d) => fs.writeFileSync(f, d, { mode: 0o600 }) };
const noKey = (s) => assert.ok(!String(s).includes(KEY), 'Key 原文漏出来了：' + String(s).slice(0, 200));
const TTS_URL = '/api/v1/services/aigc/multimodal-generation/generation';

// 假百炼：handler(hit) → 'hang' | [状态码, JSON] | { sse: [事件...] }；事件 = { data } 或 { event, status, data }
const pcmB64 = (vals) => { const b = Buffer.alloc(vals.length * 2); vals.forEach((v, i) => b.writeInt16LE(v, i * 2)); return b.toString('base64'); };
const audio = (data, extra = {}) => ({ data: { output: { audio: { data, url: '', id: 'a1', expires_at: 0 }, finish_reason: 'null' }, request_id: 'r1', ...extra } });
const last = () => ({ data: { output: { audio: { data: '', url: 'https://example.invalid/x.wav' }, finish_reason: 'stop' }, usage: { characters: 3 } } });
function fakeVendor(t) {
  const seen = [];
  let handler = () => [200, {}];
  const srv = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const hit = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString('utf8') };
    seen.push(hit);
    const r = await handler(hit);
    if (r === 'hang') return;
    if (r && r.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let id = 0;
      for (const e of r.sse) {
        // 一个事件一次写、等写出去再写下一个（分几次送出，测拆包）；前半截行和后半截分两次写，测半行拼接
        const s = `id:${++id}\nevent:${e.event || 'result'}\n:HTTP_STATUS/${e.status || 200}\ndata:${JSON.stringify(e.data)}\n\n`;
        await new Promise((ok) => res.write(s.slice(0, s.length - 7), ok));
        await new Promise((ok) => res.write(s.slice(s.length - 7), ok));
      }
      return res.end();
    }
    res.writeHead(r[0], { 'content-type': 'application/json' });
    res.end(typeof r[1] === 'string' ? r[1] : JSON.stringify(r[1]));
  });
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const base = new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${srv.address().port}/compatible-mode/v1`)));
  return { seen, base, on(h) { handler = h; } };
}

function harness(t, { meloReady = true, cloudTimeoutMs } = {}) {
  const dir = tmp(t);
  const calls = { melo: [], stop: 0 }, logs = [];
  const engines = {
    asr: { local: { label: '假本机识别', ready: () => true, recognize: async () => '' } },
    vad: { ready: () => true, drop() {}, listen: async () => ({ speech: false, segs: [] }) },
    tts: { melo: { label: '假朗读', ready: () => meloReady, lexicon: () => new Set(['test', 'hello']), stop() { calls.stop++; },
      speak(say, { onChunk, speed }) { calls.melo.push([say, speed]); onChunk(new Float32Array([0.5, -0.5]), 44100); return { id: 7, done: Promise.resolve() }; } } },
  };
  const worker = { stop() {}, running: () => false, hold() {}, release() {} };
  const P = { view: () => ({}), busy: () => false, sizeOf: () => 0, has: () => false, download() {}, cancel() {}, remove: async () => {}, cat: {}, dirOf: () => '' };
  const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  const readBody = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const voice = createVoice({ dataDir: dir, json, readBody, engines, worker, packs: P, platform: plat, cloudTimeoutMs, log: (m) => logs.push(String(m)) });
  const srv = http.createServer((req, res) => voice(req, res, new URL(req.url, 'http://x')));
  t.after(() => { voice.close(); srv.closeAllConnections?.(); srv.close(); });
  const base = new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}/api/voice/`)));
  const post = async (p, body) => fetch((await base) + p, { method: 'POST', headers: { 'x-voice': '1', 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const get = async () => (await fetch((await base) + 'state')).json();
  return { dir, calls, logs, voice, post, get };
}
// 朗读流 → 帧列表 [{ rate, pcm: Int16 数组 }]
async function frames(r) {
  const b = Buffer.from(await r.arrayBuffer()), out = [];
  for (let o = 0; o + 8 <= b.length;) {
    const rate = b.readUInt32LE(o), n = b.readUInt32LE(o + 4);
    const pcm = [];
    for (let i = 0; i < n; i += 2) pcm.push(b.readInt16LE(o + 8 + i));
    out.push({ rate, pcm });
    o += 8 + n;
  }
  return out;
}
const noteOf = (r) => decodeURIComponent(r.headers.get('x-voice-note') || '');
const textOf = (r) => decodeURIComponent(r.headers.get('x-voice-text') || '');
async function useQwen(h, v, { key = true, ...cfg } = {}) {
  if (key) await h.post('key', { provider: 'bailian', key: KEY });
  const r = await h.post('settings', { tts: 'qwen', lang: 'zh', cloud: { bailian: { base: await v.base, ...cfg } } });
  assert.equal(r.status, 200);
  return r.json();
}

test('默认朗读仍是本机 MeloTTS；选 qwen 存得下；和百炼识别共用同一个 Key 文件；状态里只有尾号和音色表', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  let st = await h.get();
  assert.equal(st.settings.tts, 'melo');
  assert.ok(st.engines.tts.some((e) => e.id === 'qwen' && e.cloud && !e.ready), '朗读引擎表里有云端通义千问，没 Key 时不就绪');
  st = await useQwen(h, v);
  assert.equal(st.settings.tts, 'qwen');
  assert.equal(st.cloud.bailian.hasKey, true);
  assert.equal(st.cloud.bailian.tail, KEY.slice(-4));
  assert.equal(st.cloud.bailian.tts.model, 'qwen3-tts-flash');
  assert.equal(st.cloud.bailian.tts.voice, 'Cherry');
  assert.ok(st.cloud.bailian.tts.voices.some((x) => x.id === 'Ethan'));
  assert.ok(st.engines.tts.some((e) => e.id === 'qwen' && e.ready));
  noKey(JSON.stringify(st));
  // 只有一份 Key：识别那份 dashscope.key，没有朗读专用的
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'voice')).filter((f) => f.endsWith('.key')), ['dashscope.key']);
  noKey(fs.readFileSync(path.join(h.dir, 'voice', 'settings.json'), 'utf8'));
  // 音色：存得下，不像音色名的拒收；清空回到默认
  let r = await h.post('settings', { cloud: { bailian: { ttsVoice: 'Ethan' } } });
  assert.equal((await r.json()).cloud.bailian.tts.voice, 'Ethan');
  r = await h.post('settings', { cloud: { bailian: { ttsVoice: '../x' } } });
  assert.equal(r.status, 400);
  r = await h.post('settings', { cloud: { bailian: { ttsVoice: '' } } });
  assert.equal((await r.json()).cloud.bailian.tts.voice, 'Cherry');
  r = await h.post('settings', { tts: 'cosyvoice' });
  assert.equal((await r.json()).settings.tts, 'qwen', '不认识的朗读引擎不改');
  assert.deepEqual(cleanConfig({ bailian: { ttsModel: 'qwen-tts' } }).bailian, { ttsModel: 'qwen-tts' });
});

test('成功：DashScope 原生接口 + SSE，Bearer 鉴权，body 带 model / text / voice / language_type；PCM 原样转成帧（24 kHz）；读法规范化生效', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  v.on(() => ({ sse: [audio(pcmB64([100, -100, 200])), audio(pcmB64([300])), last()] }));
  await useQwen(h, v, { ttsVoice: 'Serena' });
  const r = await h.post('speak', { text: '好的，README 改好了，npm test 通过。', speed: 1.5 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.equal(r.headers.get('x-voice-note'), null, '成功时没有回落提示');
  // 云端没有本机词典：按词表读法换（README → read me、npm → N P M），不把 test 拆字母
  assert.equal(textOf(r), '好的，read me 改好了，N P M test 通过。');
  const fr = await frames(r);
  assert.deepEqual(fr, [{ rate: 24000, pcm: [100, -100, 200] }, { rate: 24000, pcm: [300] }]);
  assert.equal(h.calls.melo.length, 0, '没动本机');
  assert.equal(v.seen.length, 1);
  const hit = v.seen[0];
  assert.equal(hit.method, 'POST');
  assert.equal(hit.url, TTS_URL, '走原生接口，不走 compatible-mode');
  assert.equal(hit.headers.authorization, 'Bearer ' + KEY);
  assert.equal(hit.headers['x-dashscope-sse'], 'enable');
  assert.deepEqual(JSON.parse(hit.body), { model: 'qwen3-tts-flash', input: { text: '好的，read me 改好了，N P M test 通过。', voice: 'Serena', language_type: 'Chinese' } });
  noKey(h.logs.join('\n'));
});

test('长文按句子切段（每段 ≤ 300 字），逐段请求；回 WAV 头的按头里的采样率；奇数字节拆包也拼得回来', async (t) => {
  const segs = segments('一句。'.repeat(150) + '没有标点的长句'.repeat(60));
  assert.ok(segs.length >= 3);
  assert.ok(segs.every((s) => s.length <= 300), '每段不超过 300 字');
  assert.equal(segs.join(''), '一句。'.repeat(150) + '没有标点的长句'.repeat(60));
  assert.deepEqual(segments(' 。，  '), [], '只有标点空白不请求');
  const v = fakeVendor(t), h = harness(t);
  const hdr = Buffer.alloc(44); hdr.write('RIFF', 0); hdr.write('WAVE', 8); hdr.write('fmt ', 12); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(22050, 24); hdr.writeUInt16LE(16, 34); hdr.write('data', 36);
  const pcm = Buffer.alloc(4); pcm.writeInt16LE(1000, 0); pcm.writeInt16LE(-1000, 2);
  const whole = Buffer.concat([hdr, pcm]);
  v.on(() => ({ sse: [audio(whole.subarray(0, 45).toString('base64')), audio(whole.subarray(45).toString('base64')), last()] }));
  await useQwen(h, v);
  const r = await h.post('speak', { text: '第一句。'.repeat(80) }); // 320 字 → 两段
  const fr = await frames(r);
  assert.equal(v.seen.length, 2);
  assert.ok(fr.every((f) => f.rate === 22050), JSON.stringify(fr));
  assert.deepEqual(fr.flatMap((f) => f.pcm), [1000, -1000, 1000, -1000]);
});

test('没填 Key：回落本机 MeloTTS，x-voice-note 给原因，本机按自己的词典规范化', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  await useQwen(h, v, { key: false });
  const r = await h.post('speak', { text: 'README 好了', speed: 1.2 });
  assert.equal(r.status, 200);
  assert.match(noteOf(r), /阿里云百炼朗读没成功（还没填 Key），这次改用本机声音/);
  assert.deepEqual(await frames(r), [{ rate: 44100, pcm: [16384, -16383] }]);
  assert.deepEqual(h.calls.melo, [['read me 好了', 1.2]]);
  assert.equal(v.seen.length, 0, '没 Key 不发请求');
});

test('401（服务商回显 Key）/ 403 免费额度用完 / 400 欠费 / 429 / 流里报错：都回落本机，提示带原因，Key 在提示、日志里都打码', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  await useQwen(h, v);
  const cases = [
    [() => [401, { code: 'InvalidApiKey', message: 'Invalid API-key provided: ' + KEY, request_id: 'x' }], /Key 不对或没开通/],
    [() => [403, { code: 'AllocationQuota.FreeTierOnly', message: 'free tier used up' }], /额度用完了/],
    [() => [400, { code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing.' }], /账户欠费/],
    [() => [429, { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded' }], /请求太多或额度用完/],
    [() => ({ sse: [{ event: 'error', status: 400, data: { code: 'DataInspectionFailed', message: 'bad ' + KEY } }] }), /HTTP 400.*bad \[已打码\]/],
    [() => [500, 'not json'], /HTTP 500/],
  ];
  for (const [handler, why] of cases) {
    v.on(handler);
    h.calls.melo.length = 0;
    const r = await h.post('speak', { text: '你好' });
    assert.equal(r.status, 200);
    const note = noteOf(r);
    assert.match(note, why);
    assert.match(note, /这次改用本机声音/);
    noKey(note);
    assert.equal(h.calls.melo.length, 1, '改用本机念了：' + note);
    assert.equal((await frames(r)).length, 1);
  }
  assert.ok(h.logs.some((l) => /voice cloud tts/.test(l)));
  noKey(h.logs.join('\n'));
});

test('超时：服务商不回，到点回落本机；直接调适配器报「连接超时」', async (t) => {
  const v = fakeVendor(t), h = harness(t, { cloudTimeoutMs: 80 });
  v.on(() => 'hang');
  await useQwen(h, v);
  const r = await h.post('speak', { text: '你好' });
  assert.match(noteOf(r), /连接超时/);
  assert.equal(h.calls.melo.length, 1);
  const dir = tmp(t), vbase = await v.base;
  const C = cloud({ root: dir, settings: () => ({ lang: 'auto', cloud: { bailian: { base: vbase } } }), platform: plat, timeoutMs: 30 });
  await C.setKey('bailian', KEY);
  await assert.rejects(C.tts.qwen.speak('你好'), /连接超时/);
  // 被调用方停掉：报已停止（不算云端失败，不回落）
  const ac = new AbortController();
  const p = C.tts.qwen.speak('你好', { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e.aborted === true);
});

test('云端念了一段才出错：已念的不重念，剩下的段落改用本机', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  let n = 0;
  v.on(() => (++n === 1 ? { sse: [audio(pcmB64([7, 8])), last()] } : [429, { code: 'Throttling.RateQuota', message: 'slow down' }]));
  await useQwen(h, v);
  const r = await h.post('speak', { text: '甲'.repeat(299) + '。' + '乙'.repeat(10) + '。' });
  const fr = await frames(r);
  assert.deepEqual(fr, [{ rate: 24000, pcm: [7, 8] }, { rate: 44100, pcm: [16384, -16383] }]);
  assert.deepEqual(h.calls.melo.map((c) => c[0]), ['乙'.repeat(10) + '。']);
});

test('云端失败且本机声音没下载：报错（页面再退到系统声音），不漏 Key；没 Key 报 need-key', async (t) => {
  const v = fakeVendor(t), h = harness(t, { meloReady: false });
  v.on(() => [401, { code: 'InvalidApiKey', message: 'bad key ' + KEY }]);
  await useQwen(h, v, { key: false });
  let r = await h.post('speak', { text: '你好' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).code, 'need-key');
  await h.post('key', { provider: 'bailian', key: KEY });
  r = await h.post('speak', { text: '你好' });
  assert.equal(r.status, 502);
  const raw = await r.text();
  noKey(raw);
  const j = JSON.parse(raw);
  assert.equal(j.code, 'cloud-failed');
  assert.match(j.error, /本机朗读声音也还没下载/);
  // 没选云端：老规矩，本机没下载就 409 need-download，不碰云端
  const seen = v.seen.length;
  await h.post('settings', { tts: 'melo' });
  r = await h.post('speak', { text: '你好' });
  assert.equal((await r.json()).code, 'need-download');
  assert.equal(v.seen.length, seen);
});

// ---------------------------------------------------------------- 页面（local/public/voice.js 在 vm 里跑）
function page({ state, fetchImpl }) {
  const notices = [], listeners = {}, reqs = [];
  const keyInput = { value: '', dataset: { ck: 'bailian' } };
  const dlg = { dataset: {}, open: false, innerHTML: '', setAttribute() {}, addEventListener: (ty, f) => { listeners[ty] = f; }, showModal() { this.open = true; }, close() { this.open = false; },
    contains: () => false, querySelector: (q) => (/data-ck/.test(q) ? keyInput : { focus() {} }), querySelectorAll: () => [] };
  const document = { documentElement: { dataset: {} }, body: { append() {} }, createElement: () => dlg, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const fetch = async (url, o = {}) => { reqs.push([url.replace('/api/voice/', ''), o.body]); return fetchImpl ? fetchImpl(url, o) : { ok: true, status: 200, json: async () => state }; };
  class AudioContext { constructor() { this.currentTime = 0; this.destination = {}; } close() { return Promise.resolve(); } createBuffer(c, n, rate) { return { duration: n / rate, getChannelData: () => new Float32Array(n) }; } createBufferSource() { return { connect() {}, start() {}, stop() {} }; } }
  const vm = require('node:vm');
  const ctx = vm.createContext({ document, location: { hostname: '127.0.0.1' }, navigator: {}, S: { features: { voice: true } }, toast: (...a) => notices.push(a), fetch, AudioContext, AbortController,
    setTimeout, clearTimeout, setInterval, clearInterval, encodeURIComponent, decodeURIComponent, Math, Date, Promise, Uint8Array, Int16Array, Float32Array, DataView, JSON, String, Number, Boolean, Array, Object, RegExp, Error, Set, Map });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../local/public/voice.js'), 'utf8'), ctx, { filename: 'voice.js' });
  ctx.LPV.st = state;
  return { V: ctx.LPV, dlg, listeners, keyInput, notices, reqs };
}
const uiState = ({ tts = 'melo', asr = 'local', hasKey = false, melo = true } = {}) => ({
  ready: { dictation: true, listen: true, punct: true, melo }, packs: {}, need: {}, words: [], langs: ['auto'], busy: false,
  settings: { lang: 'auto', tts, speed: 1, autoListen: true, asr },
  engines: { asr: [{ id: 'local', label: '本机识别（Fun-ASR-Nano）', ready: true }, { id: 'bailian', label: '阿里云百炼识别（qwen3-asr-flash）', ready: hasKey, cloud: true }], tts: [] },
  cloud: { bailian: { vendor: '阿里云百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash', defBase: 'x', defModel: 'y', hasKey, tail: hasKey ? 'ab12' : '',
    tts: { model: 'qwen3-tts-flash', voice: 'Cherry', defModel: 'qwen3-tts-flash', voices: [{ id: 'Cherry', name: '芊悦（女声）' }, { id: 'Ethan', name: '晨煦（男声）' }] } } },
});

test('设置界面：朗读声音下拉框有「云端 · 通义千问」，默认本机；选它才明示文字发给百炼、给音色；Key 复用识别那份（只显示尾号，不重复出框）', async () => {
  let p = page({ state: uiState() });
  p.V.openSettings({});
  assert.match(p.dlg.innerHTML, /<option value="melo" selected>本机声音（MeloTTS）/);
  assert.match(p.dlg.innerHTML, /<option value="qwen" >云端 · 通义千问/);
  assert.doesNotMatch(p.dlg.innerHTML, /要念的文字会发给/);
  await p.listeners.change({ target: { dataset: { v: 'tts' }, value: 'qwen' } });
  assert.deepEqual(JSON.parse(p.reqs.find((r) => r[0] === 'settings')[1]), { tts: 'qwen' });
  // 选了云端、已填 Key：只说尾号，不出 Key 输入框
  p = page({ state: uiState({ tts: 'qwen', hasKey: true }) });
  p.V.openSettings({});
  assert.match(p.dlg.innerHTML, /<option value="qwen" selected>云端 · 通义千问/);
  assert.match(p.dlg.innerHTML, /要念的文字会发给阿里云百炼（通义千问）合成/);
  assert.match(p.dlg.innerHTML, /用百炼 Key（尾号 ab12），和云端识别共用/);
  assert.doesNotMatch(p.dlg.innerHTML, /type="password"/);
  assert.match(p.dlg.innerHTML, /<select data-v="ttsVoice"><option value="Cherry" selected>芊悦/);
  await p.listeners.change({ target: { dataset: { v: 'ttsVoice' }, value: 'Ethan' } });
  assert.deepEqual(JSON.parse(p.reqs.filter((r) => r[0] === 'settings').pop()[1]), { cloud: { bailian: { ttsVoice: 'Ethan' } } });
  // 识别也选了百炼：Key 框在上面，朗读这里不重复
  p = page({ state: uiState({ tts: 'qwen', asr: 'bailian', hasKey: false }) });
  p.V.openSettings({});
  assert.equal((p.dlg.innerHTML.match(/type="password"/g) || []).length, 1);
  assert.match(p.dlg.innerHTML, /先在上面「识别」里填百炼 Key/);
  // 识别是本机、还没填 Key：给同一个百炼 Key 行（data-ck="bailian"，存的是同一份）
  p = page({ state: uiState({ tts: 'qwen', hasKey: false }), fetchImpl: async () => ({ ok: true, status: 200, json: async () => uiState({ tts: 'qwen', hasKey: true }) }) });
  p.V.openSettings({});
  assert.equal((p.dlg.innerHTML.match(/type="password" data-v="key" data-ck="bailian"/g) || []).length, 1);
  p.keyInput.value = KEY;
  await p.listeners.click({ target: { closest: () => ({ dataset: { v: 'key-save', ck: 'bailian' } }) } });
  assert.deepEqual(JSON.parse(p.reqs.find((r) => r[0] === 'key')[1]), { provider: 'bailian', key: KEY });
  assert.equal(p.keyInput.value, '');
  noKey(p.dlg.innerHTML);
});

test('页面朗读：选了云端即使本机声音没下载也走本机服务；回落原因只提示一次；服务报错把原因带出来', async () => {
  let note = encodeURIComponent('阿里云百炼朗读没成功（连接超时），这次改用本机声音');
  const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: (k) => (k === 'x-voice-note' ? note : k === 'content-type' ? 'application/octet-stream' : null) },
    body: { getReader: () => ({ read: async () => ({ done: true }) }) } });
  const st = uiState({ tts: 'qwen', melo: false });
  const p = page({ state: st, fetchImpl });
  await p.V.speak('你好', st).done;
  await p.V.speak('你好', st).done;
  assert.equal(p.reqs.filter((r) => r[0] === 'speak').length, 2);
  assert.equal(p.notices.filter((n) => /改用本机声音/.test(n[0])).length, 1, '同一条只说一次');
  note = null; // 云端恢复
  await p.V.speak('你好', st).done;
  note = encodeURIComponent('阿里云百炼朗读没成功（连接超时），这次改用本机声音');
  await p.V.speak('你好', st).done;
  assert.equal(p.notices.filter((n) => /改用本机声音/.test(n[0])).length, 2, '好了再坏再说一次');
  // 两边都不行：服务回 502 + 原因，页面拿到原因（语音模式会再退到系统声音）
  const p2 = page({ state: st, fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ error: '阿里云百炼朗读没成功（HTTP 500），本机朗读声音也还没下载', code: 'cloud-failed' }) }) });
  await assert.rejects(p2.V.speak('你好', st).done, /本机朗读声音也还没下载/);
  // 没选云端、本机没下载：照旧直接用系统声音，不请求服务
  const p3 = page({ state: uiState({ tts: 'melo', melo: false }) });
  p3.V.speak('你好', uiState({ tts: 'melo', melo: false }));
  assert.equal(p3.reqs.filter((r) => r[0] === 'speak').length, 0);
});
