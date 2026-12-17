'use strict';
// 语音 V2 ③：云端识别（百炼 qwen3-asr-flash / OpenAI 兼容 audio/transcriptions）。没有真 Key：用本机假服务器核对协议。
// 还查：Key 只收不回（接口、设置文件、环境变量、报错、日志、报障包都没有原文）、云端失败回落本机。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createVoice, floatToPcm, workerMgr } = require('../../local/voice.js');
const { cloud, cleanBase, wav } = require('../../local/voice-cloud.js');
const { buildReport } = require('../diagnostics-report.js');

const tmpRoot = process.env.VPSC_TEST_TMP || os.tmpdir();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(tmpRoot, 'voice-cloud-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const KEY = 'sk-' + '0123456789abcdef'.repeat(2); // 百炼样式
const GKEY = 'gsk_' + 'AbCdEfGh12345678'.repeat(3); // Groq 样式
// 测试里不起 PowerShell：私存换成 0600 普通文件（真实现见 remote/platform）
const plat = { privateRead: (f) => fs.readFileSync(f, 'utf8'), privateWrite: (f, d) => fs.writeFileSync(f, d, { mode: 0o600 }) };

// 假服务商：handler(req, body, url) → [状态码, JSON]；记下每次请求
function fakeVendor(t) {
  const seen = [];
  let handler = () => [200, {}];
  const srv = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const body = Buffer.concat(parts);
    const hit = { method: req.method, url: req.url, headers: req.headers, body };
    seen.push(hit);
    const r = await handler(hit);
    if (r === 'hang') return; // 不回，测超时
    res.writeHead(r[0], { 'content-type': 'application/json' });
    res.end(typeof r[1] === 'string' ? r[1] : JSON.stringify(r[1]));
  });
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const base = new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${srv.address().port}/v1`)));
  return { seen, base, on(h) { handler = h; } };
}

function harness(t, { localReady = true } = {}) {
  const dir = tmp(t);
  const calls = { local: 0 }, logs = [];
  const engines = {
    asr: { local: { label: '假本机识别', ready: () => localReady, recognize: async () => { calls.local++; return '本机听到的'; } } },
    vad: { ready: () => true, drop() {}, listen: async (sid, f, end) => ({ speech: true, segs: end ? [new Float32Array(16000)] : [] }) },
    tts: { melo: { label: '假朗读', ready: () => false, lexicon: () => null, stop() {} } },
  };
  const worker = { stop() {}, running: () => false, hold() {}, release() {} };
  const P = { view: () => ({}), busy: () => false, sizeOf: () => 0, has: () => false, download() {}, cancel() {}, remove: async () => {}, cat: {}, dirOf: () => '' };
  const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  const readBody = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const voice = createVoice({ dataDir: dir, json, readBody, engines, worker, packs: P, platform: plat, log: (m) => logs.push(String(m)) });
  const srv = http.createServer((req, res) => voice(req, res, new URL(req.url, 'http://x')));
  t.after(() => { voice.close(); srv.close(); });
  const base = new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}/api/voice/`)));
  const post = async (p, body, raw) => fetch((await base) + p, { method: 'POST', headers: { 'x-voice': '1', ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw || JSON.stringify(body || {}) });
  const get = async () => (await fetch((await base) + 'state')).json();
  return { dir, calls, logs, voice, post, get };
}
const pcm = (n = 16000, v = 0.3) => floatToPcm(new Float32Array(n).fill(v));
const noKey = (s, ...keys) => { for (const k of [KEY, GKEY, ...keys]) assert.ok(!String(s).includes(k), 'Key 原文漏出来了：' + String(s).slice(0, 200)); };

