'use strict';
// 一键视频模板（N2 ①）：降噪、拼接、改尺寸、加字幕四个固定配方。
// 为什么不交给 AI：这四样 ffmpeg 有现成滤镜，先 ffprobe 看清素材再选分支，固定参数就做得稳——
//   不耗 AI 额度、几秒开跑、同样的输入结果一样。配方做不了的（读不出、报错、用户写了额外要求）
//   由调用方转成 AI 单，把这里生成的命令和 ffprobe 结果交给执行者在这个基础上改。
// 这个文件只做纯计算：ffprobe 结果 + 选项 → ffmpeg 参数数组（不经过 shell）。跑命令在 media-run.js。
const path = require('path');

const VIDEO_EXT = /\.(?:mp4|mov|mkv|avi|wmv|flv|webm|m4v|mts|m2ts|mxf|ts)$/i;
const AUDIO_EXT = /\.(?:wav|mp3|aac|flac|m4a|aiff?|ogg|opus)$/i;
const SUB_EXT = /\.(?:srt|ass|ssa)$/i;
// 能直接放进 mp4 的音频编码；其余转 aac
const MP4_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);
const X264 = ['-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p'];
const AAC = ['-c:a', 'aac', '-b:a', '192k'];

const RECIPES = [
  {
    id: 'denoise', title: '降噪', desc: '去掉底噪、电流声；也可以顺手把画面噪点降一点', files: [1, 50], accepts: 'av',
    options: [
      { key: 'picture', label: '降哪里', choices: [['no', '只降声音噪音'], ['yes', '画面也降噪']], def: 'no' },
      { key: 'strength', label: '力度', choices: [['light', '轻一点'], ['strong', '狠一点']], def: 'light' },
    ],
  },
  {
    id: 'concat', title: '拼接', desc: '把几段视频按顺序拼成一个', files: [2, 200], accepts: 'av',
    options: [
      { key: 'fade', label: '镜头之间', choices: [['no', '直接接上'], ['yes', '加淡入淡出']], def: 'no' },
    ],
  },
  {
    id: 'resize', title: '改尺寸', desc: '改成竖屏、横屏或方形，不拉伸变形', files: [1, 50], accepts: 'v',
    options: [
      { key: 'size', label: '改成', choices: [['9:16', '竖屏 9:16'], ['16:9', '横屏 16:9'], ['1:1', '方形 1:1']], def: '9:16' },
      { key: 'fill', label: '多出来的地方', choices: [['black', '补黑边'], ['blur', '补模糊背景'], ['crop', '裁掉多的']], def: 'blur' },
    ],
  },
  {
    id: 'subtitle', title: '加字幕', desc: '把现成的字幕文件（.srt / .ass）压进画面', files: [1, 1], accepts: 'v',
    options: [
      { key: 'fontSize', label: '字大小', choices: [['normal', '正常'], ['big', '大一点'], ['small', '小一点']], def: 'normal' },
      { key: 'place', label: '位置', choices: [['bottom', '在下方'], ['top', '在上方']], def: 'bottom' },
    ],
  },
];
const SIZES = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
const SIZE_NAME = { '9:16': '竖屏', '16:9': '横屏', '1:1': '方形' };

const recipeOf = (id) => RECIPES.find(r => r.id === id) || null;

// 选项只认表里有的值，其余落回默认（选项来自界面，不能直接拼进参数）
function cleanOpts(recipe, opts = {}) {
  const out = {};
  for (const o of recipe.options) {
    const v = String(opts[o.key] ?? '');
    out[o.key] = o.choices.some(c => c[0] === v) ? v : o.def;
  }
  return out;
}

// ffprobe -print_format json -show_format -show_streams 的结果 → 配方关心的几样
function parseProbe(json) {
  const j = typeof json === 'string' ? JSON.parse(json) : json || {};
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find(s => s.codec_type === 'audio');
  const fps = (r) => { const [n, d] = String(r || '').split('/').map(Number); return n > 0 && d > 0 ? Math.round(n / d * 1000) / 1000 : 0; };
  const dur = Number(j.format && j.format.duration) || Number(v && v.duration) || Number(a && a.duration) || 0;
  // concat 直接复制时，后续文件的时间戳按第一段同序号流的时间基解释。
  const stream = s => ({ codec: s.codec_name, index: s.index, timeBase: s.time_base });
  return {
    duration: dur,
    video: v ? { ...stream(v), width: v.width | 0, height: v.height | 0, fps: fps(v.avg_frame_rate) || fps(v.r_frame_rate), pixFmt: v.pix_fmt || '' } : null,
    audio: a ? { ...stream(a), rate: Number(a.sample_rate) || 0, channels: a.channels | 0 } : null,
  };
}

