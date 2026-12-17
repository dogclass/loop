'use strict';
// 云端识别（可选，默认仍是本机）：
//   百炼：阿里云百炼 qwen3-asr-flash，OpenAI 兼容 chat/completions，整段录音 base64 一次同步识别。
//     出处 https://help.aliyun.com/zh/model-studio/qwen-asr-api-reference（OpenAI 兼容、Base64 本地文件、≤10 MB）。
//     没用 Fun-ASR / Paraformer：实时版走 WebSocket 要按实时速度推流（2 分钟听写要等 2 分钟），文件版只收公网 URL。
//   OpenAI 兼容：POST {Base URL}/audio/transcriptions（multipart：file、model、language、prompt），OpenAI / Groq 等自填地址和模型。
//     出处 https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create
// 云端朗读（可选，默认仍是本机 MeloTTS）：百炼通义千问 TTS（qwen3-tts-flash），和百炼识别共用同一个 Key。
//   出处 https://help.aliyun.com/zh/model-studio/qwen-tts-api（2026-12-16 查）：
//     POST {百炼地址的 origin}/api/v1/services/aigc/multimodal-generation/generation（DashScope 原生接口，不是 compatible-mode），
//     Authorization: Bearer、body { model, input: { text, voice, language_type } }，text 最多 600 字；
//     流式加头 X-DashScope-SSE: enable，每段 data 里 output.audio.data 是 base64 PCM，最后一段 data 为空、给整段文件 url。
//   文档没写死、按官方示例推断的（真 Key 实测时核对）：
//     · 采样率：文档没写，官方播放示例按 24 kHz 16 位单声道 PCM 播 → 默认 24000；万一回的是带 RIFF 头的 WAV，按头里的采样率走。
//     · 地址：文档正文写 {WorkspaceId}.cn-beijing.maas.aliyuncs.com，curl 示例用 dashscope.aliyuncs.com；这里跟识别那栏的地址走同一个 origin。
//     · 600 字是字符还是字节没说清：按 300 字一段切开，稳妥些。
//     · 语速：文档没有这个参数，云端声音不跟语速设置。
//     · 流里出错：DashScope SSE 惯例是 event:error + :HTTP_STATUS/xxx + data { code, message }，文档没细写，按惯例兜底。
//   音色只列文档「非实时语音合成：以下音色支持 qwen3-tts-flash 模型」里的几种常用的（https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list）。
// Key 只在本机窗口服务进程里：私存 <数据目录>/voice/<家>.key（platform.privateWrite，只本人可读），
// 不进 settings.json、不进环境变量、不进页面（只给有没有和尾号）、不交给任何子进程；日志和报错先过 redact。
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 30e3;
const BODY_MAX = 256 * 1024;
const SSE_LINE_MAX = 8 * 1024 * 1024; // 一行 data 里是一段 base64 声音，给足余量
const TTS_PATH = '/api/v1/services/aigc/multimodal-generation/generation';
const TTS_MODEL = 'qwen3-tts-flash';
const TTS_VOICE = 'Cherry';
const TTS_RATE = 24000;
const TTS_SEG = 300;
const TTS_VOICES = [['Cherry', '芊悦（女声）'], ['Serena', '苏瑶（女声）'], ['Chelsie', '千雪（女声）'], ['Ethan', '晨煦（男声）'],
  ['Dylan', '北京话 · 晓东（男声）'], ['Sunny', '四川话 · 晴儿（女声）'], ['Rocky', '粤语 · 阿强（男声）'], ['Kiki', '粤语 · 阿清（女声）']];