test('Key 只收不回：接口给有没有和尾号，设置文件 / 环境变量 / 状态里都没有原文；空串删掉', async (t) => {
  const h = harness(t);
  let r = await h.post('key', { provider: 'bailian', key: KEY });
  assert.equal(r.status, 200);
  const raw = await r.text();
  noKey(raw);
  const st = JSON.parse(raw);
  assert.equal(st.cloud.bailian.hasKey, true);
  assert.equal(st.cloud.bailian.tail, KEY.slice(-4));
  assert.equal(st.cloud.openai.hasKey, false);
  assert.equal(st.cloud.bailian.model, 'qwen3-asr-flash');
  noKey(JSON.stringify(await h.get()));
  // 私存在单独文件，不进 settings.json、不进环境变量
  assert.equal(fs.readFileSync(path.join(h.dir, 'voice', 'dashscope.key'), 'utf8'), KEY);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(h.dir, 'voice', 'dashscope.key')).mode & 0o077, 0);
  await h.post('settings', { asr: 'bailian' });
  noKey(fs.readFileSync(path.join(h.dir, 'voice', 'settings.json'), 'utf8'));
  noKey(JSON.stringify(process.env));
  // 格式不对拒收；不认识的服务商拒收；报错里也没有原文
  r = await h.post('key', { provider: 'bailian', key: 'sk short' });
  assert.equal(r.status, 400);
  r = await h.post('key', { provider: '../x', key: KEY });
  assert.equal(r.status, 400);
  noKey(await r.text());
  // 空串 = 删掉
  r = await h.post('key', { provider: 'bailian', key: '' });
  assert.equal((await r.json()).cloud.bailian.hasKey, false);
  assert.equal(fs.existsSync(path.join(h.dir, 'voice', 'dashscope.key')), false);
});

test('Key 不交给子进程：语音常驻进程的环境变量里没有', (t) => {
  const dir = tmp(t);
  const C = cloud({ root: dir, settings: () => ({}), platform: plat });
  return C.setKey('openai', GKEY).then(() => {
    let env = null;
    const fork = (file, args, o) => { env = o.env; return { on() {}, stderr: { on() {} }, send() {}, kill() {} }; };
    const w = workerMgr({ rt: () => dir, fork });
    w.call('warm', {}).catch(() => {});
    assert.ok(env, 'fork 被调用');
    noKey(JSON.stringify(env));
    w.stop();
  });
});

test('百炼：OpenAI 兼容 chat/completions，Bearer 鉴权、整段 WAV base64、词表当上下文、结果过纠错', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  v.on(() => [200, { choices: [{ index: 0, message: { role: 'assistant', content: '在vpsconsole里改' } }] }]);
  await h.post('key', { provider: 'bailian', key: KEY });
  let r = await h.post('settings', { asr: 'bailian', lang: 'zh', cloud: { bailian: { base: await v.base + '/' } } });
  assert.equal(r.status, 200);
  const st = await r.json();
  assert.equal(st.cloud.bailian.base, await v.base, '去掉末尾斜杠');
  assert.equal(st.ready.dictation, true);
  r = await h.post('recognize?hints=vps-console', null, pcm());
  assert.deepEqual(await r.json(), { text: '在 vps-console 里改' });
  assert.equal(h.calls.local, 0);
  const hit = v.seen[0];
  assert.equal(hit.url, '/v1/chat/completions');
  assert.equal(hit.headers.authorization, 'Bearer ' + KEY);
  const b = JSON.parse(hit.body);
  assert.equal(b.model, 'qwen3-asr-flash');
  assert.equal(b.stream, false);
  assert.deepEqual(b.asr_options, { language: 'zh' });
  assert.equal(b.messages[0].role, 'system');
  assert.match(b.messages[0].content, /vps-console/);
  const audio = b.messages[1].content[0];
  assert.equal(audio.type, 'input_audio');
  assert.match(audio.input_audio.data, /^data:audio\/wav;base64,/);
  const w = Buffer.from(audio.input_audio.data.split(',')[1], 'base64');
  assert.equal(w.toString('latin1', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.length, 44 + 16000 * 2);
});

