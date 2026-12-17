'use strict';
// 语音的文字处理（纯函数，好测）：
//   fixHeard  听写后纠正：把识别常错的写法换回正确写法（npm、README、仓库名……）
//   readable  朗读前规范化：本机朗读模型的英文词典查不到的词会被直接跳过（Melo 吞 README、Kokoro 吞 npm），
//             所以先按读法表换成念得出的说法，再把查不到的纯大写缩写拆成字母，路径 / 链接换成「某个文件」「一个链接」，
//             哈希换成「一串编号」，长串省掉。
// 两张表合成一张「词表」：每行 { word: 写法, say: 读法, heard: [常被听成的写法] }，内置一份，用户可在听写设置里增改。

const DEFAULT_WORDS = [
  { word: 'npm', say: 'N P M', heard: ['mpm', 'n p m', 'NPM'] },
  { word: 'npx', say: 'N P X', heard: ['n p x'] },
  { word: 'pnpm', say: 'P N P M', heard: ['p n p m'] },
  { word: 'README', say: 'read me', heard: ['readme', 'readmi', 'redmi', 'read me', 'read mi'] },
  { word: 'git', say: '吉特', heard: ['吉特'] },
  { word: 'GitHub', say: '吉特 hub', heard: ['github', 'git hub', '吉特哈布', '吉特 hub'] },
  { word: 'JSON', say: 'jason', heard: ['jason', 'json'] },
  { word: 'API', say: 'A P I', heard: ['a p i'] },
  { word: 'CLI', say: 'C L I', heard: ['c l i'] },
  { word: 'URL', say: 'U R L', heard: ['u r l'] },
  { word: 'PR', say: 'P R', heard: [] },
  { word: 'diff', say: 'diff', heard: [] },
  { word: 'repo', say: 'repo', heard: [] },
  { word: 'node', say: 'node', heard: [] },
  { word: 'Node.js', say: 'node J S', heard: ['node js', 'nodejs'] },
  { word: 'VPS', say: 'V P S', heard: ['vps', 'v p s'] },
  { word: 'vps-console', say: 'V P S console', heard: ['vps console', 'vpsconsole'] },
  { word: 'TypeScript', say: 'type script', heard: ['typescript', 'type script'] },
  { word: 'JavaScript', say: 'java script', heard: ['javascript', 'java script'] },
  { word: 'localhost', say: 'local host', heard: ['local host'] },
  { word: 'SSH', say: 'S S H', heard: ['s s h'] },
  { word: 'HTTP', say: 'H T T P', heard: [] },
  { word: 'HTTPS', say: 'H T T P S', heard: [] },
  { word: 'Codex', say: 'code X', heard: ['codex'] },
  { word: 'Claude', say: 'claude', heard: [] },
  { word: 'commit', say: 'commit', heard: [] },
];

const WORD_MAX = 60, ROWS_MAX = 300;
const clean = (s, n = WORD_MAX) => String(s ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, n);

// 用户表：校验、去重；同一写法以用户的为准（可以把内置读法改掉）。del: true 的行表示删掉这条内置词
function normalizeRows(rows) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(rows) ? rows.slice(0, ROWS_MAX) : []) {
    const word = clean(r && r.word);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    const heard = (Array.isArray(r.heard) ? r.heard : String(r.heard || '').split(/[,，、]/)).map((h) => clean(h)).filter(Boolean).slice(0, 12);
    out.push(r.del ? { word, del: true } : { word, say: clean(r.say), heard });
  }
  return out;
}
function mergeRows(user) {
  const map = new Map(DEFAULT_WORDS.map((r) => [r.word.toLowerCase(), { ...r, builtin: true }]));
  for (const r of normalizeRows(user)) {
    const k = r.word.toLowerCase();
    if (r.del) map.delete(k);
    else map.set(k, { word: r.word, say: r.say || (map.get(k) || {}).say || '', heard: r.heard, builtin: map.has(k) && map.get(k).builtin });
  }
  return [...map.values()];
}
// 设置里编辑的是整张表：和内置表比，只存改过、新加的行，删掉的内置词记成 del
function diffRows(full) {
  const rows = normalizeRows(full).filter((r) => !r.del);
  const keys = new Set(rows.map((r) => r.word.toLowerCase()));
  const base = new Map(DEFAULT_WORDS.map((r) => [r.word.toLowerCase(), r]));
  const same = (a, b) => a.word === b.word && (a.say || '') === (b.say || '') && a.heard.join('\n') === (b.heard || []).join('\n');
  return rows.filter((r) => !base.has(r.word.toLowerCase()) || !same(r, base.get(r.word.toLowerCase())))
    .concat(DEFAULT_WORDS.filter((r) => !keys.has(r.word.toLowerCase())).map((r) => ({ word: r.word, del: true })));
}

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);
// 英文写法前后不能紧挨着英文字母或数字（不把 mpmx 里的 mpm 换掉）；空格、连字符在识别结果里可有可无
function variantRe(v) {
  const body = v.trim().split(/[\s-]+/).map(reEsc).join('[\\s-]*');
  return isAscii(v) ? new RegExp('(?<![A-Za-z0-9])' + body + '(?![A-Za-z0-9])', 'gi') : new RegExp(body, 'g');
}