// 文件名按人读的顺序排：第2 在 第10 前面；全角数字、「第三」这类中文数字也认
const CN = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNum(s) {
  const [a, b] = s.split('十');
  if (b === undefined) return s.length === 1 ? CN[s] : NaN;
  return (a ? CN[a] ?? NaN : 1) * 10 + (b ? CN[b] ?? NaN : 0);
}
function sortKey(name) {
  return path.basename(name)
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/([第])([零一二两三四五六七八九十]{1,3})/g, (m, p, d) => { const n = cnNum(d); return Number.isFinite(n) ? p + n : m; });
}
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const naturalSort = (files) => files.slice().sort((x, y) => collator.compare(sortKey(x), sortKey(y)) || collator.compare(x, y));

const isAudioOnly = (p) => !p.video && !!p.audio;
const base = (f) => path.basename(f, path.extname(f));
const ext = (f) => path.extname(f).toLowerCase();

// 只有声音的文件：按扩展名挑编码，保持原格式
function audioOut(file) {
  const e = ext(file);
  if (e === '.wav') return { ext: '.wav', codec: ['-c:a', 'pcm_s16le'] };
  if (e === '.flac') return { ext: '.flac', codec: ['-c:a', 'flac'] };
  if (e === '.mp3') return { ext: '.mp3', codec: ['-c:a', 'libmp3lame', '-q:a', '2'] };
  return { ext: '.m4a', codec: AAC };
}
const audioKeep = (p) => (p.audio && MP4_AUDIO.has(p.audio.codec) ? ['-c:a', 'copy'] : AAC);

// 同一批里输出不重名
function namer() {
  const used = new Set();
  return (name) => {
    let n = name, i = 2;
    const e = path.extname(name), b = name.slice(0, name.length - e.length);
    while (used.has(n.toLowerCase())) n = `${b}-${i++}${e}`;
    used.add(n.toLowerCase());
    return n;
  };
}

class RecipeError extends Error {
  constructor(message, { hint = '', aiOk = true } = {}) { super(message); this.hint = hint; this.aiOk = aiOk; }
}

const HEAD = ['-hide_banner', '-nostdin', '-y'];

function planDenoise(files, probes, o, outDir) {
  const name = namer(), steps = [], notes = [];
  const af = o.strength === 'strong' ? 'highpass=f=60,afftdn=nr=24:nf=-30' : 'afftdn=nr=12:nf=-40';
  const vf = o.strength === 'strong' ? 'hqdn3d=4:3:6:4.5' : 'hqdn3d=2:1.5:3:3';
  files.forEach((f, i) => {
    const p = probes[i];
    if (isAudioOnly(p)) {
      const a = audioOut(f), out = path.join(outDir, name(`${base(f)}-降噪${a.ext}`));
      steps.push({ input: f, output: out, duration: p.duration, args: [...HEAD, '-i', f, '-map', '0:a:0', '-af', af, ...a.codec, out] });
      return;
    }
    if (!p.video) throw new RecipeError(`「${path.basename(f)}」里读不到画面和声音`, { hint: '文件可能损坏，或者不是音视频文件' });
    let picture = o.picture === 'yes';
    if (!p.audio && !picture) { picture = true; notes.push(`「${path.basename(f)}」没有声音，改成给画面降噪`); }
    const out = path.join(outDir, name(`${base(f)}-降噪.${picture ? 'mp4' : (ext(f) === '.mov' || ext(f) === '.mkv' ? ext(f).slice(1) : 'mp4')}`));
    const args = [...HEAD, '-i', f, '-map', '0:v:0'];
    if (p.audio) args.push('-map', '0:a:0');
    if (picture) args.push('-vf', vf, ...X264); else args.push('-c:v', 'copy');
    if (p.audio) args.push('-af', af, ...AAC);
    if (out.endsWith('.mp4')) args.push('-movflags', '+faststart');
    args.push(out);
    steps.push({ input: f, output: out, duration: p.duration, args });
  });
  return { steps, notes };
}