test('OpenAI 兼容：multipart 发 /audio/transcriptions，带 model / language / prompt，读 text', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  v.on(() => [200, { text: 'hello world' }]);
  await h.post('key', { provider: 'openai', key: GKEY });
  await h.post('settings', { asr: 'openai', lang: 'en', cloud: { openai: { base: await v.base, model: 'whisper-large-v3-turbo' } } });
  const r = await h.post('recognize?hints=README', null, pcm(8000));
  assert.equal((await r.json()).text, 'hello world');
  const hit = v.seen[0];
  assert.equal(hit.url, '/v1/audio/transcriptions');
  assert.equal(hit.headers.authorization, 'Bearer ' + GKEY);
  const fd = await new Response(hit.body, { headers: { 'content-type': hit.headers['content-type'] } }).formData();
  assert.equal(fd.get('model'), 'whisper-large-v3-turbo');
  assert.equal(fd.get('language'), 'en');
  assert.equal(fd.get('response_format'), 'json');
  assert.match(fd.get('prompt'), /README/);
  const file = fd.get('file');
  assert.equal(file.name, 'speech.wav');
  assert.equal(file.size, 44 + 8000 * 2);
});

test('云端失败回落本机并提示；服务商回显的 Key 在提示和日志里都打码', async (t) => {
  const v = fakeVendor(t), h = harness(t);
  v.on((hit) => [401, { error: { message: 'Incorrect API key provided: ' + hit.headers.authorization.slice(7) } }]);
  await h.post('key', { provider: 'bailian', key: KEY });
  await h.post('settings', { asr: 'bailian', cloud: { bailian: { base: await v.base } } });
  let r = await h.post('recognize', null, pcm());
  const raw = await r.text();
  noKey(raw);
  const j = JSON.parse(raw);
  assert.equal(j.text, '本机听到的');
  assert.match(j.note, /阿里云百炼识别没成功（Key 不对或没开通.*），这次改用本机识别/);
  assert.equal(h.calls.local, 1);
  assert.ok(h.logs.some((l) => /voice cloud/.test(l)));
  noKey(h.logs.join('\n'));
  // 语音模式的分段同样回落、同样带提示
  r = await h.post('listen?sid=abcdef1&end=1', null, pcm(1600));
  const l = await r.json();
  assert.deepEqual(l.texts, ['本机听到的']);
  assert.match(l.note, /改用本机识别/);
  // 服务商出错、回的不是 JSON 也回落
  v.on(() => [500, 'not json']);
  r = await h.post('recognize', null, pcm());
  assert.match((await r.json()).note, /HTTP 500/);
});

test('云端失败且本机没下载：报错不漏 Key；选了云端没填 Key：提示去填', async (t) => {
  const v = fakeVendor(t), h = harness(t, { localReady: false });
  v.on(() => [500, { message: 'boom ' + KEY }]);
  let r = await h.post('settings', { asr: 'bailian', cloud: { bailian: { base: await v.base } } });
  assert.equal((await r.json()).ready.dictation, false, '没 Key、本机也没下载：听写不可用');
  r = await h.post('recognize', null, pcm());
  assert.equal(r.status, 409);
  assert.equal((await r.json()).code, 'need-key');
  await h.post('key', { provider: 'bailian', key: KEY });
  r = await h.post('recognize', null, pcm());
  assert.equal(r.status, 502);
  const raw = await r.text();
  noKey(raw);
  assert.equal(JSON.parse(raw).code, 'cloud-failed');
});

test('没填 Key 时回落本机；超时算失败', async (t) => {
  const h = harness(t);
  await h.post('settings', { asr: 'openai' });
  const r = await h.post('recognize', null, pcm());
  const j = await r.json();
  assert.equal(j.text, '本机听到的');
  assert.match(j.note, /还没填 Key/);
  // 直接测适配器：服务商不回，到点按失败处理（假时钟不好注入 fetch，用很短的超时）
  const v = fakeVendor(t);
  v.on(() => 'hang');
  const dir = tmp(t);
  const vbase = await v.base;
  const C = cloud({ root: dir, settings: () => ({ lang: 'auto', cloud: { bailian: { base: vbase } } }), platform: plat, timeoutMs: 30 });
  await C.setKey('bailian', KEY);
  await assert.rejects(C.engines.bailian.recognize(new Float32Array(160)), /连接超时/);
});

