'use strict';
// 语音用到的程序和模型：不打进安装包（在线更新包要小），第一次用时下载到 <数据目录>/voice/，可删除。
//   语音程序：sherpa-onnx 的 Node 插件（npm 包，国内镜像优先，官方源兜底）
//   识别：Fun-ASR-Nano int8；断句：silero VAD；标点：CT-Transformer int8；朗读：MeloTTS（中英）
//   模型从 GitHub 发行页直连下载（终端代理走 GitHub 很慢，直连快；Node 的 fetch 本来就不走代理环境变量）。
//   GitHub 连不上、停住或太慢时自动换国内镜像（识别、朗读两个大包有；见 HF_MIRROR）。
// 每个文件的大小和哈希写死在这里，不管从哪下都要核对，对不上就删掉。断点续传：没下完的 .part 留着，下次接着下。
// 解包（bzip2 + tar）放在单独线程里做，不卡住本机服务。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const GH = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/';
const NPM = ['https://registry.npmmirror.com/', 'https://registry.npmjs.org/'];
const SHERPA = '2.0.4';
const npmUrls = (name) => NPM.map((r) => `${r}${name}/-/${name}-${SHERPA}.tgz`);
// 各平台的插件包（Windows、Linux x64；别的平台先不提供）
const RUNTIME_PLATFORM = {
  'win32-x64': { name: 'sherpa-onnx-win-x64', size: 9321134, sha512: 'Lf1A2KpglbuiGpGDZYmZmsCmo52VzpKJD/3UU2ZGbva1vx2SdrOy6regSTJEJ5+qLS+eyJTYZ6O78gwWNFPR3g==' },
  'linux-x64': { name: 'sherpa-onnx-linux-x64', size: 11957555, sha512: 'jN2ZD8zg7WNLJtE9+qBytyQ6okyppEEfnjOZYE2dRQL1fLlfCwpA94y2W1RoF99dI6KxYHanvWILIqs0jsRSBQ==' },
};
const PLATFORM = `${process.platform}-${process.arch}`;

