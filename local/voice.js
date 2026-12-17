'use strict';
// 本机语音：听写（录音 → 识别 → 纠错 → 文字）、语音模式（边听边断句 → 识别；回复 → 朗读）。
// 只给本机窗口用：server.js 拦掉命令行令牌和手机；录音默认只在本机处理、不落盘、不上传。
// 引擎做成可替换的：识别 asr.*、朗读 tts.*。本机引擎跑在常驻子进程（voice-worker.js），
// 云端识别（用户自己选了才用：百炼 / OpenAI 兼容）在 voice-cloud.js，Key 私存 <数据目录>/voice/*.key；云端失败自动回落本机。
// 云端朗读（用户自己选了才用：百炼通义千问，和百炼识别共用 Key）也在 voice-cloud.js；失败自动回落本机 MeloTTS。朗读的 CosyVoice 仍只占位。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { packs: makePacks, NEEDS } = require('./voice-packs.js');
const text = require('./voice-text.js');
const Q = require('./voice-qwen3.js');
const voiceCloud = require('./voice-cloud.js');

const IDLE_MS = 10 * 60e3; // 模型常驻多久没用就退出，释放内存（约 1 GB）
const PCM_MAX = 16000 * 2 * 120; // 一次听写最多 2 分钟
const CHUNK_MAX = 16000 * 2 * 5;
const SID_TTL = 60e3;
const LANGS = ['auto', 'zh', 'en', 'yue', 'ja', 'ko'];
const DEFAULTS = { lang: 'auto', punct: true, words: [], asr: 'local', tts: 'melo', speed: 1, autoListen: true, systemVoice: '' };