// ---------------------------------------------------------------- 数字还原
// 识别模型常把数字写成读法（「第三百二十行」「一点二点二十五」）。这里转回阿拉伯数字，宁可少转不乱转：
//   带单位的数（二十、三百二十、三千八、一万二）→ 320 / 3800 / 12000；单独的「十」、以百千万亿开头的（千万别、万一）不动
//   逐位念的（八零八零、二零二六）三位以上才转；一位、两位的只在「第…行 / 页 / 条」和「端口…」后面转
//   版本号：两个以上「点」（一点二点二五、一点二点二十五）→ 1.2.25；小数：点后面逐位念（三点一四、零点五）→ 3.14
//   百分之…→ …%；「一下」「一个」「快一点」「一点一点」「三点半」「三点二十（时间）」都不动
const DIG = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const UNIT = { 十: 10, 百: 100, 千: 1000 };
const NUM_RUN = /(百分之)?([零〇一二三四五六七八九两十百千万亿]+(?:点[零〇一二三四五六七八九两十百千万亿]+)*)/g;
const BY_DIGIT = /^[零〇一二三四五六七八九]+$/;
const ORD_UNIT = /^[行列页条项章节号版位题]/;
const PORT_BEFORE = /端口号?\s*(?:是|为|改成|改为|换成|用|设成|设为)?\s*$/;
const NUM_IDIOMS = ['十万火急', '七七八八', '三三两两', '一五一十', '十之八九', '九九八十一', '三十而立'];
// 万以下的一节：三百二十、三千零五、二十五；口语省掉末位单位的（三百二、三千八）也认
function numSection(s) {
  let total = 0, cur = null, last = 1e4, zero = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch in DIG) {
      if (cur !== null) return null; // 两个数字挨着：不是带单位的写法
      if (DIG[ch] === 0) { zero = true; continue; }
      cur = DIG[ch];
    } else if (ch in UNIT) {
      const u = UNIT[ch];
      if (u >= last) return null;
      if (cur === null) { if (ch === '十' && (i === 0 || zero)) cur = 1; else return null; }
      total += cur * u; last = u; cur = null; zero = false;
    } else return null;
  }
  if (cur !== null) total += !zero && last > 10 && last < 1e4 ? cur * (last / 10) : cur;
  return total;
}
function numValue(s) {
  if (BY_DIGIT.test(s)) return s.replace(/./g, (c) => DIG[c]);
  let total = 0, rest = s, lastBig = 0;
  for (const [ch, v] of [['亿', 1e8], ['万', 1e4]]) {
    const i = rest.indexOf(ch);
    if (i < 0) continue;
    const head = numSection(rest.slice(0, i));
    if (!i || head === null) return null;
    total += head * v; rest = rest.slice(i + 1); lastBig = v;
  }
  if (rest) {
    if (lastBig && rest.length === 1 && DIG[rest]) total += DIG[rest] * lastBig / 10; // 一万二
    else { const v = numSection(rest.replace(/^[零〇]/, '')); if (v === null) return null; total += v; }
  }
  return String(total);
}
function fixNumbers(text) {
  const t = String(text || '');
  const idioms = [];
  for (const w of NUM_IDIOMS) for (let k = t.indexOf(w); k >= 0; k = t.indexOf(w, k + 1)) idioms.push([k, k + w.length]);
  return t.replace(NUM_RUN, (m, pct, body, at) => {
    if (idioms.some(([a, b]) => a < at + m.length && b > at)) return m;
    const before = t.slice(Math.max(0, at - 8), at), after = t.slice(at + m.length);
    const parts = body.split('点');
    if (parts.length >= 3) { // 版本号
      const vs = parts.map(numValue);
      return !pct && vs.every((v) => v !== null) ? vs.join('.') : m;
    }
    if (parts.length === 2) { // 小数：点后面逐位念；前后挨着「点」（一点一点）、后面跟「分 / 刻」（时间）不转
      if (!BY_DIGIT.test(parts[1]) || before.endsWith('点') || /^[点分刻]/.test(after)) return m;
      const a = numValue(parts[0]);
      return a === null ? m : Number(a) + '.' + numValue(parts[1]) + (pct ? '%' : '');
    }
    const v = numValue(body);
    if (v === null) return m;
    if (pct) return v + '%';
    const unit = /[十百千万亿]/.test(body);
    if (unit) return body === '十' || /^[百千万亿]/.test(body) ? m : v;
    if (body.length >= 3 && !/^(.)\1(.)\2$/.test(body)) return v; // 逐位念的长串（端口、年份）
    if ((before.endsWith('第') && ORD_UNIT.test(after)) || PORT_BEFORE.test(before)) return v;
    return m;
  });
}