const sameStream = (a, b) => !!a === !!b && (!a || a.codec === b.codec && a.index === b.index && a.timeBase === b.timeBase);
const sameSpec = (a, b) => sameStream(a.video, b.video) && sameStream(a.audio, b.audio)
  && (!a.video || (a.video.width === b.video.width && a.video.height === b.video.height && a.video.fps === b.video.fps && a.video.pixFmt === b.video.pixFmt))
  && (!a.audio || (a.audio.rate === b.audio.rate && a.audio.channels === b.audio.channels));

// concat 清单文件的一行：单引号里的单引号写成 '\''
const listLine = (f) => `file '${path.resolve(f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;

// 按给的顺序拼：模板页默认已按文件名里的序号排好，用户拖过就以拖的为准；
// 分镜头并发后的自动拼接按上游顺序给，各单成品常同名（都叫 降噪.mp4），在这里再按文件名排会乱
function planConcat(files, ps, o, outDir, { partial = false, useInputs = false } = {}) {
  const order = files.slice();
  if (ps.some(p => !p.video && !p.audio)) throw new RecipeError('有的片段没有画面或声音，没法拼接');
  const total = ps.reduce((s, p) => s + p.duration, 0);
  const audioOnly = ps.every(isAudioOnly);
  const fade = o.fade === 'yes' && order.length > 1;
  const mp4 = partial || useInputs;
  const copy = !fade && !order.some(f => /[\r\n]/.test(f)) && ps.every(p => sameSpec(p, ps[0])) && (!mp4 ||
    (!ps[0].audio || MP4_AUDIO.has(ps[0].audio.codec)) && (!ps[0].video || ['h264', 'hevc', 'mpeg4', 'av1'].includes(ps[0].video.codec)));
  const outExt = mp4 ? '.mp4' : audioOnly ? audioOut(order[0]).ext : copy && ['.mp4', '.mov', '.mkv'].includes(ext(order[0])) ? ext(order[0]) : '.mp4';
  const out = path.join(outDir, (partial ? '拼接-部分' : '拼接') + outExt);
  // 规格全一样、不加转场 → 无损直接拼（几秒完成）
  if (copy) {
    // mkv 等还可能夹带 MP4 装不下的附件或字幕，只取探测过的画面和声音。
    const tracks = mp4 && order.some(f => ext(f) !== '.mp4') ? ['-map', '0:V:0?', '-map', '0:a:0?'] : ['-map', '0'];
    return {
      order, list: order.map(listLine).join('\n') + '\n',
      steps: [{ input: order, output: out, duration: total, args: [...HEAD, '-f', 'concat', '-safe', '0', '-i', '{list}', ...tracks, '-c', 'copy', ...(outExt === '.mp4' ? ['-movflags', '+faststart'] : []), out] }],
      notes: ['几段规格一样，直接无损拼接'],
    };
  }
  const args = [...HEAD];
  order.forEach(f => args.push('-i', f));
  const T = 0.5;
  const chains = [], vl = [], al = [];
  if (audioOnly) {
    order.forEach((f, i) => { chains.push(`[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo[a${i}]`); al.push(`[a${i}]`); });
  } else {
    const first = ps.find(p => p.video).video;
    const [W, H] = [first.width + (first.width & 1), first.height + (first.height & 1)];
    const F = first.fps || 30;
    const hasAudio = ps.some(p => p.audio);
    let extra = order.length;
    order.forEach((f, i) => {
      // 只有声音的段同样可用，补等长黑画面，和无声视频补静音对应。
      if (ps[i].video) chains.push(`[${i}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${F},format=yuv420p[v${i}]`);
      else chains.push(`color=black:s=${W}x${H}:r=${F}:d=${ps[i].duration},format=yuv420p[v${i}]`);
      vl.push(`[v${i}]`);
      if (!hasAudio) return;
      if (ps[i].audio) chains.push(`[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
      else { args.push('-f', 'lavfi', '-t', String(ps[i].duration || 1), '-i', 'anullsrc=r=48000:cl=stereo'); chains.push(`[${extra++}:a]anull[a${i}]`); }
      al.push(`[a${i}]`);
    });
  }
  let graph, vOut = vl.length ? '[v]' : null, aOut = al.length ? '[a]' : null;
  if (fade) {
    const parts = [...chains];
    let len = ps[0].duration, pv = vl[0], pa = al[0];
    for (let i = 1; i < order.length; i++) {
      const last = i === order.length - 1;
      const off = Math.max(0, len - T).toFixed(3);
      if (pv) { const nv = last ? '[v]' : `[vx${i}]`; parts.push(`${pv}${vl[i]}xfade=transition=fade:duration=${T}:offset=${off}${nv}`); pv = nv; }
      if (pa) { const na = last ? '[a]' : `[ax${i}]`; parts.push(`${pa}${al[i]}acrossfade=d=${T}${na}`); pa = na; }
      len = len + ps[i].duration - T;
    }
    graph = parts.join(';');
  } else {
    const ins = order.map((f, i) => (vl[i] || '') + (al[i] || '')).join('');
    graph = [...chains, `${ins}concat=n=${order.length}:v=${vl.length ? 1 : 0}:a=${al.length ? 1 : 0}${vOut || ''}${aOut || ''}`].join(';');
  }
  args.push('-filter_complex', graph);
  if (vOut) args.push('-map', vOut, ...X264);
  if (aOut) args.push('-map', aOut, ...(audioOnly && !mp4 ? audioOut(order[0]).codec : AAC));
  if (outExt === '.mp4') args.push('-movflags', '+faststart');
  args.push(out);
  const notes = [fade ? '镜头之间加了 0.5 秒淡入淡出' : audioOnly ? '统一声音格式后拼接' : '按第一段有画面的视频统一尺寸和帧率后拼接'];
  if (!audioOnly && ps.some(isAudioOnly)) notes.push('只有声音的片段补了等长的黑画面');
  return { order, steps: [{ input: order, output: out, duration: total, args }], notes };
}