const VOICE_RE = /^[A-Za-z][A-Za-z ]{0,39}$/;
// 听写设置里的语言 → language_type（粤语不在文档列的取值里，交给 Auto）
const LANG_TYPE = { zh: 'Chinese', en: 'English', ja: 'Japanese', ko: 'Korean' };
const PROVIDERS = {
  bailian: { file: 'dashscope.key', label: '阿里云百炼识别（qwen3-asr-flash）', vendor: '阿里云百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash' },
  openai: { file: 'openai.key', label: 'OpenAI 兼容识别（自填地址）', vendor: 'OpenAI 兼容服务', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe' },
};
const KEY_RE = /^[\x21-\x7e]{16,400}$/;
const MODEL_RE = /^[\w.:/-]{1,100}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// 地址只收 https；http 只许本机回环（自建服务、测试用的假服务器）；不许把账号密码写进地址
function cleanBase(v) {
  let u;
  try { u = new URL(String(v || '').trim()); } catch { throw Object.assign(new Error('接口地址不对'), { status: 400 }); }
  if (u.username || u.password || u.search || u.hash) throw Object.assign(new Error('接口地址里不要带账号、密码或参数'), { status: 400 });
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) throw Object.assign(new Error('接口地址要用 https://'), { status: 400 });
  const s = u.href.replace(/\/+$/, '');
  if (s.length > 300) throw Object.assign(new Error('接口地址太长'), { status: 400 });
  return s;
}
function cleanModel(v) {
  const s = String(v || '').trim();
  if (!MODEL_RE.test(s)) throw Object.assign(new Error('模型名不对'), { status: 400 });
  return s;
}
function cleanVoice(v) {
  const s = String(v || '').trim();
  if (!VOICE_RE.test(s)) throw Object.assign(new Error('音色名不对'), { status: 400 });
  return s;
}
// 设置里只存地址和模型（没有 Key）；空值用默认。百炼另存朗读的模型和音色（ttsModel / ttsVoice）
function cleanConfig(b, cur = {}) {
  const out = {};
  for (const id of Object.keys(PROVIDERS)) {
    const was = cur[id] || {}, next = { ...was }, x = b && b[id];
    if (x && typeof x === 'object') {
      if ('base' in x) { if (String(x.base || '').trim()) next.base = cleanBase(x.base); else delete next.base; }
      if ('model' in x) { if (String(x.model || '').trim()) next.model = cleanModel(x.model); else delete next.model; }
      if (id === 'bailian' && 'ttsModel' in x) { if (String(x.ttsModel || '').trim()) next.ttsModel = cleanModel(x.ttsModel); else delete next.ttsModel; }
      if (id === 'bailian' && 'ttsVoice' in x) { if (String(x.ttsVoice || '').trim()) next.ttsVoice = cleanVoice(x.ttsVoice); else delete next.ttsVoice; }
    }
    out[id] = next;
  }
  return out;
}
const cfgOf = (settings, id) => ({ base: PROVIDERS[id].base, model: PROVIDERS[id].model, ...((settings().cloud || {})[id] || {}) });
// 朗读跟百炼识别那栏的地址走同一个 origin（默认 dashscope.aliyuncs.com；业务空间专属域名同样适用）
function ttsCfgOf(settings) {
  const c = cfgOf(settings, 'bailian');
  return { url: new URL(c.base).origin + TTS_PATH, model: c.ttsModel || TTS_MODEL, voice: c.ttsVoice || TTS_VOICE };
}

// 朗读文字切段：先按句子，单句太长再硬切；每段不超过 max 字
function segments(s, max = TTS_SEG) {
  const out = [];
  let cur = '';
  for (const sent of String(s || '').match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/g) || []) {
    for (let rest = sent; rest; rest = rest.slice(max)) {
      const piece = rest.slice(0, max);
      if (cur && (cur + piece).length > max) { out.push(cur); cur = ''; }
      cur += piece;
    }
  }
  if (cur) out.push(cur);
  return out.map((x) => x.trim()).filter((x) => /[^\s。！？!?；;，,、]/.test(x));
}

// 服务商报错 → 一句人话（状态码 + DashScope 的 code，出处 https://help.aliyun.com/zh/model-studio/error-code）
function vendorWhy(status, j) {
  const code = String((j && (j.code || (j.error && j.error.code))) || '');
  if (/Arrearage/i.test(code)) return '账户欠费';
  if (/FreeTierOnly|AllocationQuota|insufficient_quota/i.test(code)) return '额度用完了';
  if (status === 401 || status === 403 || /InvalidApiKey|invalid_api_key/i.test(code)) return 'Key 不对或没开通';
  if (status === 429 || /Throttling/i.test(code)) return '请求太多或额度用完';
  return status ? 'HTTP ' + status : (code || '服务商报错');
}