test('接口地址：只收 https，http 只许本机回环；不许带账号密码；模型名校验', async (t) => {
  assert.equal(cleanBase('https://dashscope.aliyuncs.com/compatible-mode/v1/'), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(cleanBase('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  for (const bad of ['http://api.groq.com/openai/v1', 'https://u:p@api.openai.com/v1', 'ftp://x/v1', 'https://x/v1?key=1', 'not a url']) assert.throws(() => cleanBase(bad), undefined, bad);
  const h = harness(t);
  let r = await h.post('settings', { cloud: { openai: { base: 'http://example.com/v1' } } });
  assert.equal(r.status, 400);
  r = await h.post('settings', { cloud: { openai: { model: 'a b' } } });
  assert.equal(r.status, 400);
  r = await h.post('settings', { asr: 'nope' });
  assert.equal((await r.json()).settings.asr, 'local', '不认识的引擎不改');
  r = await h.post('settings', { cloud: { openai: { base: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' } } });
  const st = await r.json();
  assert.equal(st.cloud.openai.base, 'https://api.groq.com/openai/v1');
  r = await h.post('settings', { cloud: { openai: { base: '' } } });
  assert.equal((await r.json()).cloud.openai.base, 'https://api.openai.com/v1', '清空回到默认');
  assert.equal(wav(new Float32Array([2, -2])).readInt16LE(44), 32767, '超界截断');
});

// 设置弹层（local/public/voice.js 在 vm 里跑，假 DOM 只够渲染和点按钮）
function settingsPage(state, routes = {}) {
  const notices = [], reqs = [], listeners = {};
  const keyInput = { value: '', dataset: { ck: 'bailian' } };
  const dlg = { dataset: {}, open: false, innerHTML: '', setAttribute() {}, addEventListener: (t, f) => { listeners[t] = f; }, showModal() { this.open = true; }, close() { this.open = false; },
    contains: () => false, querySelector: (q) => (/data-ck/.test(q) ? keyInput : { focus() {} }), querySelectorAll: () => [] };
  const document = { documentElement: { dataset: {} }, body: { append() {} }, createElement: () => dlg, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const fetch = async (url, o = {}) => {
    const p = url.replace('/api/voice/', '');
    reqs.push([p, o.body]);
    const r = routes[p] ? routes[p](o) : state;
    return { ok: true, status: 200, json: async () => r };
  };
  const vm = require('node:vm');
  const ctx = vm.createContext({ document, location: { hostname: '127.0.0.1' }, navigator: {}, S: { features: { voice: true } }, toast: (...a) => notices.push(a), fetch,
    setTimeout, clearTimeout, setInterval, clearInterval, encodeURIComponent, Math, Date, Promise, Uint8Array, Int16Array, Float32Array, DataView, JSON, String, Number, Boolean, Array, Object, RegExp, Error, Set, Map });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../local/public/voice.js'), 'utf8'), ctx, { filename: 'voice.js' });
  ctx.LPV.st = state;
  return { V: ctx.LPV, dlg, listeners, keyInput, reqs, notices };
}
const uiState = (asr, hasKey) => ({
  ready: { dictation: true, listen: true, punct: true, melo: true }, packs: {}, need: {}, words: [], langs: ['auto'], busy: false,
  settings: { lang: 'auto', tts: 'melo', speed: 1, autoListen: true, asr },
  engines: { asr: [{ id: 'local', label: '本机识别（Fun-ASR-Nano）', ready: true }, { id: 'bailian', label: '阿里云百炼识别（qwen3-asr-flash）', ready: hasKey, cloud: true }, { id: 'openai', label: 'OpenAI 兼容识别（自填地址）', ready: false, cloud: true }], tts: [] },
  cloud: { bailian: { vendor: '阿里云百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash', defBase: 'x', defModel: 'y', hasKey, tail: hasKey ? 'ab12' : '' },
    openai: { vendor: 'OpenAI 兼容服务', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', defBase: 'x', defModel: 'y', hasKey: false, tail: '' } },
});

test('设置界面：能选本机 / 百炼 / OpenAI 兼容；选云端才明示声音会发给服务商，Key 只显示尾号；保存后输入框清空', async () => {
  let p = settingsPage(uiState('local', false));
  p.V.openSettings({});
  assert.match(p.dlg.innerHTML, /data-v="asr"/);
  assert.match(p.dlg.innerHTML, /云端 · 阿里云百炼识别/);
  assert.doesNotMatch(p.dlg.innerHTML, /声音会发给/, '本机时不出提示');
  p = settingsPage(uiState('bailian', true), { key: () => uiState('bailian', true) });
  p.V.openSettings({});
  assert.match(p.dlg.innerHTML, /声音会发给你选的服务商（阿里云百炼）/);
  assert.match(p.dlg.innerHTML, /已填，尾号 ab12/);
  assert.match(p.dlg.innerHTML, /type="password"/);
  p.keyInput.value = '  ' + KEY + ' ';
  await p.listeners.click({ target: { closest: () => ({ dataset: { v: 'key-save', ck: 'bailian' } }) } });
  const sent = p.reqs.find((r) => r[0] === 'key');
  assert.deepEqual(JSON.parse(sent[1]), { provider: 'bailian', key: KEY });
  assert.equal(p.keyInput.value, '', '页面里不多留 Key');
  noKey(p.dlg.innerHTML);
  await p.listeners.click({ target: { closest: () => ({ dataset: { v: 'key-clear', ck: 'bailian' } }) } });
  assert.deepEqual(JSON.parse(p.reqs.filter((r) => r[0] === 'key')[1][1]), { provider: 'bailian', key: '' });
  // 改引擎、改地址走 settings
  await p.listeners.change({ target: { dataset: { v: 'asr' }, value: 'openai' } });
  await p.listeners.change({ target: { dataset: { v: 'cbase', cb: 'openai' }, value: 'https://api.groq.com/openai/v1' } });
  const sets = p.reqs.filter((r) => r[0] === 'settings').map((r) => JSON.parse(r[1]));
  assert.deepEqual(sets, [{ asr: 'openai' }, { cloud: { openai: { base: 'https://api.groq.com/openai/v1' } } }]);
});

test('报障包：语音 Key（百炼 sk- / Groq gsk_）混进诊断文字也会打码', () => {
  const rep = buildReport({
    version: '1.2.26 ' + KEY, gitCommit: '', homeDir: '',
    doctor: { checks: [{ area: 'node', item: 'voice key ' + GKEY, ok: true }, { area: 'node', item: 'dash ' + KEY, ok: false, detail: KEY }] },
  });
  noKey(JSON.stringify(rep));
});

test('设置界面：高精度档（Qwen3）并在「识别引擎」下拉框里，没下载时置灰；选它走 settings（A/B 两路合并时勾选框和下拉框撞了 data-v="asr"）', async () => {
  const st = (ready) => { const s = uiState('local', false); s.engines.asr.splice(1, 0, { id: 'qwen3', label: '本机高精度识别（Qwen3-ASR，准确优先）', ready }); s.packs = { qwen3: { state: ready ? 'ready' : 'missing', size: 878702423 } }; return s; };
  let p = settingsPage(st(false));
  p.V.openSettings({});
  assert.doesNotMatch(p.dlg.innerHTML, /type="checkbox" data-v="asr"/, '不再有勾选框');
  assert.match(p.dlg.innerHTML, /<option value="qwen3"[^>]* disabled>本机高精度识别（Qwen3-ASR，准确优先）（先在上面下载）/);
  p = settingsPage(st(true));
  p.V.openSettings({});
  assert.match(p.dlg.innerHTML, /<option value="qwen3" >本机高精度识别/);
  await p.listeners.change({ target: { dataset: { v: 'asr' }, value: 'qwen3' } });
  assert.deepEqual(p.reqs.filter((r) => r[0] === 'settings').map((r) => JSON.parse(r[1])), [{ asr: 'qwen3' }]);
});