// 国内镜像：k2-fsa 作者（csukuangfj）在 Hugging Face 上发布的同名模型仓库，经 hf-mirror.com 下（国内能直连；
// 它不通再试 huggingface.co）。HF 上是散文件不是整包，所以逐个文件列出来；钉在固定提交上，
// 大小和 sha256 是从 GitHub 正本整包解出来算的（和 HF 上的 LFS 哈希逐个核对过一致）。
// 没收录的：标点（HF 官方只有非 int8 版）、断句（HF 官方的是另一个版本，而且只有 0.6 MB）。
const HF_MIRROR = ['https://hf-mirror.com/', 'https://huggingface.co/'];
const hfFiles = (id, repo, rev, rows) => rows.map(([to, size, sha256]) => ({
  file: `${id}~${to.replace(/\//g, '~')}`, to, urls: HF_MIRROR.map((h) => `${h}${repo}/resolve/${rev}/${to}`), size, sha256, kind: 'file',
}));
const ASR_MIRROR = hfFiles('asr', 'csukuangfj/sherpa-onnx-sense-voice-funasr-nano-int8-2025-12-17', 'ebb95fbda2a034d9a8f3b2d2cba32c104b60bed3', [
  ['model.int8.onnx', 263531902, '9dc6e72aa8bc6f5966cf2857a0ce3a425b1d72e91500e147d66329f407c017a1'],
  ['tokens.txt', 939815, '2db4bb25d046e8849e336c9465e248e1694914d996c58c71bdeca18cfb722992'],
]);
const MELO_MIRROR = hfFiles('melo', 'csukuangfj/vits-melo-tts-zh_en', 'a0d5c6a264c0ef92d70d8661d8cc502d79627cd6', [
  ['model.onnx', 170429550, 'bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d'],
  ['lexicon.txt', 6837671, '7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528'],
  ['tokens.txt', 655, 'd18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d'],
  ['phone.fst', 88630, '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7'],
  ['date.fst', 59154, 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718'],
  ['number.fst', 64482, '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd'],
  ['new_heteronym.fst', 21974, 'ca14b2127e27baa571664e4bb791e143e7425f56a6bc29db08d74f97e6aa4e29'],
  ['LICENSE', 1053, '88a50e5a02bbc2a5c2f084dc19da751aa97b1690f5fda76cd8005c8634d1ca70'],
  ['dict/README.md', 683, '8bcc7c2ed7dff082d9a99c09de0bfd72249bf3b5c4298a3af328da40cbd8cfd1'],
  ['dict/hmm_model.utf8', 519739, 'f17790586ac86dd048c8adffed052c4bd2b28ed0682972c1275e59040c0589a7'],
  ['dict/idf.utf8', 5998717, 'dbd1e03d72b2263cc8d84a4304ed77677eed9e7deaf43a1a5133bbba9733b535'],
  ['dict/jieba.dict.utf8', 5071204, '3043b77068e09c9904f27cad82f12b6ebe9dbdb5aeff3b25e45ab7f9c1122b55'],
  ['dict/pos_dict/char_state_tab.utf8', 327139, '28b7be1dd7369766a51445af4d42e9a2ba4bf374c13be5bc1ca7721e27271dbb'],
  ['dict/pos_dict/prob_emit.utf8', 1687686, 'c33c4cb7edf3b3a5947df7209b6e9f267eae1f21335d9e2bd2521ea07105457a'],
  ['dict/pos_dict/prob_start.utf8', 4347, '13623ea0e9300bdb597cb2da28770b7b385d6c0098d66e516083fb01b6bd5d96'],
  ['dict/pos_dict/prob_trans.utf8', 124159, 'f22363e2307408293d180c6f9f6b5cb75879d52f722f7764fa2d3d0ae2400236'],
  ['dict/stop_words.utf8', 8974, 'b788b8a939d2e2fe079abd579ea98f12f9fb84370bfd0dddd81bb9381f7ab42c'],
  ['dict/user.dict.utf8', 49, '495bbf49270408a1234690e1e6a97328f30a482a7a72aa769e8a12e8714b0c62'],
]);
// 高精度识别（Qwen3-ASR）：作者的第二个 HF 账号 csukuangfj2 发的同名仓库（和 GitHub 整包解出来的逐个核对过一致）
const QWEN3_MIRROR = hfFiles('qwen3', 'csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25', '68818b2313fe77bd06f6a7c5068ff3ef59d02b8a', [
  ['conv_frontend.onnx', 44148281, 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e'],
  ['encoder.int8.onnx', 182491662, '60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9'],
  ['decoder.int8.onnx', 755914231, '4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771'],
  ['tokenizer/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'],
  ['tokenizer/tokenizer_config.json', 12487, '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c'],
  ['tokenizer/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'],
]);
// 换源的门槛：多久没响应 / 没进字节算不通，下了多久之后平均速度低于多少算慢（只有后面还有别的源时才为慢换源）
const NET = { connectMs: 20000, stallMs: 30000, windowMs: 10000, minBps: 1 << 20, tickMs: 1000 };

function catalog(platform = PLATFORM) {
  const rt = RUNTIME_PLATFORM[platform];
  return {
    runtime: rt && {
      label: '语音程序', parts: [
        { file: `sherpa-onnx-node-${SHERPA}.tgz`, urls: npmUrls('sherpa-onnx-node'), size: 15399, sha512: 'VAwp1vsgjFH7k9OyLiAldKujzEGW7fUqXxBLgYfxIA4nQoJL5sHbpuMA+xfT0bo6XIIlOMPQUMTHaVR96++BhA==', kind: 'tgz', into: 'node_modules/sherpa-onnx-node' },
        { file: `${rt.name}-${SHERPA}.tgz`, urls: npmUrls(rt.name), size: rt.size, sha512: rt.sha512, kind: 'tgz', into: `node_modules/${rt.name}` },
      ],
    },
    asr: {
      label: '语音识别模型（Fun-ASR-Nano）', parts: [{
        file: 'sherpa-onnx-sense-voice-funasr-nano-int8-2025-12-17.tar.bz2', urls: [GH + 'asr-models/sherpa-onnx-sense-voice-funasr-nano-int8-2025-12-17.tar.bz2'],
        size: 187693225, sha256: '257936ea9a64cbe33200274e6367fc26d373ff6ca58b996b15108ffd6b9f6148', kind: 'tar.bz2', keep: ['model.int8.onnx', 'tokens.txt'],
      }],
      mirror: ASR_MIRROR,
    },
    // 可选的高精度档：准、带热词，但大（879 MB）、慢、常驻约 1.1 GB（识别时到 1.6–1.8 GB）
    qwen3: {
      label: '高精度识别模型（Qwen3-ASR）', parts: [{
        file: 'sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2', urls: [GH + 'asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2'],
        size: 878702423, sha256: '393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96', kind: 'tar.bz2',
        keep: ['conv_frontend.onnx', 'encoder.int8.onnx', 'decoder.int8.onnx', 'tokenizer/'],
      }],
      mirror: QWEN3_MIRROR,
    },
    vad: {
      label: '断句模型（silero VAD）', parts: [{
        file: 'silero_vad.onnx', urls: [GH + 'asr-models/silero_vad.onnx'], size: 643854, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6', kind: 'file',
      }],
    },
    punct: {
      label: '标点模型（CT-Transformer）', parts: [{
        file: 'sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2', urls: [GH + 'punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2'],
        size: 64717756, sha256: 'c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1', kind: 'tar.bz2', keep: ['model.int8.onnx'],
      }],
    },
    melo: {
      label: '朗读声音（MeloTTS 中英）', parts: [{
        file: 'vits-melo-tts-zh_en.tar.bz2', urls: [GH + 'tts-models/vits-melo-tts-zh_en.tar.bz2'],
        size: 167006755, sha256: 'e58351ed7149f290a54534538badd4077cdbe6fddc964b24d0bee870415d1514', kind: 'tar.bz2',
        keep: ['model.onnx', 'lexicon.txt', 'tokens.txt', 'phone.fst', 'date.fst', 'number.fst', 'new_heteronym.fst', 'LICENSE', 'dict/'],
      }],
      mirror: MELO_MIRROR,
    },
  };
}
// 功能要哪些包
// 高精度档带上断句模型（0.6 MB）：长录音靠它在停顿处切成 ≤ 20 秒的段
const NEEDS = { dictation: ['runtime', 'asr'], listen: ['runtime', 'asr', 'vad'], punct: ['runtime', 'punct'], melo: ['runtime', 'melo'], qwen3: ['runtime', 'qwen3', 'vad'] };

function packs({ root, fetchImpl = fetch, platform = PLATFORM, cat = catalog(platform), unpack = unpackInThread, log = () => {}, net: netOpt = {} }) {
  const net = { ...NET, ...netOpt };
  const dlDir = path.join(root, 'dl');
  const st = {}; // id → { state, got, total, err, ctl }（total：正在用的那套源的总大小，镜像是散文件，和整包不一样大）
  const dirOf = (id) => path.join(root, id);
  const okFile = (id) => path.join(dirOf(id), '.ok');
  const total = (id) => cat[id].parts.reduce((s, p) => s + p.size, 0);
  const has = (id) => Boolean(cat[id]) && fs.existsSync(okFile(id));
  const ready = (...ids) => ids.every(has);

  function view() {
    const out = {};
    for (const id of Object.keys(cat)) {
      if (!cat[id]) { out[id] = { state: 'unsupported', label: '', size: 0 }; continue; }
      const s = st[id];
      const state = has(id) ? 'ready' : s ? s.state : 'none';
      out[id] = { state, label: cat[id].label, size: state !== 'ready' && s && s.total || total(id), got: s ? s.got : 0, err: s && s.state === 'error' ? s.err : '' };
    }
    return out;
  }
  const sizeOf = (ids) => ids.filter((id) => cat[id] && !has(id)).reduce((s, id) => s + total(id), 0);

  async function partSize(f) { try { return (await fsp.stat(f)).size; } catch { return 0; } }
  async function hashFile(f, part) {
    const h = crypto.createHash(part.sha256 ? 'sha256' : 'sha512');
    for await (const c of fs.createReadStream(f)) h.update(c);
    return part.sha256 ? h.digest('hex') === part.sha256 : h.digest('base64') === part.sha512;
  }
  const paused = () => Object.assign(new Error('已暂停下载，下次接着下'), { paused: true });
  // 下一个文件（断点续传），onBytes 报进度。每个源有看门狗：连不上 / 停住了算这个源失败，换下一个；
  // 下得太慢、且后面还有别的源（同一文件的下一个地址，或 canLeave：整包后面还有镜像）时也换。.part 留着，同一文件换地址接着下。
  async function fetchPart(part, signal, onBytes, canLeave = false) {
    await fsp.mkdir(dlDir, { recursive: true });
    const dst = path.join(dlDir, part.file), tmp = dst + '.part';
    if (await partSize(dst) === part.size) { onBytes(part.size, true); return dst; }
    let lastErr;
    for (let u = 0; u < part.urls.length; u++) {
      const url = part.urls[u], mayLeave = canLeave || u < part.urls.length - 1;
      const ac = new AbortController();
      let why = '', have = 0, began = 0, from = 0, lastAt = 0;
      const stop = (w) => { if (!why) { why = w; ac.abort(); } };
      const onPause = () => stop('pause');
      if (signal) { if (signal.aborted) throw paused(); signal.addEventListener('abort', onPause); }
      const t0 = Date.now();
      const dog = setInterval(() => {
        const now = Date.now();
        if (!began) { if (now - t0 >= net.connectMs) stop('timeout'); return; }
        if (now - lastAt >= net.stallMs) stop('stall');
        else if (mayLeave && now - began >= net.windowMs && (have - from) * 1000 / (now - began) < net.minBps) stop('slow');
      }, net.tickMs);
      try {
        have = await partSize(tmp);
        if (have > part.size) { await fsp.rm(tmp, { force: true }); have = 0; }
        onBytes(have, true);
        if (have < part.size) {
          const r = await fetchImpl(url, { signal: ac.signal, headers: have ? { range: `bytes=${have}-` } : {}, redirect: 'follow' });
          if (r.status === 200 && have) { have = 0; onBytes(0, true); } // 源不支持续传：从头来
          else if (!r.ok) { await r.body?.cancel?.(); throw new Error(`下载 ${part.file} 失败（HTTP ${r.status}）`); }
          began = lastAt = Date.now(); from = have;
          const out = fs.createWriteStream(tmp, { flags: have ? 'a' : 'w' });
          try {
            for await (const c of r.body) {
              if (why) break;
              have += c.length; lastAt = Date.now();
              if (have > part.size) throw new Error(`${part.file} 比预期的大，已停止`);
              if (!out.write(c)) await new Promise((res) => out.once('drain', res));
              onBytes(have);
            }
          } finally { await new Promise((res) => out.end(res)); }
        }
        if (why) throw new Error(why);
        if (have !== part.size) throw new Error(`${part.file} 没下完`);
        if (!(await hashFile(tmp, part))) { await fsp.rm(tmp, { force: true }); throw new Error(`${part.file} 校验不通过（文件不完整或被改过），已删掉，重试会重新下载`); }
        await fsp.rename(tmp, dst);
        return dst;
      } catch (e) {
        if (why === 'pause' || (signal && signal.aborted)) throw paused();
        const say = { timeout: '连不上（超时）', stall: '下载停住了', slow: '速度太慢，换个源' }[why];
        lastErr = say ? Object.assign(new Error(`${part.file} ${say}`), { slow: why === 'slow' }) : e;
        log('voice download ' + url + ': ' + lastErr.message);
      } finally {
        clearInterval(dog);
        if (signal) signal.removeEventListener('abort', onPause);
      }
    }
    throw lastErr;
  }

  // 一个包可以有两套源：GitHub 整包（parts）和国内镜像散文件（mirror）。先 GitHub；镜像上已经下了一部分就先镜像。
  // 前一套不通或太慢就换后一套；后一套也失败、而前一套只是慢，就回去用慢的那套下完。
  const filesOf = (p) => (p.mirror ? p.parts.concat(p.mirror) : p.parts);
  async function begun(parts) {
    for (const part of parts) if (await partSize(path.join(dlDir, part.file)) || await partSize(path.join(dlDir, part.file + '.part'))) return true;
    return false;
  }
  async function fetchSet(parts, s, canLeave) {
    const base = parts.map(() => 0), files = [];
    s.total = parts.reduce((n, p) => n + p.size, 0); s.got = 0;
    for (let i = 0; i < parts.length; i++) {
      files.push(await fetchPart(parts[i], s.ctl.signal, (n) => { base[i] = n; s.got = base.reduce((a, b) => a + b, 0); }, canLeave));
    }
    return files;
  }

  async function install(id) {
    const p = cat[id], s = st[id], dst = dirOf(id), tmp = dst + '.tmp';
    const sets = !p.mirror ? [p.parts] : (await begun(p.mirror)) ? [p.mirror, p.parts] : [p.parts, p.mirror];
    let files = null, used = null, lastErr;
    const slow = [];
    for (let k = 0; k < sets.length && !files; k++) {
      try { files = await fetchSet(sets[k], s, k < sets.length - 1); used = sets[k]; } catch (e) {
        if (e.paused) throw e;
        lastErr = e; if (e.slow) slow.push(sets[k]);
        if (k < sets.length - 1) log(`voice download ${id}: ${e.message}，换${sets[k + 1] === p.mirror ? '国内镜像' : ' GitHub'}`);
      }
    }
    for (const set of slow) {
      if (files) break;
      try { files = await fetchSet(set, s, false); used = set; } catch (e) { if (e.paused) throw e; lastErr = e; }
    }
    if (!files) throw lastErr;
    s.state = 'unpacking';
    await fsp.rm(tmp, { recursive: true, force: true });
    await fsp.mkdir(tmp, { recursive: true });
    for (let i = 0; i < used.length; i++) {
      const part = used[i];
      if (part.kind === 'file') {
        const to = path.join(tmp, part.to || part.file);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        await fsp.copyFile(files[i], to);
      } else await unpack({ src: files[i], kind: part.kind, out: part.into ? path.join(tmp, part.into) : tmp, keep: part.keep || null });
    }
    await fsp.writeFile(path.join(tmp, '.ok'), JSON.stringify({ id, at: new Date().toISOString() }) + '\n'); // guard:ok 写在临时目录里，整个目录随后一次改名
    await fsp.rm(dst, { recursive: true, force: true });
    await fsp.rename(tmp, dst);
    // 解开后删掉压缩包（连同另一套源没下完的 .part），省空间
    for (const part of filesOf(p)) for (const f of [part.file, part.file + '.part']) await fsp.rm(path.join(dlDir, f), { force: true });
  }

  // 后台下载；返回时只是开始了。几个包排队下，一次一个（带宽集中，先用上听写）
  let chain = Promise.resolve();
  function download(ids) {
    for (const id of ids) {
      if (!cat[id] || has(id) || (st[id] && ['queued', 'downloading', 'unpacking'].includes(st[id].state))) continue;
      const s = st[id] = { state: 'queued', got: 0, total: total(id), err: '', ctl: new AbortController() };
      chain = chain.then(async () => {
        if (s.ctl.signal.aborted) return;
        s.state = 'downloading';
        try { await install(id); s.state = 'ready'; } catch (e) {
          s.state = e.paused ? 'paused' : 'error'; s.err = e.message;
          await fsp.rm(dirOf(id) + '.tmp', { recursive: true, force: true }).catch(() => {});
        }
      });
    }
    return chain;
  }
  function cancel() {
    for (const s of Object.values(st)) if (s.ctl && ['queued', 'downloading'].includes(s.state)) { s.ctl.abort(); if (s.state === 'queued') s.state = 'paused'; }
  }
  async function remove(ids = Object.keys(cat)) {
    cancel();
    await chain.catch(() => {});
    for (const id of ids) {
      delete st[id];
      await fsp.rm(dirOf(id), { recursive: true, force: true });
      await fsp.rm(dirOf(id) + '.tmp', { recursive: true, force: true });
      if (cat[id]) for (const p of filesOf(cat[id])) for (const f of [p.file, p.file + '.part']) await fsp.rm(path.join(dlDir, f), { force: true });
    }
  }
  const busy = () => Object.values(st).some((s) => ['queued', 'downloading', 'unpacking'].includes(s.state));
  return { view, has, ready, download, cancel, remove, sizeOf, dirOf, busy, cat, idle: () => chain };
}

// 解包在单独线程里做（bzip2 纯 JS 解压要几十秒，不能卡住本机服务的事件循环）
function unpackInThread(job) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'voice-unpack.js'), { workerData: { voiceUnpack: job } });
    w.once('message', (m) => (m && m.ok ? resolve(m) : reject(new Error((m && m.err) || '解包失败'))));
    w.once('error', reject);
    w.once('exit', (code) => { if (code) reject(new Error('解包中断')); });
  });
}

module.exports = { packs, catalog, NEEDS, PLATFORM, unpackInThread };