// 16 kHz 单声道 16 位 WAV
function wav(samples, rate = 16000) {
  const n = samples.length, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return b;
}

async function readCapped(r) {
  const reader = r.body && r.body.getReader();
  if (!reader) return '';
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > BODY_MAX) { reader.cancel().catch(() => { /* 已经超了，取消失败也不影响报错 */ }); throw new Error('服务商返回的内容太大'); }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts).toString('utf8');
}

function cloud({ root, settings, fetchImpl, platform, timeoutMs = TIMEOUT_MS }) {
  const plat = () => platform || require('../remote/platform/index.js');
  const doFetch = (...a) => (fetchImpl || globalThis.fetch)(...a);
  const keys = new Map(); // 家 → Key 或 null（读过、没有）；只在这个进程的内存里
  const fileOf = (id) => path.join(root, PROVIDERS[id].file);
  function keyOf(id) {
    if (!PROVIDERS[id]) return null;
    if (keys.has(id)) return keys.get(id);
    let k = null;
    if (fs.existsSync(fileOf(id))) {
      try { k = String(plat().privateRead(fileOf(id))).trim() || null; } catch (e) { k = null; keys.set(id + ':err', String(e.message || e).slice(0, 120)); }
    }
    keys.set(id, k);
    return k;
  }
  async function setKey(id, key) {
    if (!PROVIDERS[id]) throw Object.assign(new Error('不认识的服务商'), { status: 400 });
    const k = String(key || '').trim();
    keys.delete(id + ':err');
    if (!k) { fs.rmSync(fileOf(id), { force: true }); keys.set(id, null); return; }
    if (!KEY_RE.test(k)) throw Object.assign(new Error('Key 格式不对（16 位以上，不含空格）'), { status: 400 });
    fs.mkdirSync(root, { recursive: true });
    plat().privateWrite(fileOf(id), k);
    keys.set(id, k);
  }
  // 日志、报错、报障里出现的 Key 原文一律打码（服务商回显、异常信息带出来都算）
  function redact(s) {
    let out = String(s ?? '');
    for (const id of Object.keys(PROVIDERS)) {
      const k = keys.get(id);
      if (k) out = out.split(k).join('[已打码]');
    }
    return out.replace(/\bBearer\s+[^\s"',]{6,}/gi, 'Bearer [已打码]').replace(/\b(?:sk|gsk)[-_][A-Za-z0-9_-]{8,}/g, '[已打码]');
  }
  function view() {
    const out = {};
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const k = keyOf(id), c = cfgOf(settings, id);
      out[id] = { label: p.label, vendor: p.vendor, base: c.base, model: c.model, defBase: p.base, defModel: p.model,
        hasKey: Boolean(k), tail: k ? k.slice(-4) : '', ...(keys.get(id + ':err') ? { keyErr: '读不了 Key 文件，请重新填一次' } : {}) };
      if (id === 'bailian') { const t = ttsCfgOf(settings); out[id].tts = { model: t.model, voice: t.voice, defModel: TTS_MODEL, voices: TTS_VOICES.map(([v, name]) => ({ id: v, name })) }; }
    }
    return out;
  }

  async function post(url, init) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    t.unref?.();
    let r, body;
    try {
      r = await doFetch(url, { ...init, signal: ac.signal, redirect: 'error' });
      body = await readCapped(r);
    } catch (e) {
      throw Object.assign(new Error(ac.signal.aborted ? '连接超时' : '连不上服务商（' + redact(e.cause?.code || e.message).slice(0, 80) + '）'), { cloud: true });
    } finally { clearTimeout(t); }
    let j = null;
    try { j = JSON.parse(body); } catch { j = null; } // 不是 JSON：下面按状态码报
    if (!r.ok) throw vendorErr(r.status, j);
    if (!j) throw Object.assign(new Error('服务商返回的不是 JSON'), { cloud: true, status: 502 });
    return j;
  }
  function vendorErr(status, j) {
    const msg = j && (j.error?.message || j.message || (typeof j.error === 'string' ? j.error : '')) || '';
    return Object.assign(new Error(vendorWhy(status, j) + (msg ? '：' + redact(msg).slice(0, 120) : '')), { cloud: true, status: 502 });
  }

  // 流式（SSE）请求：连上之前和每两块之间都限时 timeoutMs；外面的 signal（页面关了 / 被打断）一停就断开
  async function sse(url, init, onEvent, outer) {
    const ac = new AbortController();
    let timedOut = false, t = null, reader = null;
    const arm = () => { clearTimeout(t); t = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs); t.unref?.(); };
    const stopOuter = () => ac.abort();
    if (outer) { if (outer.aborted) ac.abort(); else outer.addEventListener('abort', stopOuter, { once: true }); }
    const netErr = (e) => (ac.signal.aborted && !timedOut ? Object.assign(new Error('已停止'), { aborted: true })
      : Object.assign(new Error(timedOut ? '连接超时' : '连不上服务商（' + redact(e && (e.cause?.code || e.message)).slice(0, 80) + '）'), { cloud: true }));
    arm();
    try {
      let r;
      try { r = await doFetch(url, { ...init, signal: ac.signal, redirect: 'error' }); } catch (e) { throw netErr(e); }
      if (!r.ok) {
        let body = '';
        try { body = await readCapped(r); } catch (e) { if (ac.signal.aborted) throw netErr(e); } // 读报错正文失败：只按状态码报
        let j = null;
        try { j = JSON.parse(body); } catch { j = null; }
        throw vendorErr(r.status, j);
      }
      reader = r.body && r.body.getReader();
      if (!reader) throw Object.assign(new Error('服务商没有返回内容'), { cloud: true });
      const dec = new TextDecoder();
      let buf = '', evt = '', status = 0;
      for (;;) {
        let x;
        try { x = await reader.read(); } catch (e) { throw netErr(e); }
        if (x.done) break;
        arm();
        buf += dec.decode(x.value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (line === '') { evt = ''; status = 0; continue; }
          if (line.startsWith('event:')) evt = line.slice(6).trim();
          else if (line.startsWith(':HTTP_STATUS/')) status = Number(line.slice(13)) || 0;
          else if (line.startsWith('data:')) onEvent({ event: evt, status, data: line.slice(5).trim() });
        }
        if (buf.length > SSE_LINE_MAX) throw Object.assign(new Error('服务商返回的内容太大'), { cloud: true });
      }
    } finally {
      clearTimeout(t);
      if (outer) outer.removeEventListener('abort', stopOuter);
      if (reader) reader.cancel().catch(() => { /* 已经读完或断开 */ });
    }
  }

  // 通义千问朗读一段（≤ 600 字，调用方先用 segments 切好）：边收边经 onPcm(16 位 PCM Buffer, 采样率) 交出去
  async function ttsSpeak(say, { onPcm = () => {}, signal } = {}) {
    const k = keyOf('bailian');
    if (!k) throw Object.assign(new Error('还没填百炼的 Key'), { cloud: true });
    const c = ttsCfgOf(settings);
    const lt = LANG_TYPE[settings().lang];
    let rate = TTS_RATE, first = true, carry = null, got = 0;
    await sse(c.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + k, 'content-type': 'application/json', 'x-dashscope-sse': 'enable' },
      body: JSON.stringify({ model: c.model, input: { text: say, voice: c.voice, ...(lt ? { language_type: lt } : {}) } }),
    }, ({ event, status, data }) => {
      let j;
      try { j = JSON.parse(data); } catch { return; } // 不是 JSON 的行跳过
      if (event === 'error' || (status && status >= 400) || (j && j.code && !(j.output && j.output.audio))) throw vendorErr(status, j);
      const a = j && j.output && j.output.audio;
      if (!a || typeof a.data !== 'string' || !a.data) return; // 最后一段只给 url，不用
      let b = Buffer.from(a.data, 'base64');
      if (first && b.length >= 44 && b.toString('latin1', 0, 4) === 'RIFF') { // 带 WAV 头：按头里的采样率，跳过头
        // 只认 PCM、单声道、16 位
        if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt16LE(34) !== 16) throw Object.assign(new Error('服务商回的声音格式不认识'), { cloud: true });
        rate = b.readUInt32LE(24);
        const d = b.indexOf('data', 12, 'latin1');
        b = d >= 0 ? b.subarray(d + 8) : b.subarray(44);
      }
      first = false;
      if (carry) { b = Buffer.concat([carry, b]); carry = null; }
      if (b.length & 1) { carry = Buffer.from(b.subarray(b.length - 1)); b = b.subarray(0, b.length - 1); }
      if (b.length) { got += b.length; onPcm(b, rate); }
    }, signal);
    if (!got) throw Object.assign(new Error('百炼返回里没有声音'), { cloud: true });
  }
  const words = (o) => [...new Set([...(o.hints || []), ...(o.words || []).map((w) => w && w.word).filter(Boolean)])];

  const engines = {
    bailian: {
      label: PROVIDERS.bailian.label, cloud: true, vendor: PROVIDERS.bailian.vendor,
      ready: () => Boolean(keyOf('bailian')),
      async recognize(samples, o = {}) {
        const k = keyOf('bailian');
        if (!k) throw Object.assign(new Error('还没填百炼的 Key'), { cloud: true });
        const c = cfgOf(settings, 'bailian');
        const ctx = words(o).join('、').slice(0, 600);
        const lang = settings().lang;
        const msgs = [];
        if (ctx) msgs.push({ role: 'system', content: ctx }); // 上下文：专有名词，帮模型认词
        msgs.push({ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + wav(samples).toString('base64') } }] });
        const j = await post(c.base + '/chat/completions', {
          method: 'POST', headers: { authorization: 'Bearer ' + k, 'content-type': 'application/json' },
          body: JSON.stringify({ model: c.model, messages: msgs, stream: false, ...(lang && lang !== 'auto' ? { asr_options: { language: lang } } : {}) }),
        });
        const t = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        if (typeof t !== 'string') throw Object.assign(new Error('百炼返回里没有识别结果'), { cloud: true });
        return t;
      },
    },
    openai: {
      label: PROVIDERS.openai.label, cloud: true, vendor: PROVIDERS.openai.vendor,
      ready: () => Boolean(keyOf('openai')),
      async recognize(samples, o = {}) {
        const k = keyOf('openai');
        if (!k) throw Object.assign(new Error('还没填 OpenAI 兼容服务的 Key'), { cloud: true });
        const c = cfgOf(settings, 'openai');
        const fd = new FormData();
        fd.append('file', new Blob([wav(samples)], { type: 'audio/wav' }), 'speech.wav');
        fd.append('model', c.model);
        fd.append('response_format', 'json');
        const lang = settings().lang;
        if (['zh', 'en', 'ja', 'ko'].includes(lang)) fd.append('language', lang); // ISO-639-1；粤语没有两字母码，交给自动
        const prompt = words(o).join('，').slice(0, 200);
        if (prompt) fd.append('prompt', prompt);
        const j = await post(c.base + '/audio/transcriptions', { method: 'POST', headers: { authorization: 'Bearer ' + k }, body: fd });
        if (typeof j.text !== 'string') throw Object.assign(new Error('服务商返回里没有识别结果'), { cloud: true });
        return j.text;
      },
    },
  };
  // 朗读引擎：和识别分开放（识别那张表会并进 E.asr）
  const tts = {
    qwen: {
      label: '通义千问朗读（' + TTS_MODEL + '）', cloud: true, vendor: PROVIDERS.bailian.vendor,
      ready: () => Boolean(keyOf('bailian')),
      speak: ttsSpeak,
    },
  };
  return { engines, tts, view, setKey, redact, keyOf, ids: Object.keys(PROVIDERS) };
}

module.exports = { cloud, cleanConfig, cleanBase, wav, segments, PROVIDERS, TTS_VOICES, TTS_RATE };
