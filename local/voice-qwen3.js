'use strict';
// 本机高精度识别 Qwen3-ASR 0.6B 的纯函数（好测）：热词怎么挑、长录音怎么切、几段结果怎么拼。
// 这个模型的解码器导出时总长度上限 512 个 token（音频约 13 个/秒 + 提示词 + 热词 + 输出），
// 超过约 25 秒就截断甚至乱出字（实测见 out/voice/asr-bench/README.md），所以：
//   - 单段 ≤ 20 秒（MAX_SEC）；断句模型的 maxSpeechDuration 跟着降到 18 秒，切点落在停顿里
//   - 热词最多 24 条、合计 200 字，词表再长也不往里塞（不然把音频的预算挤掉）
//   - 热词写在识别器配置里，换词要重建识别器：词表一变，下次识别时才重建（懒重建）

const RATE = 16000;
const MAX_SEC = 20, VAD_MAX_SEC = 18;
const HOT_MAX = 24, HOT_CHARS = 200;

// rows：合并后的听写词表（voice-text.js mergeRows）。用户自己加 / 改的词排前面，内置词其次；
// 写法里带逗号的放不进（热词用英文逗号分隔），太短的单个字母、太长的跳过
function hotwords(rows, { max = HOT_MAX, chars = HOT_CHARS } = {}) {
  const pick = [], seen = new Set();
  let used = 0;
  const ordered = [...(rows || []).filter((r) => r && !r.builtin), ...(rows || []).filter((r) => r && r.builtin)];
  for (const r of ordered) {
    const w = String(r.word || '').replace(/\s+/g, ' ').trim();
    if (pick.length >= max) break;
    if (!w || w.length < 2 || w.length > 40 || /[,，]/.test(w) || seen.has(w.toLowerCase())) continue;
    const add = w.length + (pick.length ? 1 : 0);
    if (used + add > chars) continue; // 放不下这条，后面短的也许还放得下
    seen.add(w.toLowerCase());
    pick.push(w);
    used += add;
  }
  return pick.join(',');
}

// 能量最低的位置（找不到停顿时硬切，也尽量切在最轻的地方）：在 [from, to) 里按 20 毫秒一格找
function quietest(samples, from, to) {
  const win = 320;
  let best = to, low = Infinity;
  for (let i = Math.max(0, from); i + win <= to; i += win) {
    let e = 0;
    for (let j = i; j < i + win; j++) e += samples[j] * samples[j];
    if (e < low) { low = e; best = i + win / 2; }
  }
  return Math.round(best);
}

// 把一段录音切成每段不超过 maxSec 秒：spans 是断句模型找到的说话段 [{ start, end }]（采样点），
// 切点放在两段说话之间停顿的正中；一句话本身太长（或断句模型没找到说话）就在最后几秒里最轻的地方硬切。
// 返回 [[起, 止), ...]，首尾相接、覆盖整段，不丢一个采样点
function planCuts(samples, spans = [], { rate = RATE, maxSec = MAX_SEC } = {}) {
  const total = samples.length, max = Math.floor(maxSec * rate);
  if (total <= max) return [[0, total]];
  const sorted = spans.filter((s) => s && s.end > s.start).sort((a, b) => a.start - b.start);
  const gaps = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i + 1].start > sorted[i].end) gaps.push(Math.round((sorted[i].end + sorted[i + 1].start) / 2));
  }
  const cuts = [];
  let at = 0;
  while (total - at > max) {
    let next = 0;
    for (const g of gaps) if (g > at && g - at <= max) next = g; // 不超长的前提下尽量远
    if (!next || next - at < rate) next = quietest(samples, at + max - 3 * rate, at + max); // 没有合适的停顿：最后 3 秒里最轻处
    if (next <= at) next = at + max;
    cuts.push([at, next]);
    at = next;
  }
  cuts.push([at, total]);
  return cuts;
}

// 几段识别结果拼起来：中文直接接；两边都是英文 / 数字时补个空格
function joinTexts(list) {
  let out = '';
  for (const raw of list) {
    const s = String(raw || '').trim();
    if (!s) continue;
    if (out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(s)) out += ' ';
    out += s;
  }
  return out;
}

module.exports = { RATE, MAX_SEC, VAD_MAX_SEC, HOT_MAX, HOT_CHARS, hotwords, planCuts, quietest, joinTexts };