function planResize(files, probes, o, outDir) {
  const name = namer(), [W, H] = SIZES[o.size];
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const fill = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  const vf = o.fill === 'crop' ? `${fill},setsar=1`
    : o.fill === 'black' ? `${fit},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`
      : `split[a][b];[a]${fill},boxblur=20:5[bg];[b]${fit}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
  const steps = files.map((f, i) => {
    const p = probes[i];
    if (!p.video) throw new RecipeError(`「${path.basename(f)}」没有画面，改不了尺寸`, { aiOk: false });
    const out = path.join(outDir, name(`${base(f)}-${SIZE_NAME[o.size]}.mp4`));
    const args = [...HEAD, '-i', f, '-map', '0:v:0', ...(p.audio ? ['-map', '0:a:0'] : []), '-vf', vf, ...X264, ...(p.audio ? audioKeep(p) : []), '-movflags', '+faststart', out];
    return { input: f, output: out, duration: p.duration, args };
  });
  return { steps, notes: [] };
}

// 字幕文件：同名优先，其次文件夹里只有一个时用它；都不是就要用户选
function pickSubtitle(video, candidates) {
  const subs = candidates.filter(c => SUB_EXT.test(c));
  const same = subs.filter(s => base(s).toLowerCase() === base(video).toLowerCase() || base(s).toLowerCase().startsWith(base(video).toLowerCase() + '.'));
  if (same.length === 1) return { pick: same[0] };
  if (subs.length === 1) return { pick: subs[0] };
  return { pick: null, choices: same.length ? same : subs };
}

// 字幕滤镜：字幕文件由调用方先复制成临时目录里的 sub.srt / sub.ass，并以那个目录为 cwd 跑，
// 这样滤镜参数里没有盘符冒号、引号、中文路径要转义。中文字体用系统的微软雅黑（libass 走 DirectWrite）。
// force_style 套在 .srt 上时 Alignment 按老 SSA 编号：2 = 下方居中，6 = 上方居中（不是新式的 8）。
function planSubtitle(files, probes, o, outDir, { subtitle } = {}) {
  const f = files[0], p = probes[0];
  if (!p.video) throw new RecipeError(`「${path.basename(f)}」没有画面，加不了字幕`, { aiOk: false });
  if (!subtitle) throw new RecipeError('这个文件夹里没有字幕文件', { hint: '先把字幕文件（.srt）放进这个文件夹；没有的话可以对 AI 说「给这段视频写一份 srt 字幕」', aiOk: false });
  const isAss = /\.(?:ass|ssa)$/i.test(subtitle);
  const local = isAss ? 'sub.ass' : 'sub.srt';
  const size = { normal: 22, big: 28, small: 17 }[o.fontSize];
  const style = [`FontName=Microsoft YaHei`, `FontSize=${size}`, `Alignment=${o.place === 'top' ? 6 : 2}`, `MarginV=${o.place === 'top' ? 30 : 40}`, 'Outline=2', 'BorderStyle=1'].join(',');
  // .ass 自带样式：只在用户改了默认值时才覆盖
  const custom = o.fontSize !== 'normal' || o.place !== 'bottom';
  const vf = isAss && !custom ? `subtitles=${local}` : `subtitles=${local}:force_style='${style}'`;
  const out = path.join(outDir, `${base(f)}-字幕.mp4`);
  const args = [...HEAD, '-i', f, '-map', '0:v:0', ...(p.audio ? ['-map', '0:a:0'] : []), '-vf', vf, ...X264, ...(p.audio ? audioKeep(p) : []), '-movflags', '+faststart', out];
  return { steps: [{ input: f, output: out, duration: p.duration, args, subtitle, subLocal: local }], notes: [`用的字幕文件：${path.basename(subtitle)}`] };
}

const PLANNERS = { denoise: planDenoise, concat: planConcat, resize: planResize, subtitle: planSubtitle };

// 入口：recipeId + 文件 + 每个文件的 parseProbe 结果 + 选项 → { steps, notes, order?, list? }
function plan(recipeId, files, probes, opts, outDir, extra) {
  const r = recipeOf(recipeId);
  if (!r) throw new RecipeError('没有这个模板：' + recipeId, { aiOk: false });
  if (!Array.isArray(files) || files.length < r.files[0]) throw new RecipeError(r.files[0] > 1 ? `「${r.title}」至少要选 ${r.files[0]} 个文件` : `「${r.title}」要先选一个文件`, { aiOk: false });
  if (files.length > r.files[1]) throw new RecipeError(`「${r.title}」一次最多 ${r.files[1]} 个文件`, { aiOk: false });
  for (const [i, f] of files.entries()) {
    // 上游的 AI 成品可能没有标准扩展名。已经逐段探测过的拼接以文件实际内容为准。
    if (r.id === 'concat' && (extra?.useInputs || extra?.partial) && (probes[i]?.video || probes[i]?.audio)) continue;
    const okExt = VIDEO_EXT.test(f) || (r.accepts === 'av' && AUDIO_EXT.test(f));
    if (!okExt) throw new RecipeError(`「${path.basename(f)}」不是${r.accepts === 'av' ? '音视频' : '视频'}文件`, { aiOk: false });
  }
  return PLANNERS[r.id](files, probes, cleanOpts(r, opts), outDir, extra);
}

// 给 AI 兜底用：把配方命令写成人能读、能直接改的一行（只用于提示词，不拿去执行）
function commandText(args) {
  return 'ffmpeg ' + args.map(a => (/^[\w.:=/+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '\\"')}"`)).join(' ');
}