// rows：合并后的词表；hints：当前会话里有意义的词（项目文件夹名等），只纠大小写和连接符
function fixHeard(text, rows, hints = []) {
  let t = String(text || '');
  const pairs = [];
  for (const r of rows) {
    const vs = [...(r.heard || [])];
    if (isAscii(r.word)) vs.push(r.word);
    for (const v of vs) if (v && v.length <= WORD_MAX) pairs.push([v, r.word]);
  }
  for (const h of hints) { const w = clean(h); if (w && isAscii(w) && /[A-Za-z]/.test(w)) pairs.push([w, w]); }
  pairs.sort((a, b) => b[0].length - a[0].length); // 先长后短：read me 先于 me
  const marks = [];
  for (const [v, w] of pairs) {
    t = t.replace(variantRe(v), () => { marks.push(w); return '\u0000' + (marks.length - 1) + '\u0001'; });
  }
  t = fixNumbers(t); // 换好的词已是占位符，词表里写成中文数字的词不会被转
  t = t.replace(/\u0000(\d+)\u0001/g, (_, i) => marks[Number(i)]);
  // 中文和英文词、数字之间补个空格，读起来清楚（识别结果常常粘在一起：把readme里 → 把 README 里，第320行 → 第 320 行）
  return t.replace(/([一-鿿])([A-Za-z][\w.+-]*)/g, '$1 $2').replace(/([一-鿿])(\d)/g, '$1 $2').replace(/([A-Za-z0-9%])([一-鿿])/g, '$1 $2');
}

// ---------------------------------------------------------------- 朗读规范化
const spell = (w) => w.toUpperCase().split('').join(' ');
// lexicon：本机模型的英文词典（小写词的 Set）；没有（系统声音、云端）时只按表换、只拆纯大写缩写
function readable(text, rows, lexicon = null) {
  let t = String(text || '');
  // 链接、路径、哈希、长串：念不出来也没必要念。哈希（提交号、sha）换成「一串编号」，不然句子剩半截（「提交是。」）；
  // 几个挨着的（空格、顿号、逗号隔开）合成「几串编号」
  t = t.replace(/\bhttps?:\/\/[^\s，。；、)）]+/gi, '一个链接');
  t = t.replace(/(?:[A-Za-z]:)?(?:[\w.~-]+)?(?:[\\/][\w.@~-]+){2,}[\\/]?/g, '某个文件');
  t = t.replace(/(?<![A-Za-z0-9])[0-9a-f]{7,64}(?![A-Za-z0-9])/gi, (m) => (/\d/.test(m) && /[a-f]/i.test(m) ? '\u0002' : m));
  t = t.replace(/\u0002(?:[ \t]*[、，,][ \t]*\u0002|[ \t]+\u0002)+/g, '几串编号').replace(/\u0002/g, '一串编号');
  // 其余长串（密钥、base64 之类）同理换成一个说法，不留半截话（「值是。」）
  t = t.replace(/[A-Za-z0-9_+=/-]{28,}/g, '一长串字符');
  // 词表读法（不分大小写，整词）
  const pairs = rows.filter((r) => r.say && r.say !== r.word).map((r) => [r.word, r.say]).sort((a, b) => b[0].length - a[0].length);
  const marks = [];
  for (const [w, s] of pairs) {
    const re = isAscii(w) ? new RegExp('(?<![A-Za-z0-9])' + reEsc(w) + '(?![A-Za-z0-9])', 'gi') : new RegExp(reEsc(w), 'g');
    t = t.replace(re, () => { marks.push(s); return '\u0000' + (marks.length - 1) + '\u0001'; });
  }
  // 剩下的英文词：纯大写缩写拆字母；词典查不到的按驼峰 / 下划线 / 连字符拆开再查，短的拆字母
  t = t.replace(/[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*/g, (w) => {
    if (/^[A-Z]{2,6}s?$/.test(w) && !(lexicon && lexicon.has(w.toLowerCase()) && w.length > 3)) return spell(w.replace(/s$/, '')) + (w.endsWith('s') && w.length > 2 ? ' s' : '');
    if (!lexicon) return w;
    if (lexicon.has(w.toLowerCase())) return w;
    const parts = w.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s._-]+|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/).filter(Boolean);
    return parts.map((p) => (/^\d+$/.test(p) || lexicon.has(p.toLowerCase()) ? p : p.length <= 4 ? spell(p) : p)).join(' ');
  });
  t = t.replace(/\u0000(\d+)\u0001/g, (_, i) => marks[Number(i)]);
  return t.replace(/[ \t]{2,}/g, ' ').replace(/\s+([，。！？；：,.!?;:])/g, '$1').trim();
}

module.exports = { DEFAULT_WORDS, normalizeRows, mergeRows, diffRows, fixHeard, fixNumbers, readable };
