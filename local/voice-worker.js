'use strict';
// 语音常驻进程：由本机服务（voice.js）用 fork 起，模型加载一次（识别约 7 秒、朗读约 8 秒）后一直留着，空闲一段时间由父进程关掉。
// 不开任何端口（sherpa-onnx 自带的 websocket 服务会监听 0.0.0.0，弹防火墙、局域网可连），只走父子进程的 IPC。
// 原生插件崩了只崩这个子进程，本机服务不受影响，下次用时重起。
// 消息：{ id, op, ... } → { id, ok, ... }；朗读另外多次回 { id, chunk, rate } 再回 { id, ok, done }。
const path = require('path');
const Q = require('./voice-qwen3.js');

const RT = process.env.VPSC_VOICE_RT;
let sh;
const load = () => sh || (sh = require(path.join(RT, 'node_modules', 'sherpa-onnx-node')));

const cache = new Map(); // 键 → 已加载的对象（配置变了重建）
function get(kind, cfg, make) {
  const key = kind + JSON.stringify(cfg);
  const cur = cache.get(kind);
  if (cur && cur.key === key) return cur.obj;
  cache.delete(kind); // 旧的交给 GC 释放
  const obj = make(cfg);
  cache.set(kind, { key, obj });
  return obj;
}

const asr = (c) => get('asr', c, () => new (load().OfflineRecognizer)({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: c.qwen3 // 高精度档：Qwen3-ASR（自带标点；热词写在配置里，换词要重建，键里带着热词所以词表变了下次自动重建）
    ? { qwen3Asr: { convFrontend: c.convFrontend, encoder: c.encoder, decoder: c.decoder, tokenizer: c.tokenizer, hotwords: c.hotwords || '' }, tokens: '', numThreads: c.threads || 4, provider: 'cpu', debug: 0 }
    : { senseVoice: { model: c.model, useInverseTextNormalization: 1, language: c.lang || 'auto' }, tokens: c.tokens, numThreads: c.threads || 4, provider: 'cpu', debug: 0 },
}));
const newVad = (c, max) => new (load().Vad)({ sileroVad: { model: c.model, threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: c.silence || 0.8, maxSpeechDuration: max, windowSize: 512 }, sampleRate: 16000, debug: 0, numThreads: 1 }, 60);
// 长录音切段（Qwen3 单段超过约 25 秒会截断）：断句模型找说话段，切点放在停顿里；没有断句模型就按最轻处硬切
function pieces(samples, split) {
  if (!split || samples.length <= split.max * 16000) return [samples];
  const spans = [];
  if (split.vad) {
    const v = newVad({ model: split.vad, silence: 0.3 }, split.vadMax || split.max - 2);
    const take = () => { while (!v.isEmpty()) { const s = v.front(); spans.push({ start: Number(s.start), end: Number(s.start) + s.samples.length }); v.pop(); } };
    let i = 0;
    for (; i + 512 <= samples.length; i += 512) { v.acceptWaveform(samples.subarray(i, i + 512)); take(); }
    v.flush(); take();
  }
  return Q.planCuts(samples, spans, { maxSec: split.max }).map(([a, b]) => samples.subarray(a, b));
}
const punct = (c) => get('punct', c, () => new (load().OfflinePunctuation)({ model: { ctTransformer: c.model, numThreads: 2, provider: 'cpu', debug: 0 } }));
const tts = (c) => get('tts', c, () => new (load().OfflineTts)({
  model: { vits: { model: c.model, lexicon: c.lexicon, tokens: c.tokens, dictDir: c.dictDir }, numThreads: c.threads || 4, provider: 'cpu', debug: 0 },
  ruleFsts: c.ruleFsts || '', maxNumSentences: 1,
}));

// 语音模式：每个会话一个 VAD，边收边断句
const vads = new Map();
function vadOf(sid, c) {
  let v = vads.get(sid);
  if (!v) {
    v = newVad(c, c.max || 30); // 高精度档时 max 降到 18 秒，一句话不超过它能识别的长度
    v.rest = new Float32Array(0);
    vads.set(sid, v);
  }
  return v;
}

const stops = new Set();
const ops = {
  warm(m) { if (m.asr) asr(m.asr); if (m.punct) punct(m.punct); if (m.tts) tts(m.tts); return {}; },
  asr(m) {
    const rec = asr(m.asr), texts = [];
    for (const samples of pieces(m.samples, m.split)) {
      const s = rec.createStream();
      s.acceptWaveform({ samples, sampleRate: 16000 });
      rec.decode(s);
      texts.push(rec.getResult(s).text || '');
    }
    let text = Q.joinTexts(texts);
    if (text && m.punct) text = punct(m.punct).addPunct(text);
    return { text, pieces: texts.length };
  },
  listen(m) {
    const v = vadOf(m.sid, m.vad);
    let buf = m.samples;
    if (v.rest.length) { const b = new Float32Array(v.rest.length + buf.length); b.set(v.rest); b.set(buf, v.rest.length); buf = b; }
    let i = 0;
    const segs = [];
    for (; i + 512 <= buf.length; i += 512) {
      v.acceptWaveform(buf.subarray(i, i + 512));
      while (!v.isEmpty()) { segs.push(Float32Array.from(v.front().samples)); v.pop(); }
    }
    v.rest = buf.slice(i);
    if (m.end) { v.flush(); while (!v.isEmpty()) { segs.push(Float32Array.from(v.front().samples)); v.pop(); } vads.delete(m.sid); }
    return { speech: !m.end && v.isDetected(), segs };
  },
  'listen-end'(m) { vads.delete(m.sid); return {}; },
  async tts(m) {
    const t = tts(m.tts);
    await t.generateAsync({
      text: m.text, sid: 0, speed: m.speed || 1,
      onProgress: (info) => {
        if (stops.has(m.id)) return 0;
        process.send({ id: m.id, chunk: Float32Array.from(info.samples), rate: t.sampleRate });
        return 1;
      },
    });
    stops.delete(m.id);
    return { done: true };
  },
  stop(m) { stops.add(m.target); return {}; },
};

process.on('message', async (m) => {
  if (!m || typeof m.op !== 'string' || !ops[m.op]) return;
  try { process.send({ id: m.id, ok: true, ...(await ops[m.op](m)) }); }
  catch (e) { process.send({ id: m.id, ok: false, err: String(e && e.message || e) }); }
});
process.on('disconnect', () => process.exit(0)); // 父进程没了就退