// N2 ⑦ 走查：只说「拼起来」、前面没有 Flow 单可接时（比如刚在 Code 页做过），按「每个镜头最新的一版」拼：
// 原片是文件夹最上层的视频；成品在 输出/ 里，名字以原片名开头（镜头1_降噪.mp4、镜头1-竖屏.mp4、改尺寸后同名的 镜头1.mp4）。
// 同一个镜头有好几版取最新的；名字同时对得上两段原片（镜头1 / 镜头1-特写）时归名字更长的那段。
// originals / made：[{ rel, mtime }]；返回按原片自然顺序排好的 [{ shot, rel }]，没有新版的用原片
function latestTakes(originals, made) {
  const stem = (rel) => rel.split('/').pop().replace(/\.[^.]+$/, '');
  const shots = naturalSort(originals.map((o) => o.rel)).map((rel) => ({ shot: rel, rel, mtime: -1, stem: stem(rel) }));
  const byLen = shots.slice().sort((a, b) => b.stem.length - a.stem.length);
  for (const m of made) {
    const s = stem(m.rel);
    const owner = byLen.find((o) => s === o.stem || s.startsWith(o.stem) && /^[\s_\-.·—（(【[]/.test(s.slice(o.stem.length)));
    if (owner && m.mtime > owner.mtime) { owner.rel = m.rel; owner.mtime = m.mtime; }
  }
  return shots.map(({ shot, rel }) => ({ shot, rel }));
}

module.exports = { RECIPES, latestTakes, recipeOf, cleanOpts, parseProbe, naturalSort, pickSubtitle, plan, commandText, RecipeError, VIDEO_EXT, AUDIO_EXT, SUB_EXT };