// ---------------------------------------------------------------- 常驻进程
function workerMgr({ rt, idleMs = IDLE_MS, fork = require('child_process').fork, log = () => {} }) {
  let child = null, seq = 0, idleT = null, holds = 0, errTail = '';
  const pending = new Map();
  function start() {
    const env = { ...process.env, VPSC_VOICE_RT: rt() };
    const libDir = path.join(rt(), 'node_modules', 'sherpa-onnx-' + (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch);
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    errTail = '';
    const c = fork(path.join(__dirname, 'voice-worker.js'), [], { serialization: 'advanced', env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    c.stderr?.on('data', (d) => { errTail = (errTail + d).slice(-800); });
    c.on('message', (m) => {
      const p = m && pending.get(m.id);
      if (!p) return;
      if (m.chunk) return p.onChunk && p.onChunk(m.chunk, m.rate);
      pending.delete(m.id);
      if (m.ok) p.resolve(m); else p.reject(new Error(m.err || '语音处理出错'));
      arm();
    });
    c.on('exit', (code) => {
      if (child === c) child = null;
      const why = new Error('语音进程退出了' + (code ? `（${code}）` : '') + (errTail ? '：' + errTail.trim().split('\n').pop() : ''));
      for (const p of pending.values()) p.reject(why);
      pending.clear();
      if (code) log('voice worker exit ' + code + ' ' + errTail.trim().slice(-300));
    });
    c.on('error', (e) => log('voice worker error ' + e.message));
    return c;
  }
  function arm() {
    clearTimeout(idleT);
    if (pending.size || holds || !child) return;
    idleT = setTimeout(stop, idleMs);
    idleT.unref?.();
  }
  function call(op, msg = {}, onChunk) {
    clearTimeout(idleT);
    if (!child) child = start();
    const id = ++seq;
    const done = new Promise((resolve, reject) => pending.set(id, { resolve, reject, onChunk }));
    child.send({ ...msg, id, op });
    return { id, done };
  }
  function stop() { clearTimeout(idleT); if (child) { const c = child; child = null; c.kill(); } }
  return {
    call: (op, msg, onChunk) => call(op, msg, onChunk).done,
    stream: call, stop, running: () => Boolean(child),
    hold() { holds++; clearTimeout(idleT); }, release() { holds = Math.max(0, holds - 1); arm(); },
  };
}

// ---------------------------------------------------------------- 引擎
function localEngines({ P, worker, settings }) {
  const dir = (id, f) => path.join(P.dirOf(id), f);
  const asrCfg = () => ({ model: dir('asr', 'model.int8.onnx'), tokens: dir('asr', 'tokens.txt'), lang: settings().lang });
  const punctCfg = () => (settings().punct && P.has('punct') ? { model: dir('punct', 'model.int8.onnx') } : null);
  // 高精度档：热词取自听写词表（限条数），词表变了配置跟着变，常驻进程下次识别时重建识别器；自带标点，不再叠标点模型
  const qwenCfg = () => ({ qwen3: true, convFrontend: dir('qwen3', 'conv_frontend.onnx'), encoder: dir('qwen3', 'encoder.int8.onnx'), decoder: dir('qwen3', 'decoder.int8.onnx'),
    tokenizer: dir('qwen3', 'tokenizer'), hotwords: Q.hotwords(text.mergeRows(settings().words)) });
  const splitCfg = () => ({ max: Q.MAX_SEC, vadMax: Q.VAD_MAX_SEC, vad: P.has('vad') ? dir('vad', 'silero_vad.onnx') : '' });
  const meloCfg = () => ({ model: dir('melo', 'model.onnx'), lexicon: dir('melo', 'lexicon.txt'), tokens: dir('melo', 'tokens.txt'), dictDir: dir('melo', 'dict'),
    ruleFsts: ['phone.fst', 'date.fst', 'number.fst'].map((f) => dir('melo', f)).join(',') });
  let lex = null;
  const notYet = (label) => ({ label, ready: () => false, cloud: true, async recognize() { throw new Error(label + '还没接入'); }, speak() { throw new Error(label + '还没接入'); } });
  return {
    asr: {
      local: {
        label: '本机识别（Fun-ASR-Nano）', ready: () => P.ready(...NEEDS.dictation),
        warm: () => worker.call('warm', { asr: asrCfg(), punct: punctCfg() }),
        async recognize(samples) { return (await worker.call('asr', { samples, asr: asrCfg(), punct: punctCfg() })).text; },
      },
      qwen3: {
        label: '本机高精度识别（Qwen3-ASR，准确优先）', ready: () => P.ready(...NEEDS.qwen3),
        warm: () => worker.call('warm', { asr: qwenCfg() }),
        async recognize(samples) { return (await worker.call('asr', { samples, asr: qwenCfg(), split: splitCfg() })).text; },
      },
    },
    vad: {
      ready: () => P.ready(...NEEDS.listen),
      listen: (sid, samples, end) => worker.call('listen', { sid, samples, end, vad: { model: dir('vad', 'silero_vad.onnx'), ...(settings().asr === 'qwen3' ? { max: Q.VAD_MAX_SEC } : {}) } }),
      drop: (sid) => worker.running() ? worker.call('listen-end', { sid }).catch(() => {}) : null,
    },
    tts: {
      melo: {
        label: '本机朗读（MeloTTS 中英）', ready: () => P.ready(...NEEDS.melo),
        warm: () => worker.call('warm', { tts: meloCfg() }),
        lexicon() { // 朗读规范化要知道模型认哪些英文词
          if (lex) return lex;
          try { lex = new Set(fs.readFileSync(dir('melo', 'lexicon.txt'), 'utf8').split('\n').map((l) => l.slice(0, l.indexOf(' ')).toLowerCase()).filter((w) => /^[a-z']+$/.test(w))); } catch { lex = null; }
          return lex;
        },
        speak(say, { speed, onChunk }) { return worker.stream('tts', { text: say, speed, tts: meloCfg() }, onChunk); },
        stop: (id) => worker.running() && worker.call('stop', { target: id }).catch(() => {}),
      },
      zipvoice: notYet('本机朗读（ZipVoice）'),
      cosyvoice: notYet('阿里云百炼朗读（CosyVoice）'),
    },
    forget() { lex = null; },
  };
}

function pcmToFloat(buf) {
  const n = buf.length >> 1, f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = buf.readInt16LE(i * 2) / 32768;
  return f;
}
function floatToPcm(f) {
  const b = Buffer.allocUnsafe(f.length * 2);
  for (let i = 0; i < f.length; i++) { const v = Math.max(-1, Math.min(1, f[i])); b.writeInt16LE(Math.round(v * 32767), i * 2); }
  return b;
}
async function readRaw(req, limit) {
  const parts = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('录音太长了'), { status: 413 }); parts.push(c); }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- 服务
// dataDir：回环数据目录；engines / worker / fetchImpl 给测试换假的
function createVoice({ dataDir, json, readBody, log: rawLog = () => {}, fetchImpl, cloudFetch, cloudTimeoutMs, platform, engines: fake, worker: fakeWorker, packs: fakePacks, now = Date.now }) {
  const root = path.join(dataDir, 'voice');
  let C = null;
  const log = (m) => rawLog(C ? C.redact(m) : m); // 日志里不留云端 Key
  const P = fakePacks || makePacks({ root, fetchImpl, log });
  const setFile = path.join(root, 'settings.json');
  let S = null;
  const settings = () => {
    if (S) return S;
    try { S = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(setFile, 'utf8')) }; } catch { S = { ...DEFAULTS }; }
    return S;
  };
  async function saveSettings(b) {
    const cur = settings(), next = { ...cur };
    if (LANGS.includes(b.lang)) next.lang = b.lang;
    if (typeof b.punct === 'boolean') next.punct = b.punct;
    if (typeof b.autoListen === 'boolean') next.autoListen = b.autoListen;
    if (['melo', 'system', 'qwen'].includes(b.tts)) next.tts = b.tts; // qwen = 云端通义千问，没填 Key 也可以先选，朗读时回落本机并提示
    if (typeof b.asr === 'string' && Object.hasOwn(E.asr, b.asr) && (b.asr === 'local' || E.asr[b.asr].cloud || E.asr[b.asr].ready())) next.asr = b.asr; // 本机档没下载完不让选；云端没填 Key 可以先选，识别时会提示去填
    if (Number.isFinite(b.speed)) next.speed = Math.min(2, Math.max(0.5, Math.round(b.speed * 10) / 10));
    if (typeof b.systemVoice === 'string') next.systemVoice = b.systemVoice.slice(0, 120);
    if (Array.isArray(b.words)) next.words = text.normalizeRows(b.words);
    if (Array.isArray(b.wordsFull)) next.words = text.diffRows(b.wordsFull);
    if (b.cloud && typeof b.cloud === 'object') next.cloud = voiceCloud.cleanConfig(b.cloud, cur.cloud);
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(setFile + '.tmp', JSON.stringify(next, null, 1) + '\n'); // guard:ok 先写临时文件再改名
    await fsp.rename(setFile + '.tmp', setFile);
    S = next;
    return next;
  }
  const worker = fakeWorker || workerMgr({ rt: () => P.dirOf('runtime'), log });
  const E = fake || localEngines({ P, worker, settings });
  C = voiceCloud.cloud({ root, settings, fetchImpl: cloudFetch, platform, ...(cloudTimeoutMs ? { timeoutMs: cloudTimeoutMs } : {}) });
  E.asr = { ...E.asr, ...Object.fromEntries(Object.entries(C.engines).filter(([id]) => !E.asr[id])) };
  E.tts = { ...E.tts, ...Object.fromEntries(Object.entries(C.tts).filter(([id]) => !E.tts[id])) };
  const rows = () => text.mergeRows(settings().words);
  const sids = new Map(); // 语音模式的会话 → 最后活动时间
  const sweep = setInterval(() => {
    for (const [sid, at] of sids) if (now() - at > SID_TTL) { sids.delete(sid); E.vad.drop(sid); worker.release?.(); }
  }, 15e3);
  sweep.unref?.();

  function state() {
    const s = settings();
    const list = (o) => Object.entries(o).filter(([, e]) => e && e.label).map(([id, e]) => ({ id, label: e.label, ready: Boolean(e.ready()), cloud: Boolean(e.cloud) }));
    return {
      packs: P.view(), busy: P.busy(),
      need: Object.fromEntries(Object.entries(NEEDS).map(([k, ids]) => [k, P.sizeOf(ids)])),
      ready: { dictation: E.asr.local.ready() || (asrEngine().cloud === true && Boolean(asrEngine().ready())), listen: E.vad.ready(), punct: P.has('punct'), melo: E.tts.melo.ready() },
      settings: { ...s, words: undefined }, words: rows(), langs: LANGS,
      cloud: C.view(), // 只有地址、模型、有没有 Key 和尾号，没有 Key 原文
      engines: { asr: list(E.asr), tts: [...list(E.tts), { id: 'system', label: '系统声音（Windows 自带）', ready: true }] },
      running: worker.running(),
    };
  }
  const asrEngine = () => E.asr[settings().asr] || E.asr.local;
  const hintsOf = (u) => String(u.searchParams.get('hints') || '').split(',').map((h) => h.trim()).filter(Boolean).slice(0, 8);
  // 选了云端：先试云端，没填 Key 或失败就回落本机并经 onNote 提示（本机也没下载才报错）
  async function recognize(samples, hints, onNote = () => {}) {
    let eng = asrEngine();
    if (eng.cloud) {
      const local = E.asr.local;
      let why;
      if (eng.ready()) {
        try { return text.fixHeard(await eng.recognize(samples, { hints, words: rows() }), rows(), hints); } catch (e) { why = C.redact(e.message).slice(0, 120); log('voice cloud: ' + why); }
      } else why = '还没填 Key';
      if (!local.ready()) throw Object.assign(new Error(`${eng.vendor || '云端'}识别没成功（${why}），本机识别也还没下载`), { status: eng.ready() ? 502 : 409, code: eng.ready() ? 'cloud-failed' : 'need-key' });
      onNote(`${eng.vendor || '云端'}识别没成功（${why}），这次改用本机识别`);
      eng = local;
    }
    if (!eng.ready()) throw Object.assign(new Error('还没下载语音识别'), { status: 409, code: 'need-download' });
    const raw = await eng.recognize(samples);
    return text.fixHeard(raw, rows(), hints);
  }

  // 朗读：回一条流，每帧 [采样率 u32][字节数 u32][PCM16]。
  // 选了云端（通义千问）：先试云端，没填 Key 或失败就改用本机 MeloTTS，原因放在 x-voice-note 头里（页面提示一次，不打断对话）；
  // 云端已经念了几段才出错，剩下的段落接着用本机念。两边都不行才报错（页面再退到系统声音）。
  async function speak(req, res) {
    const b = await readBody(req, 64 * 1024);
    const raw = String(b.text || '').slice(0, 4000);
    const melo = E.tts.melo;
    const cloudEng = settings().tts === 'qwen' && E.tts.qwen ? E.tts.qwen : null;
    const speed = Number.isFinite(b.speed) ? Math.min(2, Math.max(0.5, b.speed)) : settings().speed;
    let closed = false, started = false, meloJob = null;
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) { closed = true; ac.abort(); if (meloJob) melo.stop(meloJob.id); } });
    const head = (say, note) => {
      if (started) return;
      started = true;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-voice-text': encodeURIComponent(say).slice(0, 2000),
        ...(note ? { 'x-voice-note': encodeURIComponent(note).slice(0, 1000) } : {}) });
      res.flushHeaders?.();
    };
    const frame = (pcm, rate) => {
      if (closed) return;
      const h = Buffer.allocUnsafe(8);
      h.writeUInt32LE(rate, 0); h.writeUInt32LE(pcm.length, 4);
      res.write(Buffer.concat([h, pcm]));
    };
    let rest = raw, note = '';
    if (cloudEng) {
      const say = text.readable(raw, rows(), null); // 云端没有本机词典：只按词表读法换、只拆纯大写缩写
      if (!say) return json(res, 200, { empty: true });
      let why;
      if (cloudEng.ready()) {
        const segs = voiceCloud.segments(say);
        let i = 0;
        try {
          for (; i < segs.length && !closed; i++) await cloudEng.speak(segs[i], { signal: ac.signal, onPcm: (pcm, rate) => { head(say); frame(pcm, rate); } });
          if (!closed) { head(say); res.end(); }
          return;
        } catch (e) {
          if (closed || e.aborted) return;
          why = C.redact(e.message).slice(0, 120);
          log('voice cloud tts: ' + why);
          if (started) rest = segs.slice(i).join(''); // 已经念出去的不重念
        }
      } else why = '还没填 Key';
      note = `${cloudEng.vendor || '云端'}朗读没成功（${why}），这次改用本机声音`;
      if (!melo.ready()) {
        if (started) return res.end();
        const ok = cloudEng.ready();
        return json(res, ok ? 502 : 409, { error: `${cloudEng.vendor || '云端'}朗读没成功（${why}），本机朗读声音也还没下载`, code: ok ? 'cloud-failed' : 'need-key' });
      }
    }
    if (!melo.ready()) return json(res, 409, { error: '还没下载朗读声音', code: 'need-download' });
    const say = text.readable(rest, rows(), melo.lexicon());
    if (!say) { if (started) return res.end(); return json(res, 200, { empty: true }); }
    head(say, note);
    meloJob = melo.speak(say, { speed, onChunk: (f, rate) => frame(floatToPcm(f), rate) });
    if (closed) melo.stop(meloJob.id);
    try { await meloJob.done; } catch (e) { log('voice speak: ' + e.message); }
    if (!closed) res.end();
  }

  async function handle(req, res, u) {
    const p = u.pathname.slice('/api/voice/'.length);
    if (req.method === 'GET' && p === 'state') return json(res, 200, state());
    if (req.method !== 'POST') return json(res, 405, { error: '要用 POST' });
    // 自定义头：别的网页跨站发不了（会先预检，本机服务不放行）
    if (req.headers['x-voice'] !== '1') return json(res, 403, { error: '请在回环窗口里用语音' });
    try {
      if (p === 'settings') { await saveSettings(await readBody(req, 256 * 1024)); return json(res, 200, state()); }
      if (p === 'download') {
        const { what } = await readBody(req, 4096);
        if (!NEEDS[what]) return json(res, 400, { error: '不认识要下载的内容' });
        P.download(NEEDS[what]);
        return json(res, 200, state());
      }
      if (p === 'pause') { P.cancel(); return json(res, 200, state()); }
      if (p === 'key') { // 云端识别的 Key：只收不回，空串 = 删掉
        const b = await readBody(req, 4096);
        await C.setKey(String(b.provider || ''), b.key);
        return json(res, 200, state());
      }
      if (p === 'remove') {
        const { what } = await readBody(req, 4096);
        const ids = ['punct', 'melo', 'qwen3'].includes(what) ? [what] : Object.keys(P.cat);
        worker.stop(); // Windows 上插件的 DLL 被占用就删不掉
        E.forget?.();
        await P.remove(ids);
        if (ids.includes('qwen3') && settings().asr === 'qwen3') await saveSettings({ asr: 'local' }); // 删了高精度档就回到默认识别
        return json(res, 200, state());
      }
      if (p === 'warm') {
        const { what } = await readBody(req, 4096);
        const eng = what === 'melo' ? E.tts.melo : asrEngine();
        if (eng.ready() && eng.warm) eng.warm().catch((e) => log('voice warm: ' + e.message));
        return json(res, 200, { ok: true });
      }
      if (p === 'recognize') {
        const pcm = await readRaw(req, PCM_MAX);
        if (pcm.length < 3200) return json(res, 200, { text: '' }); // 不到 0.1 秒，当没说
        let note = '';
        const t = await recognize(pcmToFloat(pcm), hintsOf(u), (n) => { note = n; });
        return json(res, 200, { text: t, ...(note ? { note } : {}) });
      }
      if (p === 'listen') {
        const sid = String(u.searchParams.get('sid') || '');
        if (!/^[\w-]{6,40}$/.test(sid)) return json(res, 400, { error: '会话号不对' });
        if (!E.vad.ready()) return json(res, 409, { error: '还没下载语音识别', code: 'need-download' });
        const end = u.searchParams.get('end') === '1';
        if (!sids.has(sid) && !end) worker.hold?.();
        sids.set(sid, now());
        const pcm = await readRaw(req, CHUNK_MAX);
        const r = await E.vad.listen(sid, pcmToFloat(pcm), end);
        if (end && sids.delete(sid)) worker.release?.();
        const texts = [];
        let note = '';
        for (const seg of r.segs || []) { const t = await recognize(seg, hintsOf(u), (n) => { note = n; }); if (t.trim()) texts.push(t.trim()); }
        return json(res, 200, { speech: Boolean(r.speech), texts, ...(note ? { note } : {}) });
      }
      if (p === 'speak') return await speak(req, res);
      return json(res, 404, { error: '没有这个功能' });
    } catch (e) {
      if (!res.headersSent) return json(res, e.status || 500, { error: C.redact(e.message), ...(e.code ? { code: e.code } : {}) });
      res.destroy();
    }
  }
  return Object.assign(handle, { state, settings, redact: (s) => C.redact(s), close() { clearInterval(sweep); worker.stop(); } });
}

module.exports = { createVoice, workerMgr, pcmToFloat, floatToPcm, DEFAULTS };
